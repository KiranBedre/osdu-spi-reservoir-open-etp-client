/* eslint-disable no-useless-escape */
// ============================================================================
// Copyright 2019-2022 Emerson Paradigm Holding LLC. All rights reserved.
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
  ConflictException,
  BadRequestException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  PayloadTooLargeException,
  Post,
  Query,
  Req,
  RequestTimeoutException,
  Res,
  UseGuards
} from "@nestjs/common";

import { Type } from "class-transformer";

import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiDefaultResponse,
  ApiForbiddenResponse,
  ApiGoneResponse,
  ApiHeader,
  ApiInternalServerErrorResponse,
  ApiNotAcceptableResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiProperty,
  ApiPropertyOptional,
  ApiQuery,
  ApiQueryOptions,
  ApiResponseOptions,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse
} from "@nestjs/swagger";

import {
  Energistics,
  EtpUri,
  Integer32,
  Resource
} from "../../client/ResqmlClient";

import type { SupportedType } from "../../client/ResqmlClient";

import {
  FindInDataSpaceParams,
  FindInObjectParams,
  FindInTypeParams,
  HasBearerGuard,
  HasDataPartitionGuard,
  OptionalParseBoolPipe,
  OptionalParseDatePipe,
  OptionalParseIntPipe,
  alphaSpaceSchema,
  createSession,
  dataObjectTypePattern,
  dataObjectTypeRegexp,
  dataObjectTypesPattern,
  dataspaceIdsQueryParam,
  errorMessageSchema,
  extractDataPartitionId,
  extractToken,
  extractUserInfo,
  findResources,
  getSchemasForType,
  graphResources,
  httpErrorFromEtpError,
  parseDataspaceIdsToUris,
  partitionPattern,
  patternString,
  sliceArray,
  swaggerServers,
  toDate,
  toJSonCustomData,
  transactionIdQueryParam,
  webSocketSessionTerminatedSchema,
  appendLinkHeader,
  applyDeprecatedRouteHeaders,
  splitRequestUrl
} from "../ControllerUtils";

import express from "express";
import {
  IsDate,
  IsDateString,
  IsInt,
  Matches,
  MaxLength
} from "class-validator";

import { ResourceGraph } from "../../common/ResponseHandlers";
import { ErrorCode, EtpError } from "../../common/EtpTypes";
import logging from "../../common/Logging";
import {
  RDF_MIME_JSONLD,
  RDF_MIME_NTRIPLES,
  RDF_MIME_TURTLE,
  RdfFormat,
  resolveRdfFormat,
  serializeGraph
} from "./RdfSerialization";
import {
  EXPORT_MIME_CSV,
  EXPORT_MIME_GRAPHML,
  GraphExportFormat,
  resolveGraphExportFormat,
  serializeGraphExport
} from "./GraphExport";
import { createHash } from "crypto";
import { listCrs } from "../CrsResolver";
import type { CrsSummary } from "../../builders";

const logger = logging.getLogger("EtpClient");

/**
 * Map a lock / unlock failure to HTTP. The store reports lock-state
 * conflicts ("Dataspace is already locked", "already unlocked", or a refusal
 * because a dependent `intoExisting` clone still references the source)
 * as per-URI errors; those are 409 Conflict, not 404. Everything else keeps
 * the generic ETP mapping (404 for a missing dataspace, 401/403, ...).
 */
const lockStateError = (err: unknown, dataspaceId: string) => {
  const message =
    err && typeof err === "object" && "message" in err
      ? String((err as { message: unknown }).message ?? "")
      : String(err);
  if (/already (un)?locked|still locked|locked by|referenced by|depend/i.test(message)) {
    return new ConflictException({
      description: `Dataspace ${dataspaceId}: ${message.replace(/^\d+ failures on \d+ request: /, "")}`
    });
  }
  return httpErrorFromEtpError(err);
};

/**
 * Rejection raised by {@link raceWithTimeout} when a wrapped promise does not
 * settle within its deadline. Callers distinguish it via `instanceof` so a
 * slow ETP round-trip can be surfaced as an HTTP 408 instead of hanging until
 * the edge/LB timeout fires.
 */
class OperationTimeoutError extends Error { }

/**
 * Race a promise against a wall-clock deadline. On timeout the returned
 * promise rejects with an {@link OperationTimeoutError}; the underlying
 * promise keeps running (the caller is expected to tear down its ETP session
 * to abort the in-flight work). The timer is always cleared so it cannot keep
 * the event loop alive.
 */
function raceWithTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new OperationTimeoutError()),
      Math.max(0, ms)
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** RDF alternate representations advertised via the `Link` header. */
const RDF_ALTERNATES: ReadonlyArray<readonly [RdfFormat, string]> = [
  ["turtle", RDF_MIME_TURTLE],
  ["jsonld", RDF_MIME_JSONLD],
  ["ntriples", RDF_MIME_NTRIPLES]
];

/**
 * Build `Link` header values advertising the RDF alternate representations of
 * the current resource (via `?format=`). Only emitted on the default JSON
 * response so RDF clients can discover the linked-data variants.
 */
const rdfAlternateLinks = (req?: express.Request): string[] => {
  if (!req) return [];
  const [path, qs] = splitRequestUrl(req);
  return RDF_ALTERNATES.map(([fmt, mime]) => {
    const p = new URLSearchParams(qs);
    p.set("format", fmt);
    return `<${path}?${p.toString()}>; rel="alternate"; type="${mime}"`;
  });
};

/** Build `Link` header values for pagination (rel=next / rel=prev). */
const paginationLinks = (
  req: express.Request | undefined,
  total: number,
  skip = 0,
  top?: number
): string[] => {
  if (!req || top === undefined) return [];
  const [path, qs] = splitRequestUrl(req);
  const make = (newSkip: number, rel: string): string => {
    const p = new URLSearchParams(qs);
    p.set("$skip", String(newSkip));
    p.set("$top", String(top));
    return `<${path}?${p.toString()}>; rel="${rel}"`;
  };
  const links: string[] = [];
  if (skip + top < total) links.push(make(skip + top, "next"));
  if (skip > 0) links.push(make(Math.max(0, skip - top), "prev"));
  return links;
};

/**
 * Date the top-level `/graph/…` routes were deprecated in favour of the
 * `?edges=true` flag on the `/resources/…` routes (a8e7afa3).
 */
const GRAPH_ROUTES_DEPRECATED_AT = new Date("2026-09-03T00:00:00Z");

/**
 * Deprecation headers for the `/graph/…` routes. The successor is the same
 * request on the canonical `/resources/…` path with `edges=true`, which is
 * exactly what each deprecated route's description recommends.
 */
export const applyDeprecatedGraphRouteHeaders = (
  request?: express.Request,
  response?: express.Response
): void => {
  if (!request || !response) return;
  const [path, qs] = splitRequestUrl(request);
  const p = new URLSearchParams(qs);
  p.set("edges", "true");
  const successor = `${path.replace("/graph/", "/resources/")}?${p.toString()}`;
  applyDeprecatedRouteHeaders(response, GRAPH_ROUTES_DEPRECATED_AT, successor);
};

/** Compute a weak ETag for a response payload. */
const weakEtag = (payload: string): string =>
  `W/"${createHash("sha1").update(payload).digest("hex")}"`;

/**
 * Set caching (`ETag`) and discovery/pagination (`Link`) headers on a graph or
 * resource-list response, and honour conditional GET. Returns `true` when the
 * caller should short-circuit with `304 Not Modified`.
 */
const applyGraphResponseHeaders = (
  request: express.Request | undefined,
  response: express.Response | undefined,
  body: unknown,
  isRdf: boolean,
  page: { total: number; skip?: number; top?: number }
): boolean => {
  if (!response) return false;

  const payload = typeof body === "string" ? body : JSON.stringify(body ?? null);
  const etag = weakEtag(payload);
  response.setHeader("ETag", etag);

  appendLinkHeader(response, [
    ...(isRdf ? [] : rdfAlternateLinks(request)),
    ...paginationLinks(request, page.total, page.skip, page.top)
  ]);

  const ifNoneMatch = request?.headers["if-none-match"];
  if (ifNoneMatch && ifNoneMatch === etag) {
    response.status(304);
    return true;
  }
  return false;
};

/**
 * Resolve the requested serialization for a graph response. Export formats
 * (CSV, GraphML) take precedence over RDF formats; both are selected via the
 * `Accept` header or an explicit `?format=`. Returns `undefined` for the
 * default JSON response.
 */
export const resolveGraphOutput = (
  accept?: string,
  format?: string
): { rdf?: RdfFormat; export?: GraphExportFormat } | undefined => {
  const exportFormat = resolveGraphExportFormat(accept, format);
  if (exportFormat) return { export: exportFormat };
  const rdf = resolveRdfFormat(accept, format);
  if (rdf) return { rdf };
  return undefined;
};

/** Serialize a graph DTO to the resolved non-JSON output. */
const serializeGraphOutput = (
  graphDto: RdfGraphLike,
  output: { rdf?: RdfFormat; export?: GraphExportFormat }
): { body: string | Record<string, unknown>; contentType: string } => {
  if (output.export) return serializeGraphExport(graphDto, output.export);
  return serializeGraph(graphDto, output.rdf as RdfFormat);
};

/** Minimal graph shape accepted by the serializers (matches ResourceGraphDto). */
type RdfGraphLike = Parameters<typeof serializeGraph>[0];

/**
 * Graph / RDF projection of a single data object and its relationships
 * (`GET …/resources/{type}/{guid}?$format=turtle|jsonld|ntriples|csv|graphml`).
 * Writes the serialized graph to `response` (honours ETag / 304).
 */
