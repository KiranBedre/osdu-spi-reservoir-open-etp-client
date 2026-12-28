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
 * Geometry import lanes of `PUT /dataspaces/{id}/import/{kind}`:
 *
 *   - `crs`       idempotent CRS by identity / OSDU id (returns the uuid to use)
 *   - `points`    vendor ASCII → PointSetRepresentation
 *   - `polylines` vendor ASCII → PolylineSetRepresentation
 *   - `surface`   GOCAD TSurf  → TriangulatedSetRepresentation
 *
 * The text formats are the `GEOMETRY_FORMATS` registry (xyz, rms, petrel,
 * gocad); the CRS comes through `resolveCrs` (uuid | identity | OSDU id).
 * File-header facts (GOCAD ZPOSITIVE / AXIS_UNIT) are validated against the
 * resolved CRS — a mismatch is a 400, never a silent flip or a minted CRS.
 */

import { BadRequestException } from "@nestjs/common";
import { ApiBodyOptions, ApiOperationOptions } from "@nestjs/swagger";
import { SchemaObject } from "@nestjs/swagger/dist/interfaces/open-api-spec.interface";
import express from "express";

import { FindInDataSpaceParams, swaggerServers } from "../ControllerUtils";
import { executeBuiltWriteWith } from "../BuiltObjectWriter";
import { CrsInput, ResolvedCrs, resolveCrs } from "../CrsResolver";
import {
    BuiltObject,
    GEOMETRY_FORMAT_NAMES,
    GeometryFormatName,
    GeometryKind,
    ParsedGeometry,
    RESQML_VERSIONS,
    ResqmlVersion,
    buildPointSet,
    buildPolylineSet,
    buildTriangulatedSet,
    isGeometryFormat,
    isResqmlVersion,
    newUuid,
    normaliseUnit,
    parseGeometry
} from "../../builders";

// ---------------------------------------------------------------------------
// Body contracts
// ---------------------------------------------------------------------------

/** Body of `kind=points|polylines|surface`. */
export interface GeometryImportDto {
    title?: string;
    uuid?: string;
    version?: ResqmlVersion;
    hdfUuid?: string;
    crs: CrsInput;
    format?: GeometryFormatName;
    /** File content (UTF-8 text). */
    text: string;
    /** Z convention of a headerless file; checked against the CRS like a GOCAD `ZPOSITIVE`. */
    zPositive?: "depth" | "elevation";
    interpretationUuid?: string;
    interpretationType?: string;
    closed?: boolean;
    originator?: string;
}

const crsSchema: SchemaObject = {
    type: "object",
    description:
        "CRS the coordinates are expressed in. One of three shapes: `{ uuid }` (existing LocalDepth3dCrs/LocalTime3dCrs); " +
        "an identity `{ epsgProjected, epsgVertical?, boundCtEpsg?, domain?, xOffset?, yOffset?, zOffset?, arealRotationRad?, projectedUom?, verticalUom?, timeUom?, zIncreasingDownward? }` " +
        "whose deterministic uuid is looked up and written when absent; or OSDU ids `{ osduCrsId, osduVerticalCrsId? }` " +
        "(`Projected:EPSG::25832`, `BoundProjected:EPSG::23031_EPSG::1612`, `Vertical:EPSG::5714`, bare or fully qualified) parsed to that identity.",
    properties: {
        uuid: { type: "string" },
        osduCrsId: { type: "string", example: "Projected:EPSG::23031" },
        osduVerticalCrsId: { type: "string", example: "Vertical:EPSG::5714" },
        epsgProjected: { type: "integer", example: 23031 },
        epsgVertical: { type: "integer", example: 5714 },
        boundCtEpsg: { type: "integer", description: "Datum-transform (CT) EPSG code for legacy datums (ED50 → WGS84 = 1612)." },
        domain: { type: "string", enum: ["depth", "time"], description: "Default depth." },
        title: { type: "string" },
        version: { type: "string", enum: [...RESQML_VERSIONS] },
        xOffset: { type: "number" }, yOffset: { type: "number" }, zOffset: { type: "number" },
        arealRotationRad: { type: "number" },
        projectedAxisOrder: { type: "string" },
        projectedUom: { type: "string", example: "m" }, verticalUom: { type: "string", example: "m" }, timeUom: { type: "string", example: "ms" },
        zIncreasingDownward: { type: "boolean", description: "Default true." },
        projectedCrsName: { type: "string" }, verticalCrsName: { type: "string" },
        originator: { type: "string" }
    }
};

