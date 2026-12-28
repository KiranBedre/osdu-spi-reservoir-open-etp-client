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
 * Wellbore trajectory lane.
 *
 * The canonical input is the industry object: a WITSML 2.1 `Trajectory`
 * (stations with Md/Incl/Azi, optionally Tvd/DispNs/DispEw), given as the
 * gateway JSON encoding or as XML. The gateway stores it unchanged and derives
 * the RESQML side from it (`src/lib/wellbore/witsmlTrajectory.ts`):
 * WellboreTrajectoryRepresentation with control points, the MdDatum (2.0.1)
 * and the WellboreFeature/Interpretation bridge, all with deterministic UUIDs
 * so re-sending the same trajectory updates rather than duplicates.
 *
 * `POST .../import` is the Wellbore DDMS flavour: the OSDU WellboreTrajectory
 * record + bulk are mapped to the same WITSML 2.1 Trajectory first
 * (`wdmsTrajectoryToWitsml`), then follow the identical pipeline.
 */

import { BadRequestException } from "@nestjs/common";
import { ApiBodyOptions, ApiOperationOptions } from "@nestjs/swagger";
import express from "express";

import {
    FindInDataSpaceParams,
    swaggerServers
} from "../ControllerUtils";
import WitsmlController from "../witsml.module/Witsml.handler";
import { xml2typescript } from "../../mlTypes/XmlJsonUtil";
import { RESQML_VERSIONS } from "../../builders";
import { MD_REFERENCES } from "../../wellbore/trajectory";
import {
    ResqmlTrajectoryContext,
    WitsmlTrajectoryInput,
    deriveResqmlTrajectory
} from "../../wellbore/witsmlTrajectory";
import { WdmsTrajectoryData, wdmsTrajectoryToWitsml } from "../../wellbore/wdms";
import logging from "../../common/Logging";
import {
    WdmsImportDto,
    fetchWdmsRecord,
    resolveWdmsAnchors,
    importCaller,
    wdmsImportBodyProperties,
    withImportTransaction
} from "./WdmsImport";
import { executeBuiltWrite } from "../BuiltObjectWriter";

const logger = logging.getLogger("EtpClient");

/** `PUT /import/trajectory` body (WITSML trajectory supplied inline). */
export interface TrajectoryPutDto {
    /** WITSML 2.1 Trajectory in the gateway JSON encoding (same as `PUT /dataspaces/{dataspaceId}/import/witsml` json). */
    trajectory?: WitsmlTrajectoryInput;
    /** WITSML 2.1 Trajectory as XML (alternative to `trajectory`). */
    trajectoryXml?: string;
    /** What RESQML needs and WITSML does not carry. */
    resqml: ResqmlTrajectoryContext;
}

/** `PUT /import/trajectory` body when the survey is copied from the Wellbore DDMS (`id` set). */
export interface TrajectoryImportDto extends WdmsImportDto {
    resqml: ResqmlTrajectoryContext;
}

/** `PUT /import/trajectory` body: inline WITSML (`trajectory`/`trajectoryXml`) or a WDMS record (`id`). */
export type TrajectoryBodyDto = TrajectoryPutDto | TrajectoryImportDto;

const resqmlContextSchema = {
    type: "object",
    required: ["crsUuid"],
    description: "RESQML derivation context: what the representation needs and the WITSML trajectory does not carry.",
    properties: {
        version: { type: "string", enum: [...RESQML_VERSIONS], description: "RESQML version of the derived objects (default 2.0.1)." },
        crsUuid: { type: "string", description: "LocalDepth3dCrs the control points are expressed in. Must already exist in the dataspace." },
        hdfUuid: { type: "string", description: "HDF proxy the control-point arrays hang off (default: derived from the WITSML trajectory Uuid). Written automatically when absent from the dataspace." },
        uuid: { type: "string", description: "WellboreTrajectoryRepresentation Uuid (default: derived from the WITSML trajectory Uuid)." },
        mdDatumUuid: { type: "string", description: "Existing MdDatum (2.0.1). Omitted: one is derived at `origin`." },
        mdReference: { type: "string", enum: [...MD_REFERENCES], description: "MdReference of the derived MdDatum (default kelly bushing)." },
        interpretationUuid: { type: "string", description: "Existing WellboreInterpretation. Omitted: derived from the trajectory's Wellbore reference." },
        interpretationType: { type: "string" },
        origin: {
            type: "object",
            description: "Wellhead position in the local CRS (default 0,0,0); also the derived MdDatum location.",
            properties: { x: { type: "number" }, y: { type: "number" }, z: { type: "number" } }
        },
        mdDomain: { type: "string", enum: ["driller", "logger"] },
        originator: { type: "string" }
    }
};