export const sendObjectGraphProjection = async (
  params: FindInObjectParams,
  opts: { version?: string; depth?: number; format?: string; transactionId?: string },
  request: express.Request,
  response: express.Response
): Promise<void> => {
  const { version, depth, format, transactionId } = opts;
  logger.info(
    `Received request for RDF projection of dataspace: ${params.dataspaceId}, type: ${params.dataObjectType}, guid: ${params.guid}`
  );
  const output = resolveGraphOutput(request?.headers.accept, format) ?? {
    rdf: "turtle" as RdfFormat
  };
  const m = dataObjectTypeRegexp.exec(params.dataObjectType);
  const uri = EtpUri.createObjectUri(
    params.dataspaceId,
    m?.groups?.domainFamily ?? "",
    m?.groups?.domainVersion ?? "",
    m?.groups?.dataType ?? "",
    params.guid,
    version
  ).uri;
  let c = undefined;
  try {
    logger.info("Creating session...");
    c = await createSession(
      extractToken(request),
      extractDataPartitionId(request),
      undefined,
      transactionId,
      extractUserInfo(request)
    );
    logger.info("Session created successfully.");
    logger.info("Fetching object graph...");
    const graph = await graphResources(
      c,
      {
        uri,
        depth: depth ?? 1,
        dataObjectTypes: [],
        navigableEdges: "Both" as const
      },
      { top: undefined, skip: undefined, filter: undefined },
      "self",
      false
    );
    logger.info("Object graph fetched successfully.");
    if (!transactionId) {
      logger.info("Closing session...");
      await c.closeSession();
      logger.info("Session closed successfully.");
    }
    c = undefined;
    const graphDto = sendGraph(undefined, undefined, graph);
    const total = [...graph.values()].length;
    const { body, contentType } = serializeGraphOutput(graphDto, output);
    response.type(contentType);
    if (applyGraphResponseHeaders(request, response, body, true, { total })) {
      response.end();
      return;
    }
    response.send(body);
  } catch (err) {
    logger.error(
      `Error occurred while building RDF projection for dataspace ${params.dataspaceId}: ${err}`
    );
    if (!transactionId) {
      await c?.closeSession();
    }
    throw httpErrorFromEtpError(err);
  }
};

