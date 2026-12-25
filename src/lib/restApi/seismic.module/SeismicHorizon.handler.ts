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
 * Seismic horizon picks write route: `PUT /dataspaces/{id}/import/horizon`.
 *
 * The lightweight horizon ingestion contract: a geophysics app that only
 * writes OSDU `SeismicHorizon` + `SeismicBinGrid` posts its picks as a
 * role-tagged column table (the JSON points profile; a header-less vendor
 * `.dat` becomes this body by applying a `.cbt` column template client-side,
 * e.g. `geoconverter ingest-horizon`). The gateway builds the RESQML
 * horizon graph with `buildSeismicHorizon` and writes it in one transaction.
 */

import { BadRequestException } from "@nestjs/common";
import { ApiBodyOptions, ApiOperationOptions } from "@nestjs/swagger";
import { SchemaObject } from "@nestjs/swagger/dist/interfaces/open-api-spec.interface";
import express from "express";

import { FindInDataSpaceParams, swaggerServers } from "../ControllerUtils";
import { executeBuiltWrite } from "../BuiltObjectWriter";
import {
    ATTRIBUTE_ROLE_PREFIX,
    HORIZON_COLUMN_ROLES,
    RESQML_VERSIONS,
    ResqmlVersion,
    SeismicHorizonSpec,
    buildSeismicHorizon,
    isResqmlVersion
} from "../../builders";

const horizonBodySchema = {
    type: "object",
    required: ["title", "crsUuid", "columns", "rows"],
    properties: {
        title: { type: "string", description: "Citation title (OSDU SeismicHorizon `Name`)." },
        uuid: { type: "string", description: "PointSetRepresentation Uuid (generated when omitted)." },
        version: { type: "string", enum: [...RESQML_VERSIONS], description: "RESQML version (default 2.0.1)." },
        crsUuid: { type: "string", description: "CRS (LocalDepth3dCrs/LocalTime3dCrs) the picks are expressed in." },
        crsType: { type: "string", description: "CRS object type; defaults from domain." },
        domain: { type: "string", enum: ["depth", "time"], description: "Vertical domain of z (OSDU SeismicDomainTypeID). Default depth." },
        originator: { type: "string" },
        hdfUuid: { type: "string", description: "HDF proxy the arrays hang off (default derived from the representation uuid). Written automatically when absent." },
        undefined: { type: "number", description: "Vendor null sentinel (-999.25, 1e30, ...); rows whose x/y/z equal it are dropped." },
        columns: {
            type: "array",
            description: `Column declarations in row order. Roles: ${HORIZON_COLUMN_ROLES.join(", ")}, ${ATTRIBUTE_ROLE_PREFIX}<name>.`,
            items: {
                type: "object",
                required: ["name"],
                properties: {
                    name: { type: "string" },
                    role: { type: "string", description: "Defaults to `name`." },
                    uom: { type: "string", description: "Unit of the column (attributes default to Euc)." },
                    kind: { type: "string", description: "Property kind override for attribute columns." }
                }
            }
        },
        rows: { type: "array", items: { type: "array", items: { type: "number" } }, description: "Row-major values, one per column." },
        binGridUuid: { type: "string", description: "Existing bin grid Grid2dRepresentation (from `import/bingrid`); with inline+crossline columns it becomes the geometry's Seismic3dCoordinates.SeismicSupport." },
        binGridTitle: { type: "string" },
        featureUuid: { type: "string", description: "Reuse an existing GeneticBoundaryFeature (OSDU LocalBoundaryFeatureID)." },
        featureSrn: { type: "string", description: "OSDU SRN of the feature; a deterministic uuid when `featureUuid` is absent." },
        interpretationUuid: { type: "string", description: "Reuse an existing HorizonInterpretation." },
        interpretationSrn: { type: "string" },
        featureTitle: { type: "string" },
        interpretationTitle: { type: "string" }
    },
    example: {
        title: "Top Volantis",
        crsUuid: "0e2b8d14-6f3a-4a5e-9c21-7f0b3d5e1a90",
        domain: "time",
        undefined: -999.25,
        binGridUuid: "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
        featureSrn: "osdu:master-data--LocalBoundaryFeature:top-volantis:",
        columns: [
            { name: "x", role: "x", uom: "m" },
            { name: "y", role: "y", uom: "m" },
            { name: "z", role: "z", uom: "ms" },
            { name: "il", role: "inline" },
            { name: "xl", role: "crossline" },
            { name: "amp", role: "attribute:amplitude" }
        ],
        rows: [
            [456000.0, 6780000.0, 1850.5, 1000, 2000, 0.42],
            [456050.0, 6780000.0, 1851.0, 1000, 2001, 0.4],
            [456000.0, 6780050.0, -999.25, 1001, 2000, 0.1],
            [456050.0, 6780050.0, 1849.0, 1001, 2001, 0.38]
        ],
        originator: "RDDMS Seismic API"
    }
};

