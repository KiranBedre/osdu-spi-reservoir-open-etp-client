// ============================================================================
// Copyright 2019-2021 Emerson Paradigm Holding LLC. All rights reserved.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ============================================================================
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  UseGuards
} from "@nestjs/common";

import {
  ApiBearerAuth,
  ApiBody,
  ApiDefaultResponse,
  ApiForbiddenResponse,
  ApiGoneResponse,
  ApiHeader,
  ApiInternalServerErrorResponse,
  ApiNotAcceptableResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiPropertyOptional,
  ApiResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse
} from "@nestjs/swagger";

import {
  HasBearerGuard,
  HasDataPartitionGuard,
  createSession,
  errorMessageSchema,
  extractDataPartitionId,
  extractCollaboration,
  collaborationHeaderApi,
  extractToken,
  httpErrorFromEtpError,
  partitionPattern,
  patternString,
  swaggerServers,
  webSocketSessionTerminatedSchema
} from "../ControllerUtils";

import { datePattern } from "./Resource.controller";
import { computeJobQueue } from "../compute-jobs.module/ComputeJobQueue";

import { decode } from "jsonwebtoken";
import express from "express";
import {
  IsArray,
  IsString,
  IsNotEmpty,
  IsOptional,
  ArrayNotEmpty,
  IsBoolean,
  IsObject,
  ValidateNested,
  Matches,
  IsIn,
  IsDateString
} from "class-validator";
import { Type } from "class-transformer";

import {
  IAcceptableUsage,
  IContact,
  ITechnicalAssurance,
  OSDUContext
} from "../../jsonTypes/OsduContext";
import {
  createManifest,
  DEFAULT_DATASPACE_TYPE_PATTERNS,
  DEFAULT_INGEST_EXCLUDE_PATTERNS,
  estimateManifestInputCount,
  PropertyFilter
} from "../../jsonTypes/Manifest";
import { JwtPayload } from "jsonwebtoken";
import { bigIntToString } from "../../mlTypes/XmlJsonUtil";
import {
  CatalogIngestionResult,
  IngestableManifest,
  IngestOption,
  ingestManifest,
  parseIngestMode
} from "../write-etp.module/catalogIngestion";
import logging, { sanitizeErrorForLog } from "../../common/Logging";

const logger = logging.getLogger("EtpClient");

const emailPattern =
  /^[a-zA-Z0-9_+&*-]+(?:\.[a-zA-Z0-9_+&*-]+)*@(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,7}$/;

const partitionId = process.env.DATA_PARTITION_ID ?? "data-partition-id";

/**
 * Asynchronous manifest builds (`POST /manifests/build` with `async: true`)
 * run as `manifest-build` jobs on the gateway's shared job queue and are
 * polled on `GET /jobs/{id}`.
 * The queue is per-replica, so the poller must reach the same replica that
 * owns the job (sticky routing) or it will 404. This DDMS is single-replica on
 * the current deployments; a shared store would be required to relax that.
 */
export const MANIFEST_BUILD_JOB_TYPE = "manifest-build";

/** `result` of a succeeded manifest-build job. */
interface ManifestBuildJobResult {
  manifest: unknown;
  diagnostics?: unknown;
  /** Present when the job was submitted with `ingest`. */
  catalogIngestion?: CatalogIngestionResult;
  partition: string;
  requestedBy?: string;
  uris?: string[];
  durationMs: number;
}

// Auto-async threshold: unless a caller sets `async:true`, a build whose
// filtered input-resource count reaches this many resources is run
// asynchronously so it is not cut by the ~60s edge/LB request timeout. The
// count uses the SAME filter as the build (see estimateManifestInputCount), so
// a Dani-sized dataspace (~938) stays synchronous while a Volve-sized one
// (~3520) auto-switches to a 202 job. Override with MANIFEST_ASYNC_AUTO_MIN_RESOURCES.
const MANIFEST_ASYNC_AUTO_MIN_RESOURCES =
  Number(process.env.MANIFEST_ASYNC_AUTO_MIN_RESOURCES) || 1000;

/**
 * Resolve the effective type-exclusion list for a build.
 *
 * An explicit `excludePatterns` (including an empty array to opt out) is always
 * honored verbatim. Otherwise the default is property-aware: because Activity
 * records reference every property they consumed, keeping them while ANY
 * property is dropped (`propertyFilter` other than `"all"`) yields dangling
 * references. So when `propertyFilter !== "all"` we default to
 * DEFAULT_INGEST_EXCLUDE_PATTERNS (drops `*Activity`/`*ActivityTemplate`/
 * `*PropertySet`) to keep the manifest self-consistent, matching the auto-ingest
 * path; with `propertyFilter:"all"` nothing is dropped so Activities are safe to
 * keep and the default is empty. Used by BOTH the build and the async pre-count
 * so the estimate matches what the build actually processes.
 */
function resolveExcludePatterns(body: ManifestInputDto): string[] | undefined {
  if (body.excludePatterns !== undefined) return body.excludePatterns;
  const propertyFilter: PropertyFilter = body.propertyFilter ?? "canonical";
  return propertyFilter === "all" ? undefined : DEFAULT_INGEST_EXCLUDE_PATTERNS;
}