const geometryBodySchema = (kind: GeometryKind): SchemaObject => ({
    type: "object",
    required: ["crs", "text"],
    properties: {
        title: { type: "string", description: "Citation title (defaults to the object name in the file, else the format name)." },
        uuid: { type: "string", description: "Representation Uuid (generated when omitted)." },
        version: { type: "string", enum: [...RESQML_VERSIONS], description: "RESQML version (default 2.0.1)." },
        hdfUuid: { type: "string", description: "HDF proxy the arrays hang off (generated and written when omitted)." },
        crs: crsSchema,
        format: { type: "string", enum: [...GEOMETRY_FORMAT_NAMES], description: "Text format; detected from the content when omitted." },
        text: { type: "string", description: "The file content." },
        zPositive: { type: "string", enum: ["depth", "elevation"], description: "Z convention of a headerless file (checked against the CRS)." },
        interpretationUuid: { type: "string", description: "Interpretation this representation represents (optional)." },
        interpretationType: { type: "string" },
        ...(kind === "polylines" ? { closed: { type: "boolean", description: "Closed polylines (polygons). Default false." } } : {}),
        originator: { type: "string" }
    }
});

const petrelExample =
    "# Petrel Points with attributes\n# Unit in X and Y direction: m\n# Unit in depth: m\nVERSION 1\nBEGIN HEADER\nX\nY\nZ\nEND HEADER\n" +
    "456100.0 5930200.0 1612.5\n456125.0 5930200.0 1614.1\n456150.0 5930200.0 1615.8\n";
const rmsExample = "456100 5930200 1612.5\n456125 5930210 1614.1\n999 999 999\n456300 5930400 1620.0\n456325 5930410 1621.2\n999 999 999\n";
const tsurfExample =
    "GOCAD TSurf 1\nHEADER {\nname: Top Volantis\n}\nGOCAD_ORIGINAL_COORDINATE_SYSTEM\nNAME Default\nAXIS_NAME \"X\" \"Y\" \"Z\"\nAXIS_UNIT \"m\" \"m\" \"m\"\nZPOSITIVE Depth\nEND_ORIGINAL_COORDINATE_SYSTEM\n" +
    "TFACE\nVRTX 1 456100 5930200 1612.5\nVRTX 2 456200 5930200 1613.0\nVRTX 3 456150 5930300 1614.2\nVRTX 4 456250 5930300 1615.1\nTRGL 1 2 3\nTRGL 2 4 3\nEND\n";

const exampleCrs = { osduCrsId: "Projected:EPSG::23031", osduVerticalCrsId: "Vertical:EPSG::5714" };

export const pointsBody: ApiBodyOptions = {
    description: "Point set from Petrel / RMS / GOCAD VSet / plain XYZ text; `crs` by uuid, identity or OSDU id.",
    schema: { ...geometryBodySchema("points"), example: { title: "Top Volantis picks", crs: exampleCrs, format: "petrel", text: petrelExample } }
};
export const polylinesBody: ApiBodyOptions = {
    description: "Polyline set (fault sticks / polygons) from IRAP-classic (RMS, Petrel) `999 999 999`-separated text or GOCAD PLine.",
    schema: { ...geometryBodySchema("polylines"), example: { title: "F1 sticks", crs: exampleCrs, format: "rms", text: rmsExample, closed: false } }
};
export const surfaceBody: ApiBodyOptions = {
    description: "Triangulated surface from GOCAD TSurf (VRTX/PVRTX/ATOM + TRGL).",
    schema: { ...geometryBodySchema("surface"), example: { crs: exampleCrs, format: "gocad", text: tsurfExample } }
};
export const crsBody: ApiBodyOptions = {
    description: "CRS identity or OSDU CRS ids (the `crs` object of the geometry kinds, without `uuid`). Idempotent: same identity ⇒ same uuid.",
    schema: {
        ...crsSchema,
        example: { osduCrsId: "BoundProjected:EPSG::23031_EPSG::1612", osduVerticalCrsId: "Vertical:EPSG::5714", domain: "depth", projectedCrsName: "ED50 / UTM zone 31N", verticalCrsName: "MSL depth" }
    }
};

const crsText =
    "**`crs` object of `points` / `polylines` / `surface`**: `{ uuid }` must already be a LocalDepth3dCrs/LocalTime3dCrs in the dataspace; an identity (`epsgProjected`, …) or " +
    "OSDU ids (`osduCrsId`/`osduVerticalCrsId`) resolve to a deterministic uuid (uuid v5 over the canonical identity) that is looked up and written when absent, " +
    "so repeated imports share one CRS. The response echoes the resolved `crs` (`uuid`, `created`, OSDU ids, completeness). " +
    "File header facts are **validated** against the CRS, never used to create one: GOCAD `ZPOSITIVE` (or the body `zPositive`) must agree with `ZIncreasingDownward`, " +
    "and GOCAD `AXIS_UNIT` / Petrel unit comments must agree with `ProjectedUom`/`VerticalUom` — otherwise 400.";

