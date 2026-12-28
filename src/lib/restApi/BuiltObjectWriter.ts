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
 * Shared write path for builder output (`BuiltObject[]`).
 *
 * Every domain lane (wells, tables, seismic bin grids, ...) ends the same way:
 * open an ETP session (joining the caller's transaction or auto-committing),
 * make sure the array containers exist, put the objects as XML, put their
 * bulk arrays, close the session. This module is the single implementation of
 * that sequence so the lanes only differ in how they build the parts.
 */

import { BadRequestException } from "@nestjs/common";
import express from "express";

import {
    DataObject as EtpDataObject,
    Energistics,
    EtpUri,
    IArrayId,
    ResqmlClient
} from "../client/ResqmlClient";
import { qualifiedTypeRegex } from "../common/EtpQualifiedType";
import logging from "../common/Logging";
import { XMLBuilder } from "../mlTypes/Json2Xml";
import { bigIntToString } from "../mlTypes/XmlJsonUtil";
import { BuiltObject } from "../builders";

import {
    createSession,
    extractDataPartitionId,
    extractToken,
    extractUserInfo,
    httpErrorFromEtpError
} from "./ControllerUtils";
import { ensureHdfProxies } from "./HdfProxyUtils";

const logger = logging.getLogger("EtpClient");

/** Summary of a built-object write (objects + bulk arrays committed). */
export interface WriteSummary {
    objects: number;
    arrays: number;
}

/**
 * Convert builder array data (a JSON number[]) to the typed array ETP
 * expects. The builders only emit Float64Array/Int32Array bulk data.
 */
function toTypedArray(data: number[] | string, arrayType: string, lane: string): Float64Array | Int32Array {
    if (typeof data === "string") {
        throw new BadRequestException({
            description: `Base64 array data is not supported by the ${lane} lane`
        });
    }
    return arrayType === "Int32Array" ? Int32Array.from(data) : Float64Array.from(data);
}

/** Write built RESQML objects (as XML) followed by their bulk arrays on an open session. */
export async function writeBuiltParts(
    c: ResqmlClient,
    dataspaceId: string,
    builtParts: BuiltObject[],
    lane = "builder"
): Promise<WriteSummary> {
    const xmlBuilder = new XMLBuilder();
    // Prepend any EpcExternalPartReference the arrays point at that is in
    // neither the batch nor the store (else: `Missing array container(s)`).
    const parts = await ensureHdfProxies(c, dataspaceId, builtParts);

    const etpObjects = parts.map(p => {
        const obj = p.object;
        if (!obj.$type) {
            throw new BadRequestException({
                description: `Built object is missing a $type (uuid ${obj.Uuid})`
            });
        }
        const m = obj.$type.match(qualifiedTypeRegex);
        if (!m?.groups) {
            throw new BadRequestException({
                description: `Built object has an invalid $type '${obj.$type}'`
            });
        }
        const uri = EtpUri.createObjectUri(
            dataspaceId,
            m.groups.domainFamily ?? "",
            m.groups.domainVersion ?? "",
            m.groups.dataType ?? "",
            obj.Uuid
        ).uri;
        const xml = xmlBuilder.JSONtoEnergistics(JSON.stringify(obj, bigIntToString));
        return {
            resource: {
                uri,
                name: obj.Citation?.Title ?? "",
                alternateUris: [],
                sourceCount: null,
                targetCount: null,
                lastChanged: BigInt(0),
                storeCreated: BigInt(0),
                storeLastWrite: BigInt(0),
                activeStatus: Energistics.Etp.v12.Datatypes.Object.ActiveStatusKind.Active,
                customData: new Map()
            },
            data: Buffer.from(xml),
            format: "xml",
            blobId: null
        };
    });

    await c.putDataObjects(etpObjects as unknown as EtpDataObject[], { throwOnError: true });

    const arrays = parts.flatMap(p => p.arrays ?? []);
    const arrayInputs = arrays.flatMap(a => {
        if (a.Data === undefined) return [];
        const m = qualifiedTypeRegex.exec(a.ContainerType);
        const uri = EtpUri.createObjectUri(
            dataspaceId,
            m?.groups?.domainFamily ?? "",
            m?.groups?.domainVersion ?? "",
            m?.groups?.dataType ?? "",
            a.ContainerUuid
        ).uri;
        const dataArray: IArrayId = { uri, pathInResource: a.PathInResource };
        return [{ uid: dataArray, dimensions: a.Dimensions, data: toTypedArray(a.Data, a.ArrayType, lane) }];
    });
    // Generic bounded-concurrency array write (ResqmlClient.putDataArrays).
    await c.putDataArrays(arrayInputs);

    return { objects: etpObjects.length, arrays: arrayInputs.length };
}

/**
 * Open a session (joining `transactionId` when supplied, else auto-commit),
 * write the built parts, and close the session when auto-committing.
 * `lane` only labels log lines and error messages.
 */
export async function executeBuiltWrite(
    request: express.Request | undefined,
    dataspaceId: string,
    transactionId: string | undefined,
    parts: BuiltObject[],
    lane: string
): Promise<WriteSummary> {
    return executeBuiltWriteWith(request, dataspaceId, transactionId, lane, async () => parts);
}

/**
 * Same session lifecycle as `executeBuiltWrite`, but the parts are produced
 * by `build(c)` on the open session, so a lane can look objects up in the
 * store (e.g. resolve a CRS) before it builds. Returns the summary plus
 * whatever `build` attached as `extra`.
 */
export async function executeBuiltWriteWith<T extends Record<string, unknown> = Record<string, never>>(
    request: express.Request | undefined,
    dataspaceId: string,
    transactionId: string | undefined,
    lane: string,
    build: (c: ResqmlClient) => Promise<BuiltObject[] | { parts: BuiltObject[]; extra: T }>
): Promise<WriteSummary & T> {
    let c: ResqmlClient | undefined = undefined;
    try {
        c = await createSession(
            extractToken(request),
            extractDataPartitionId(request),
            undefined,
            transactionId,
            extractUserInfo(request)
        );
        const built = await build(c);
        const parts = Array.isArray(built) ? built : built.parts;
        const extra = (Array.isArray(built) ? {} : built.extra) as T;
        logger.info(
            `${lane} write: ${parts.length} object(s) into dataspace ${dataspaceId}` +
            (transactionId ? ` (tx ${transactionId})` : " (auto-commit)")
        );
        const written = parts.length ? await writeBuiltParts(c, dataspaceId, parts, lane) : { objects: 0, arrays: 0 };
        if (!transactionId) {
            await c.closeSession();
        }
        return { ...written, ...extra };
    } catch (err) {
        logger.error(`Error during ${lane} write: ${err}`);
        if (!transactionId) {
            await c?.closeSession();
        }
        throw httpErrorFromEtpError(err);
    }
}
