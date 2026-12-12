/*
 * Copyright 2024 Geosiris Technologies
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * `/vocab/{vocabulary}` - one route family for the stateless vocabulary
 * helpers (PWLS curve catalogue, seismic property kinds).
 *
 *  - `GET  /vocab/pwls`                       catalogue (JSON or SKOS RDF)
 *  - `GET  /vocab/pwls?mnemonic=GR`           resolve a mnemonic / property
 *  - `PUT  /vocab/pwls`                       load a vendor catalogue
 *  - `POST /vocab/pwls/validate`              validate curves
 *  - `GET  /vocab/seismic`                    canonical seismic kinds
 *  - `POST /vocab/seismic/validate`           validate seismic kinds
 */

import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res
} from "@nestjs/common";
import {
  ApiBody,
  ApiDefaultResponse,
  ApiExtraModels,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiQuery,
  ApiTags,
  ApiUnprocessableEntityResponse,
  getSchemaPath
} from "@nestjs/swagger";
import { IsIn } from "class-validator";
import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import type express from "express";

import { errorMessageSchema, swaggerServers } from "../ControllerUtils";
import { RDF_MIME_JSONLD, RDF_MIME_NTRIPLES, RDF_MIME_TURTLE } from "./RdfSerialization";
import { SEISMIC_PROPERTY_KINDS } from "../../builders/vocabulary";
import PwlsController, {
  CurveValidationRequestDto,
  CurveValidationResponseDto,
  PwlsResolveResultDto,
  VendorCatalogUploadDto
} from "./Pwls.handler";
import SeismicValidateController, {
  SeismicValidationRequestDto,
  SeismicValidationResponseDto
} from "../seismic.module/SeismicValidate.handler";

export const VOCABULARIES = ["pwls", "seismic"] as const;
export type Vocabulary = (typeof VOCABULARIES)[number];

export class VocabParams {
  @IsIn([...VOCABULARIES])
  vocabulary!: Vocabulary;
}

const pwls = new PwlsController();
const seismic = new SeismicValidateController();

function validateDto<T extends object>(cls: new () => T, body: unknown): T {
  const dto = plainToInstance(cls, body ?? {});
  const errors = validateSync(dto, { whitelist: true, forbidNonWhitelisted: true });
  if (errors.length > 0) {
    throw new BadRequestException(errors.flatMap(e => Object.values(e.constraints ?? {})));
  }
  return dto;
}

