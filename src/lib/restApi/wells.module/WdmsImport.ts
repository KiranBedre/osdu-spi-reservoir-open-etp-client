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
 * Shared pieces of the Wellbore DDMS import routes (well logs, trajectories).
 *
 * Every import reads a work-product-component record + its bulk from
 * `{RDMS_OSDU_URL}{RDMS_WDMS_PATH}`, anchors it on a `witsml21.Wellbore`
 * (existing, or derived from the record's `WellboreID` together with its
 * `witsml21.Well`), and writes everything in one transaction. The record type
 * specific mapping stays in the controller; this module owns the rest.
 */

import {
    BadGatewayException,
    BadRequestException,
    ForbiddenException,
    HttpException,
    NotFoundException,
    UnauthorizedException,
    UnprocessableEntityException
} from "@nestjs/common";
import express from "express";
import { decode, JwtPayload } from "jsonwebtoken";

import { OSDUContext } from "../../jsonTypes/OsduContext";
import { wdmsPath } from "../../common/config";
import { uuidV5 } from "../../builders/core";
import { EtpUri } from "../../common/EtpUri";
import type { IResqmlDataObject } from "../../client/ResqmlClient";
import {
    OsduRecord,
    StoredWellboreIdentity,
    WdmsSplitData,
    WdmsWellData,
    WdmsWellboreData,
    checkWellboreIdentity,
    wdmsWellToWitsml,
    wdmsWellboreToWitsml
} from "../../wellbore/wdms";

import {
    createSession,
    extractDataPartitionId,
    extractToken,
    extractUserInfo,
    httpErrorFromEtpError,
    withTransaction
} from "../ControllerUtils";

/** Body members every WDMS import route shares. */
export interface WdmsImportDto {
    /** Work-product-component record id. */
    id: string;
    /** Record version (latest when omitted). */
    version?: number;
    /** Existing `witsml21.Wellbore` to attach to; otherwise derived from the WDMS `WellboreID`. */
    wellboreUuid?: string;
    /** Existing `witsml21.Well` (only read when the Wellbore is created here). */
    wellUuid?: string;
    /** Citation originator (defaults to the token's `unique_name`). */
    originator?: string;
}

/** Swagger property schemas for {@link WdmsImportDto} (merged into each route's body schema). */
export const wdmsImportBodyProperties = {
    version: { type: "number", description: "Record version (latest when omitted)." },
    wellboreUuid: {
        type: "string",
        description:
            "Existing witsml21.Wellbore UUID to attach to; otherwise derived from the WDMS WellboreID " +
            "(uuidV5 of the master-data id) and written with an osdu alias. A stored Wellbore whose osdu alias " +
            "is a different master-data id than the record's WellboreID is rejected (400)."
    },
    wellUuid: {
        type: "string",
        description: "Existing witsml21.Well UUID (used only when the Wellbore is created here); 404 when the dataspace does not hold it."
    },
    originator: { type: "string" }
};

/** Caller identity for one import call. */
export interface WdmsImportCaller {
    bearer: string;
    partition: string | undefined;
    userInfo: string;
    originator: string | undefined;
    osdu: OSDUContext;
}

/**
 * Resolve bearer, partition, originator and an OSDU client from the request.
 * `originator` falls back to the token's `unique_name`.
 */
export function importCaller(request: express.Request | undefined, originator?: string): WdmsImportCaller {
    const bearer = extractToken(request);
    const partition = extractDataPartitionId(request);
    const jwt = bearer ? (decode(bearer) as JwtPayload | null) : null;
    originator = originator ?? (jwt && typeof jwt === "object" ? jwt.unique_name : undefined);
    const osdu = new OSDUContext(partition ?? "osdu", originator ?? "etpclient");
    osdu.bearer = bearer;
    return { bearer, partition, userInfo: extractUserInfo(request), originator, osdu };
}

/**
 * Read one OSDU resource (Wellbore DDMS record/bulk, Storage record). The
 * upstream outcome is kept honest:
 *  - 2xx   -> the body;
 *  - 404   -> `undefined` (the caller knows what was asked for and words it);
 *  - 401/403 -> the same status: the caller's token is what the catalog judged,
 *    so a record its ACL hides from them is their authorization problem, not a
 *    gateway fault (seen live: a readable WellLog whose Wellbore record is
 *    owned by another ACL group answers 403);
 *  - 422   -> the same status: the Wellbore DDMS cannot serve the record as
 *    asked (seen live: a WellLog whose datasets are `.las` files, not WDMS
 *    bulk, answers 422 on `/data`), so the caller's input is what has to
 *    change, not the gateway;
 *  - anything else, or an unreachable service -> 502 naming the upstream
 *    service and status, never a gateway 500 or a misleading "not found".
 */
const PASS_THROUGH_UPSTREAM_STATUS: Record<number, new (body: object) => HttpException> = {
    401: UnauthorizedException,
    403: ForbiddenException,
    422: UnprocessableEntityException
};

