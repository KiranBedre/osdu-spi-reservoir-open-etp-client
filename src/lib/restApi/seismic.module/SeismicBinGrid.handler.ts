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
 * Seismic bin-grid write route.
 *
 * `PUT /dataspaces/{id}/import/bingrid` takes an OSDU P6/98 `SeismicBinGrid`
 * definition (a standard record, no invented body) and writes the RESQML
 * metadata chain `SeismicLatticeFeature -> GenericFeatureInterpretation ->
 * Grid2dRepresentation` with an analytic `Point3dLatticeArray` geometry. The
 * lattice is purely metadata (origin, offsets, counts), so no numerical array
 * passes through the gateway.
 *
 * Seismic surfaces (horizons, faults, picks) and well-tied seismic data
 * (velocity models, checkshots) are RESQML representations with external
 * arrays. They are written through the generic lane (`PUT /resources` +
 * `PUT /resources/arrays`, or EPC + HDF5 upload) which validates the array
 * contract; the gateway does not accept their numbers as JSON.
 */

import { BadRequestException } from "@nestjs/common";

import { ApiBodyOptions, ApiOperationOptions } from "@nestjs/swagger";

import { SchemaObject } from "@nestjs/swagger/dist/interfaces/open-api-spec.interface";

import express from "express";

import {
    FindInDataSpaceParams,
    swaggerServers
} from "../ControllerUtils";
import { executeBuiltWrite } from "../BuiltObjectWriter";

import {
    RESQML_VERSIONS,
    ResqmlVersion,
    SeismicBinGridSpec,
    isResqmlVersion,
    buildSeismicBinGrid
} from "../../builders";

const binGridBodySchema = {
    type: "object",
    required: [
        "title", "crsUuid", "originEasting", "originNorthing", "binWidthOnIaxis",
        "binWidthOnJaxis", "bearingJaxisDeg", "firstInlineIndex", "inlineIndexIncrement",
        "firstCrosslineIndex", "crosslineIndexIncrement", "inlineBinCount", "crosslineBinCount"
    ],
    properties: {
        title: { type: "string", description: "Citation title." },
        uuid: { type: "string", description: "Grid2dRepresentation Uuid (generated when omitted)." },
        version: { type: "string", enum: [...RESQML_VERSIONS], description: "RESQML version (default 2.0.1)." },
        crsUuid: { type: "string", description: "CRS (LocalDepth3dCrs/LocalTime3dCrs) the origin/offsets are expressed in." },
        crsType: { type: "string", description: "CRS object type; defaults from domain." },
        domain: { type: "string", enum: ["depth", "time"], description: "Vertical domain (default depth)." },
        originator: { type: "string" },
        originEasting: { type: "number", description: "P6BinGridOriginEasting." },
        originNorthing: { type: "number", description: "P6BinGridOriginNorthing." },
        originZ: { type: "number", description: "Vertical coordinate of the lattice origin (default 0)." },
        binWidthOnIaxis: { type: "number", description: "P6BinWidthOnIaxis (inline bin width)." },
        binWidthOnJaxis: { type: "number", description: "P6BinWidthOnJaxis (crossline bin width)." },
        bearingJaxisDeg: { type: "number", description: "P6MapGridBearingOfBinGridJaxis (degrees)." },
        bearingIaxisDeg: { type: "number", description: "I-axis bearing (deg); defaults to bearingJaxisDeg - 90." },
        firstInlineIndex: { type: "integer", description: "P6BinGridOriginI." },
        inlineIndexIncrement: { type: "integer", description: "P6BinNodeIncrementOnIaxis." },
        firstCrosslineIndex: { type: "integer", description: "P6BinGridOriginJ." },
        crosslineIndexIncrement: { type: "integer", description: "P6BinNodeIncrementOnJaxis." },
        inlineBinCount: { type: "integer", description: "Number of inline (I) bins; lattice nodes = this + 1." },
        crosslineBinCount: { type: "integer", description: "Number of crossline (J) bins; lattice nodes = this + 1." },
        featureUuid: { type: "string", description: "Reuse an existing SeismicLatticeFeature." },
        interpretationUuid: { type: "string", description: "Reuse an existing GenericFeatureInterpretation." },
        featureTitle: { type: "string" },
        interpretationTitle: { type: "string" }
    },
    example: {
        title: "Drogon 3D bin grid",
        crsUuid: "0e2b8d14-6f3a-4a5e-9c21-7f0b3d5e1a90",
        version: "2.0.1",
        domain: "depth",
        featureTitle: "Drogon 3D survey lattice",
        interpretationTitle: "Drogon 3D bin grid interpretation",
        originEasting: 456000,
        originNorthing: 5930000,
        originZ: 0,
        binWidthOnIaxis: 25,
        binWidthOnJaxis: 12.5,
        bearingJaxisDeg: 30,
        firstInlineIndex: 100,
        inlineIndexIncrement: 1,
        firstCrosslineIndex: 200,
        crosslineIndexIncrement: 1,
        inlineBinCount: 20,
        crosslineBinCount: 40,
        originator: "RDDMS Seismic API"
    }
};