const trajectoryExample = {
    $type: "witsml21.Trajectory",
    Uuid: "7a1f3c52-8e0b-4d6a-9c2f-1b5e7d9a3f60",
    SchemaVersion: "2.1",
    Citation: { Title: "55/33-1 definitive survey", Originator: "RDDMS Well API", Creation: "2026-01-15T09:30:00Z", Format: "etpclient" },
    Index: { IndexKind: "measured depth", Uom: "m", Direction: "increasing" },
    MdInterval: { MdMin: 0, MdMax: 2500, Uom: "m" },
    TrajectoryStation: [
        { Uid: "s0", Md: { MeasuredDepth: { _: 0, uom: "m" } }, TypeTrajStation: "tie in point", Incl: { _: 0, uom: "dega" }, Azi: { _: 0, uom: "dega" } },
        { Uid: "s1", Md: { MeasuredDepth: { _: 1200, uom: "m" } }, TypeTrajStation: "MD INCL and AZI", Incl: { _: 12.5, uom: "dega" }, Azi: { _: 45, uom: "dega" } },
        { Uid: "s2", Md: { MeasuredDepth: { _: 2500, uom: "m" } }, TypeTrajStation: "MD INCL and AZI", Incl: { _: 35, uom: "dega" }, Azi: { _: 48, uom: "dega" } }
    ],
    Wellbore: { $type: "eml23.DataObjectReference", Uuid: "f8158c5d-1265-429b-89ce-ea60bee1274c", QualifiedType: "witsml21.Wellbore", Title: "55/33-1" },
    AziRef: "true north"
};

/**
 * Wellbore trajectory write + Wellbore DDMS import exposed over REST.
 *
 * @export
 * @class WellTrajectoryAPI
 */
export const trajectoryBody: ApiBodyOptions = {
    description:
        "The survey, either inline or by OSDU record id, plus the RESQML derivation context.\n\n" +
        "- **Inline**: a WITSML 2.1 Trajectory (`trajectory` JSON encoding or `trajectoryXml`). " +
        "Stations need Md, Incl and Azi in one MD unit, sorted by increasing MD; when every station " +
        "also carries Tvd, DispNs and DispEw those positions are used as control points, otherwise " +
        "they are computed by minimum curvature from `resqml.origin`.\n" +
        "- **Wellbore DDMS**: `id` of a WellboreTrajectory record. The record and its bulk are read from " +
        "`{RDMS_OSDU_URL}{RDMS_WDMS_PATH}` with the caller's bearer and partition, mapped to a " +
        "WITSML 2.1 Trajectory and then handled exactly like the inline form (`version`, `wellboreUuid`, `wellUuid` apply).",
    schema: {
        type: "object",
        required: ["resqml"],
        properties: {
            trajectory: { type: "object", description: "witsml21.Trajectory in the gateway JSON encoding." },
            trajectoryXml: { type: "string", description: "witsml21.Trajectory as XML (alternative to `trajectory`)." },
            id: { type: "string", description: "Wellbore DDMS WellboreTrajectory record id (alternative to `trajectory`/`trajectoryXml`)." },
            ...wdmsImportBodyProperties,
            resqml: resqmlContextSchema
        }
    },
    examples: {
        inline: {
            summary: "WITSML trajectory inline",
            value: {
                trajectory: trajectoryExample,
                resqml: {
                    version: "2.0.1",
                    crsUuid: "1b2c3d4e-5f60-4718-9a2b-3c4d5e6f7081",
                    hdfUuid: "d3f1a5c8-9e42-4b70-8a16-5c2e7f0b9d31",
                    origin: { x: 456000.0, y: 6785000.0, z: 25.0 },
                    originator: "RDDMS Well API"
                }
            }
        },
        wdms: {
            summary: "Copy from the Wellbore DDMS",
            value: {
                id: "osdu:work-product-component--WellboreTrajectory:3c9f1b7e-2d4a-4f58-8e61-7a0b9c2d5e13",
                resqml: {
                    crsUuid: "1b2c3d4e-5f60-4718-9a2b-3c4d5e6f7081",
                    hdfUuid: "d3f1a5c8-9e42-4b70-8a16-5c2e7f0b9d31",
                    origin: { x: 456000.0, y: 6785000.0, z: 25.0 }
                }
            }
        }
    }
};