/** Storage API record path: the catalog of record for master-data anchors. */
const storageRecordPath = (id: string) => `/api/storage/v2/records/${encodeURIComponent(id)}`;

const upstreamServiceOf = (path: string) => (path.startsWith(wdmsPath) ? "Wellbore DDMS" : "OSDU Storage");

export async function fetchWdms<T>(caller: WdmsImportCaller, path: string, init?: RequestInit): Promise<T | undefined> {
    const r = await caller.osdu.fetchOSDUResponse<T>(path, init);
    if (r.status >= 200 && r.status < 300) {return r.body;}
    if (r.status === 404) {return undefined;}
    const service = upstreamServiceOf(path);
    const PassThrough = PASS_THROUGH_UPSTREAM_STATUS[r.status];
    if (PassThrough) {
        const hint =
            r.status === 422 && path.split("?")[0].endsWith("/data")
                ? "; the record has no Wellbore DDMS bulk (e.g. file-backed datasets such as .las) - import its bulk into the Wellbore DDMS first"
                : "";
        throw new PassThrough({ description: `${service} answered ${r.status} for ${path}${hint}` });
    }
    throw new BadGatewayException({
        description:
            r.status === 0
                ? `${service} unreachable at ${caller.osdu.osduUrl}${path}`
                : `${service} answered ${r.status} for ${path}`
    });
}

/**
 * Wellbore DDMS v3 bulk-bearing collections, keyed by the OSDU WPC type they
 * serve. Spelled as the service exposes them (`/ddms/v3/wellboretrajectories`,
 * not `/trajectories`): the only source of truth for these paths.
 */
export const WDMS_COLLECTIONS = {
    WellLog: "welllogs",
    WellboreTrajectory: "wellboretrajectories"
} as const;
export type WdmsCollection = keyof typeof WDMS_COLLECTIONS;

/**
 * Fetch a WDMS record (`/{collection}/{id}[/versions/{v}]`) and its
 * `orient=split` bulk, both at the same record version when one is pinned.
 */
export async function fetchWdmsRecord<T>(
    caller: WdmsImportCaller,
    label: WdmsCollection,
    body: WdmsImportDto
): Promise<{ record: OsduRecord<T>; bulk: WdmsSplitData }> {
    if (!body?.id || typeof body.id !== "string") {
        throw new BadRequestException({ description: `Body requires the ${label} record 'id'` });
    }
    const recordPath = `${wdmsPath}/${WDMS_COLLECTIONS[label]}/${encodeURIComponent(body.id)}`;
    const versionedPath = body.version !== undefined ? `${recordPath}/versions/${body.version}` : recordPath;
    const record = await fetchWdms<OsduRecord<T>>(caller, versionedPath);
    if (!record?.data) {
        throw new NotFoundException({ description: `${label} ${body.id} not found in the Wellbore DDMS` });
    }
    const bulk = await fetchWdms<WdmsSplitData>(caller, `${versionedPath}/data?orient=split`, {
        headers: { Accept: "application/json" }
    });
    if (!bulk?.columns) {
        throw new BadRequestException({ description: `${label} ${body.id} has no bulk data` });
    }
    return { record, bulk };
}

/** Wellbore/Well anchors resolved for an import. */
export interface WdmsAnchors {
    wellboreUuid: string;
    wellboreTitle: string | undefined;
    /** Master-data record id of the wellbore (reference normalised), undefined when only `wellboreUuid` was given. */
    wellboreId: string | undefined;
    wellUuid: string | undefined;
    wellId: string | undefined;
    /** WITSML objects to store before the imported one (empty when `wellboreUuid` was given). */
    objects: Record<string, unknown>[];
}

/** Where the import writes: the dataspace and, when the caller owns one, its transaction. */
export interface WdmsImportScope {
    dataspaceId: string;
    transactionId?: string;
}

/**
 * Read one stored WITSML object by type and uuid, inside the caller's
 * transaction when given (so an object stored earlier in the same transaction
 * is visible). 404 when the dataspace does not hold it: every `*Uuid` anchor
 * a caller passes is checked here before it is written as a reference, so a
 * typo answers a client error instead of a store rejection (dangling DOR).
 */
async function readStoredObject(
    caller: WdmsImportCaller,
    scope: WdmsImportScope,
    type: "witsml21.Wellbore" | "witsml21.Well",
    uuid: string
): Promise<IResqmlDataObject> {
    const c = await createSession(caller.bearer, caller.partition, undefined, scope.transactionId, caller.userInfo).catch(err => {
        throw httpErrorFromEtpError(err);
    });
    try {
        const uri = EtpUri.createTypedObjectUri(scope.dataspaceId, type, uuid).uri;
        const [obj] = await c.getObjects([uri]);
        if (!obj) {
            throw new NotFoundException({
                description: `${type.split(".")[1]} ${uuid} not found in dataspace ${scope.dataspaceId}`
            });
        }
        return obj;
    } catch (err) {
        throw httpErrorFromEtpError(err);
    } finally {
        if (!scope.transactionId) {await c.closeSession().catch(() => undefined);}
    }
}