@ApiTags("Domain")
@ApiDefaultResponse(errorMessageSchema("Unknown Error", 500))
@ApiExtraModels(
  CurveValidationRequestDto,
  CurveValidationResponseDto,
  SeismicValidationRequestDto,
  SeismicValidationResponseDto,
  PwlsResolveResultDto,
  VendorCatalogUploadDto
)
@Controller("vocab")
export default class VocabController {
  @Get(":vocabulary")
  @ApiParam({ name: "vocabulary", enum: VOCABULARIES })
  @ApiProduces("application/json", RDF_MIME_TURTLE, RDF_MIME_JSONLD, RDF_MIME_NTRIPLES)
  @ApiQuery({ name: "mnemonic", required: false, description: "pwls: curve mnemonic to resolve (e.g. GR, NPHI, RHOB)" })
  @ApiQuery({ name: "property", required: false, description: "pwls: PWLS property name (e.g. 'bulk density') to resolve" })
  @ApiQuery({
    name: "include",
    required: false,
    enum: ["hierarchy"],
    description: "pwls resolve: add the PWLS v4 ancestry chain (`hierarchy`, `depth`)"
  })
  @ApiQuery({
    name: "vendor",
    required: false,
    description:
      "pwls resolve: vendor hint (`Company Name`, `Company Code` or a prefix such as `Halliburton`) that settles a " +
      "mnemonic several loaded vendor catalogs map differently"
  })
  @ApiQuery({
    name: "uom",
    required: false,
    description:
      "pwls resolve: declared unit of the curve; candidates whose quantity class is dimensionally incompatible are dropped"
  })
  @ApiQuery({
    name: "format",
    required: false,
    enum: ["turtle", "jsonld", "ntriples"],
    description: "pwls catalogue: RDF serialization to return (SKOS). Overrides the Accept header."
  })
  @ApiQuery({
    name: "mnemonics",
    required: false,
    type: Boolean,
    description: "pwls catalogue: include vendor mnemonics as skos:altLabel in RDF output (default true)."
  })
  @ApiOkResponse({
    description: "Vocabulary catalogue, or a resolved entry when `mnemonic`/`property` is given",
    schema: { oneOf: [{ $ref: getSchemaPath(PwlsResolveResultDto) }, { type: "object" }] }
  })
  @ApiOperation({
    summary: "Get a vocabulary (PWLS curve catalogue, seismic property kinds) or resolve one entry",
    description:
      "**Stateless helper (no dataspace, no auth).**\n\n" +
      "### pwls\n" +
      "Without `mnemonic`/`property`: returns the PWLS v4 catalogue - JSON lists the standard properties, " +
      "their QuantityClass and the load counts in `status` (properties, mnemonics, vendors); content-negotiate " +
      "(Accept or `format`) for a SKOS concept scheme in Turtle, JSON-LD or N-Triples.\n\n" +
      "With `mnemonic` (or `property`): resolves a vendor curve mnemonic to its PWLS property, QuantityClass and " +
      "OSDU PropertyType UUID; `include=hierarchy` adds the vendor-neutral ancestry chain (variable depth, PWLS v4 is a tree). " +
      "When several vendor catalogs are loaded and disagree, `matchedVia` is `ambiguous` with the `candidates`; pass " +
      "`vendor` and/or `uom` to settle it (`disambiguatedBy` tells which hint did).\n\n" +
      "### seismic\n" +
      "Returns the canonical seismic property kinds accepted by `POST /vocab/seismic/validate`.",
    security: [],
    servers: swaggerServers
  })
  public get(
    @Param() params: VocabParams,
    @Query("mnemonic") mnemonic?: string,
    @Query("property") propertyName?: string,
    @Query("include") include?: string,
    @Query("vendor") vendor?: string,
    @Query("uom") uom?: string,
    @Query("format") format?: string,
    @Query("mnemonics") mnemonics?: string,
    @Req() request?: express.Request,
    @Res({ passthrough: true }) response?: express.Response
  ): unknown {
    if (params.vocabulary === "seismic") {
      return { schemaVersion: "seismic-property-kinds", kinds: [...SEISMIC_PROPERTY_KINDS] };
    }
    if (mnemonic !== undefined || propertyName !== undefined) {
      return pwls.resolve(mnemonic, propertyName, include, { vendor, uom });
    }
    if (include !== undefined) {
      throw new BadRequestException({
        description: "`include` applies to a resolve: pass `mnemonic` or `property` with it"
      });
    }
    return pwls.getCatalog(format, mnemonics, request, response);
  }

  @Get(":vocabulary/skos")
  @ApiParam({ name: "vocabulary", enum: ["pwls"] })
  @ApiProduces(RDF_MIME_TURTLE, RDF_MIME_JSONLD, RDF_MIME_NTRIPLES)
  @ApiQuery({
    name: "format",
    required: false,
    enum: ["turtle", "jsonld", "ntriples"],
    description: "RDF serialization (default Turtle). Overrides the Accept header."
  })
  @ApiQuery({
    name: "mnemonics",
    required: false,
    enum: ["true", "false"],
    description: "Include vendor mnemonics as skos:altLabel (default true)."
  })
  @ApiOkResponse({ description: "SKOS concept scheme of the PWLS v4 property tree" })
  @ApiOperation({
    summary: "Get the PWLS vocabulary as a SKOS concept scheme (RDF only)",
    description:
      "**Stateless helper (no dataspace, no auth).** Always answers RDF: Turtle by default, " +
      "JSON-LD or N-Triples via `format` or `Accept`. Each PWLS property is a `skos:Concept` with " +
      "`skos:broader` to its parent (or `skos:topConceptOf` at the roots), its QuantityClass and OSDU PropertyType " +
      "UUID as `rddms:` literals, and vendor mnemonics as `skos:altLabel`. `GET /vocab/pwls` returns the same " +
      "scheme only when RDF is negotiated.",
    security: [],
    servers: swaggerServers
  })
  public getSkos(
    @Param() params: VocabParams,
    @Query("format") format?: string,
    @Query("mnemonics") mnemonics?: string,
    @Req() request?: express.Request,
    @Res({ passthrough: true }) response?: express.Response
  ): unknown {
    if (params.vocabulary !== "pwls") {
      throw new NotFoundException(`No SKOS scheme for vocabulary '${params.vocabulary}'`);
    }
    return pwls.getSkos(format, mnemonics, request, response);
  }