export const pointsDoc: ApiOperationOptions = {
    summary: "Put a point set from vendor ASCII (Petrel, RMS, GOCAD VSet, XYZ)",
    description:
        "Parses `text` with the named `format` (or detects it) and writes one `PointSetRepresentation` (explicit XYZ node patch) with its array. " +
        "Formats: `xyz` generic columns, `rms` RMS/Roxar internal points, `petrel` Points-with-attributes (X/Y/Z columns located by header name), " +
        "`gocad` VSet (VRTX/PVRTX/ATOM). A file carrying IRAP `999 999 999` terminators is a polyline file — use `kind=polylines`. CRS rules: see `crs`.",
    servers: swaggerServers
};
export const polylinesDoc: ApiOperationOptions = {
    summary: "Put a polyline set from vendor ASCII (IRAP classic lines, Petrel polygons, GOCAD PLine)",
    description:
        "Writes one `PolylineSetRepresentation` (points + node-count-per-polyline arrays). Polylines are delimited by IRAP `999 999 999` rows " +
        "(`rms`, `petrel`, `xyz`) or by GOCAD `ILINE` blocks with `SEG` chains (`gocad`). `closed: true` marks polygons. CRS rules: see `crs`.",
    servers: swaggerServers
};
export const surfaceDoc: ApiOperationOptions = {
    summary: "Put a triangulated surface from GOCAD TSurf",
    description:
        "Writes one `TriangulatedSetRepresentation` (single TrianglePatch: nodes + 0-based triangle topology) from a GOCAD TSurf; several TSurf objects in one " +
        "file are merged into the patch. Regular grids (IRAP classic grid, ZMAP) are not text-lane formats; write a `Grid2dRepresentation` through `PUT /resources`. CRS rules: see `crs`.",
    servers: swaggerServers
};
export const crsDoc: ApiOperationOptions = {
    summary: "Put (or find) a CRS by identity or OSDU CRS id",
    description:
        "Convenience lane for the `crs` object the geometry kinds take: resolves an identity or OSDU CRS ids to the deterministic uuid, writes the " +
        "`LocalDepth3dCrs`/`LocalTime3dCrs` when that uuid is absent and answers `{ uuid, created, osdu, osduCrsId, osduVerticalCrsId, completeness }`. " +
        "`osdu` is the `LocalModelCompoundCrs:1.3.0` geodetic field set the manifest will carry; `completeness` names the identity fields still missing " +
        "for a non-hollow record. List existing CRSs with `GET /dataspaces/{dataspaceId}/info?include=crs`.\n\n" + crsText,
    servers: swaggerServers
};

// ---------------------------------------------------------------------------
// Header-vs-CRS validation
// ---------------------------------------------------------------------------

/** Reject file-declared Z convention / units that contradict the resolved CRS. */
export function checkHeaderAgainstCrs(parsed: ParsedGeometry, crs: ResolvedCrs, zPositive?: "depth" | "elevation"): void {
    const declared = parsed.header.zPositive ?? zPositive;
    if (declared) {
        const fileDown = declared === "depth";
        if (fileDown !== crs.identity.zIncreasingDownward) {
            throw new BadRequestException({
                description:
                    `file Z convention is ${declared} (Z increases ${fileDown ? "downward" : "upward"}) but CRS ${crs.uuid} has ` +
                    `ZIncreasingDownward=${crs.identity.zIncreasingDownward}; pick a CRS with the file's convention (crs identity zIncreasingDownward=${fileDown})`
            });
        }
    }
    const units = parsed.header.axisUnits;
    if (units && units.length >= 3) {
        const [ux, uy, uz] = units.map(normaliseUnit);
        const want = normaliseUnit(crs.identity.projectedUom);
        const wantZ = normaliseUnit(crs.domain === "time" ? crs.identity.timeUom ?? "ms" : crs.identity.verticalUom);
        const bad: string[] = [];
        if (ux !== want || uy !== want) bad.push(`XY ${ux}/${uy} vs CRS ProjectedUom ${want}`);
        if (uz !== wantZ) bad.push(`Z ${uz} vs CRS ${crs.domain === "time" ? "TimeUom" : "VerticalUom"} ${wantZ}`);
        if (bad.length) {
            throw new BadRequestException({ description: `file axis units contradict CRS ${crs.uuid}: ${bad.join("; ")}` });
        }
    }
}

