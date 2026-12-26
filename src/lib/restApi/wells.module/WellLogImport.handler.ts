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
 * Well-log import from the OSDU Wellbore DDMS.
 *
 * `PUT /dataspaces/{dataspaceId}/import/logs` copies one
 * `work-product-component--WellLog` (record + bulk) into the dataspace as a
 * WITSML 2.1 `ChannelSet` with channel arrays, anchored on `Wellbore` / `Well`
 * objects that carry the OSDU master-data ids as `osdu` aliases. The record
 * mapping is pure (`src/lib/wellbore/wdms.ts`); this controller only fetches
 * (`OSDUContext.fetchOSDU`) and stores (`WitsmlController.putWitsmlObjects`)
 * inside one transaction.
 */

import { BadRequestException } from "@nestjs/common";
import { ApiBodyOptions, ApiOperationOptions } from "@nestjs/swagger";
import express from "express";

import {
    FindInDataSpaceParams,
    swaggerServers
} from "../ControllerUtils";
import WitsmlController from "../witsml.module/Witsml.handler";
import { buildChannelSet } from "../../builders/channelSet";
import { WdmsWellLogData, wdmsWellLogToChannelSetSpec } from "../../wellbore/wdms";
import logging from "../../common/Logging";
import {
    WdmsImportDto,
    fetchWdmsRecord,
    resolveWdmsAnchors,
    importCaller,
    wdmsImportBodyProperties,
    withImportTransaction
} from "./WdmsImport";

const logger = logging.getLogger("EtpClient");

/** `osdu:work-product-component--WellLog:...` record to import. */
export type WellLogImportDto = WdmsImportDto;

/**
 * Wellbore DDMS well-log import exposed over REST.
 *
 * @export
 * @class WellLogImportAPI
 */
export const wellLogBody: ApiBodyOptions = {
    description:
        "Wellbore DDMS WellLog to copy. The record and its bulk are read from " +
        "`{RDMS_OSDU_URL}{RDMS_WDMS_PATH}` with the caller's bearer and partition.",
    schema: {
        type: "object",
        required: ["id"],
        properties: {
            id: { type: "string", description: "WellLog record id." },
            ...wdmsImportBodyProperties
        },
        example: {
            id: "osdu:work-product-component--WellLog:8b1c2d3e-4f50-4a61-b728-9c0d1e2f3a4b",
            wellboreUuid: "f8158c5d-1265-429b-89ce-ea60bee1274c"
        }
    }
};

export const wellLogDoc: ApiOperationOptions = {
    summary: "Put a well log from the Wellbore DDMS",
    description:
        "**Well workflow step 4 (logs).** Copy one OSDU Wellbore DDMS WellLog (record + bulk) into the dataspace as a WITSML 2.1 " +
        "ChannelSet with one data array per curve (the reference curve becomes the `Index` and is stored as the first channel). " +
        "Logs stay WITSML: no RESQML WellboreFrame is derived; to co-index curves onto a RESQML frame use `POST …/log-structure/align`.\n\n" +
        "**Identity and provenance.** `ChannelSet.Uuid = uuidV5(record id)` with `Aliases[osdu]=record id`; the record's " +
        "id/version/kind/legal tags/ACL and `WellboreID` are kept as `ExtensionNameValue` entries (`osdu:sourceId`, `osdu:sourceVersion`, ...). Anchors follow the same rule as the trajectory import: " +
        "pass `wellboreUuid` to attach to a stored Wellbore, otherwise the master-data Wellbore (and Well) named by `WellboreID` (`id:` or `id:<version>`, identity = record id) are read from the Storage API and written " +
        "as `witsml21.Wellbore`/`Well` with `Uuid = uuidV5(master-data id)` and `Aliases[osdu]`, so the catalog identity stays the master-data record " +
        "and re-imports update rather than duplicate.\n\n" +
        "**Direction.** One-way copy: the OSDU record is only read (bearer + `data-partition-id` of the caller), it is not modified and no " +
        "second dataset is registered on it. Requires `RDMS_OSDU_URL`/`RDMS_WDMS_PATH`. For logs that are not in OSDU, write " +
        "the ChannelSet with `PUT /dataspaces/{dataspaceId}/resources` or `PUT /dataspaces/{dataspaceId}/import/witsml` (1.4.1 `<logs>` and 2.1 ChannelSet data are extracted as arrays).",
    servers: swaggerServers
};

export default class WellLogImportAPI {
    private readonly witsml = new WitsmlController();

    public async importWellLog(
        body: WellLogImportDto,
        params: FindInDataSpaceParams,
        transactionId?: string,
        request?: express.Request
    ): Promise<Record<string, unknown>> {
        const caller = importCaller(request, body.originator);

        // 1. WellLog record + bulk
        const { record, bulk } = await fetchWdmsRecord<WdmsWellLogData>(caller, "WellLog", body);

        // 2. Master-data anchors
        const anchors = await resolveWdmsAnchors(caller, body, record.data.WellboreID, "WellLog", { dataspaceId: params.dataspaceId, transactionId });
        const { wellboreUuid, wellUuid, wellboreId, wellId } = anchors;

        // 3. ChannelSet
        let spec;
        try {
            spec = wdmsWellLogToChannelSetSpec(record, bulk, {
                originator: caller.originator,
                wellbore: { uuid: wellboreUuid, title: anchors.wellboreTitle }
            });
        } catch (err) {
            throw new BadRequestException({ description: String((err as Error).message ?? err) });
        }
        const built = buildChannelSet(spec);

        // 4. Store (one transaction)
        let objectsStored = 0;
        let arraysStored = 0;
        await withImportTransaction(caller, params.dataspaceId, transactionId, async txId => {
            logger.info(
                `WDMS import: WellLog ${body.id} -> ChannelSet ${built.uuid} (${built.arrays.length} arrays) into ${params.dataspaceId}`
            );
            if (anchors.objects.length > 0) {
                const r = await this.witsml.putWitsmlObjects(
                    { dataspace: params.dataspaceId, json: anchors.objects },
                    request as express.Request,
                    txId
                );
                objectsStored += r.stored.length;
            }
            const r = await this.witsml.putWitsmlObjects(
                {
                    dataspace: params.dataspaceId,
                    xml: built.xml,
                    arrays: built.arrays.map(a => ({ mnemonic: a.mnemonic, dimensions: a.dimensions, data: a.data }))
                },
                request as express.Request,
                txId
            );
            objectsStored += r.stored.length;
            arraysStored = r.arraysStored;
        });

        // 5. Result
        return {
            channelSetUuid: built.uuid,
            wellboreUuid,
            wellUuid,
            mnemonics: spec.channels.map(c => c.mnemonic),
            resolution: built.resolution,
            source: { id: record.id, version: record.version, kind: record.kind, wellboreId, wellId },
            objectsStored,
            arraysStored
        };
    }
}