class Contact implements IContact {
  EmailAddress?: string;
  PhoneNumber?: string;
  RoleTypeID?: string;
  DataGovernanceRoleTypeID?: string;
  WorkflowPersonaTypeID?: string;
  OrganisationID?: string;
  Name?: string;
}

class AcceptableUsage implements IAcceptableUsage {
  WorkflowUsage?: string;
  WorkflowPersona?: string;
}
class TechnicalAssurance implements ITechnicalAssurance {
  AcceptableUsage?: AcceptableUsage[];
  Comment?: string;
  EffectiveDate?: Date;
  Reviewers?: Contact[];
  TechnicalAssuranceTypeID: string = "";
  UnacceptableUsage?: AcceptableUsage[];
}

export class ContactDto implements IContact {
  @ApiPropertyOptional({
    name: "EmailAddress",
    type: String,
    maxLength: 2048,
    description:
      "Contact email address. Property may be left empty where it is inappropriate to provide personally identifiable information.",
    example: "alfred.wegener@senecaoil.example",
    pattern: patternString(emailPattern)
  })
  @IsOptional()
  @IsString()
  EmailAddress?: string;

  @ApiPropertyOptional({
    name: "PhoneNumber",
    type: String,
    maxLength: 2048,
    description:
      "Contact phone number. Property may be left empty where it is inappropriate to provide personally identifiable information.",
    example: "1-555-281-5555",
    pattern: patternString(/[0-9-]+/)
  })
  @IsOptional()
  @IsString()
  PhoneNumber?: string;

  @ApiPropertyOptional({
    name: "RoleTypeID",
    type: String,
    maxLength: 2048,
    description:
      "The identifier of a reference value for the role of the contact within the associated organization, such as Account owner, Sales Representative, Technical Support, Project Manager, Party Chief, Client Representative, Senior Observer.",
    example: `${partitionId}:reference-data--ContactRoleType:Geologist:`,
    pattern: patternString(
      /^[\\w\\-\\.]+:reference-data\\-\\-ContactRoleType:[\\w\\-\\.\\:\\%]+:[0-9]*$/
    )
  })
  @IsOptional()
  @IsString()
  RoleTypeID?: string;

  @ApiPropertyOptional({
    name: "DataGovernanceRoleTypeID",
    type: String,
    maxLength: 2048,
    description:
      "The data governance role assigned to this contact if and only if the context has a data governance role (in context of TechnicalAssurance). The value is kept absent in all other cases.",
    example: `${partitionId}:reference-data--DataGovernanceRoleType:Reviewer:`,
    pattern: patternString(
      /^[\\w\\-\\.]+:reference-data\\-\\-DataGovernanceRoleType:[\\w\\-\\.\\:\\%]+:[0-9]*$/
    )
  })
  @IsOptional()
  @IsString()
  DataGovernanceRoleTypeID?: string;

  @ApiPropertyOptional({
    name: "WorkflowPersonaTypeID",
    type: String,
    maxLength: 2048,
    description:
      "The persona in context of workflows associated with this contact, as used in TechnicalAssurance.",
    example: `${partitionId}:reference-data--WorkflowPersonaType:Reviewer:`,
    pattern: patternString(
      /^[\\w\\-\\.]+:reference-data\\-\\-WorkflowPersonaType:[\\w\\-\\.\\:\\%]+:[0-9]*$/
    )
  })
  @IsOptional()
  @IsString()
  WorkflowPersonaTypeID?: string;

  @ApiPropertyOptional({
    name: "OrganisationID",
    type: String,
    maxLength: 2048,
    description: "Reference to the company the contact is associated with.",
    example: `${partitionId}:master-data--Organisation:SenecaOil:`,
    pattern: patternString(
      /^[\\w\\-\\.]+:master-data\\-\\-Organisation:[\\w\\-\\.\\:\\%]+:[0-9]*$/
    )
  })
  @IsOptional()
  @IsString()
  OrganisationID?: string;

  @ApiPropertyOptional({
    name: "Name",
    type: String,
    maxLength: 2048,
    description:
      "Name of the individual contact. Property may be left empty where it is inappropriate to provide personally identifiable information.",
    example: "Alfred Wegener",
    pattern: patternString(/^[a-zA-Z ]*$/)
  })
  @IsOptional()
  @IsString()
  Name?: string;
}

export class AcceptableUsageDto implements IAcceptableUsage {
  @ApiPropertyOptional({
    name: "WorkflowUsage",
    type: String,
    description:
      "Name of the business activities, processes, and/or workflows that the record is technical assurance value is valid for.",
    example: `${partitionId}:reference-data--WorkflowUsageType:SeismicProcessing:`,
    pattern: patternString(
      /^[\\w\\-\\.]+:reference-data\\-\\-WorkflowUsageType:[\\w\\-\\.\\:\\%]+:[0-9]*$/
    )
  })
  @IsOptional()
  @IsString()
  WorkflowUsage?: string;

  @ApiPropertyOptional({
    name: "WorkflowPersona",
    type: String,
    description:
      "Name of the role or personas that the record is technical assurance value is valid for.",
    example: `${partitionId}:reference-data--WorkflowPersonaType:SeismicProcessor:`,
    pattern: patternString(
      /^[\\w\\-\\.]+:reference-data\\-\\-WorkflowPersonaType:[\\w\\-\\.\\:\\%]+:[0-9]*$/
    )
  })
  @IsOptional()
  @IsString()
  WorkflowPersona?: string;
}