export const binGridBody: ApiBodyOptions = {
    description:
        "OSDU P6/98 SeismicBinGrid definition (origin, bin widths, J-axis bearing, first inline/crossline + increments, extents). " +
        "Feature and interpretation are created unless `featureUuid`/`interpretationUuid` reuse existing ones.",
    schema: binGridBodySchema as SchemaObject
};

export const binGridDoc: ApiOperationOptions = {
    summary: "Put a seismic bin grid (OSDU P6/98 SeismicBinGrid -> RESQML lattice)",
    description:
        "Writes the RESQML survey lattice a dataspace needs before it can hold seismic interpretation: " +
        "`SeismicLatticeFeature -> GenericFeatureInterpretation -> Grid2dRepresentation` with an analytic `Point3dLatticeArray` " +
        "(origin + two offset vectors + counts), so no numerical array is involved. The forward converter (`GET /info?include=converters`) " +
        "re-projects the written grid to the same P6 record, which `POST /vocab/seismic/validate` checks.\n\n" +
        "**Input**: the OSDU `SeismicBinGrid` work-product-component fields (P6BinGridOrigin*, P6BinWidthOn*, P6MapGridBearingOfBinGridJaxis, " +
        "P6BinNodeIncrementOn*), i.e. a P6 load sheet. Nothing gateway-specific.\n\n" +
        "**Not here**: horizons, faults, picks, velocity models and checkshots are RESQML representations with external arrays. " +
        "Write them as RESQML objects through `PUT /resources` + `PUT /resources/arrays` (or EPC + HDF5 upload) and reference this lattice " +
        "via `SeismicSupport`; the generic lane checks the array contract (dimensions, dtype, resolvable references) before commit.\n\n" +
        "**Prerequisites**: a `LocalDepth3dCrs`/`LocalTime3dCrs` must already exist (the route never creates a CRS).\n\n" +
        "**Response**: `binGridUuid`, `interpretationUuid`, `featureUuid` plus the `objects`/`arrays` counts committed.",
    servers: swaggerServers
};

export default class SeismicAPI {
    /**
     * Write a seismic bin grid from an OSDU P6/98 SeismicBinGrid definition.
     */
    public async put(
        params: FindInDataSpaceParams,
        spec: SeismicBinGridSpec,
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
        return this.putBinGrid(spec, params, transactionId, version, request);
    }

    /**
     * Create a seismic bin grid from an OSDU P6/98 SeismicBinGrid definition -
     * the *reverse* of the RESQML → OSDU SeismicBinGrid converter.
     *
     * Given the P6 georeferencing (origin, bin widths, J-axis bearing) and the
     * inline/crossline index space, this synthesises the RESQML object graph
     * (`SeismicLatticeFeature` → `GenericFeatureInterpretation` →
     * `Grid2dRepresentation`) and writes it. The forward converter re-projects
     * the written grid to the *same* P6 record (reversible round-trip). 2.0.1 is
     * the primary line; 2.2/2.3 emit the EML 2.3 lattice/label shapes.
     */
    private async putBinGrid(
        spec: SeismicBinGridSpec,
        params: FindInDataSpaceParams,
        transactionId?: string,
        version?: string,
        request?: express.Request
    ): Promise<Record<string, unknown>> {
        const built = buildSeismicBinGrid({
            ...spec,
            version: (version as ResqmlVersion) ?? spec.version
        });
        const written = await executeBuiltWrite(request, params.dataspaceId, transactionId, built.parts, "seismic");
        return {
            binGridUuid: built.binGridUuid,
            interpretationUuid: built.interpretationUuid,
            featureUuid: built.featureUuid,
            ...written
        };
    }
}