export const trajectoryDoc: ApiOperationOptions = {
    summary: "Put a wellbore trajectory",
    description:
        "**Well workflow step 3 (survey).** Store a WITSML 2.1 Trajectory and derive its RESQML representation in one transaction: the " +
        "WellboreTrajectoryRepresentation (parametric line, control points + MDs), on 2.0.1 the MdDatum, " +
        "and the WellboreFeature + WellboreInterpretation bridge when no interpretation is given. The representation " +
        "references the WITSML trajectory, the wellbore interpretation and the depth CRS.\n\n" +
        "**Why both standards.** WITSML holds the survey as the industry exchanges it (stations, uom, azimuth reference); " +
        "RESQML holds the geometry geology needs (control points in a LocalDepth3dCrs) so marker frames, blocked wells and " +
        "grids can reference it. The gateway keeps the WITSML object unchanged and owns the derivation.\n\n" +
        "**Identity.** All derived UUIDs are deterministic from the WITSML trajectory UUID (override with `resqml.uuid`, " +
        "`resqml.hdfUuid`, `resqml.mdDatumUuid`, `resqml.interpretationUuid`), so sending the same trajectory again " +
        "updates the same objects. The trajectory's `Wellbore` reference must point at a stored `witsml21.Wellbore` (step 2).\n\n" +
        "**Prerequisites.** The LocalDepth3dCrs (`resqml.crsUuid`) exists in the dataspace (write it with `PUT /dataspaces/{dataspaceId}/resources` or an EPC upload); " +
        "the Wellbore exists (`PUT /dataspaces/{dataspaceId}/import/witsml`). Next: `PUT …/import/markers` picks tops along the returned `uuid`. " +
        "Use the generic `PUT /resources` only for a trajectory shape the derivation does not cover.\n\n" +
        "**OSDU-sourced (body `id`).** Copy one OSDU Wellbore DDMS WellboreTrajectory (record + bulk) into the dataspace instead of sending the WITSML inline. " +
        "Station columns are matched by TrajectoryStationPropertyType (MD, Inclination, Azimuth required; TVD and north/east offsets used when present). " +
        "`Trajectory.Uuid = uuidV5(record id)` with `Aliases[osdu]=record id` and the record's id/version/kind/legal/ACL as ExtensionNameValue. " +
        "The anchors are resolved from the record's `WellboreID`: pass `wellboreUuid` to attach to a stored Wellbore, otherwise the master-data Wellbore (and its Well) " +
        "named by `WellboreID` (`id:` or `id:<version>`, identity = record id) are read from the Storage API and written as `witsml21.Wellbore`/`Well` with " +
        "`Uuid = uuidV5(master-data id)` and `Aliases[osdu]`. Re-importing is idempotent. One-way copy: the OSDU record is only read (bearer + `data-partition-id` of the caller), " +
        "never modified. Requires `RDMS_OSDU_URL`/`RDMS_WDMS_PATH`. The response adds `wellboreUuid`, `wellUuid` and `source` (record id/version/kind, wellbore/well ids).",
    servers: swaggerServers
};

export default class WellTrajectoryAPI {
    private readonly witsml = new WitsmlController();

    public async putTrajectory(
        body: TrajectoryBodyDto,
        params: FindInDataSpaceParams,
        transactionId?: string,
        request?: express.Request
    ): Promise<Record<string, unknown>> {
        if (typeof (body as TrajectoryImportDto)?.id === "string" && (body as TrajectoryImportDto).id.trim().length > 0) {
            return this.importTrajectory(body as TrajectoryImportDto, params, transactionId, request);
        }
        const traj = await this.parseTrajectory(body as TrajectoryPutDto);
        this.checkContext(body?.resqml);
        const caller = importCaller(request, body.resqml.originator);
        return withImportTransaction(caller, params.dataspaceId, transactionId, txId =>
            this.storeTrajectory(request as express.Request, params.dataspaceId, txId, traj, body.resqml, [])
        );
    }