export const uriPattern =
  /^(?<protocol>(?:[^:]+)s?)?:\/\/(?:(?<user>[^:\n\r]+):(?<pass>[^@\n\r]+)@)?(?<host>(?:www\.)?(?:[^:\/\n\r]+))(?::(?<port>\d+))?\/?(?<request>[^?#\n\r]+)?\??(?<query>[^#\n\r]*)?\#?(?<anchor>[^\n\r]*)?$/;

export const emlUriPattern =
  /^(?:eml:\/\/\/|^eml:\/\/\/dataspace\('[^'"]*?(?:''[^'"]*?)*'\)\/?)(witsml|resqml|prodml|eml)[1-9]\d\.\w+(?:\((?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|uuid=[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12},version='[^']*?(?:''[^']*?)*')\))?$/;

export const dataspaceUriPattern =
  /^(?:eml:\/\/\/|^eml:\/\/\/dataspace\('[^'"]*?(?:''[^'"]*?)*'\))$/;

export const dataspacePathPattern = /^[^\r\n'"]+$/;

export const validNamePattern = /^[^\r\n]+$/;

export const datePattern =
  /^((?:(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2}(?:.\d+)?))(Z|[+-]\d{2}:\d{2})?)$/;

export const filterPattern = /^(?:(_data)|[0-9a-zA-Z /(),.]+|'.*')+$/;

export const pathPattern = /^[\w:\/]*$/;

/**
 * Data Transfer Object for Dataspace
 *
 * @export
 * @class DataspaceDto
 */
export class DataspaceDto {
  @ApiProperty({
    name: "uri",
    maxLength: 2048,
    pattern: patternString(dataspaceUriPattern),
    example: "eml:///dataspace('demo/drogon')"
  })
  @Matches(dataspaceUriPattern)
  uri!: string;
  @ApiProperty({
    name: "path",
    maxLength: 2048,
    pattern: patternString(dataspacePathPattern),
    example: "demo/drogon"
  })
  path!: string;
  @ApiProperty({
    name: "storeCreated",
    maxLength: 2048,
    pattern: patternString(datePattern),
    example: "2021-07-14T10:22:07.228Z"
  })
  @IsDateString()
  storeCreated!: Date;

  @ApiProperty({
    name: "storeLastWrite",
    maxLength: 2048,
    pattern: patternString(datePattern),
    example: "2021-09-06T16:06:31.000Z"
  })
  @IsDateString()
  storeLastWrite!: Date;

  @ApiProperty({
    name: "customData",
    type: "object",
    additionalProperties: alphaSpaceSchema,
    description: "Extra meta data associated to dataspace"
  })
  customData!: Record<string, any>;

  @ApiPropertyOptional({
    name: "crs",
    description:
      "Only with `?include=crs`: every LocalDepth3dCrs / LocalTime3dCrs in the dataspace with its identity (EPSG codes, offsets, uoms, Z convention) and OSDU CRS ids.",
    type: "array",
    items: {
      type: "object",
      properties: {
        uuid: { type: "string" },
        title: { type: "string" },
        type: { type: "string", example: "obj_LocalDepth3dCrs" },
        domain: { type: "string", enum: ["depth", "time"] },
        version: { type: "string", example: "2.0.1" },
        identity: { type: "object" },
        osduCrsId: { type: "string", example: "Projected:EPSG::23031" },
        osduVerticalCrsId: { type: "string", example: "Vertical:EPSG::5714" }
      }
    }
  })
  crs?: CrsSummary[];
}

/**
 * Data Transfer Object for Resource
 *
 * @class ResourceDto
 */
class ResourceDto {
  @ApiProperty({
    name: "uri",
    description: "Unique Resource Identifier of the resource",
    example: `eml:///dataspace('demo/drogon')/resqml20.obj_TriangulatedSetRepresentation(a3f31b20-c93a-4682-8f6c-71be087202a4)`,
    maxLength: 2048,
    pattern: patternString(emlUriPattern)
  })
  @Matches(emlUriPattern)
  @MaxLength(2048)
  uri!: string;

  @ApiProperty({
    name: "alternateUris",
    description: "Alternate uris of the resource",
    maxItems: 100000,
    maxLength: 2048,
    pattern: patternString(uriPattern)
  })
  @Matches(uriPattern)
  alternateUris?: string[];

  @ApiProperty({
    name: "name",
    description: "Resource title",
    example: "Depth_TopVolantis",
    maxLength: 2048,
    pattern: patternString(validNamePattern)
  })
  @Matches(validNamePattern)
  name!: string;

  @ApiPropertyOptional({
    name: "sourceCount",
    description: "Number of objects referencing the resource",
    format: "int32",
    minimum: 0,
    maximum: 1000000
  })
  @IsInt()
  sourceCount?: Integer32;

  @ApiPropertyOptional({
    name: "targetCount",
    description: "Number of objects referenced by the resource",
    format: "int32",
    minimum: 0,
    maximum: 1000000
  })
  @IsInt()
  targetCount?: Integer32;

  @ApiPropertyOptional({
    name: "activeStatus",
    description: "Indicates if resource is active",
    example: "Active",
    enum: ["Active", "Inactive"]
  })
  activeStatus?: "Active" | "Inactive";

  @ApiProperty({
    name: "lastChanged",
    description: "Date of last modification",
    example: "2021-09-06T16:06:31.000Z",
    maxLength: 2048
  })
  @Type(() => Date)
  @IsDate()
  lastChanged!: Date;

  @ApiProperty({
    name: "storeCreated",
    description: "Date of first entry in data store",
    example: "2021-09-14T20:25:17.128Z",
    maxLength: 2048
  })
  @Type(() => Date)
  @IsDate()
  storeCreated!: Date;

  @ApiProperty({
    name: "storeLastWrite",
    description: "Date of last entry in data store",
    example: "2021-09-14T20:26:16.128Z",
    maxLength: 2048
  })
  @Type(() => Date)
  @IsDate()
  storeLastWrite!: Date;

  @ApiProperty({
    name: "customData",
    description: "Extra meta data associated to resource",
    additionalProperties: alphaSpaceSchema
  })
  customData!: Record<string, string | Date>;
}

// DTO for ResourceGraph edges
class EdgeDto {
  @ApiProperty({
    name: "source",
    description: "Source resource uri",
    example:
      "eml:///dataspace('demo/drogon')/resqml20.obj_TriangulatedSetRepresentation(a3f31b20-c93a-4682-8f6c-71be087202a4)",
    maxLength: 2048,
    pattern: patternString(emlUriPattern)
  })
  @Matches(emlUriPattern)
  @MaxLength(2048)
  source!: string;

  @ApiProperty({
    name: "target",
    description: "Target resource uri",
    example:
      "eml:///dataspace('demo/drogon')/resqml20.obj_TriangulatedSetRepresentation(a3f31b20-c93a-4682-8f6c-71be087202a4)",
    maxLength: 2048,
    pattern: patternString(pathPattern)
  })
  @Matches(emlUriPattern)
  @MaxLength(2048)
  target!: string;

  @ApiProperty({
    name: "path",
    description: "Path inside the source referencing the target",
    example:
      "rsq22:Geometry/rsq22:Points/rsq22:SupportingGeometry/rsq22:SupportingRepresentation",
    maxLength: 2048,
    pattern: patternString(emlUriPattern)
  })
  @Matches(emlUriPattern)
  @MaxLength(2048)
  path?: string;
}

// DTO for ResourceGraph
class ResourceGraphDto {
  @ApiProperty({
    name: "resources",
    description: "List of resources",
    type: [ResourceDto],
    maxItems: 256,
    additionalProperties: false
  })
  resources!: ResourceDto[];

  @ApiProperty({
    name: "links",
    description: "List of links",
    type: [EdgeDto],
    maxItems: 256,
    additionalProperties: false
  })
  links!: EdgeDto[];
}

// Schema for response returning resources successfully
const resourceResponse: ApiResponseOptions = {
  description: "Success",
  schema: {
    type: "array",
    maxItems: 256,
    additionalProperties: false,
    items: getSchemasForType(ResourceDto)
  }
};

/**
 * Convert from Avro type to JSON presentation type
 *
 * @param {Energistics.Etp.v12.Datatypes.Object.Dataspace} d
 * @returns {DataspaceDto}
 */
export const toJSonDataspace = (
  d: Energistics.Etp.v12.Datatypes.Object.Dataspace
): DataspaceDto => {
  return {
    ...d,
    storeCreated: toDate(d.storeCreated),
    storeLastWrite: toDate(d.storeLastWrite),
    customData: toJSonCustomData(d.customData) ?? {}
  };
};

/**
 * Convert from Avro type to JSON presentation type
 *
 * @param {Energistics.Etp.v12.Datatypes.Object.Resource} d
 * @returns {ResourceDto}
 */
const toJSonResource = (
  d: Energistics.Etp.v12.Datatypes.Object.Resource
): ResourceDto => {
  return {
    ...d,
    sourceCount: d.sourceCount === null ? undefined : d.sourceCount,
    targetCount: d.targetCount === null ? undefined : d.targetCount,
    activeStatus:
      d.activeStatus ===
        Energistics.Etp.v12.Datatypes.Object.ActiveStatusKind.Inactive
        ? "Inactive"
        : "Active",
    lastChanged: toDate(d.lastChanged),
    storeCreated: toDate(d.storeCreated),
    storeLastWrite: toDate(d.storeLastWrite),
    customData: toJSonCustomData(d.customData) ?? {}
  };
};

/**
 * Send the resource content.
 * Also do client side pagination since server does not support it yet.
 *
 * @param {number | undefined} start Index of the first element to send
 * @param {number | undefined} count Number element to send
 * @param {Resource[]} resources
 */
const sendResources = (
  start: number | undefined,
  count: number | undefined,
  resources: Resource[]
): ResourceDto[] =>
  sliceArray<Resource>(start, count, resources).map(r => toJSonResource(r));

/**
 * Extract a window of resources from the graph and send them as a DTO
 * also send links between resources when the links source is in the resource window
 * @param {number | undefined} start first element to send
 * @param {number | undefined} count number of elements to send
 * @param {ResourceGraph} graph full graph
 * @returns {ResourceGraphDto} part of graph to send as a DTO
 */
const sendGraph = (
  start: number | undefined,
  count: number | undefined,
  graph: ResourceGraph
): ResourceGraphDto => {
  // convert resource.values into an array
  const resources = sliceArray<Resource>(start, count, [...graph.values()]);
  const uris = resources.map(r => r.uri);

  const edges = graph.edges.filter(e => uris.includes(e.sourceUri));
  return {
    resources: resources.map(r => toJSonResource(r)),
    links: edges.map(e => ({
      source: e.sourceUri,
      target: e.targetUri,
      path: e.path
    }))
  };
};

/**
 * Data Object Transfer for Type Count
 *
 * @export
 * @class TypeCount
 */
export class TypeCountDto {
  @ApiProperty({
    name: "name",
    example: "resqml20.obj_TriangulatedSetRepresentation",
    maxLength: 2048,
    pattern: patternString(dataObjectTypePattern)
  })
  name!: string;

  @ApiProperty({
    name: "count",
    type: "number",
    format: "int32",
    minimum: 1,
    maximum: 1000000,
    example: 2
  })
  @IsInt()
  count!: number;
}

export const skipQueryParam: ApiQueryOptions = {
  name: "$skip",
  required: false,
  description: "ODATA Pagination: Index of first item returned. [0..100000]",
  example: 0,
  schema: {
    type: "number",
    format: "int32",
    minimum: 0,
    maximum: 100000
  }
};

export const topQueryParam: ApiQueryOptions = {
  name: "$top",
  required: false,
  description: "ODATA Pagination: Maximum number of items returned. [1..10000]",
  example: 10,
  schema: {
    type: "number",
    format: "int32",
    minimum: 1,
    maximum: 10000
  }
};

export const filterQueryParam: ApiQueryOptions = {
  name: "$filter",
  required: false,
  description: "ODATA filter using XPath syntax",
  example:
    "SupportingRepresentation/_data/RepresentedInterpretation/_data/InterpretedFeature/_data/Citation/Title eq 'Hugin_Fm_Top' and PropertyKind/LocalPropertyKind/Title eq 'Horizontal_Length'",
  schema: {
    type: "string",
    maxLength: 2048,
    pattern: patternString(filterPattern)
  }
};

export const storeLastWriteFilterQueryParam: ApiQueryOptions = {
  name: "storeLastWriteFilter",
  required: false,
  description:
    "If present, only the object modified after given date will be listed.",
  schema: {
    type: "string",
    format: "date-time",
    maxLength: 2048,
    pattern: patternString(datePattern)
  }
};

export const dataObjectTypesQueryParam: ApiQueryOptions = {
  name: "dataObjectTypes",
  required: false,
  description:
    "If present, only objects with given types will be listed. Provided as comma separated list.",
  example:
    "resqml20.obj_TriangulatedSetRepresentation,resqml20.obj_ContinuousProperty",
  schema: {
    type: "string",
    pattern: patternString(dataObjectTypesPattern),
    maxLength: 8192
  }
};

export const countObjectsQueryParam: ApiQueryOptions = {
  name: "countObjects",
  required: false,
  description:
    "If true, the source and target count will be computed for each resource.",
  schema: {
    type: "boolean",
    default: false
  }
};

export const versionQueryParam: ApiQueryOptions = {
  name: "version",
  required: false,
  description: "Optional version of the object",
  schema: {
    type: "string",
    pattern: "^[^']*?(?:''[^']*?)*$",
    maxLength: 2048
  }
};

export const depthQueryParam: ApiQueryOptions = {
  name: "depth",
  required: false,
  description:
    "If present, indicate the number of recursive levels when looking for relations",
  example: 10,
  schema: {
    type: "number",
    format: "int32",
    minimum: 1,
    maximum: 1000
  }
};

export const edgesQueryParam: ApiQueryOptions = {
  name: "edges",
  required: false,
  description:
    "If `true`, return the relationship **graph** (nodes *and* edges) instead of a flat resource list. `edges=true` is equivalent to the deprecated `/graph/...` route; the default (`false`) returns the list, unchanged.",
  schema: {
    type: "boolean",
    default: false
  }
};

export interface DeletedResourceDto {
  uri: string;
  deletedTime: Date;
  customData: Record<string, unknown>;
}

export const deletedQueryParam: ApiQueryOptions = {
  name: "deleted",
  required: false,
  description:
    "If `true`, list the **tombstones** of the dataspace instead of its live resources: `{ uri, deletedTime, customData }` per deleted object (ETP Discovery `GetDeletedResources`), filtered by `dataObjectTypes` and `storeLastWriteFilter` (deleted since). Useful for cache invalidation / catalog sync. `edges`, `depth`, `$filter` and the RDF formats do not apply. Tracking depends on the ETP server.",
  schema: {
    type: "boolean",
    default: false
  }
};

export const rdfFormatQueryParam: ApiQueryOptions = {
  name: "format",
  required: false,
  description:
    "Explicitly request a non-JSON serialization of the relationship graph, overriding the `Accept` header. RDF: `turtle`, `jsonld`, `ntriples`. Graph export: `csv` (node table), `graphml` (nodes + edges). Omit for the default JSON response.",
  schema: {
    type: "string",
    enum: ["turtle", "jsonld", "ntriples", "csv", "graphml"]
  }
};

/**
 * Query parameter to indicate if secondary targets should be included in the response
 * @export
 * @class IncludeSecondaryTargetsQueryParam
 * @extends {ApiQueryOptions}
 */
export const includeSecondaryTargetsQueryParam: ApiQueryOptions = {
  name: "includeSecondaryTargets",
  required: false,
  description:
    "If present, indicate that secondary targets should be included in the response",
  type: "boolean",
  example: false
};

/**
 * Query parameter to indicate if secondary sources should be included in the response
 * @export
 * @class IncludeSecondarySourcesQueryParam
 * @extends {ApiQueryOptions}
 */
export const includeSecondarySourcesQueryParam: ApiQueryOptions = {
  name: "includeSecondarySources",
  required: false,
  description:
    "If present, indicate that secondary sources should be included in the response",
  type: "boolean",
  example: false
};

const partitionId = process.env.DATA_PARTITION_ID ?? "data-partition-id";

/**
 * Api for resources access
 *
 * @export
 * @class ResourcesReadAPI
 */
@ApiBearerAuth("HTTPBearer")
@UseGuards(HasBearerGuard("jwt"))
@ApiHeader({
  name: "data-partition-id",
  description: "Data partition id (ex. 'osdu')",
  schema: {
    type: "string",
    example: partitionId,
    maxLength: 1048,
    pattern: patternString(partitionPattern)
  }
})
@UseGuards(HasDataPartitionGuard())
@ApiTags("Resources")
@ApiUnauthorizedResponse(errorMessageSchema("Unauthorized", 401))
@ApiForbiddenResponse(errorMessageSchema("Forbidden", 403))
@ApiNotFoundResponse(errorMessageSchema("Not found", 404))
@ApiNotAcceptableResponse(errorMessageSchema("Not acceptable response", 406))
@ApiTooManyRequestsResponse(errorMessageSchema("Too many requests", 429))
@ApiGoneResponse(webSocketSessionTerminatedSchema())
@ApiInternalServerErrorResponse(errorMessageSchema(`Unknown Error`, 500))
@ApiDefaultResponse(errorMessageSchema(`Unknown Error`, 500))
@Controller("dataspaces")
export default class ResourcesReadAPI {
  /**
   * Get the list of dataspaces in the server
   *
   * @memberof ResourcesReadAPI
   */
  @Get("")
  @ApiOkResponse({
    description: "Success",
    schema: {
      type: "array",
      maxItems: 256,
      additionalProperties: false,
      items: getSchemasForType(DataspaceDto)
    }
  })
  @ApiQuery(skipQueryParam)
  @ApiQuery(topQueryParam)
  @ApiQuery(storeLastWriteFilterQueryParam)
  @ApiQuery(dataspaceIdsQueryParam)
  @ApiOperation({
    summary: "List dataspaces.",
    description: `List all dataspaces available on the connected ETP server. Returns path, custom data, and timestamps for each.\n\n**Pagination**: Use \`$skip\` and \`$top\` for client-side pagination (applied after the store listing). \`storeLastWriteFilter\` returns only dataspaces modified after the given ISO timestamp and is evaluated by the store. \`dataspace\` (comma-separated ids) scopes the lookup to those dataspaces only - the store then authorizes just the requested dataspaces instead of every dataspace of the tenant, which is the fast path on large tenants.`,
    servers: swaggerServers
  })
  public async ListDataspaces(
    @Query("$skip", OptionalParseIntPipe) skip?: number,
    @Query("$top", OptionalParseIntPipe) top?: number,
    @Query("storeLastWriteFilter", OptionalParseDatePipe)
    storeLastWriteFilter?: Date,
    @Query("dataspace") dataspaceIds?: string,
    @Req() request?: express.Request
  ): Promise<Array<DataspaceDto>> {
    logger.info("Received request to list dataspaces.");
    const uris = parseDataspaceIdsToUris(dataspaceIds);
    let c = undefined;
    try {
      logger.info("Creating session...");
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request)
      );
      logger.info("Session created successfully.");

      logger.info("Fetching dataspaces...");
      const projects = await c.getDataspaces({
        uris,
        storeLastWriteFilter: storeLastWriteFilter
          ? BigInt(storeLastWriteFilter.getTime()) * BigInt(1000)
          : undefined
      });
      logger.info("Dataspaces fetched successfully.");

      const pros = projects
        ? sliceArray<Energistics.Etp.v12.Datatypes.Object.Dataspace>(
          skip,
          top,
          projects
        ).map(p => toJSonDataspace(p))
        : [];
      logger.info("Dataspaces processed");

      logger.info("Closing session...");
      await c.closeSession();
      c = undefined;
      logger.info("Session closed successfully.");
      return pros;
    } catch (err) {
      logger.error(`Error occurred while listing dataspaces: ${err}`);
      await c?.closeSession();
      throw httpErrorFromEtpError(err);
    }
  }

  /**
   * Get Info about a dataset
   *
   * @memberof ResourcesReadAPI
   */
  @Get(":dataspaceId/info")
  @ApiOkResponse({
    description: "Success",
    type: DataspaceDto
  })
  @ApiOperation({
    summary: "Get dataspace info",
    description: `Get metadata for a specific dataspace including path, custom data, and timestamps.\n\n**dataspaceId format**: URL-encoded path (e.g., \`foo%2Fdrogon\` for \`foo/drogon\`).\n\n**include=crs** adds \`crs\`: the dataspace's LocalDepth3dCrs / LocalTime3dCrs objects with identity and OSDU CRS ids — the pick list for the \`crs.uuid\` of \`PUT …/import/{kind}\`.`,
    servers: swaggerServers
  })
  @ApiQuery({
    name: "include",
    required: false,
    type: String,
    description: "Comma-separated extra sections. Supported: `crs`."
  })
  public async GetDataspaceInfo(
    @Param() params: FindInDataSpaceParams,
    @Query("include") include?: string,
    @Req() request?: express.Request
  ): Promise<DataspaceDto> {
    logger.info(
      `Received request to get info for dataspace: ${params.dataspaceId}`
    );
    const wanted = new Set(
      (include ?? "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean)
    );
    const unknown = [...wanted].filter(w => w !== "crs");
    if (unknown.length) {
      throw new BadRequestException({
        description: `unknown include section(s): ${unknown.join(", ")} (supported: crs)`
      });
    }
    let c = undefined;
    try {
      logger.info("Creating session...");
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request)
      );
      logger.info("Session created successfully.");
      const uri = EtpUri.createDataSpaceUri(params.dataspaceId);
      logger.debug(`Generated URI for dataspace: ${uri.uri}`);
      logger.info("Fetching dataspace info...");
      const info = await c.getDataspaceInfo([uri.uri]);
      logger.info("Dataspace info fetched successfully.");
      if (info.length !== 1 || info[0] === null) {
        logger.warning(`Dataspace ${params.dataspaceId} not found.`);
        throw new EtpError(
          `Dataspace ${params.dataspaceId} not found`,
          ErrorCode.ENOT_FOUND
        );
      }
      const crs = wanted.has("crs") ? await listCrs(c, params.dataspaceId) : undefined;
      logger.info("Closing session...");
      await c.closeSession();
      c = undefined;
      logger.info("Session closed successfully.");

      const dto = toJSonDataspace(info[0]);
      return crs ? { ...dto, crs } : dto;
    } catch (err) {
      logger.error(
        `Error occurred while fetching info for dataspace ${params.dataspaceId}: ${err}`
      );
      await c?.closeSession();
      throw httpErrorFromEtpError(err);
    }
  }

  /**
   * Validate all RESQML objects in a dataspace.
   *
   * @memberof ResourcesReadAPI
   */
  @Post(":dataspaceId/validate")
  @HttpCode(200)
  @ApiOkResponse({
    description: "Validation report",
    schema: {
      type: "object",
      properties: {
        is_valid: { type: "boolean" },
        version: { type: "string", nullable: true },
        object_count: { type: "integer" },
        validated_count: { type: "integer" },
        error_count: { type: "integer" },
        warning_count: { type: "integer" },
        errors: { type: "array", items: { type: "object" } }
      }
    }
  })
  @ApiOperation({
    summary: "Validate RESQML objects in a dataspace",
    description:
      "Fetches all data objects from the dataspace via ETP and runs RESQML strict validation " +
      "(XSD schema, DOR integrity, cross-object consistency, business rules). " +
      "Read-only - does not modify any data.\n\n" +
      "**Performance / limits**: Object bodies are fetched in batches. To protect " +
      "the shared service, dataspaces with more than `VALIDATE_MAX_OBJECTS` objects " +
      "(default 2000) return **413**, and a run that exceeds `VALIDATE_TIME_BUDGET_MS` " +
      "(default 45s) returns **408**. The time budget also bounds the initial object " +
      "enumeration, so very large dataspaces fail fast instead of overrunning the " +
      "request budget.",
    servers: swaggerServers
  })
  public async ValidateDataspace(
    @Param() params: FindInDataSpaceParams,
    @Req() request?: express.Request
  ) {
    logger.info(
      `Validate request for dataspace: ${params.dataspaceId}`
    );
    let c = undefined;
    try {
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request)
      );

      // Discover all resources in the dataspace
      const dataspaceUri = `eml:///dataspace('${params.dataspaceId}')`;
      const context: Energistics.Etp.v12.Datatypes.Object.ContextInfo = {
        uri: dataspaceUri,
        depth: 1,
        dataObjectTypes: [],
        navigableEdges:
          Energistics.Etp.v12.Datatypes.Object.RelationshipKind.Primary,
        includeSecondaryTargets: false,
        includeSecondarySources: false
      };

      // Single wall-clock budget for the whole validation. Enumerating a very
      // large dataspace can itself overrun the edge/LB timeout long before the
      // object cap below gets a chance to reject it, so the enumeration, the
      // batched body fetch and the (synchronous) parse all draw from one
      // shared deadline. Overrunning it returns a clean 408 instead of a dead
      // request that keeps the shared pod busy.
      const TIME_BUDGET_MS = Number(
        process.env.VALIDATE_TIME_BUDGET_MS ?? 45000
      );
      const validateStartedAt = Date.now();
      const remainingBudgetMs = () =>
        TIME_BUDGET_MS - (Date.now() - validateStartedAt);

      let resources: Resource[];
      try {
        resources = await raceWithTimeout(
          c.discovery.getResources(
            context,
            Energistics.Etp.v12.Datatypes.Object.ContextScopeKind.targets,
            false,
            null
          ),
          remainingBudgetMs()
        );
      } catch (enumErr) {
        if (enumErr instanceof OperationTimeoutError) {
          await c.closeSession();
          c = undefined;
          throw new RequestTimeoutException({
            statusCode: 408,
            message:
              `Validation exceeded the ${Math.round(TIME_BUDGET_MS / 1000)}s ` +
              `time budget while enumerating dataspace objects. This ` +
              `dataspace is too large to validate synchronously; validate a ` +
              `smaller dataspace or raise VALIDATE_TIME_BUDGET_MS.`,
            phase: "enumeration"
          });
        }
        throw enumErr;
      }

      if (resources.length === 0) {
        return {
          is_valid: true,
          version: null,
          object_count: 0,
          validated_count: 0,
          error_count: 0,
          warning_count: 0,
          errors: []
        };
      }

      // Fetch object bodies in batches. Fetching every object at once
      // previously loaded the whole dataspace into memory and could OOM/crash
      // the pod on large dataspaces (which then broke unrelated in-flight
      // requests). A hard object cap guards against pathological sizes.
      const uris = resources.map(r => r.uri);
      const MAX_OBJECTS = Number(process.env.VALIDATE_MAX_OBJECTS ?? 2000);
      if (uris.length > MAX_OBJECTS) {
        await c.closeSession();
        c = undefined;
        throw new PayloadTooLargeException({
          statusCode: 413,
          message:
            `Dataspace has ${uris.length} objects which exceeds the ` +
            `validation limit of ${MAX_OBJECTS}. Validate a smaller ` +
            `dataspace or raise the VALIDATE_MAX_OBJECTS limit.`,
          object_count: uris.length,
          limit: MAX_OBJECTS
        });
      }
      const BATCH_SIZE = Math.max(
        1,
        Number(process.env.VALIDATE_BATCH_SIZE ?? 50)
      );

      // Convert to validator format, batch by batch. The fetch loop draws from
      // the same wall-clock budget as the enumeration above, so the whole
      // request can never overrun VALIDATE_TIME_BUDGET_MS. Overrunning stops
      // with a clean 408 instead of keeping the shared pod busy on a request
      // the client already abandoned.
      const xmlPayloads: { content_type: string; uuid: string; xml: string }[] =
        [];
      for (let i = 0; i < uris.length; i += BATCH_SIZE) {
        if (remainingBudgetMs() <= 0) {
          await c.closeSession();
          c = undefined;
          throw new RequestTimeoutException({
            statusCode: 408,
            message:
              `Validation exceeded the ${Math.round(TIME_BUDGET_MS / 1000)}s ` +
              `time budget after fetching ${i} of ${uris.length} objects. ` +
              `This dataspace is too large to validate synchronously; validate ` +
              `a smaller dataspace or raise VALIDATE_TIME_BUDGET_MS.`,
            fetched: i,
            object_count: uris.length
          });
        }
        const chunk = uris.slice(i, i + BATCH_SIZE);
        const objects = await c.getDataObjects(chunk);
        for (const o of objects) {
          if (o === null) continue;
          const uri = o.resource.uri;
          // Extract content type from URI pattern: /resqml20.obj_Foo(uuid)
          const uriMatch = uri.match(
            /\/(?<domain>resqml|eml|witsml|prodml)(?<ver>\d+)\.(?<type>(?:obj_)?\w+)\(/
          );
          const domain = uriMatch?.groups?.domain ?? "resqml";
          const ver = uriMatch?.groups?.ver ?? "20";
          const type = uriMatch?.groups?.type ?? "Unknown";
          const version = ver === "20" ? "2.0" : ver === "22" ? "2.2" : ver;
          const contentType =
            `application/x-${domain}+xml;version=${version};type=${type}`;
          const uuidMatch = uri.match(
            /\(([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\)/
          );
          const xml = o.data ? Buffer.from(o.data).toString("utf-8") : "";
          if (xml.length > 0) {
            xmlPayloads.push({
              content_type: contentType,
              uuid: uuidMatch?.[1] ?? "",
              xml
            });
          }
        }
      }
      await c.closeSession();
      c = undefined;

      logger.info(`Validating ${xmlPayloads.length} objects from dataspace ${params.dataspaceId}...`);
      const { ValidatorClient } = await import("../../client/ValidatorClient");
      const validator = new ValidatorClient();
      const report = await validator.validateObjects(xmlPayloads);
      logger.info(
        `Validation complete: ${report.is_valid ? "VALID" : "INVALID"} ` +
        `(${report.error_count} errors, ${report.warning_count} warnings)`
      );
      return report;
    } catch (err) {
      logger.error(`Error validating dataspace ${params.dataspaceId}: ${err}`);
      await c?.closeSession();
      throw httpErrorFromEtpError(err);
    }
  }

  /**
   * Lock a dataspace
   *
   * @memberof ResourcesReadAPI
   */
  @Post(":dataspaceId/lock")
  @HttpCode(200)
  @ApiOkResponse({
    description: "Success",
    type: Boolean
  })
  @ApiNotFoundResponse(errorMessageSchema("Dataspace not found", 404))
  @ApiConflictResponse(errorMessageSchema("Dataspace is already locked", 409))
  @ApiOperation({
    summary: "Lock a dataspace",
    description: `Set a dataspace to read-only. Write operations and delete will be rejected (403) while locked. Use \`DELETE /dataspaces/{dataspaceId}/lock\` to unlock. Locking an already locked dataspace answers 409.`,
    servers: swaggerServers
  })
  public async LockDataspace(
    @Param() params: FindInDataSpaceParams,
    @Req() request?: express.Request
  ): Promise<boolean> {
    logger.info(`Received request to lock dataspace: ${params.dataspaceId}`);
    let c = undefined;
    try {
      logger.info("Creating session...");
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request)
      );
      logger.info("Session created successfully.");
      const uri = EtpUri.createDataSpaceUri(params.dataspaceId);
      logger.info("Locking dataspace...");
      const success = await c.lockDataspaces([uri.uri], { throwOnError: true });
      logger.info("Dataspace locked successfully.");
      logger.info("Closing session...");
      await c.closeSession();
      c = undefined;
      logger.info("Session closed successfully.");

      if (!success) {
        logger.warning(`Dataspace ${params.dataspaceId} not found.`);
        throw new EtpError(
          `Dataspace ${params.dataspaceId} not found`,
          ErrorCode.ENOT_FOUND
        );
      }

      return success;
    } catch (err) {
      logger.error(
        `Error occurred while locking dataspace ${params.dataspaceId}: ${err}`
      );
      await c?.closeSession();
      throw lockStateError(err, params.dataspaceId);
    }
  }

  /**
   * Unlock a dataspace
   *
   * @memberof ResourcesReadAPI
   */
  @Delete(":dataspaceId/lock")
  @ApiOkResponse({
    description: "Success",
    type: Boolean
  })
  @ApiNotFoundResponse(errorMessageSchema("Dataspace not found", 404))
  @ApiConflictResponse(
    errorMessageSchema(
      "Dataspace is already unlocked, or is still locked by a dependent clone (`intoExisting`) that must be deleted first",
      409
    )
  )
  @ApiOperation({
    summary: "Unlock a dataspace",
    description: `Remove the read-only lock from a dataspace, allowing write operations again. Answers 409 when the dataspace is not locked, or when the store refuses because a dependent dataspace (created with \`intoExisting=true\`) still references it.`,
    servers: swaggerServers
  })
  public async UnlockDataspace(
    @Param() params: FindInDataSpaceParams,
    @Req() request?: express.Request
  ): Promise<boolean> {
    logger.info(`Received request to unlock dataspace: ${params.dataspaceId}`);
    let c = undefined;
    try {
      logger.info("Creating session...");
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request)
      );
      logger.info("Session created successfully.");
      const uri = EtpUri.createDataSpaceUri(params.dataspaceId);
      logger.debug(`Generated URI for dataspace: ${uri.uri}`);
      logger.info("Unlocking dataspace...");
      const success = await c.unlockDataspaces([uri.uri], { throwOnError: true });
      logger.info("Dataspace unlocked successfully.");
      logger.info("Closing session...");
      await c.closeSession();
      c = undefined;
      logger.info("Session closed successfully.");

      if (!success) {
        logger.warning(`Dataspace ${params.dataspaceId} not found.`);
        throw new EtpError(
          `Dataspace ${params.dataspaceId} not found`,
          ErrorCode.ENOT_FOUND
        );
      }

      return success;
    } catch (err) {
      logger.error(
        `Error occurred while unlocking dataspace ${params.dataspaceId}: ${err}`
      );
      await c?.closeSession();
      throw lockStateError(err, params.dataspaceId);
    }
  }

  /**
   * List of types available in a dataset
   *
   * @memberof ResourcesReadAPI
   */
  @Get(":dataspaceId/resources")
  @ApiQuery(skipQueryParam)
  @ApiQuery(topQueryParam)
  @ApiQuery(transactionIdQueryParam)
  @ApiOkResponse({
    description: "Success",
    schema: {
      type: "array",
      maxItems: 256,
      additionalProperties: false,
      items: getSchemasForType(TypeCountDto)
    }
  })
  @ApiOperation({
    summary: "List resource types in a dataspace.",
    description: `Returns each Energistics **type** present in the dataspace with its object count (e.g., \`resqml20.obj_IjkGridRepresentation: 12\`). This is a type catalog, **not** the resources themselves - use \`GET /dataspaces/{id}/resources/all\` to list the actual resource nodes, or \`GET /dataspaces/{id}/resources/{type}\` to list resources of one type. Use this endpoint to discover what data exists before drilling in.`,
    servers: swaggerServers
  })
  public async ListTypes(
    @Param() params: FindInDataSpaceParams,
    @Query("$skip", OptionalParseIntPipe) skip?: number,
    @Query("$top", OptionalParseIntPipe) top?: number,
    @Query("transactionId") transactionId?: string,
    @Req() request?: express.Request
  ): Promise<TypeCountDto[] | null> {
    logger.info(
      `Received request to list types for dataspace: ${params.dataspaceId}`
    );
    let c = undefined;
    try {
      logger.info("Creating session...");
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request),
        undefined,
        transactionId,
        extractUserInfo(request)
      );
      logger.info("Session created successfully.");
      logger.info("Fetching dataspace types...");
      const types = await c.getDataspaceTypes(
        EtpUri.createDataSpaceUri(params.dataspaceId).uri
      );
      logger.info("Dataspace types fetched successfully.");
      if (!transactionId) {
        logger.info("Closing session...");
        await c.closeSession();
        logger.info("Session closed successfully.");
      }
      c = undefined;
      const result = sliceArray<SupportedType>(skip, top, types).map(r => {
        return {
          name: r.dataObjectType,
          count: r.objectCount ?? 0
        };
      });
      logger.info("Result generated successfully.");
      return result;
    } catch (err) {
      logger.error(
        `Error occurred while listing types for dataspace ${params.dataspaceId}: ${err}`
      );
      if (!transactionId) {
        await c?.closeSession();
      }
      throw httpErrorFromEtpError(err);
    }
  }

  /**
   * List of resources (data objects) available in a dataset
   *
   * @memberof ResourcesReadAPI
   */
  @Get(":dataspaceId/resources/all")
  @ApiQuery(skipQueryParam)
  @ApiQuery(topQueryParam)
  @ApiQuery(filterQueryParam)
  @ApiQuery(storeLastWriteFilterQueryParam)
  @ApiQuery(dataObjectTypesQueryParam)
  @ApiQuery(depthQueryParam)
  @ApiQuery(edgesQueryParam)
  @ApiQuery(countObjectsQueryParam)
  @ApiQuery(rdfFormatQueryParam)
  @ApiQuery(deletedQueryParam)
  @ApiQuery(transactionIdQueryParam)
  @ApiProduces(
    "application/json",
    RDF_MIME_TURTLE,
    RDF_MIME_JSONLD,
    RDF_MIME_NTRIPLES,
    EXPORT_MIME_CSV,
    EXPORT_MIME_GRAPHML
  )
  @ApiOkResponse(resourceResponse)
  @ApiOperation({
    summary: "List all resources in a dataspace",
    description: `List all resources (data objects) in a dataspace as a **flat list** of nodes (URI, name, type, timestamps).\n\n**List vs graph**: By default this returns only the resource nodes. Set \`edges=true\` to additionally return the relationship **edges** between them (the relationship graph) - this makes the endpoint equivalent to the deprecated \`GET /dataspaces/{id}/graph/all\`.\n\n**Linked data**: Send \`Accept: text/turtle\` or \`Accept: application/ld+json\` to receive the relationship graph as RDF (edges are always included). ETP resource URIs are used verbatim as RDF subjects.\n\n**Filtering**: Use \`dataObjectTypes\` to restrict by type (e.g., \`resqml20.obj_IjkGridRepresentation\`), \`storeLastWriteFilter\` for incremental sync, and \`$filter\` for XPath content queries.\n\n**Graph traversal**: Set \`depth\` > 1 to recursively discover related resources. Combined with \`dataObjectTypes\`, this enables server-side deep search without N+1 client calls.\n\n**Pagination**: \`$skip\` and \`$top\` are applied client-side after fetching all results from ETP.\n\n**Tombstones**: \`deleted=true\` returns the deleted resources (\`uri\`, \`deletedTime\`, \`customData\`) instead of the live ones, same \`dataObjectTypes\` / \`storeLastWriteFilter\` filters.`,
    servers: swaggerServers
  })
  public async ListResources(
    @Param() params: FindInDataSpaceParams,
    @Query("$skip", OptionalParseIntPipe) skip?: number,
    @Query("$top", OptionalParseIntPipe) top?: number,
    @Query("$filter") filter?: string,
    @Query("storeLastWriteFilter", OptionalParseDatePipe)
    storeLastWriteFilter?: Date,
    @Query("dataObjectTypes") dataObjectTypes?: string,
    @Query("depth", OptionalParseIntPipe) depth?: number,
    @Query("edges", OptionalParseBoolPipe) edges = false,
    @Query("countObjects", OptionalParseBoolPipe) countObjects = false,
    @Query("format") format?: string,
    @Query("deleted", OptionalParseBoolPipe) deleted = false,
    @Query("transactionId") transactionId?: string,
    @Req() request?: express.Request,
    @Res({ passthrough: true }) response?: express.Response
  ): Promise<ResourceDto[] | ResourceGraphDto | DeletedResourceDto[] | string | Record<string, unknown> | null> {
    if (deleted) {
      return this.listDeletedResources(params, storeLastWriteFilter, dataObjectTypes, transactionId, request);
    }
    logger.info(
      `Received request to list resources for dataspace: ${params.dataspaceId}`
    );
    const output = resolveGraphOutput(request?.headers.accept, format);
    const query = {
      top,
      skip,
      filter
    };
    let c = undefined;
    try {
      logger.info("Creating session...");
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request),
        undefined,
        transactionId,
        extractUserInfo(request)
      );
      logger.info("Session created successfully.");
      const wantGraph = edges || output !== undefined;
      logger.info(wantGraph ? "Fetching resource graph..." : "Fetching resources...");
      const findQuery = {
        uri: EtpUri.createDataSpaceUri(params.dataspaceId).uri,
        depth: depth ?? 1,
        dataObjectTypes: dataObjectTypes ? dataObjectTypes.split(",") : [],
        navigableEdges: "Both" as const
      };
      let result: ResourceDto[] | ResourceGraphDto | string | Record<string, unknown> | null;
      if (wantGraph) {
        const graph = await graphResources(
          c,
          findQuery,
          query,
          "self",
          countObjects,
          storeLastWriteFilter
        );
        logger.info("Resources fetched successfully.");
        if (!transactionId) {
          logger.info("Closing session...");
          await c.closeSession();
          logger.info("Session closed successfully.");
        }
        c = undefined;
        const graphDto = sendGraph(skip, top, graph);
        const total = [...graph.values()].length;
        if (output) {
          const { body, contentType } = serializeGraphOutput(graphDto, output);
          response?.type(contentType);
          if (
            applyGraphResponseHeaders(request, response, body, true, {
              total,
              skip,
              top
            })
          ) {
            return null;
          }
          result = body;
        } else {
          if (
            applyGraphResponseHeaders(request, response, graphDto, false, {
              total,
              skip,
              top
            })
          ) {
            return null;
          }
          result = graphDto;
        }
      } else {
        const resources = await findResources(
          c,
          findQuery,
          query,
          "self",
          countObjects,
          storeLastWriteFilter
        );
        logger.info("Resources fetched successfully.");
        if (!transactionId) {
          logger.info("Closing session...");
          await c.closeSession();
          logger.info("Session closed successfully.");
        }
        c = undefined;
        const list = sendResources(skip, top, resources);
        if (
          applyGraphResponseHeaders(request, response, list, false, {
            total: resources.length,
            skip,
            top
          })
        ) {
          return null;
        }
        result = list;
      }
      logger.info("Processed resources successfully.");
      return result;
    } catch (err) {
      logger.error(
        `Error occurred while listing resources for dataspace ${params.dataspaceId}: ${err}`
      );
      if (!transactionId) {
        await c?.closeSession();
      }
      throw httpErrorFromEtpError(err);
    }
  }

  /**
   * Graph resources (data objects) available in a dataset
   * @param params - The parameters to find resources
   * @param skip - The number of items to skip
   * @param top - The number of items to return
   * @param filter - The filter to apply
   * @param storeLastWriteFilter - The last write time filter to apply
   * @param dataObjectTypes - The data object types to filter
   * @param countObjects - If true, the source and target count will be computed for each resource
   * @param request - The express request
   * @returns The resources graph (resources and links)
   * @memberof ResourcesReadAPI
   */
  @Get(":dataspaceId/graph/all")
  @ApiQuery(skipQueryParam)
  @ApiQuery(topQueryParam)
  @ApiQuery(filterQueryParam)
  @ApiQuery(storeLastWriteFilterQueryParam)
  @ApiQuery(dataObjectTypesQueryParam)
  @ApiQuery(depthQueryParam)
  @ApiQuery(countObjectsQueryParam)
  @ApiQuery(rdfFormatQueryParam)
  @ApiQuery(transactionIdQueryParam)
  @ApiProduces(
    "application/json",
    RDF_MIME_TURTLE,
    RDF_MIME_JSONLD,
    RDF_MIME_NTRIPLES,
    EXPORT_MIME_CSV,
    EXPORT_MIME_GRAPHML
  )
  @ApiOkResponse(resourceResponse)
  @ApiOperation({
    deprecated: true,
    summary: "Deprecated → use GET …/resources/all?edges=true (full relationship graph)",
    description: `**Deprecated** - use \`GET /dataspaces/{id}/resources/all?edges=true\` instead, which returns the same nodes-and-edges graph. This route remains for M26 backward compatibility.\n\nBuild a complete relationship graph for all resources in a dataspace. Returns nodes and edges (relationships between objects).\n\n**Linked data**: Send \`Accept: text/turtle\` or \`Accept: application/ld+json\` to receive the graph as RDF.\n\n**depth**: 1 = direct relationships only, N = recursive traversal. Higher values may be slow for large dataspaces.`,
    servers: swaggerServers
  })
  public async GraphResources(
    @Param() params: FindInDataSpaceParams,
    @Query("$skip", OptionalParseIntPipe) skip?: number,
    @Query("$top", OptionalParseIntPipe) top?: number,
    @Query("$filter") filter?: string,
    @Query("storeLastWriteFilter", OptionalParseDatePipe)
    storeLastWriteFilter?: Date,
    @Query("dataObjectTypes") dataObjectTypes?: string,
    @Query("depth", OptionalParseIntPipe) depth?: number,
    @Query("countObjects", OptionalParseBoolPipe) countObjects?: boolean,
    @Query("format") format?: string,
    @Query("transactionId") transactionId?: string,
    @Req() request?: express.Request,
    @Res({ passthrough: true }) response?: express.Response
  ): Promise<ResourceGraphDto | string | Record<string, unknown> | null> {
    applyDeprecatedGraphRouteHeaders(request, response);
    logger.info(
      `Received request to graph resources for dataspace: ${params.dataspaceId}`
    );
    logger.debug(
      `Query parameters: skip=${skip}, top=${top}, filter=${filter}, storeLastWriteFilter=${storeLastWriteFilter}, dataObjectTypes=${dataObjectTypes}, countObjects=${countObjects}, transactionId=${transactionId}`
    );
    const output = resolveGraphOutput(request?.headers.accept, format);
    const query = {
      top,
      skip,
      filter
    };
    let c = undefined;
    try {
      logger.info("Creating session...");
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request),
        undefined,
        transactionId,
        extractUserInfo(request)
      );
      logger.info("Session created successfully.");
      logger.info("Fetching resource graph...");
      const graph = await graphResources(
        c,
        {
          uri: EtpUri.createDataSpaceUri(params.dataspaceId).uri,
          depth: depth ?? 1,
          dataObjectTypes: dataObjectTypes ? dataObjectTypes.split(",") : [],
          navigableEdges: "Both"
        },
        query,
        "self",
        countObjects,
        storeLastWriteFilter
      );
      logger.info("Resource graph fetched successfully.");
      if (!transactionId) {
        logger.info("Closing session...");
        await c.closeSession();
        logger.info("Session closed successfully.");
      }
      c = undefined;
      const graphDto = sendGraph(skip, top, graph);
      const total = [...graph.values()].length;
      logger.info("Processed resource graph successfully.");
      if (output) {
        const { body, contentType } = serializeGraphOutput(graphDto, output);
        response?.type(contentType);
        if (
          applyGraphResponseHeaders(request, response, body, true, {
            total,
            skip,
            top
          })
        ) {
          return null;
        }
        return body;
      }
      if (
        applyGraphResponseHeaders(request, response, graphDto, false, {
          total,
          skip,
          top
        })
      ) {
        return null;
      }
      return graphDto;
    } catch (err) {
      logger.error(
        `Error occurred while graphing resources for dataspace ${params.dataspaceId}: ${err}`
      );
      if (!transactionId) {
        await c?.closeSession();
      }
      throw httpErrorFromEtpError(err);
    }
  }

  /**
   * List of resources of a given type available in a dataset
   *
   * @memberof ResourcesReadAPI
   */
  @Get(":dataspaceId/resources/:dataObjectType")
  @ApiQuery(skipQueryParam)
  @ApiQuery(topQueryParam)
  @ApiQuery(filterQueryParam)
  @ApiQuery(storeLastWriteFilterQueryParam)
  @ApiQuery(countObjectsQueryParam)
  @ApiQuery(transactionIdQueryParam)
  @ApiOkResponse(resourceResponse)
  @ApiOperation({
    summary: "Get the resources of a given type.",
    description: `List the resources (metadata only: URI, name, type, last write, link counts) of one data object type inside a dataspace, for example \`resqml20.obj_IjkGridRepresentation\` or \`witsml21.ChannelSet\`.

Use it when you already know which type you need: it is the cheapest listing route because the store filters by type server side. Page with \`$skip\` / \`$top\`, narrow with \`$filter\` (content match) and \`storeLastWriteFilter\` (changed since), and set \`$count\` to get the total. To list every type at once use \`GET /dataspaces/{dataspaceId}/resources\`; to filter on object content or follow links use \`POST /dataspaces/{dataspaceId}/query/resources/find\`.`,
    servers: swaggerServers
  })
  public async ListResourcesByTypes(
    @Param() params: FindInTypeParams,
    @Query("$skip", OptionalParseIntPipe) skip?: number,
    @Query("$top", OptionalParseIntPipe) top?: number,
    @Query("$filter") filter?: string,
    @Query("storeLastWriteFilter", OptionalParseDatePipe)
    storeLastWriteFilter?: Date,
    @Query("countObjects", OptionalParseBoolPipe) countObjects = false,
    @Query("transactionId") transactionId?: string,
    @Req() request?: express.Request
  ): Promise<ResourceDto[] | null> {
    logger.info(
      `Received request to list resources by type for dataspace: ${params.dataspaceId}, type: ${params.dataObjectType}`
    );
    const query = {
      top,
      skip,
      filter
    };
    let c = undefined;
    try {
      logger.info("Creating session...");
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request),
        undefined,
        transactionId,
        extractUserInfo(request)
      );
      logger.info("Session created successfully.");
      logger.info("Fetching resources by type...");
      const resources = await findResources(
        c,
        {
          uri: EtpUri.createDataSpaceUri(params.dataspaceId).uri,
          depth: 1,
          dataObjectTypes: [params.dataObjectType],
          navigableEdges: "Both"
        },
        query,
        "self",
        countObjects,
        storeLastWriteFilter
      );
      logger.info("Resources by type fetched successfully.");
      if (!transactionId) {
        logger.info("Closing session...");
        await c.closeSession();
        logger.info("Session closed successfully.");
      }
      c = undefined;
      const result = sendResources(skip, top, resources);
      logger.info("Processed resources by type successfully.");
      return result;
    } catch (err) {
      logger.error(
        `Error occurred while listing resources by type for dataspace ${params.dataspaceId}: ${err}`
      );
      if (!transactionId) {
        await c?.closeSession();
      }
      throw httpErrorFromEtpError(err);
    }
  }

  /**
   * List data objects referenced by given object
   *
   * @memberof ResourcesReadAPI
   */
  @Get(":dataspaceId/resources/:dataObjectType/:guid/targets")
  @ApiQuery(versionQueryParam)
  @ApiQuery(skipQueryParam)
  @ApiQuery(topQueryParam)
  @ApiQuery(filterQueryParam)
  @ApiQuery(storeLastWriteFilterQueryParam)
  @ApiQuery(dataObjectTypesQueryParam)
  @ApiQuery(depthQueryParam)
  @ApiQuery(edgesQueryParam)
  @ApiQuery(includeSecondarySourcesQueryParam)
  @ApiQuery(countObjectsQueryParam)
  @ApiQuery(transactionIdQueryParam)
  @ApiOkResponse(resourceResponse)
  @ApiOperation({
    summary: "List targets (resources referenced by this object)",
    description: `Flat list of resources that this object references (e.g., a Property's supporting Representation, or a Representation's CRS). Follows relationships forward (parent → child).\n\n**depth**: 1 = immediate targets only, N = recursive (e.g., depth=2 gets targets of targets).\n\n**List vs graph**: Set \`edges=true\` to also return the relationship edges (equivalent to the deprecated \`GET /graph/{type}/{guid}/targets\`).`,
    servers: swaggerServers
  })
  public async ListTargets(
    @Param() params: FindInObjectParams,
    @Query("version") version?: string,
    @Query("$skip", OptionalParseIntPipe) skip?: number,
    @Query("$top", OptionalParseIntPipe) top?: number,
    @Query("$filter") filter?: string,
    @Query("storeLastWriteFilter", OptionalParseDatePipe)
    storeLastWriteFilter?: Date,
    @Query("dataObjectTypes") dataObjectTypes?: string,
    @Query("depth", OptionalParseIntPipe) depth?: number,
    @Query("edges", OptionalParseBoolPipe) edges = false,
    @Query("includeSecondarySources", OptionalParseBoolPipe)
    includeSecondarySources?: boolean,
    @Query("countObjects", OptionalParseBoolPipe) countObjects = false,
    @Query("transactionId") transactionId?: string,
    @Req() request?: express.Request
  ): Promise<ResourceDto[] | ResourceGraphDto | null> {
    logger.info(
      `Received request to list targets for dataspace: ${params.dataspaceId}, type: ${params.dataObjectType}, guid: ${params.guid}`
    );
    const query = {
      top,
      skip,
      filter
    };
    const m = dataObjectTypeRegexp.exec(params.dataObjectType);
    const uri = EtpUri.createObjectUri(
      params.dataspaceId,
      m?.groups?.domainFamily ?? "",
      m?.groups?.domainVersion ?? "",
      m?.groups?.dataType ?? "",
      params.guid,
      version
    ).uri;
    let c = undefined;
    try {
      logger.info("Creating session...");
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request),
        undefined,
        transactionId,
        extractUserInfo(request)
      );
      logger.info("Session created successfully.");
      logger.info(edges ? "Fetching target graph..." : "Fetching targets...");
      const findQuery = {
        uri,
        depth,
        dataObjectTypes: dataObjectTypes ? dataObjectTypes.split(",") : [],
        navigableEdges: "Both" as const,
        includeSecondarySources
      };
      let result: ResourceDto[] | ResourceGraphDto | null;
      if (edges) {
        const graph = await graphResources(
          c,
          findQuery,
          query,
          "targets",
          countObjects,
          storeLastWriteFilter
        );
        logger.info("Targets fetched successfully.");
        if (!transactionId) {
          logger.info("Closing session...");
          await c.closeSession();
          logger.info("Session closed successfully.");
        }
        c = undefined;
        result = sendGraph(skip, top, graph);
      } else {
        const resources = await findResources(
          c,
          findQuery,
          query,
          "targets",
          countObjects,
          storeLastWriteFilter
        );
        logger.info("Targets fetched successfully.");
        if (!transactionId) {
          logger.info("Closing session...");
          await c.closeSession();
          logger.info("Session closed successfully.");
        }
        c = undefined;
        result = sendResources(skip, top, resources);
      }
      logger.info(`Processed targets successfully.`);
      return result;
    } catch (err) {
      logger.error(
        `Error occurred while listing targets for dataspace ${params.dataspaceId}: ${err}`
      );
      if (!transactionId) {
        await c?.closeSession();
      }
      throw httpErrorFromEtpError(err);
    }
  }

  /**
   * Graph data objects referenced by given object
   * @param params - The parameters to find the object
   * @param skip - The number of items to skip
   * @param top - The number of items to return
   * @param filter - The filter to apply
   * @param storeLastWriteFilter - The last write time filter
   * @param dataObjectTypes - The data object types to filter
   * @param version - The version to filter
   * @param depth - The depth of the graph
   * @param includeSecondarySources - Include secondary sources
   * @param countObjects - If true, the source and target count will be computed for each resource
   * @param transactionId - The id of the current transaction when in a transaction
   * @param request - The express request
   * @returns The resources graph of the targets(nodes and links)
   *
   * @memberof ResourcesReadAPI
   */
  @Get(":dataspaceId/graph/:dataObjectType/:guid/targets")
  @ApiQuery(versionQueryParam)
  @ApiQuery(skipQueryParam)
  @ApiQuery(topQueryParam)
  @ApiQuery(filterQueryParam)
  @ApiQuery(storeLastWriteFilterQueryParam)
  @ApiQuery(dataObjectTypesQueryParam)
  @ApiQuery(depthQueryParam)
  @ApiQuery(includeSecondarySourcesQueryParam)
  @ApiQuery(countObjectsQueryParam)
  @ApiQuery(transactionIdQueryParam)
  @ApiOkResponse(resourceResponse)
  @ApiOperation({
    deprecated: true,
    summary: "Deprecated → use GET …/resources/{type}/{guid}/targets?edges=true",
    description: `**Deprecated** - use \`GET /dataspaces/{id}/resources/{type}/{guid}/targets?edges=true\` instead, which returns the same nodes-and-edges graph. This route remains for M26 backward compatibility.\n\nGraph of resources referenced by this object, including the relationship edges between them. Same traversal as List Targets but returns edge information.`,
    servers: swaggerServers
  })
  public async GraphTargets(
    @Param() params: FindInObjectParams,
    @Query("version") version?: string,
    @Query("$skip", OptionalParseIntPipe) skip?: number,
    @Query("$top", OptionalParseIntPipe) top?: number,
    @Query("$filter") filter?: string,
    @Query("storeLastWriteFilter", OptionalParseDatePipe)
    storeLastWriteFilter?: Date,
    @Query("dataObjectTypes") dataObjectTypes?: string,
    @Query("depth", OptionalParseIntPipe) depth?: number,
    @Query("includeSecondarySources", OptionalParseBoolPipe)
    includeSecondarySources?: boolean,
    @Query("countObjects", OptionalParseBoolPipe) countObjects = false,
    @Query("transactionId") transactionId?: string,
    @Req() request?: express.Request,
    @Res({ passthrough: true }) response?: express.Response
  ): Promise<ResourceGraphDto | null> {
    applyDeprecatedGraphRouteHeaders(request, response);
    logger.info(
      `Received request to graph targets for dataspace: ${params.dataspaceId}, type: ${params.dataObjectType}, guid: ${params.guid}`
    );
    const query = {
      top,
      skip,
      filter
    };
    const m = dataObjectTypeRegexp.exec(params.dataObjectType);
    const uri = EtpUri.createObjectUri(
      params.dataspaceId,
      m?.groups?.domainFamily ?? "",
      m?.groups?.domainVersion ?? "",
      m?.groups?.dataType ?? "",
      params.guid,
      version
    ).uri;
    let c = undefined;
    try {
      logger.info("Creating session...");
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request),
        undefined,
        transactionId,
        extractUserInfo(request)
      );
      logger.info("Session created successfully.");
      logger.info("Fetching target graph...");
      const graph = await graphResources(
        c,
        {
          uri,
          depth,
          dataObjectTypes: dataObjectTypes ? dataObjectTypes.split(",") : [],
          navigableEdges: "Both",
          includeSecondarySources
        },
        query,
        "targets",
        countObjects,
        storeLastWriteFilter
      );
      logger.info("Target graph fetched successfully.");
      if (!transactionId) {
        logger.info("Closing session...");
        await c.closeSession();
        logger.info("Session closed successfully.");
      }
      c = undefined;
      const result = sendGraph(skip, top, graph);
      logger.info("Processed target graph successfully.");
      return result;
    } catch (err) {
      logger.error(
        `Error occurred while graphing targets for dataspace ${params.dataspaceId}: ${err}`
      );
      if (!transactionId) {
        await c?.closeSession();
      }
      throw httpErrorFromEtpError(err);
    }
  }

  /**
   * List data objects referencing the given object
   *
   * @memberof ResourcesReadAPI
   */
  @Get(":dataspaceId/resources/:dataObjectType/:guid/sources")
  @ApiQuery(versionQueryParam)
  @ApiQuery(skipQueryParam)
  @ApiQuery(topQueryParam)
  @ApiQuery(filterQueryParam)
  @ApiQuery(storeLastWriteFilterQueryParam)
  @ApiQuery(dataObjectTypesQueryParam)
  @ApiQuery(depthQueryParam)
  @ApiQuery(edgesQueryParam)
  @ApiQuery(includeSecondaryTargetsQueryParam)
  @ApiQuery(countObjectsQueryParam)
  @ApiQuery(transactionIdQueryParam)
  @ApiOkResponse(resourceResponse)
  @ApiOperation({
    summary: "List sources (resources that reference this object)",
    description: `Flat list of resources that reference this object (e.g., Properties attached to a Representation). Follows relationships backward (child → parent).\n\n**depth**: 1 = immediate sources only, N = recursive.\n\n**List vs graph**: Set \`edges=true\` to also return the relationship edges (equivalent to the deprecated \`GET /graph/{type}/{guid}/sources\`).`,
    servers: swaggerServers
  })
  public async ListSources(
    @Param() params: FindInObjectParams,
    @Query("version") version?: string,
    @Query("$skip", OptionalParseIntPipe) skip?: number,
    @Query("$top", OptionalParseIntPipe) top?: number,
    @Query("$filter") filter?: string,
    @Query("storeLastWriteFilter", OptionalParseDatePipe)
    storeLastWriteFilter?: Date,
    @Query("dataObjectTypes") dataObjectTypes?: string,
    @Query("depth", OptionalParseIntPipe) depth?: number,
    @Query("edges", OptionalParseBoolPipe) edges = false,
    @Query("includeSecondaryTargets", OptionalParseBoolPipe)
    includeSecondaryTargets?: boolean,
    @Query("countObjects", OptionalParseBoolPipe) countObjects = false,
    @Query("transactionId") transactionId?: string,
    @Req() request?: express.Request
  ): Promise<ResourceDto[] | ResourceGraphDto | null> {
    logger.info(
      `Received request to list sources for dataspace: ${params.dataspaceId}, type: ${params.dataObjectType}, guid: ${params.guid}`
    );
    const query = {
      top,
      skip,
      filter
    };
    const m = dataObjectTypeRegexp.exec(params.dataObjectType);
    const uri = EtpUri.createObjectUri(
      params.dataspaceId,
      m?.groups?.domainFamily ?? "",
      m?.groups?.domainVersion ?? "",
      m?.groups?.dataType ?? "",
      params.guid,
      version
    ).uri;
    logger.debug(`Generated URI succesfully`);
    let c = undefined;
    try {
      logger.info("Creating session...");
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request),
        undefined,
        transactionId,
        extractUserInfo(request)
      );
      logger.info("Session created successfully.");
      logger.info(edges ? "Fetching source graph..." : "Fetching sources...");
      const findQuery = {
        uri,
        depth,
        dataObjectTypes: dataObjectTypes ? dataObjectTypes.split(",") : [],
        navigableEdges: "Both" as const,
        includeSecondaryTargets
      };
      let result: ResourceDto[] | ResourceGraphDto | null;
      if (edges) {
        const graph = await graphResources(
          c,
          findQuery,
          query,
          "sources",
          countObjects,
          storeLastWriteFilter
        );
        logger.info("Sources fetched successfully.");
        if (!transactionId) {
          logger.info("Closing session...");
          await c.closeSession();
          logger.info("Session closed successfully.");
        }
        c = undefined;
        result = sendGraph(skip, top, graph);
      } else {
        const resources = await findResources(
          c,
          findQuery,
          query,
          "sources",
          countObjects,
          storeLastWriteFilter
        );
        logger.info("Sources fetched successfully.");
        if (!transactionId) {
          logger.info("Closing session...");
          await c.closeSession();
          logger.info("Session closed successfully.");
        }
        c = undefined;
        result = sendResources(skip, top, resources);
      }
      logger.info("Processed sources successfully.");
      return result;
    } catch (err) {
      logger.error(
        `Error occurred while listing sources for dataspace ${params.dataspaceId}: ${err}`
      );
      if (!transactionId) {
        await c?.closeSession();
      }
      throw httpErrorFromEtpError(err);
    }
  }

  /**
   * Graph data objects referencing the given object
   * @param params - The parameters to find the object
   * @param skip - The number of items to skip
   * @param top - The number of items to return
   * @param filter - The filter to apply
   * @param storeLastWriteFilter - The last write time filter
   * @param dataObjectTypes - The data object types to filter
   * @param depth - The depth of the graph
   * @param includeSecondaryTargets - Include secondary targets
   * @param countObjects - If true, the source and target count will be computed for each resource
   * @param request - The express request
   *
   * @memberof ResourcesReadAPI
   */
  @Get(":dataspaceId/graph/:dataObjectType/:guid/sources")
  @ApiQuery(versionQueryParam)
  @ApiQuery(skipQueryParam)
  @ApiQuery(topQueryParam)
  @ApiQuery(filterQueryParam)
  @ApiQuery(storeLastWriteFilterQueryParam)
  @ApiQuery(dataObjectTypesQueryParam)
  @ApiQuery(depthQueryParam)
  @ApiQuery(includeSecondaryTargetsQueryParam)
  @ApiQuery(countObjectsQueryParam)
  @ApiQuery(transactionIdQueryParam)
  @ApiOkResponse(resourceResponse)
  @ApiOperation({
    deprecated: true,
    summary: "Deprecated → use GET …/resources/{type}/{guid}/sources?edges=true",
    description: `**Deprecated** - use \`GET /dataspaces/{id}/resources/{type}/{guid}/sources?edges=true\` instead, which returns the same nodes-and-edges graph. This route remains for M26 backward compatibility.\n\nGraph of resources that reference this object, including the relationship edges. Same traversal as List Sources but returns edge information.`,
    servers: swaggerServers
  })
  public async GraphSources(
    @Param() params: FindInObjectParams,
    @Query("version") version?: string,
    @Query("$skip", OptionalParseIntPipe) skip?: number,
    @Query("$top", OptionalParseIntPipe) top?: number,
    @Query("$filter") filter?: string,
    @Query("storeLastWriteFilter", OptionalParseDatePipe)
    storeLastWriteFilter?: Date,
    @Query("dataObjectTypes") dataObjectTypes?: string,
    @Query("depth", OptionalParseIntPipe) depth?: number,
    @Query("includeSecondaryTargets", OptionalParseBoolPipe)
    includeSecondaryTargets?: boolean,
    @Query("countObjects", OptionalParseBoolPipe) countObjects = false,
    @Query("transactionId") transactionId?: string,
    @Req() request?: express.Request,
    @Res({ passthrough: true }) response?: express.Response
  ): Promise<ResourceGraphDto | null> {
    applyDeprecatedGraphRouteHeaders(request, response);
    logger.info(
      `Received request to graph sources for dataspace: ${params.dataspaceId}, type: ${params.dataObjectType}, guid: ${params.guid}`
    );
    const query = {
      top,
      skip,
      filter
    };
    const m = dataObjectTypeRegexp.exec(params.dataObjectType);
    const uri = EtpUri.createObjectUri(
      params.dataspaceId,
      m?.groups?.domainFamily ?? "",
      m?.groups?.domainVersion ?? "",
      m?.groups?.dataType ?? "",
      params.guid,
      version
    ).uri;
    logger.debug(`Generated URI for graph sources successfully`);
    let c = undefined;
    try {
      logger.info("Creating session...");
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request),
        undefined,
        transactionId,
        extractUserInfo(request)
      );
      logger.info("Session created successfully.");
      logger.info("Fetching source graph...");
      const graph = await graphResources(
        c,
        {
          uri,
          depth,
          dataObjectTypes: dataObjectTypes ? dataObjectTypes.split(",") : [],
          navigableEdges: "Both",
          includeSecondaryTargets
        },
        query,
        "sources",
        countObjects,
        storeLastWriteFilter
      );
      logger.info("Source graph fetched successfully.");
      if (!transactionId) {
        logger.info("Closing session...");
        await c.closeSession();
        logger.info("Session closed successfully.");
      }
      c = undefined;
      const result = sendGraph(skip, top, graph);
      logger.info("Processed source graph successfully.");
      return result;
    } catch (err) {
      logger.error(
        `Error occurred while graphing sources for dataspace ${params.dataspaceId}: ${err}`
      );
      if (!transactionId) {
        await c?.closeSession();
      }
      throw httpErrorFromEtpError(err);
    }
  }

  /** Tombstones of a dataspace (`GET …/resources/all?deleted=true`), ETP Discovery `GetDeletedResources`. */
  private async listDeletedResources(
    params: FindInDataSpaceParams,
    storeLastWriteFilter?: Date,
    dataObjectTypes?: string,
    transactionId?: string,
    request?: express.Request
  ): Promise<DeletedResourceDto[]> {
    logger.info(
      `Received request to list deleted resources for dataspace: ${params.dataspaceId}`
    );
    let c;
    try {
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request),
        undefined,
        transactionId,
        extractUserInfo(request)
      );

      const dataspaceUri = EtpUri.createDataSpaceUri(params.dataspaceId).uri;
      const deleteTimeFilter = storeLastWriteFilter
        ? BigInt(storeLastWriteFilter.getTime()) * BigInt(1000)
        : null;

      const deleted = await c.getDeletedResources(
        dataspaceUri,
        dataObjectTypes ? dataObjectTypes.split(",") : [],
        deleteTimeFilter
      );

      if (!transactionId) {
        await c.closeSession();
      }
      c = undefined;

      return deleted.map(d => ({
        uri: d.uri,
        deletedTime: toDate(d.deletedTime),
        customData: toJSonCustomData(d.customData) ?? {}
      }));
    } catch (err) {
      logger.error(
        `Error listing deleted resources for dataspace ${params.dataspaceId}: ${err}`
      );
      if (!transactionId) {
        await c?.closeSession();
      }
      throw httpErrorFromEtpError(err);
    }
  }
}
