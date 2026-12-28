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
 * CRS resolution for the import lanes — one place that turns a caller's
 * `crs` input into a stored LocalDepth3dCrs / LocalTime3dCrs:
 *
 *   1. `{ uuid }`                 — must already exist (any RESQML line / domain).
 *   2. `{ epsgProjected, … }`     — identity; its deterministic uuid is looked
 *                                   up and the CRS is built when absent.
 *   3. `{ osduCrsId, … }`         — OSDU CRS reference ids, parsed to (2).
 *
 * The resolved CRS carries what a geometry lane needs to validate a file
 * header (Z convention, units) and to emit the right DOR type.
 */

import { BadRequestException } from "@nestjs/common";

import { Energistics, EtpUri, ResqmlClient } from "../client/ResqmlClient";
import logging from "../common/Logging";
import {
    BuiltObject,
    CrsCompletenessReport,
    CrsIdentity,
    CrsSummary,
    DataObject,
    Domain,
    LocalCrsSpec,
    OsduCompoundCrs,
    ResqmlVersion,
    buildLocalCrs,
    crsCompleteness,
    crsIdentity,
    crsIdentityTitle,
    crsIdentityUuid,
    crsSpecFromObject,
    crsSpecFromOsduIds,
    crsSummaryOf,
    osduCrsIdsOf,
    toOsduCompoundCrs
} from "../builders";

const logger = logging.getLogger("EtpClient");

/** Identity fields a caller may state (all optional except the EPSG / OSDU anchor). */
export interface CrsIdentityInput {
    title?: string;
    domain?: Domain;
    version?: ResqmlVersion;
    epsgProjected?: number;
    epsgVertical?: number;
    boundCtEpsg?: number;
    xOffset?: number;
    yOffset?: number;
    zOffset?: number;
    arealRotationRad?: number;
    projectedAxisOrder?: string;
    projectedUom?: string;
    verticalUom?: string;
    timeUom?: string;
    zIncreasingDownward?: boolean;
    projectedCrsName?: string;
    verticalCrsName?: string;
    originator?: string;
}

/** OSDU CRS reference ids (`Projected:EPSG::25832`, `BoundProjected:EPSG::23031_EPSG::1612`, `Vertical:EPSG::5714`). */
export interface CrsOsduInput extends CrsIdentityInput {
    osduCrsId: string;
    osduVerticalCrsId?: string;
}

export type CrsInput = { uuid: string } | CrsOsduInput | CrsIdentityInput;

export interface ResolvedCrs {
    uuid: string;
    /** Bare RESQML type for `ref()` (e.g. `obj_LocalDepth3dCrs`). */
    crsType: string;
    domain: Domain;
    version: ResqmlVersion;
    identity: CrsIdentity;
    /** True when the CRS was built for this write (absent from the dataspace). */
    created: boolean;
    osdu: OsduCompoundCrs;
    osduCrsId?: string;
    osduVerticalCrsId?: string;
    completeness: CrsCompletenessReport;
    /** The CRS object to prepend to the batch when `created`. */
    part?: BuiltObject;
}

const CRS_TYPES: ReadonlyArray<{ family: string; version: string; type: string; domain: Domain; line: ResqmlVersion }> = [
    { family: "resqml", version: "20", type: "obj_LocalDepth3dCrs", domain: "depth", line: "2.0.1" },
    { family: "resqml", version: "20", type: "obj_LocalTime3dCrs", domain: "time", line: "2.0.1" },
    { family: "resqml", version: "22", type: "LocalDepth3dCrs", domain: "depth", line: "2.2.0" },
    { family: "resqml", version: "22", type: "LocalTime3dCrs", domain: "time", line: "2.2.0" }
];

/** Fetch a stored CRS by uuid, trying every RESQML line / domain type. */
export async function findCrsByUuid(
    c: ResqmlClient,
    dataspaceId: string,
    uuid: string
): Promise<{ object: DataObject; spec: LocalCrsSpec } | undefined> {
    for (const t of CRS_TYPES) {
        const uri = EtpUri.createObjectUri(dataspaceId, t.family, t.version, t.type, uuid).uri;
        try {
            const [obj] = await c.getObjects([uri]);
            if (obj) {
                const spec = crsSpecFromObject(obj as unknown as DataObject);
                if (spec) return { object: obj as unknown as DataObject, spec };
            }
        } catch (err) {
            logger.debug(`CRS lookup ${uri} failed (${err})`);
        }
    }
    return undefined;
}

function bareCrsType(spec: LocalCrsSpec): string {
    return spec.domain === "time" ? "obj_LocalTime3dCrs" : "obj_LocalDepth3dCrs";
}

function describe(spec: LocalCrsSpec, created: boolean, part?: BuiltObject): ResolvedCrs {
    const identity = crsIdentity(spec);
    return {
        uuid: spec.uuid as string,
        crsType: bareCrsType(spec),
        domain: spec.domain,
        version: spec.version ?? "2.0.1",
        identity,
        created,
        osdu: toOsduCompoundCrs(spec),
        ...osduCrsIdsOf(identity),
        completeness: crsCompleteness(spec),
        ...(part ? { part } : {})
    };
}