// ---------------------------------------------------------------------------
// Lane
// ---------------------------------------------------------------------------

const KIND_ACCEPTS: Record<GeometryKind, ReadonlySet<GeometryKind>> = {
    points: new Set<GeometryKind>(["points", "polylines", "surface"]), // any node cloud can be a point set
    polylines: new Set<GeometryKind>(["polylines"]),
    surface: new Set<GeometryKind>(["surface"])
};

export default class GeometryImportAPI {
    /** `kind=crs`: resolve/write a CRS by identity or OSDU id. */
    public async putCrs(
        body: CrsInput,
        params: FindInDataSpaceParams,
        transactionId?: string,
        request?: express.Request
    ): Promise<Record<string, unknown>> {
        if (body && typeof body === "object" && "uuid" in body) {
            throw new BadRequestException({ description: "kind=crs takes an identity or OSDU ids, not a uuid (a uuid is already resolved)" });
        }
        return executeBuiltWriteWith(request, params.dataspaceId, transactionId, "crs", async c => {
            const crs = await resolveCrs(c, params.dataspaceId, body);
            const { part, ...summary } = crs;
            return { parts: part ? [part] : [], extra: summary as unknown as Record<string, unknown> };
        });
    }

    /** `kind=points|polylines|surface`: parse the text, resolve the CRS, build and write. */
    public async putGeometry(
        kind: GeometryKind,
        body: GeometryImportDto,
        params: FindInDataSpaceParams,
        transactionId?: string,
        request?: express.Request
    ): Promise<Record<string, unknown>> {
        if (!body || typeof body.text !== "string" || !body.text.trim()) {
            throw new BadRequestException({ description: "body.text (file content) is required" });
        }
        if (body.crs === undefined) {
            throw new BadRequestException({ description: "body.crs is required: { uuid } | { epsgProjected, … } | { osduCrsId, … }" });
        }
        if (body.format !== undefined && !isGeometryFormat(body.format)) {
            throw new BadRequestException({ description: `format must be one of ${GEOMETRY_FORMAT_NAMES.join(", ")} (got "${String(body.format)}")` });
        }
        if (body.version !== undefined && !isResqmlVersion(body.version)) {
            throw new BadRequestException({ description: `version must be one of ${RESQML_VERSIONS.join(", ")} (got "${String(body.version)}")` });
        }
        let parsed: ParsedGeometry;
        try {
            parsed = parseGeometry(body.text, body.format);
        } catch (err) {
            throw new BadRequestException({ description: `cannot parse ${body.format ?? "geometry"} text: ${(err as Error).message}` });
        }
        if (!KIND_ACCEPTS[kind].has(parsed.kind)) {
            throw new BadRequestException({
                description: `${parsed.format} text holds ${parsed.kind}, which kind=${kind} cannot represent; use kind=${parsed.kind}`
            });
        }

        return executeBuiltWriteWith(request, params.dataspaceId, transactionId, kind, async c => {
            const crs = await resolveCrs(c, params.dataspaceId, body.crs, { version: body.version });
            checkHeaderAgainstCrs(parsed, crs, body.zPositive);
            const hdfUuid = body.hdfUuid ?? newUuid();
            const common = {
                uuid: body.uuid,
                title: body.title ?? parsed.name ?? `${parsed.format} ${kind}`,
                hdfUuid,
                crsUuid: crs.uuid,
                crsType: crs.crsType,
                version: body.version,
                interpretationUuid: body.interpretationUuid,
                interpretationType: body.interpretationType,
                originator: body.originator
            };
            let built: BuiltObject;
            switch (kind) {
                case "points":
                    built = buildPointSet({ ...common, points: parsed.points });
                    break;
                case "polylines":
                    built = buildPolylineSet({ ...common, polylines: parsed.polylines as number[][], closed: body.closed });
                    break;
                case "surface":
                    built = buildTriangulatedSet({ ...common, points: parsed.points, triangles: parsed.triangles as number[] });
                    break;
            }
            const { part, ...crsSummary } = crs;
            return {
                parts: part ? [part, built] : [built],
                extra: {
                    uuid: String(built.object.Uuid),
                    type: String(built.object.$type),
                    hdfUuid,
                    format: parsed.format,
                    nodeCount: parsed.points.length / 3,
                    ...(parsed.polylines ? { polylineCount: parsed.polylines.length } : {}),
                    ...(parsed.triangles ? { triangleCount: parsed.triangles.length / 3 } : {}),
                    crs: crsSummary
                } as Record<string, unknown>
            };
        });
    }
}
