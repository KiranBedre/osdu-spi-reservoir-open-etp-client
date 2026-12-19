// ============================================================================
// Copyright 2019-2026 Open ETP Client contributors. All rights reserved.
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

/**
 * One route for every domain payload a dataspace can take:
 * `PUT /dataspaces/{dataspaceId}/import/{kind}`.
 *
 * The `kind` path segment selects the lane; each lane keeps its own handler
 * class (WITSML store, trajectory derivation, Wellbore DDMS log copy, marker
 * frame builder, seismic bin grid builder, CRS resolver, vendor-ASCII geometry
 * parsers) and its own body contract, which this controller documents as one
 * `oneOf` body with an example per kind.
 */

import {
    BadRequestException,
    Body,
    Controller,
    HttpCode,
    Param,
    Put,
    Query,
    Req,
    UseGuards
} from "@nestjs/common";
import {
    ApiBearerAuth,
    ApiBody,
    ApiExtraModels,
    ApiForbiddenResponse,
    ApiHeader,
    ApiInternalServerErrorResponse,
    ApiNotFoundResponse,
    ApiOperation,
    ApiParam,
    ApiQuery,
    ApiTags,
    ApiUnprocessableEntityResponse,
    getSchemaPath
} from "@nestjs/swagger";
import { SchemaObject } from "@nestjs/swagger/dist/interfaces/open-api-spec.interface";
import { plainToInstance } from "class-transformer";
import { IsIn, validateSync } from "class-validator";
import express from "express";

import {
    FindInDataSpaceParams,
    HasBearerGuard,
    HasDataPartitionGuard,
    errorMessageSchema,
    partitionPattern,
    patternString,
    swaggerServers,
    transactionIdQueryParam
} from "../ControllerUtils";
import { RESQML_VERSIONS, SeismicBinGridSpec, SeismicHorizonSpec, WellboreMarkerFrameSpec } from "../../builders";
import WitsmlController, { WitsmlStoreDto, witsmlBody, witsmlDoc } from "../witsml.module/Witsml.handler";
import { CurveValidationResultEntry } from "../read-etp.module/Pwls.handler";
import SeismicAPI, { binGridBody, binGridDoc } from "../seismic.module/SeismicBinGrid.handler";
import SeismicHorizonAPI, { horizonBody, horizonDoc } from "../seismic.module/SeismicHorizon.handler";
import GeometryImportAPI, {
    GeometryImportDto,
    crsBody,
    crsDoc,
    pointsBody,
    pointsDoc,
    polylinesBody,
    polylinesDoc,
    surfaceBody,
    surfaceDoc
} from "../geometry.module/GeometryImport.handler";
import { CrsInput } from "../CrsResolver";
import WellTrajectoryAPI, { TrajectoryBodyDto, trajectoryBody, trajectoryDoc } from "./WellTrajectory.handler";
import WellLogImportAPI, { WellLogImportDto, wellLogBody, wellLogDoc } from "./WellLogImport.handler";
import WellWriteAPI, { markersBody, markersDoc } from "./WellMarkers.handler";

const partitionId = process.env.DATA_PARTITION_ID ?? "data-partition-id";

/** Payload kinds grouped by topic — general lanes first, then the well, seismic and geometry workflows (in workflow order). */
export const IMPORT_TOPICS = [
    { topic: "General", kinds: ["witsml", "crs"] },
    { topic: "Wells", kinds: ["trajectory", "logs", "markers"] },
    { topic: "Seismic", kinds: ["bingrid", "horizon"] },
    { topic: "Geometry", kinds: ["points", "polylines", "surface"] }
] as const;
export const IMPORT_KINDS = IMPORT_TOPICS.flatMap(t => t.kinds);
export type ImportKind = (typeof IMPORT_TOPICS)[number]["kinds"][number];

export class ImportParams extends FindInDataSpaceParams {
    @IsIn([...IMPORT_KINDS])
    kind!: ImportKind;
}

/** Strip the per-route noise from a hoisted ApiOperation description so it reads as a section. */
function section(kind: ImportKind, doc: { summary?: string; description?: string }): string {
    return `### \`${kind}\` — ${doc.summary ?? ""}\n\n${doc.description ?? ""}`;
}

const bodySchema = (b: HoistedBody, title: string): SchemaObject =>
    b.schema ? ({ title, ...b.schema } as SchemaObject) : ({ title, $ref: getSchemaPath(b.type as never) } as unknown as SchemaObject);

/** Shape of the `@ApiBody` options hoisted out of the lane handlers. */
interface HoistedBody {
    description?: string;
    schema?: SchemaObject & { example?: unknown };
    type?: unknown;
    examples?: Record<string, { value: unknown }>;
}
const bodies: Record<ImportKind, HoistedBody> = {
    witsml: witsmlBody as HoistedBody,
    trajectory: trajectoryBody as HoistedBody,
    logs: wellLogBody as HoistedBody,
    markers: markersBody as HoistedBody,
    bingrid: binGridBody as HoistedBody,
    horizon: horizonBody as HoistedBody,
    crs: crsBody as HoistedBody,
    points: pointsBody as HoistedBody,
    polylines: polylinesBody as HoistedBody,
    surface: surfaceBody as HoistedBody
};
const docs: Record<ImportKind, { summary?: string; description?: string }> = {
    witsml: witsmlDoc,
    trajectory: trajectoryDoc,
    logs: wellLogDoc,
    markers: markersDoc,
    bingrid: binGridDoc,
    horizon: horizonDoc,
    crs: crsDoc,
    points: pointsDoc,
    polylines: polylinesDoc,
    surface: surfaceDoc
};