/**
 * Read the `witsml21.Wellbore` the caller wants to attach to and return its
 * identity (`Aliases[osdu]`).
 */
export async function readStoredWellbore(
    caller: WdmsImportCaller,
    scope: WdmsImportScope,
    uuid: string
): Promise<StoredWellboreIdentity> {
    const obj = await readStoredObject(caller, scope, "witsml21.Wellbore", uuid);
    return { uuid, osduId: OSDUContext.osduAlias(obj) };
}

/**
 * Resolve the `witsml21.Wellbore` (and `witsml21.Well`) the imported object
 * hangs off: reuse `body.wellboreUuid` after checking it is the record's
 * wellbore ({@link checkWellboreIdentity}), else derive deterministic UUIDs
 * from the master-data record ids and build the anchor objects with osdu
 * aliases.
 *
 * `wellboreReference` is the WPC's `WellboreID` as written (`id:` or
 * `id:<version>`); identity is the record id. The anchor records are read
 * from the Storage API, the catalog of record for master data: the Wellbore
 * DDMS `/wellbores/{id}` facade re-validates the stored record against its
 * bundled schema and answers 422 for catalog records with extra properties
 * (seen live), while Storage returns what the catalog holds.
 */
export async function resolveWdmsAnchors(
    caller: WdmsImportCaller,
    body: WdmsImportDto,
    wellboreReference: string | undefined,
    label: string,
    scope: WdmsImportScope
): Promise<WdmsAnchors> {
    const wellboreId = wellboreReference && OSDUContext.recordIdOfReference(wellboreReference);
    let wellbore: OsduRecord<WdmsWellboreData> | undefined;
    let well: OsduRecord<WdmsWellData> | undefined;
    if (body.wellboreUuid) {
        const stored = await readStoredWellbore(caller, scope, body.wellboreUuid);
        try {
            checkWellboreIdentity(stored, wellboreId, `${label} ${body.id}`);
        } catch (err) {
            throw new BadRequestException({ description: (err as Error).message });
        }
    } else {
        if (!wellboreId) {
            throw new BadRequestException({
                description: `${label} ${body.id} has no WellboreID; pass wellboreUuid to attach it to a stored Wellbore`
            });
        }
        wellbore = await fetchWdms<OsduRecord<WdmsWellboreData>>(caller, storageRecordPath(wellboreId));
        if (wellbore === undefined) {
            throw new NotFoundException({
                description: `Wellbore ${wellboreId} (WellboreID of ${label} ${body.id}) not found in the OSDU catalog; pass wellboreUuid to attach it to a stored Wellbore`
            });
        }
        const wellId = wellbore.data?.WellID && OSDUContext.recordIdOfReference(wellbore.data.WellID);
        if (wellId && !body.wellUuid) {
            well = await fetchWdms<OsduRecord<WdmsWellData>>(caller, storageRecordPath(wellId));
        }
        if (body.wellUuid) {
            await readStoredObject(caller, scope, "witsml21.Well", body.wellUuid);
        }
    }
    const wellId = wellbore?.data?.WellID && OSDUContext.recordIdOfReference(wellbore.data.WellID);
    const wellUuid = body.wellUuid ?? (wellId ? uuidV5(wellId) : undefined);
    const wellboreUuid = body.wellboreUuid ?? uuidV5(wellboreId as string);
    if (!body.wellboreUuid && !wellUuid) {
        throw new BadRequestException({
            description: `Wellbore ${wellboreId} has no WellID; pass wellUuid (or wellboreUuid) to anchor the ${label}`
        });
    }
    const wellTitle = well?.data?.FacilityName ?? wellId ?? "";
    const wellboreTitle = wellbore?.data?.FacilityName ?? wellboreId;

    const objects: Record<string, unknown>[] = [];
    if (!body.wellboreUuid) {
        const originator = caller.originator;
        if (!body.wellUuid && wellId) {
            objects.push(wdmsWellToWitsml(wellId, well?.data, wellUuid, { originator }));
        }
        objects.push(
            wdmsWellboreToWitsml(
                wellboreId as string,
                wellbore?.data,
                { uuid: wellUuid as string, title: wellTitle },
                wellboreUuid,
                { originator }
            )
        );
    }
    return { wellboreUuid, wellboreTitle, wellboreId, wellUuid, wellId, objects };
}

/**
 * Run `work` inside the caller's transaction, or inside a fresh one that is
 * committed on success and rolled back on failure.
 */
export function withImportTransaction<T>(
    caller: WdmsImportCaller,
    dataspaceId: string,
    transactionId: string | undefined,
    work: (txId: string) => Promise<T>
): Promise<T> {
    return withTransaction(
        { jwt: caller.bearer, dataPartitionId: caller.partition, userInfo: caller.userInfo },
        dataspaceId,
        transactionId,
        work
    );
}