export class TechnicalAssuranceDto implements ITechnicalAssurance {
  @ApiPropertyOptional({
    name: "AcceptableUsage",
    type: [AcceptableUsageDto],
    maxItems: 99999,
    description:
      'Describes the workflows and/or personas that the technical assurance value is valid for (e.g., This data has a technical assurance property of "trusted" and it is suitable for Seismic Interpretation).'
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AcceptableUsageDto)
  AcceptableUsage?: AcceptableUsageDto[];

  @ApiPropertyOptional({
    name: "Comment",
    description:
      "Any additional context to support the determination of technical assurance",
    example: "This is free form text from reviewer, e.g. restrictions on use",
    pattern: patternString(
      /^[\\w\\-\\.]+:reference-data\\-\\-TechnicalAssuranceType:[\\w\\-\\.\\:\\%]+:[0-9]*$/
    ),
    maxLength: 2048
  })
  @IsOptional()
  @IsString()
  Comment?: string;

  @ApiPropertyOptional({
    name: "EffectiveDate",
    pattern: patternString(datePattern),
    example: `2022-01-12`,
    maxLength: 2048,
    description:
      "Date when the technical assurance determination for this record has taken place"
  })
  @IsOptional()
  @IsDateString()
  EffectiveDate?: Date;

  @ApiPropertyOptional({
    name: "Reviewers",
    description:
      "The individuals, or roles, that reviewed and determined the technical assurance value",
    type: [ContactDto],
    maxItems: 99999
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ContactDto)
  Reviewers?: ContactDto[];

  @ApiProperty({
    name: "TechnicalAssuranceTypeID",
    description:
      'Describes a master-data record\'s overall suitability for general business consumption based on data quality. Clarifications: Since Certified is the highest classification of suitable quality, any further change or versioning of a Certified record should be carefully considered and justified. If a Technical Assurance value is not populated then one can assume the data has not been evaluated or its quality is unknown (=Unevaluated). Technical Assurance values are not intended to be used for the identification of a single "preferred" or "definitive" record by comparison with other records.',
    example: `${partitionId}:reference-data--TechnicalAssuranceType:Certified:`,
    pattern: patternString(/^[0-9a-zA-Z /(),.]+$/),
    maxLength: 2048
  })
  @IsString()
  @IsNotEmpty()
  TechnicalAssuranceTypeID!: string;

  @ApiPropertyOptional({
    name: "UnacceptableUsage",
    type: [AcceptableUsageDto],
    maxItems: 99999,
    description:
      'Describes the workflows and/or personas that the technical assurance value is not valid for (e.g., This data has a technical assurance property of "trusted", but it is not suitable for Seismic Interpretation).'
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AcceptableUsageDto)
  UnacceptableUsage?: AcceptableUsageDto[];
}

/**
 * Represents the input for manifest creation
 *
 * @export
 * @class ManifestInputDto
 */
export class ManifestInputDto {
  @ApiProperty({
    name: "uris",
    type: [String],
    maxItems: 99999,
    maxLength: 2048,
    description: `Uris of resources or dataspaces to generate a manifest for.`,
    example: [
      "eml:///dataspace('demo/drogon')/resqml20.obj_TriangulatedSetRepresentation(a3f31b20-c93a-4682-8f6c-71be087202a4)",
      "eml:///dataspace('demo/drogon')/resqml20.obj_ContinuousProperty(1615d8d2-2a2d-482c-885e-14225b89e90c)"
    ]
  })
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  uris!: string[];

  @ApiPropertyOptional({
    name: "typePatterns",
    type: [String],
    maxItems: 99999,
    maxLength: 2048,
    description: `Optional filter restricting NON-property types when indexing entire dataspaces (accepts * and ? wildcards). When omitted, a curated M26 default set is used: ["*Feature","*Interpretation*","*Representation","*StratigraphicColumn","*Activity*","*Collection","witsml21.*"] (top-level types only). Pass ["*"] to include EVERY type. CRS objects are always included regardless of this filter.`,
    example: ["resqml20.obj_*Representation"],
    pattern: `${patternString(/^[0-9a-zA-Z._*?]+$/)}`
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  typePatterns?: string[];

  @ApiPropertyOptional({
    name: "propertyFilter",
    type: String,
    enum: ["canonical", "none", "all"],
    description: `Controls property inclusion, independent of typePatterns. "canonical" (default): include only properties with standard names (PWLS, OSDU, simulator abbreviations like PORO, PERMX, SW). "none": exclude all properties (fastest). "all": include every property. Combine with typePatterns to build presets, e.g. all types + all properties (typePatterns:["*"] + propertyFilter:"all").`,
    example: "canonical"
  })
  @IsOptional()
  @IsString()
  @IsIn(["canonical", "none", "all"])
  propertyFilter?: PropertyFilter;

  @ApiPropertyOptional({
    name: "excludePatterns",
    type: [String],
    maxItems: 99999,
    maxLength: 2048,
    description: `Optional list of type patterns (accepts * and ? wildcards) that HARD-exclude matching types, applied before every inclusion rule except CRS (always kept). When OMITTED, the default is property-aware: with propertyFilter other than "all" (e.g. the "canonical" default) it defaults to ["*Activity","*ActivityTemplate","*PropertySet","*WellboreFrameRepresentation","witsml21.Log"] so the manifest stays self-consistent and free of redundant well-log copies. Activity records reference every property they consumed (dangling once any property is dropped); WellboreFrameRepresentation / witsml Log objects convert to OSDU WellLog work-products, but wells are authoritative in the Wellbore DDMS and their curves remain searchable here in RDDMS, so a second copy adds no discovery value while multiplying record count and build time. Excluding a well frame/log also auto-suppresses its orphaned curve properties so no dangling SupportingRepresentation reference is emitted. With propertyFilter:"all" it defaults to empty (nothing is dropped, so Activities and wells are kept). Pass an explicit list to override, or [] to opt out of the default exclusions entirely. Also useful to drop other noisy types, e.g. ["*GridConnectionSet"] when connection-set counts explode.`,
    example: ["*Activity", "*WellboreFrameRepresentation", "witsml21.Log"],
    pattern: `${patternString(/^[0-9a-zA-Z._*?]+$/)}`
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  excludePatterns?: string[];

  @ApiPropertyOptional({
    name: "technicalAssurances",
    type: [TechnicalAssuranceDto],
    maxItems: 1028,
    description: `Technical Assurance information.`
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TechnicalAssuranceDto)
  technicalAssurances?: TechnicalAssuranceDto[];

  @ApiPropertyOptional({
    name: "createMissingReferences",
    description: `If true, an entry corresponding to all references not currently present in OSDU storage will be added, else missing references will be added to an error list.`,
    type: Boolean,
    example: true
  })
  @IsOptional()
  @IsBoolean()
  createMissingReferences?: boolean = true;

  @ApiPropertyOptional({
    name: "followReferences",
    description: `When true, each explicitly-listed object in 'uris' is expanded to its full transitive dependency closure (interpretations, features, CRS, property kinds, supporting representations, …) and every referenced object is emitted as a first-class record - not merely resolved internally. The pulled-in references still honour typePatterns/propertyFilter/excludePatterns (CRS is always kept); the objects you listed are never filtered out. Has no effect when 'uris' points at whole dataspaces (those already enumerate everything). Combine with excludePatterns (e.g. ["wells"]) to include a selection plus its closure while dropping unwanted kinds.`,
    type: Boolean,
    example: true
  })
  @IsOptional()
  @IsBoolean()
  followReferences?: boolean = false;

  @ApiPropertyOptional({
    name: "schemaCompat",
    description: `Opt-in (default OFF, M26 behaviour). Controls the schema-compatibility pass that resolves each record's kind against the target OSDU schema service and remaps/normalizes it to a registered kind (maximizes ingestibility). Omit or set \`false\` (default) to SKIP it for a faster M26-style build - every record keeps its original kind, which the target OSDU may not have registered, so ingestion could reject them. Set \`true\` to RUN the pass; when forced on it is still auto-skipped for very large datasets (assembled record count over \`MANIFEST_SCHEMA_COMPAT_MAX_RECORDS\`, default 500) because the per-kind schema-service round-trips can push the build past the ~60s edge/load-balancer timeout that fronts the platform ingress.`,
    type: Boolean,
    example: false
  })
  @IsOptional()
  @IsBoolean()
  schemaCompat?: boolean;

  @ApiPropertyOptional({
    name: "tags",
    description: `OSDU tags information to apply.`,
    type: Object,
    example: {
      key1: "value1",
      key2: "value2"
    },
    additionalProperties: {
      type: "string",
      maxLength: 2048,
      pattern: patternString(/^[a-zA-Z0-9_]+$/)
    }
  })
  @IsOptional()
  @IsObject()
  tags?: Record<string, string>;

  @ApiPropertyOptional({
    name: "includeArrayData",
    description: `When true, read bulk data arrays during manifest generation to compute spatial bounding boxes and active cell counts. When false (default), skip array reads for faster performance at the cost of missing SpatialArea and ActiveCellCount fields.`,
    type: Boolean,
    example: false
  })
  @IsOptional()
  @IsBoolean()
  includeArrayData?: boolean = false;

  @ApiPropertyOptional({
    name: "async",
    description: `Controls synchronous vs asynchronous build. When \`true\`, the request returns \`202 Accepted\` with a \`jobId\` immediately and the build continues in-process, so it is not bound by the ~60s edge/load-balancer request timeout that fronts the platform ingress; poll \`GET /jobs/{id}\` for status and, once \`succeeded\`, read \`result.manifest\` and \`result.diagnostics\`. When OMITTED or \`false\` (default), the mode is chosen automatically: a cheap pre-count of filtered input resources selects async for large dataspaces (>= ${MANIFEST_ASYNC_AUTO_MIN_RESOURCES} resources, e.g. Volve) so they never hit the timeout, and returns the manifest synchronously in the response body for smaller ones (e.g. Dani). There is no "force synchronous" mode: forcing sync on a large dataspace would only guarantee a timeout, so \`false\` behaves the same as omitted. Use \`true\` when you always want a job handle regardless of size.`,
    type: Boolean,
    example: false
  })
  @IsOptional()
  @IsBoolean()
  async?: boolean;

  @ApiPropertyOptional({
    name: "ingest",
    description: `Build AND ingest in one call (the \`autoIngest\` option of \`PUT /dataspaces/{id}/epc\`, applied to this exact manifest - uris, filters, tags, technical assurances included). \`true\` or \`"workflow"\` submits the manifest to the OSDU ingestion workflow (\`Osdu_ingest\`: schema + referential-integrity + entitlement QC; the response carries the \`workflowRunId\` to poll on the Workflow Service). \`"records"\` writes the records straight to the Storage Service (schema-only QC, synchronous, per-record failures reported). Omit or \`false\` (default) to only return the manifest. Before pushing, kinds with no schema registered on the target instance are remapped by the same rule as \`schemaCompat\` (nearest registered version, then a registered generic sibling) and the rest are reported in \`catalogIngestion.unsupportedKinds\`. The outcome is returned as a top-level \`catalogIngestion\` object next to the manifest (in \`result.catalogIngestion\` for async jobs). Requires a connected OSDU (otherwise \`status: skipped\`).`,
    oneOf: [{ type: "boolean" }, { type: "string", enum: ["records", "workflow"] }],
    example: "workflow"
  })
  @IsOptional()
  @IsIn([true, false, "records", "workflow"])
  ingest?: IngestOption;

  @ApiPropertyOptional({
    name: "registerMissingSchemas",
    description: `Only with \`ingest\`. When true, a record kind that has no schema on the target instance is first registered from the bundled OSDU schema set (\`RDMS_SCHEMA_DIR\`) before the kind-fallback rule is applied; registered kinds are reported in \`catalogIngestion.registeredSchemas\`. Same semantics as the \`registerMissingSchemas\` option of \`PUT /dataspaces/{id}/epc\`.`,
    type: Boolean,
    example: false
  })
  @IsOptional()
  @IsBoolean()
  registerMissingSchemas?: boolean;
}

/**
 * Describe the Rest information of an eml object
 *
 * @export
 * @class ManifestDto
 */
export class ManifestDataDto {
  @ApiPropertyOptional({
    name: "Datasets",
    description: "Array of dataset records.",
    type: [Object]
  })
  Datasets?: object[];

  @ApiPropertyOptional({
    name: "WorkProduct",
    description: "Array of work-product records.",
    type: [Object]
  })
  WorkProduct?: object[];

  @ApiPropertyOptional({
    name: "WorkProductComponents",
    description: "Array of work-product-component records.",
    type: [Object]
  })
  WorkProductComponents?: object[];
}

export class ManifestDto {
  @ApiProperty({
    name: "kind",
    pattern: patternString(/osdu:wks:Manifest:1.0.0/),
    example: `osdu:wks:Manifest:1.0.0`,
    description:
      "The schema identification for the manifest record. It is constrained to be version 1.0.0 in the context of this endpoint.",
    maxLength: 23
  })
  kind!: string;

  @ApiPropertyOptional({
    name: "Data",
    description:
      "Container for Datasets, WorkProduct, and WorkProductComponents.",
    type: ManifestDataDto
  })
  Data?: ManifestDataDto;

  @ApiPropertyOptional({
    name: "MasterData",
    description:
      "Array of master-data records (Well, Wellbore, BoundaryFeature, etc.).",
    type: [Object]
  })
  MasterData?: object[];

  @ApiPropertyOptional({
    name: "ReferenceData",
    description:
      "Array of reference-data records (PropertyType, CRS, UOM, etc.).",
    type: [Object]
  })
  ReferenceData?: object[];

  @ApiPropertyOptional({
    name: "catalogIngestion",
    description:
      "Present only when the request set `ingest`. Outcome of pushing this manifest to the OSDU catalog: `status` (submitted | completed | partial | failed | skipped), `mode` (workflow | records), `workflowRunId` (workflow mode), `recordCount`, `remappedKinds`, `unsupportedKinds`, `registeredSchemas`, `failedCount`, `failures`, `error`.",
    type: Object,
    example: {
      status: "submitted",
      mode: "workflow",
      workflowRunId: "90471f9f-5e48-4781-8339-07f910135b54",
      remappedKinds: {
        "osdu:wks:work-product-component--WellboreInterpretation:1.2.0":
          "osdu:wks:work-product-component--GenericRepresentation:1.2.0"
      }
    }
  })
  catalogIngestion?: object;
}

@ApiBearerAuth("HTTPBearer")
@UseGuards(HasBearerGuard("jwt"))
@ApiHeader({
  name: "data-partition-id",
  description: "Data partition id",
  schema: {
    type: "string",
    example: partitionId,
    maxLength: 1048,
    pattern: patternString(partitionPattern)
  }
})
@UseGuards(HasDataPartitionGuard())
@ApiHeader(collaborationHeaderApi)
@ApiTags("Resources")
@ApiUnauthorizedResponse(errorMessageSchema("Unauthorized", 401))
@ApiForbiddenResponse(errorMessageSchema("Forbidden", 403))
@ApiNotFoundResponse(errorMessageSchema("Not found", 404))
@ApiNotAcceptableResponse(errorMessageSchema("Not acceptable response", 406))
@ApiTooManyRequestsResponse(errorMessageSchema("Too many request", 429))
@ApiGoneResponse(webSocketSessionTerminatedSchema())
@ApiInternalServerErrorResponse(errorMessageSchema(`Unknown Error`, 500))
@ApiDefaultResponse(errorMessageSchema(`Unknown Error`, 500))
@Controller("manifests")
export default class ObjectsManifestAPI {
  @Post("build")
  // Read-style POST: 200 on a synchronous build (Nest's POST default is 201);
  // the async lane answers 202 explicitly below.
  @HttpCode(200)
  @ApiBody({
    type: ManifestInputDto,
    examples: {
      allOptions: {
        summary: "Every option (filters, references, enrichment, async, ingest)",
        value: {
          uris: ["eml:///dataspace('demo/drogon')"],
          typePatterns: ["*"],
          propertyFilter: "all",
          excludePatterns: ["*Activity", "*ActivityTemplate"],
          followReferences: true,
          createMissingReferences: true,
          includeArrayData: false,
          schemaCompat: true,
          tags: { Project: "Drogon" },
          technicalAssurances: [
            {
              TechnicalAssuranceTypeID: `${partitionId}:reference-data--TechnicalAssuranceType:Certified:`,
              EffectiveDate: "2026-01-12",
              Comment: "Reviewed structural model",
              AcceptableUsage: [
                {
                  WorkflowUsage: `${partitionId}:reference-data--WorkflowUsageType:SeismicProcessing:`,
                  WorkflowPersona: `${partitionId}:reference-data--WorkflowPersonaType:SeismicProcessor:`
                }
              ]
            }
          ],
          async: false,
          ingest: "workflow",
          registerMissingSchemas: true
        }
      },
      build: {
        summary: "Build only (minimal)",
        value: {
          uris: ["eml:///dataspace('demo/drogon')"],
          propertyFilter: "canonical"
        }
      },
      buildAndIngestWorkflow: {
        summary: "Build & ingest via the OSDU Osdu_ingest workflow (ingest: true)",
        value: {
          uris: ["eml:///dataspace('demo/drogon')"],
          ingest: true,
          registerMissingSchemas: true
        }
      },
      buildAndIngestRecords: {
        summary: "Build & ingest straight to Storage (ingest: \"records\")",
        value: {
          uris: ["eml:///dataspace('demo/drogon')"],
          ingest: "records"
        }
      },
      asyncBuildAndIngest: {
        summary: "Async job that builds & ingests (result.catalogIngestion)",
        value: {
          uris: ["eml:///dataspace('demo/volve')"],
          async: true,
          ingest: "workflow"
        }
      }
    }
  })
  @ApiOperation({
    summary: "Build OSDU manifest from ETP resources (optionally ingest it)",
    description: `Generate an OSDU-compatible manifest from ETP dataspace resources. Converts RESQML, WITSML, PRODML, and EML objects to OSDU record format.

**Body fields** (all options are JSON body fields; see the *Schema* tab for types):

| Field | Default | Purpose |
|---|---|---|
| \`uris\` (required) | - | dataspace URI(s) or specific object URIs |
| \`typePatterns\` | curated set | type wildcards to include; \`["*"]\` = every type |
| \`propertyFilter\` | \`canonical\` | \`canonical\` \\| \`none\` \\| \`all\` |
| \`excludePatterns\` | property-aware | type wildcards or kind aliases (\`wells\`, \`logs\`, \`activities\`, …) to drop; \`[]\` opts out |
| \`followReferences\` | \`false\` | expand selected objects to their transitive closure |
| \`createMissingReferences\` | \`false\` | placeholder records for unresolved DORs |
| \`includeArrayData\` | \`false\` | read bulk arrays to fill SpatialArea / ActiveCellCount |
| \`schemaCompat\` | \`false\` | remap kinds to schemas registered on the target |
| \`tags\`, \`technicalAssurances\` | - | stamped on every record |
| \`async\` | auto | \`true\` → 202 job (\`GET /jobs/{id}\`) |
| \`ingest\` | off | \`true\`/\`"workflow"\` → Osdu_ingest workflow; \`"records"\` → Storage PUT |
| \`registerMissingSchemas\` | \`false\` | with \`ingest\`: register missing kinds first |

**Supported source domains**: RESQML 2.0.1 & 2.2, PRODML 2.3, WITSML 2.1, EML 2.3. Use \`GET /info?include=converters\` to list all registered mappings.

**Type filtering**: By DEFAULT a curated discovery set is emitted (M26 behaviour): top-level types (features, interpretations, representations, stratigraphic columns, collections, WITSML 2.1) with only canonical (standard-named) properties and CRS always included. Two independent controls override this:
- \`typePatterns\`: restrict/expand NON-property types. Pass \`["*"]\` to include EVERY type.
- \`propertyFilter\`: \`canonical\` (default, only standard-named properties like PORO/PERMX/SW) | \`none\` (exclude properties) | \`all\` (every property).
- \`excludePatterns\`: hard type exclusions. When omitted the default is property-aware - whenever \`propertyFilter\` is not \`all\` (e.g. the \`canonical\` default) \`*Activity\`/\`*ActivityTemplate\`/\`*PropertySet\`/\`*WellboreFrameRepresentation\`/\`witsml21.Log\` are excluded by default. Activity records reference every property they consumed (dangling once any property is dropped); well frames/logs convert to OSDU WellLog work-products, but wells are authoritative in the Wellbore DDMS and their curves stay searchable here in RDDMS, so a redundant OSDU copy is skipped (its orphaned curve properties are auto-suppressed to avoid dangling references). With \`propertyFilter:"all"\` nothing is dropped and Activities/wells are kept. Pass \`[]\` to opt out.

To reproduce the M27 "everything" build, pass \`typePatterns: ["*"]\` and \`propertyFilter: "all"\` (this also retains Activities and wells). CRS objects are always included regardless of the filter.

**Key behaviors**:
- Best-effort mode - partial results returned on converter errors (check \`errors[]\` in response)
- No implicit collaboration: records are addressed to the shared catalog unless the \`x-collaboration\` header names a collaboration project (see \`POST /dataspaces/{dataspaceId}/collaboration\`)
- Uses \`OSDU_MILESTONE\` env var (default M27) for OSDU schema versions
- GridConnectionSet records report \`HasTransmissibilityMultipliers\` when attached transmissibility properties are found
- WellLog records populate TopMeasuredDepth/BottomMeasuredDepth from frame index arrays
- GenericProperty records populate \`RealizationIndices\` from the RESQML realisation-index join key: the scalar \`RealizationIndex\` (2.0.1 / 2.2) unioned with any inline \`RealizationIndices\` integer array (constant / range / lattice, resqml20 or eml23). HDF5-backed or multi-dimensional index arrays are left unresolved (and logged) rather than emitted as malformed values

**createMissingReferences**: When true, creates placeholder records for unresolved data object references (DORs). When false, missing references appear in the error list.

**Build & ingest** (\`ingest\`): push the built manifest to the OSDU catalog in the same call - the \`autoIngest\` option of \`PUT /dataspaces/{id}/epc\` applied to this exact manifest. \`true\` / \`"workflow"\` submits it to the \`Osdu_ingest\` workflow (full OSDU QC; poll \`catalogIngestion.workflowRunId\` on the Workflow Service); \`"records"\` PUTs the records to Storage directly (schema-only QC). \`registerMissingSchemas: true\` registers kinds that have no schema on the target before pushing. The outcome is returned as a top-level \`catalogIngestion\` object (\`status\`, \`mode\`, \`recordCount\` | \`workflowRunId\`, \`remappedKinds\`, \`unsupportedKinds\`, \`registeredSchemas\`, \`failures\`), or in \`result.catalogIngestion\` for async jobs.`,
    servers: swaggerServers
  })
  @ApiOkResponse({
    description: "Success",
    type: ManifestDto
  })
  @ApiResponse({
    status: 202,
    description:
      "Accepted (async:true). Body is the job view (`id`, `type: manifest-build`, `status: queued|running`, …) plus `jobId`/`statusUrl`. Poll GET /jobs/{id}."
  })
  public async GetManifest(
    @Body() body: ManifestInputDto,
    @Req() request: express.Request,
    @Res() res: express.Response
  ): Promise<void> {
    logger.info("Received request to create OSDU manifest.");
    res.set("Content-Type", "application/json");

    if (!body.uris) {
      throw new BadRequestException({
        description: "Request body must include a non-empty 'uris' array"
      });
    }

    // Decide sync vs async. `async:true` forces asynchronous (always returns a
    // job handle). Otherwise (omitted OR false) the mode is auto-selected: a
    // cheap pre-count of the filtered input switches large dataspaces
    // (>= MANIFEST_ASYNC_AUTO_MIN_RESOURCES) to async so the build is not cut
    // by the ~60s edge/LB request timeout, while smaller ones run synchronously
    // and return the manifest inline. Forcing sync is intentionally NOT offered:
    // it would only guarantee a timeout on large dataspaces. A pre-count failure
    // falls back to synchronous (safe for the small inputs that reach here).
    let useAsync = body.async === true;
    if (body.async !== true) {
      try {
        const estimated = await this.estimateInputSize(body, request);
        useAsync = estimated >= MANIFEST_ASYNC_AUTO_MIN_RESOURCES;
        logger.info(
          `[manifest] auto-mode: ${estimated} filtered resources -> ${useAsync ? "async" : "sync"
          } (threshold ${MANIFEST_ASYNC_AUTO_MIN_RESOURCES})`
        );
      } catch (err) {
        logger.warn(
          `[manifest] auto-mode pre-count failed, defaulting to sync: ${(err as { message?: string })?.message ?? String(err)
          }`
        );
      }
    }

    // Async mode: queue a job, return 202 with its id immediately, and
    // continue the build in-process so it is not bound by the ~60s edge/LB
    // request timeout. Poll GET /jobs/{id}.
    if (useAsync) {
      const bearer = extractToken(request);
      const jwt = bearer ? (decode(bearer) as JwtPayload) : {};
      const partition = extractDataPartitionId(request);
      const partitionStr = typeof partition === "string" ? partition : "osdu";
      const requestedBy =
        jwt === null || typeof jwt === "string" ? undefined : jwt.unique_name;

      const job = computeJobQueue.submit({
        type: MANIFEST_BUILD_JOB_TYPE,
        total: 1,
        run: async (_signal, onProgress) => {
          const t0 = Date.now();
          const { manifest, diagnostics, catalogIngestion } =
            await this.buildManifestFromBody(body, request);
          onProgress(1);
          logger.info(`[manifest-async] job ${job.id} completed.`);
          const result: ManifestBuildJobResult = {
            manifest,
            diagnostics,
            catalogIngestion,
            partition: partitionStr,
            requestedBy,
            uris: body.uris,
            durationMs: Date.now() - t0
          };
          return result;
        }
      });

      res.status(202).json({
        ...job,
        jobId: job.id,
        statusUrl: `jobs/${job.id}`
      });
      return;
    }

    try {
      const { manifest, diagnostics, catalogIngestion } =
        await this.buildManifestFromBody(body, request);
      // Echo build diagnostics (non-enumerable, so absent from the body) in a
      // response header. This makes an empty/degraded manifest self-explaining
      // even when server logs are unreachable (e.g. cimpl pods) - the header
      // reports input/created/skip/convert-failed counts and the dominant
      // failing types without altering the schema-compliant manifest body.
      if (diagnostics !== undefined) {
        try {
          res.set("X-Manifest-Build-Diagnostics", JSON.stringify(diagnostics));
        } catch {
          // Never let header serialization break the response.
        }
      }
      res.send(
        JSON.stringify(
          catalogIngestion
            ? { ...(manifest as object), catalogIngestion }
            : manifest,
          bigIntToString,
          2
        )
      );
    } catch (err) {
      logger.error({
        message: "Error occurred during manifest creation.",
        error: sanitizeErrorForLog(err)
      });
      throw httpErrorFromEtpError(err);
    }
  }

  /**
   * Shared build path used by both the synchronous `POST /manifests/build`
   * and its asynchronous mode (`POST /manifests/build` with `async: true`).
   * Owns the ETP session lifecycle (always closed via `finally`) and returns
   * the built manifest together with its non-enumerable build diagnostics.
   * When `body.ingest` is set the manifest is pushed to the catalog through
   * the shared ingestion engine and the outcome is returned alongside.
   */
  private async buildManifestFromBody(
    body: ManifestInputDto,
    request: express.Request
  ): Promise<{
    manifest: unknown;
    diagnostics: unknown;
    catalogIngestion?: CatalogIngestionResult;
  }> {
    logger.info("Initializing manifest creation process.");
    let maxManifestSize = 1000;

    // Reduce the manifest size for browsers
    const userAgent = request.headers["user-agent"];
    if (
      userAgent?.includes("Mozilla") ||
      userAgent?.includes("Chrome") ||
      userAgent?.includes("Safari")
    ) {
      maxManifestSize = 1;
      logger.info("Detected browser user-agent, reducing manifest size.");
    }
    const bearer = extractToken(request);
    const jwt = bearer ? (decode(bearer) as JwtPayload) : {};
    const partition = extractDataPartitionId(request);

    logger.info(`Extracted partition ID: ${partition}`);
    const context = new OSDUContext(
      typeof partition === "string" ? partition : "osdu",
      jwt === null || typeof jwt === "string" ? undefined : jwt.unique_name,
      body.tags,
      body.createMissingReferences,
      body.includeArrayData
    );

    context.bearer = bearer;
    context.collaboration = extractCollaboration(request);
    if (body.schemaCompat !== undefined) {
      context.schemaCompat = body.schemaCompat;
    }

    // Remove the "array" part of the technical assurances to convert to internal representation
    if (body.technicalAssurances !== undefined) {
      context.technicalAssurances = body.technicalAssurances.map(ta => {
        const nta = { ...ta };
        if (ta.AcceptableUsage !== undefined) {
          nta.AcceptableUsage = ta.AcceptableUsage.map(au => ({ ...au }));
        }
        if (ta.Reviewers !== undefined) {
          nta.Reviewers = ta.Reviewers.map(r => ({ ...r }));
        }
        if (ta.UnacceptableUsage !== undefined) {
          nta.UnacceptableUsage = ta.UnacceptableUsage.map(au => ({ ...au }));
        }
        return nta;
      });
    }

    logger.debug("Creating session.");
    const c = await createSession(bearer, partition);
    try {
      const b = await createManifest(
        c,
        body.uris ?? [],
        context,
        body.typePatterns ?? DEFAULT_DATASPACE_TYPE_PATTERNS,
        maxManifestSize,
        body.propertyFilter ?? "canonical",
        resolveExcludePatterns(body),
        body.followReferences ?? false
      );
      logger.info("Manifest creation successful.");
      const ingestMode = parseIngestMode(body.ingest);
      const catalogIngestion = ingestMode
        ? await ingestManifest(
          b as IngestableManifest,
          ingestMode,
          context,
          body.registerMissingSchemas === true
        )
        : undefined;
      return {
        manifest: b,
        diagnostics: (b as { __buildDiagnostics?: unknown }).__buildDiagnostics,
        catalogIngestion
      };
    } finally {
      await c.closeSession();
    }
  }

  /**
   * Cheap pre-flight resource count used to auto-select sync vs async when the
   * caller omits `async`. Opens its own short-lived ETP session, applies the
   * same type/property/exclude filter the build will use, and returns the
   * number of input resources. Whole-dataspace URIs cost one discovery
   * round-trip each; explicit object URIs incur no network call.
   */
  private async estimateInputSize(
    body: ManifestInputDto,
    request: express.Request
  ): Promise<number> {
    const bearer = extractToken(request);
    const partition = extractDataPartitionId(request);
    const c = await createSession(bearer, partition);
    try {
      return await estimateManifestInputCount(
        c,
        body.uris ?? [],
        body.typePatterns ?? DEFAULT_DATASPACE_TYPE_PATTERNS,
        body.propertyFilter ?? "canonical",
        resolveExcludePatterns(body)
      );
    } finally {
      await c.closeSession();
    }
  }
}