/** Render one block per topic, `render` producing the per-kind entry. */
const byTopic = (render: (kind: ImportKind) => string, join: string, heading: (topic: string) => string): string =>
    IMPORT_TOPICS.map(t => heading(t.topic) + t.kinds.map(render).join(join)).join("\n\n");

/**
 * `PUT /dataspaces/{dataspaceId}/import/{kind}`
 *
 * @export
 * @class DomainImportAPI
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
@ApiTags("Domain")
@ApiExtraModels(WitsmlStoreDto, CurveValidationResultEntry)
@ApiForbiddenResponse(errorMessageSchema("Forbidden", 403))
@ApiNotFoundResponse(errorMessageSchema("Not found", 404))
@ApiUnprocessableEntityResponse({
    description:
        "`witsml` with `pwlsValidation: reject` (or `RDMS_PWLS_VALIDATION=reject`): one or more declared curve mnemonics are " +
        "unknown to the PWLS catalog and the loaded vendor catalogs; nothing was written.",
    schema: {
        type: "object",
        properties: {
            statusCode: { type: "number", example: 422 },
            error: { type: "string", example: "Unprocessable Entity" },
            message: { type: "string", example: "PWLS validation rejected 2 unknown mnemonic(s): POR(DEN), RES(DI)" },
            unknownMnemonics: { type: "array", items: { type: "string" }, example: ["POR(DEN)", "RES(DI)"] },
            ambiguousMnemonics: { type: "array", items: { type: "string" }, example: [] },
            results: { type: "array", items: { $ref: getSchemaPath(CurveValidationResultEntry) } }
        }
    }
})
@ApiInternalServerErrorResponse(errorMessageSchema(`Unknown Error`, 500))
@Controller("dataspaces/:dataspaceId/import")
export default class DomainImportAPI {
    private readonly witsml = new WitsmlController();
    private readonly trajectory = new WellTrajectoryAPI();
    private readonly logs = new WellLogImportAPI();
    private readonly markers = new WellWriteAPI();
    private readonly bingrid = new SeismicAPI();
    private readonly horizon = new SeismicHorizonAPI();
    private readonly geometry = new GeometryImportAPI();

    @Put(":kind")
    @HttpCode(200)
    @ApiParam({
        name: "kind",
        enum: [...IMPORT_KINDS],
        description:
            "Payload kind. General: `witsml` (Well/Wellbore anchors and any WITSML 2.1 object, XML or JSON), " +
            "`crs` (find-or-create a LocalDepth3dCrs/LocalTime3dCrs by identity or OSDU CRS id). " +
            "Wells: `trajectory` (WITSML trajectory inline or a Wellbore DDMS record → RESQML representation), " +
            "`logs` (Wellbore DDMS WellLog → WITSML ChannelSet), `markers` (RESQML marker frame). " +
            "Seismic: `bingrid` (OSDU P6/98 SeismicBinGrid → RESQML lattice), " +
            "`horizon` (SeismicHorizon picks as a role-tagged column table → RESQML horizon graph). " +
            "Geometry: `points` / `polylines` / `surface` (Petrel, RMS, GOCAD, XYZ text → PointSet / PolylineSet / TriangulatedSet representation)."
    })
    @ApiQuery(transactionIdQueryParam)
    @ApiQuery({
        name: "version",
        required: false,
        enum: [...RESQML_VERSIONS],
        description: "`bingrid`, `horizon` and the geometry kinds: RESQML version override (falls back to the body's `version`)."
    })
    @ApiBody({
        description:
            "Body shape depends on `kind` (see the schemas and the example per kind):\n\n" +
            byTopic(
                kind => `- **${kind}** — ${bodies[kind].description ?? ""}`,
                "\n",
                topic => `**${topic}**\n\n`
            ),
        schema: {
            oneOf: IMPORT_KINDS.map(kind => bodySchema(bodies[kind], kind))
        },
        examples: {
            witsml: {
                summary: "kind=witsml — Well + Wellbore anchors (JSON)",
                value: {
                    json: [
                        { $type: "witsml21.Well", Uuid: "2b8f1c5e-9d34-4a7e-b016-7c3e5f0a9d21", SchemaVersion: "2.1", Citation: { Title: "55/33", Originator: "RDDMS Well API", Creation: "2026-01-15T09:30:00Z", Format: "etpclient" } },
                        { $type: "witsml21.Wellbore", Uuid: "f8158c5d-1265-429b-89ce-ea60bee1274c", SchemaVersion: "2.1", Citation: { Title: "55/33-1", Originator: "RDDMS Well API", Creation: "2026-01-15T09:30:00Z", Format: "etpclient" }, Well: { $type: "eml23.DataObjectReference", Uuid: "2b8f1c5e-9d34-4a7e-b016-7c3e5f0a9d21", QualifiedType: "witsml21.Well", Title: "55/33" } }
                    ]
                }
            },
            crs: { summary: "kind=crs — find-or-create a CRS from OSDU CRS ids", value: bodies.crs.schema?.example },
            trajectory: { summary: "kind=trajectory — WITSML trajectory inline", value: bodies.trajectory.examples?.inline.value },
            trajectoryWdms: { summary: "kind=trajectory — copy from the Wellbore DDMS", value: bodies.trajectory.examples?.wdms.value },
            logs: { summary: "kind=logs — copy a WellLog from the Wellbore DDMS", value: bodies.logs.schema?.example },
            markers: { summary: "kind=markers — marker frame on a trajectory", value: bodies.markers.schema?.example },
            bingrid: { summary: "kind=bingrid — OSDU P6/98 SeismicBinGrid", value: bodies.bingrid.schema?.example },
            horizon: { summary: "kind=horizon — SeismicHorizon picks (column table)", value: bodies.horizon.schema?.example },
            points: { summary: "kind=points — Petrel points file", value: bodies.points.schema?.example },
            polylines: { summary: "kind=polylines — RMS/IRAP 999-separated lines", value: bodies.polylines.schema?.example },
            surface: { summary: "kind=surface — GOCAD TSurf", value: bodies.surface.schema?.example }
        }
    })
    @ApiOperation({
        summary: "Put a domain payload (WITSML, CRS; trajectory, logs, markers; bin grid, horizon; points, polylines, surface)",
        description:
            "Single write route for the well, seismic and geometry lanes. The `kind` segment picks the handler; the body is that kind's contract. " +
            "Every kind writes in one transaction (the caller's `transactionId` or an internal one) and answers 200 with the UUIDs it produced.\n\n" +
            "**Well workflow order**: `witsml` (Well + Wellbore) → `trajectory` → `logs` → `markers`; `POST …/log-structure/align` co-indexes curves afterwards. " +
            "**Seismic order**: `bingrid` (needs a CRS) → `horizon` (picks referencing the bin grid). " +
            "`bingrid`, `points`, `polylines` and `surface` are independent and only need a CRS — pass an existing uuid, or an identity / OSDU CRS id that " +
            "`crs` resolves (and writes once) for you.\n\n" +
            byTopic(kind => section(kind, docs[kind]), "\n\n", topic => `## ${topic}\n\n`),
        servers: swaggerServers
    })
    public async put(
        @Param() params: ImportParams,
        @Body() body: Record<string, unknown>,
        @Query("transactionId") transactionId?: string,
        @Query("version") version?: string,
        @Req() request?: express.Request
    ): Promise<Record<string, unknown>> {
        const scoped: FindInDataSpaceParams = { dataspaceId: params.dataspaceId };
        switch (params.kind) {
            case "witsml": {
                // The path names the dataspace; a body `dataspace` is tolerated
                // only when it agrees (legacy /witsml/store payloads).
                if (body.dataspace !== undefined && body.dataspace !== params.dataspaceId) {
                    throw new BadRequestException({
                        description: `body.dataspace '${String(body.dataspace)}' contradicts the path dataspace '${params.dataspaceId}'`
                    });
                }
                const dto = plainToInstance(WitsmlStoreDto, { ...body, dataspace: params.dataspaceId });
                const errors = validateSync(dto, { whitelist: true, forbidNonWhitelisted: true });
                if (errors.length > 0) {
                    throw new BadRequestException({
                        description: errors.flatMap(e => Object.values(e.constraints ?? {})).join("; ")
                    });
                }
                return this.witsml.putWitsmlObjects(dto, request as express.Request, transactionId) as Promise<Record<string, unknown>>;
            }
            case "trajectory":
                return this.trajectory.putTrajectory(body as unknown as TrajectoryBodyDto, scoped, transactionId, request);
            case "logs":
                return this.logs.importWellLog(body as unknown as WellLogImportDto, scoped, transactionId, request);
            case "markers":
                return this.markers.putMarkers(body as unknown as WellboreMarkerFrameSpec, scoped, transactionId, request);
            case "bingrid":
                return this.bingrid.put(scoped, body as unknown as SeismicBinGridSpec, transactionId, version, request);
            case "horizon":
                return this.horizon.put(scoped, body as unknown as SeismicHorizonSpec, transactionId, version, request);
            case "crs":
                return this.geometry.putCrs(body as unknown as CrsInput, scoped, transactionId, request);
            case "points":
            case "polylines":
            case "surface": {
                const dto = body as unknown as GeometryImportDto;
                if (version !== undefined && dto.version === undefined) {
                    dto.version = version as GeometryImportDto["version"];
                }
                return this.geometry.putGeometry(params.kind, dto, scoped, transactionId, request);
            }
            default:
                throw new BadRequestException({
                    description: `kind must be one of ${IMPORT_KINDS.join(", ")} (got "${String(params.kind)}")`
                });
        }
    }
}