/** Normalise the three accepted input shapes to a `LocalCrsSpec` (identity shapes) or a uuid. */
export function crsInputToSpec(input: CrsInput, defaults?: { version?: ResqmlVersion }): { uuid: string } | LocalCrsSpec {
    if (input === null || typeof input !== "object") {
        throw new BadRequestException({ description: "crs must be an object: { uuid } | { epsgProjected, … } | { osduCrsId, … }" });
    }
    if ("uuid" in input && input.uuid !== undefined) {
        if (typeof input.uuid !== "string" || !input.uuid) {
            throw new BadRequestException({ description: "crs.uuid must be a non-empty string" });
        }
        return { uuid: input.uuid };
    }
    let epsg: Pick<LocalCrsSpec, "epsgProjected" | "boundCtEpsg" | "epsgVertical"> = {};
    if ("osduCrsId" in input && input.osduCrsId !== undefined) {
        try {
            epsg = crsSpecFromOsduIds(input);
        } catch (err) {
            throw new BadRequestException({ description: (err as Error).message });
        }
    }
    const id = input as CrsIdentityInput;
    const spec: LocalCrsSpec = {
        title: id.title ?? "",
        domain: id.domain ?? "depth",
        version: id.version ?? defaults?.version,
        xOffset: id.xOffset ?? 0,
        yOffset: id.yOffset ?? 0,
        zOffset: id.zOffset,
        arealRotationRad: id.arealRotationRad,
        projectedAxisOrder: id.projectedAxisOrder,
        projectedUom: id.projectedUom,
        verticalUom: id.verticalUom,
        timeUom: id.timeUom,
        zIncreasingDownward: id.zIncreasingDownward,
        epsgProjected: epsg.epsgProjected ?? id.epsgProjected,
        boundCtEpsg: epsg.boundCtEpsg ?? id.boundCtEpsg,
        epsgVertical: epsg.epsgVertical ?? id.epsgVertical,
        projectedCrsName: id.projectedCrsName,
        verticalCrsName: id.verticalCrsName,
        originator: id.originator
    };
    if (spec.epsgProjected === undefined) {
        throw new BadRequestException({
            description: "crs needs an anchor: `uuid` (existing CRS), `epsgProjected` (identity) or `osduCrsId` (OSDU CRS reference id)"
        });
    }
    if (spec.domain !== "depth" && spec.domain !== "time") {
        throw new BadRequestException({ description: "crs.domain must be `depth` or `time`" });
    }
    spec.uuid = crsIdentityUuid(spec);
    if (!spec.title) spec.title = crsIdentityTitle(crsIdentity(spec));
    return spec;
}

/**
 * Resolve the caller's `crs` to a stored CRS. Identity shapes are idempotent:
 * the same identity always maps to the same uuid, and the CRS is only built
 * when that uuid is absent from the dataspace.
 */
export async function resolveCrs(
    c: ResqmlClient,
    dataspaceId: string,
    input: CrsInput,
    defaults?: { version?: ResqmlVersion }
): Promise<ResolvedCrs> {
    const norm = crsInputToSpec(input, defaults);
    if ("uuid" in norm && !("domain" in norm)) {
        const found = await findCrsByUuid(c, dataspaceId, norm.uuid);
        if (!found) {
            throw new BadRequestException({
                description: `crs.uuid ${norm.uuid} is not a LocalDepth3dCrs/LocalTime3dCrs in dataspace ${dataspaceId} ` +
                    "(list them with GET /dataspaces/{id}/info?include=crs or state the identity: epsgProjected / osduCrsId)"
            });
        }
        return describe(found.spec, false);
    }
    const spec = norm as LocalCrsSpec;
    const existing = await findCrsByUuid(c, dataspaceId, spec.uuid as string);
    if (existing) return describe({ ...existing.spec, version: existing.spec.version }, false);
    const built = buildLocalCrs(spec);
    return describe(spec, true, { object: built.object, arrays: [] });
}

/** Typed summaries of every local 3d CRS in a dataspace. */
export async function listCrs(c: ResqmlClient, dataspaceId: string): Promise<CrsSummary[]> {
    const dataspaceUri = EtpUri.createDataSpaceUri(dataspaceId).uri;
    const out: CrsSummary[] = [];
    for (const t of CRS_TYPES) {
        const resources = await c.getResources(
            dataspaceUri,
            Energistics.Etp.v12.Datatypes.Object.ContextScopeKind.targets,
            [`${t.family}${t.version}.${t.type}`]
        );
        const uris = resources.map(r => r.uri);
        if (uris.length === 0) continue;
        const objs = await c.getObjects(uris);
        for (const o of objs) {
            const s = o ? crsSummaryOf(o as unknown as DataObject) : undefined;
            if (s) out.push(s);
        }
    }
    return out.sort((a, b) => a.title.localeCompare(b.title) || a.uuid.localeCompare(b.uuid));
}