    /** `PUT /import/trajectory` with body `id`: copy a Wellbore DDMS WellboreTrajectory. */
    private async importTrajectory(
        body: TrajectoryImportDto,
        params: FindInDataSpaceParams,
        transactionId?: string,
        request?: express.Request
    ): Promise<Record<string, unknown>> {
        this.checkContext(body?.resqml);
        const caller = importCaller(request, body.originator);
        const { record, bulk } = await fetchWdmsRecord<WdmsTrajectoryData>(caller, "WellboreTrajectory", body);
        const anchors = await resolveWdmsAnchors(caller, body, record.data.WellboreID, "WellboreTrajectory", {
            dataspaceId: params.dataspaceId,
            transactionId
        });

        let traj: WitsmlTrajectoryInput;
        try {
            traj = wdmsTrajectoryToWitsml(record, bulk, {
                originator: caller.originator,
                wellbore: { uuid: anchors.wellboreUuid, title: anchors.wellboreTitle }
            }) as unknown as WitsmlTrajectoryInput;
        } catch (err) {
            throw new BadRequestException({ description: String((err as Error).message ?? err) });
        }
        const ctx: ResqmlTrajectoryContext = { ...body.resqml, originator: body.resqml.originator ?? caller.originator };
        const result = await withImportTransaction(caller, params.dataspaceId, transactionId, txId =>
            this.storeTrajectory(request as express.Request, params.dataspaceId, txId, traj, ctx, anchors.objects)
        );
        return {
            ...result,
            wellboreUuid: anchors.wellboreUuid,
            wellUuid: anchors.wellUuid,
            source: { id: record.id, version: record.version, kind: record.kind, wellboreId: anchors.wellboreId, wellId: anchors.wellId }
        };
    }

    /** Accept the trajectory as JSON or XML. */
    private async parseTrajectory(body: TrajectoryPutDto): Promise<WitsmlTrajectoryInput> {
        if (body?.trajectory && typeof body.trajectory === "object") {
            return { ...body.trajectory, $type: body.trajectory.$type ?? "witsml21.Trajectory" };
        }
        if (typeof body?.trajectoryXml === "string" && body.trajectoryXml.trim().length > 0) {
            const parsed = (await xml2typescript(body.trajectoryXml, "witsml21.Trajectory")) as unknown as WitsmlTrajectoryInput;
            if (!parsed?.Uuid) {
                throw new BadRequestException({ description: "trajectoryXml did not parse as a witsml21.Trajectory" });
            }
            return parsed;
        }
        throw new BadRequestException({ description: "Body requires 'trajectory' (JSON) or 'trajectoryXml'" });
    }

    private checkContext(ctx: ResqmlTrajectoryContext | undefined): void {
        if (!ctx?.crsUuid) {
            throw new BadRequestException({ description: "Body requires resqml.crsUuid" });
        }
    }

    /**
     * One pipeline for both routes: anchors + WITSML trajectory through the
     * WITSML store, then the derived RESQML parts through the builder writer,
     * all on the given transaction.
     */
    private async storeTrajectory(
        request: express.Request,
        dataspaceId: string,
        txId: string,
        traj: WitsmlTrajectoryInput,
        ctx: ResqmlTrajectoryContext,
        anchors: Record<string, unknown>[]
    ): Promise<Record<string, unknown>> {
        let derived;
        try {
            derived = deriveResqmlTrajectory(traj, ctx);
        } catch (err) {
            throw new BadRequestException({ description: String((err as Error).message ?? err) });
        }
        logger.info(
            `Trajectory ${traj.Uuid} -> WellboreTrajectoryRepresentation ${derived.uuid} ` +
            `(${derived.stationCount} stations, ${derived.geometry}) into ${dataspaceId}`
        );
        const witsmlResult = await this.witsml.putWitsmlObjects(
            { dataspace: dataspaceId, json: [...anchors, traj as unknown as Record<string, unknown>] },
            request,
            txId
        );
        const written = await executeBuiltWrite(request, dataspaceId, txId, derived.parts, "trajectory");
        return {
            trajectoryUuid: traj.Uuid,
            uuid: derived.uuid,
            mdDatumUuid: derived.mdDatumUuid,
            interpretationUuid: derived.interpretationUuid,
            featureUuid: derived.featureUuid,
            geometry: derived.geometry,
            stationCount: derived.stationCount,
            objectsStored: witsmlResult.stored.length + written.objects,
            arraysStored: written.arrays
        };
    }
}