  @Put(":vocabulary")
  @ApiParam({ name: "vocabulary", enum: ["pwls"] })
  @ApiBody({ type: VendorCatalogUploadDto })
  @ApiOkResponse({
    description: "Catalog loaded",
    schema: {
      type: "object",
      properties: {
        added: { type: "number", example: 5000 },
        totalMnemonics: { type: "number", example: 35201 },
        vendors: { type: "array", items: { type: "string" }, example: ["Schlumberger", "Halliburton"] }
      }
    }
  })
  @ApiOperation({
    summary: "Load a vendor curve catalogue into the PWLS vocabulary",
    description:
      "**Process-wide helper (no dataspace, no auth).** Loads a PWLS v4 vendor curve catalog JSON (pwls-curve-catalog " +
      "`curve_mappings.json`, either column spelling). Catalogs are kept per vendor: a second vendor never shadows the first, " +
      "re-loading the same `Company Name` replaces its rows, and a mnemonic the vendors map differently resolves as " +
      "`ambiguous` unless a `vendor` / `uom` hint settles it. Only the Schlumberger catalog is bundled and auto-loaded; " +
      "no other vendor catalog ships with the client. Only `pwls` is writable.",
    security: [],
    servers: swaggerServers
  })
  public load(@Param() params: VocabParams, @Body() body: unknown): unknown {
    if (params.vocabulary !== "pwls") {
      throw new NotFoundException(`Vocabulary '${params.vocabulary}' is read-only`);
    }
    return pwls.loadCatalog(validateDto(VendorCatalogUploadDto, body));
  }

  @Post(":vocabulary/validate")
  @HttpCode(200)
  @ApiParam({ name: "vocabulary", enum: VOCABULARIES })
  @ApiQuery({
    name: "strict",
    required: false,
    type: Boolean,
    description: "seismic: when true, reject (422) if any kind is non-canonical instead of warning"
  })
  @ApiBody({
    schema: {
      oneOf: [{ $ref: getSchemaPath(CurveValidationRequestDto) }, { $ref: getSchemaPath(SeismicValidationRequestDto) }]
    },
    examples: {
      pwls: { value: { curves: [{ mnemonic: "GR", uom: "gAPI" }, { mnemonic: "RHOB", uom: "g/cm3" }] } },
      seismic: { value: { properties: [{ name: "AI", kind: "AI", uom: "kPa.s/m" }, { kind: "TWT", uom: "ms" }] } }
    }
  })
  @ApiOkResponse({
    description: "Validation results",
    schema: { oneOf: [{ $ref: getSchemaPath(CurveValidationResponseDto) }, { $ref: getSchemaPath(SeismicValidationResponseDto) }] }
  })
  @ApiUnprocessableEntityResponse(errorMessageSchema("seismic strict mode: one or more kinds are non-canonical", 422))
  @ApiOperation({
    summary: "Validate curves (pwls) or property kinds (seismic) against a vocabulary",
    description:
      "**Stateless helper (no dataspace, no auth).**\n\n" +
      "### pwls\n" +
      "Body `{ curves: [{ mnemonic, uom? }], vendor? }`. Checks each mnemonic against the PWLS catalog and loaded vendor catalogs; " +
      "returns the standard property, QuantityClass, PropertyType UUID and UOM warnings per curve. Multi-vendor collisions come " +
      "back `ambiguous` with `candidates` unless `vendor` or the curve `uom` settles them. The same function guards " +
      "`PUT /dataspaces/{id}/import/witsml` when `pwlsValidation` is `warn` or `reject`.\n\n" +
      "### seismic\n" +
      "Body `{ properties: [{ name?, kind, uom? }] }`. Canonicalises each seismic property kind against the vocabulary " +
      "(resolving aliases such as 'AI', 'RMS', 'TWT') and checks any supplied UOM. `?strict=true` rejects with 422.",
    security: [],
    servers: swaggerServers
  })
  public validate(
    @Param() params: VocabParams,
    @Body() body: unknown,
    @Query("strict") strict?: string
  ): CurveValidationResponseDto | SeismicValidationResponseDto {
    if (params.vocabulary === "seismic") {
      return seismic.validate(validateDto(SeismicValidationRequestDto, body), strict);
    }
    return pwls.validate(validateDto(CurveValidationRequestDto, body));
  }
}
