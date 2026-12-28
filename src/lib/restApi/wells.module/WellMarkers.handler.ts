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
 * Well marker-frame write façade.
 *
 * A thin, domain-shaped REST lane over the shared RESQML object-graph builders
 * (`src/lib/builders`). Accepts a wellbore marker-frame spec, builds the
 * spec-correct RESQML object graph (WellboreMarkerFrameRepresentation + per
 * marker Feature/Interpretation FIRP) with the *same* builders the SDK uses,
 * and writes them through the existing ETP session write path.
 *
 * Honours the stratigraphy/FIRP model: each marker can reuse an existing
 * boundary interpretation, link to OSDU masterdata by SRN, or have the
 * Feature + Interpretation auto-created - see `buildWellboreMarkerFrame`.
 */

import { ApiBodyOptions, ApiOperationOptions } from "@nestjs/swagger";

import express from "express";

import {
    FindInDataSpaceParams,
    swaggerServers
} from "../ControllerUtils";
import { executeBuiltWrite } from "../BuiltObjectWriter";

import {
    RESQML_VERSIONS,
    WellboreMarkerFrameSpec,
    buildWellboreMarkerFrame
} from "../../builders";

/**
 * Wellbore marker-frame builder exposed over REST.
 *
 * @export
 * @class WellWriteAPI
 */
export const markersBody: ApiBodyOptions = {
    description:
        "Wellbore marker-frame spec. Each marker's MD becomes a frame node; a " +
        "boundary interpretation is reused (interpretationUuid), linked to OSDU " +
        "masterdata (interpretationSrn/featureSrn), or auto-created from its title.",
    schema: {
        type: "object",
        required: ["title", "hdfUuid", "trajectoryUuid", "markers"],
        properties: {
            title: { type: "string", description: "Citation title." },
            uuid: { type: "string", description: "WellboreMarkerFrameRepresentation Uuid (generated when omitted)." },
            version: { type: "string", enum: [...RESQML_VERSIONS], description: "RESQML version (default 2.0.1)." },
            hdfUuid: { type: "string", description: "HDF proxy the node-MD array hangs off. Written automatically when absent from the dataspace." },
            trajectoryUuid: { type: "string", description: "Wellbore trajectory the markers are picked along." },
            trajectoryType: { type: "string", description: "Trajectory object type (default obj_WellboreTrajectoryRepresentation)." },
            interpretationUuid: { type: "string", description: "WellboreInterpretation this frame represents (optional)." },
            interpretationType: { type: "string" },
            interpretationSrn: { type: "string", description: "OSDU SRN of the WellboreInterpretation (deterministic UUID when no uuid)." },
            markers: {
                type: "array",
                description: "Marker picks (ordered by MD).",
                items: {
                    type: "object",
                    required: ["md", "title"],
                    properties: {
                        md: { type: "number", description: "Measured depth of the pick." },
                        title: { type: "string", description: "Marker name / citation title." },
                        boundaryKind: { type: "string", enum: ["horizon", "fault", "geobody"], description: "Geologic boundary the marker picks." },
                        domain: { type: "string", enum: ["depth", "time"], description: "Vertical domain of the auto-created interpretation (default depth)." },
                        uuid: { type: "string", description: "Marker element Uuid (generated when omitted)." },
                        interpretationUuid: { type: "string", description: "Existing boundary interpretation to attach to." },
                        featureUuid: { type: "string", description: "Existing feature (only with interpretationUuid)." },
                        interpretationSrn: { type: "string", description: "OSDU SRN of the boundary interpretation (deterministic UUID)." },
                        featureSrn: { type: "string", description: "OSDU SRN of the boundary feature (deterministic UUID)." },
                        interpretationTitle: { type: "string", description: "Title for the auto-created interpretation." },
                        featureTitle: { type: "string", description: "Title for the auto-created feature." }
                    }
                }
            },
            originator: { type: "string" }
        },
        example: {
            title: "Drogon markers - 55/33-1",
            hdfUuid: "d3f1a5c8-9e42-4b70-8a16-5c2e7f0b9d31",
            version: "2.0.1",
            trajectoryUuid: "2c3d4e5f-6071-4b82-9ca3-b4d5e6f70819",
            interpretationUuid: "3d4e5f60-7182-4c93-8db4-c5e6f708192a",
            markers: [
                { md: 1585.0, title: "Top Volantis", boundaryKind: "horizon", interpretationTitle: "Top Volantis" },
                { md: 1622.5, title: "Top Therys", boundaryKind: "horizon", interpretationTitle: "Top Therys" },
                { md: 1668.0, title: "Fault F1", boundaryKind: "fault", interpretationSrn: "osdu:work-product-component--FaultInterpretation:F1" }
            ],
            originator: "RDDMS Well API"
        }
    }
};

export const markersDoc: ApiOperationOptions = {
    summary: "Put a wellbore marker frame",
    description:
        "**Well workflow step 5 (tops).** Build and write a RESQML WellboreMarkerFrameRepresentation (markers + measured depths) on an existing " +
        "WellboreTrajectoryRepresentation (the `uuid` returned by step 3). Each marker can be linked to a horizon or fault interpretation " +
        "in three ways: reuse an existing interpretation UUID, resolve an OSDU master-data SRN to a " +
        "deterministic UUID, or let the gateway create the feature + interpretation pair. The frame, " +
        "its MD array and any auto-created objects are written in one transaction. Returns the " +
        "representation UUID and the referenced interpretation UUIDs.\n\n" +
        "**RESQML only.** Marker frames have no WITSML counterpart; they live on the RESQML side of the well so that well tops / formation " +
        "picks join the stratigraphic column and the seismic horizons in the knowledge graph. Use the generic `PUT /resources` only when you need " +
        "a marker frame shape the builder does not cover.",
    servers: swaggerServers
};

export default class WellWriteAPI {
    /**
     * Create/replace a wellbore marker frame: MD picks along a trajectory,
     * each carrying a WellboreMarker that references a boundary interpretation.
     * Honours the stratigraphy/FIRP model per marker (reuse / SRN masterdata /
     * auto-create). Returns the representation UUID and the referenced
     * interpretation UUIDs.
     */
    public async putMarkers(
        spec: WellboreMarkerFrameSpec,
        params: FindInDataSpaceParams,
        transactionId?: string,
        request?: express.Request
    ): Promise<Record<string, unknown>> {
        const built = buildWellboreMarkerFrame(spec);
        const written = await executeBuiltWrite(request, params.dataspaceId, transactionId, built.parts, "well");
        return {
            uuid: built.representationUuid,
            interpretationUuids: built.interpretationUuids,
            ...written
        };
    }

}