export const horizonBody: ApiBodyOptions = {
    description:
        "Seismic horizon picks as a role-tagged column table (`columns[{name, role, uom}]` + `rows`), the JSON points profile of the " +
        "lightweight horizon ingestion contract. Roles: `x y z inline crossline segment ignore attribute:<name>`. A header-less vendor " +
        "`.dat` becomes this body by applying a `.cbt` column template client-side.",
    schema: horizonBodySchema as SchemaObject
};

export const horizonDoc: ApiOperationOptions = {
    summary: "Put seismic horizon picks (OSDU SeismicHorizon table -> RESQML horizon graph)",
    description:
        "Writes `GeneticBoundaryFeature (horizon) -> HorizonInterpretation -> PointSetRepresentation` from a column table. " +
        "`inline`/`crossline` columns become the geometry's `Seismic3dCoordinates` with `SeismicSupport` -> the bin grid written by " +
        "`import/bingrid` (`binGridUuid`); without a bin grid they are kept as discrete `index` properties. Every other column " +
        "(`attribute:<name>`, `segment`) lands as a property on the point set. Rows whose x/y/z is the `undefined` sentinel are dropped.\n\n" +
        "**Prerequisites**: the CRS (and the bin grid, when referenced) must already exist in the dataspace.\n\n" +
        "**Response**: `representationUuid`, `interpretationUuid`, `featureUuid`, `propertyUuids`, `nodeCount`, `droppedRows`, " +
        "`seismicSupport` plus the `objects`/`arrays` counts committed.",
    servers: swaggerServers
};

export default class SeismicHorizonAPI {
    public async put(
        params: FindInDataSpaceParams,
        spec: SeismicHorizonSpec,
        transactionId?: string,
        version?: string,
        request?: express.Request
    ): Promise<Record<string, unknown>> {
        if (version !== undefined && !isResqmlVersion(version)) {
            throw new BadRequestException({
                description: `version must be one of ${RESQML_VERSIONS.join(", ")} (got "${version}")`
            });
        }
        if (spec?.version !== undefined && !isResqmlVersion(spec.version)) {
            throw new BadRequestException({
                description: `body.version must be one of ${RESQML_VERSIONS.join(", ")} (got "${String(spec.version)}")`
            });
        }
        if (!spec?.title || !spec.crsUuid) {
            throw new BadRequestException({ description: "horizon: `title` and `crsUuid` are required" });
        }
        let built: ReturnType<typeof buildSeismicHorizon>;
        try {
            built = buildSeismicHorizon({ ...spec, version: (version as ResqmlVersion) ?? spec.version });
        } catch (e) {
            throw new BadRequestException({ description: (e as Error).message });
        }
        const written = await executeBuiltWrite(request, params.dataspaceId, transactionId, built.parts, "seismic");
        const { parts: _parts, ...summary } = built;
        return { ...summary, ...written };
    }
}
