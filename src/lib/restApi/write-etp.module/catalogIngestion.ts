// ============================================================================
// Copyright 2019-2022 Emerson Paradigm Holding LLC. All rights reserved.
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
 * Shared OSDU catalog-ingestion engine.
 *
 * This module owns the "build a manifest for a dataspace and push it to the OSDU
 * catalog" pipeline. It was extracted verbatim from the EPC upload controller so
 * that multiple routes (EPC auto-ingest, dataspace ACL re-ingest, ...) can reuse
 * the exact same, schema-guarded ingestion logic without duplicating it and
 * without adding extra API routes.
 *
 * It is intentionally framework-agnostic: callers pass the resolved
 * bearer/partition/collaboration values rather than an Express request.
 */

import { readFile } from "fs/promises";
import { join } from "path";
import { decode, JwtPayload } from "jsonwebtoken";

import { createSession } from "../ControllerUtils";
import {
    createManifest,
    DEFAULT_DATASPACE_TYPE_PATTERNS,
    DEFAULT_INGEST_EXCLUDE_PATTERNS,
    PropertyFilter
} from "../../jsonTypes/Manifest";
import { OSDUContext } from "../../jsonTypes/OsduContext";
import { normalizeCollaborationHeader } from "../../jsonTypes/CollaborationScope";
import { osduUrl } from "../../common/config";
import { safeFetch } from "../../common/SafeFetch";
import { bigIntToString } from "../../mlTypes/XmlJsonUtil";
import {
    ensureSchemaVersions,
    isSchemaRegistered,
    setSchemaRegistered,
    parseKindIdentity,
    resolveRegisteredKind,
    applyKindRemap,
    KindResolution
} from "../../jsonTypes/MilestoneKinds";

import logging from "../../common/Logging";
const logger = logging.getLogger("EtpClient");

/** Batch size for pushing records to OSDU Storage Service */
const STORAGE_BATCH_SIZE = 500;

/** Valid values for the autoIngest / reingest query parameter */
export type IngestMode = "records" | "workflow";

/** See {@link CatalogIngestionResult.verdict}. */
export type IngestVerdict = "ok" | "partial" | "unverified";

/**
 * Mode used when ingestion is requested without naming one (`autoIngest=true`,
 * `ingest: true`). The OSDU ingestion workflow is the platform's QC gate
 * (schema + referential integrity + entitlements), so it is the default; the
 * direct Storage PUT (`records`) is the schema-only fast path for callers that
 * opt in explicitly.
 */
export const DEFAULT_INGEST_MODE: IngestMode = "workflow";

/** Request-level ingestion switch accepted by routes that build a manifest. */
export type IngestOption = boolean | IngestMode;

/** Optional directory holding OSDU schema JSON files for auto-registration. */
const SCHEMA_DIR = process.env.RDMS_SCHEMA_DIR;

/** Result of an auto-ingest attempt (returned in the upload / re-ingest response). */
export interface CatalogIngestionResult {
    status: string;
    mode?: string;
    recordCount?: number;
    workflowRunId?: string;
    error?: string;
    /** Kinds skipped because no schema is registered on the target instance (kind → record count). */
    unsupportedKinds?: Record<string, number>;
    /** Kinds whose schema was auto-registered during this ingest. */
    registeredSchemas?: string[];
    /** Kinds substituted with a fallback kind before ingest (original kind → substituted kind). */
    remappedKinds?: Record<string, string>;
    /** Number of records that failed the resilient per-record fallback. */
    failedCount?: number;
    /** Sample of per-record failures (capped). */
    failures?: Array<{ id?: string; kind?: string; status: number; error: string }>;
    /** Number of reference-data records skipped because they already exist in Storage (not overwritten). */
    skippedExisting?: number;
    /**
     * What this call can PROVE about the catalog state. `ok`: every pushed
     * record was accepted by Storage (synchronous `records` mode, no
     * failure). `partial`: some records were rejected (see `failures`).
     * `unverified`: the manifest was handed to the asynchronous ingestion
     * workflow; poll `workflowRunId`, then check `recordIds` in Storage.
     */
    verdict?: IngestVerdict;
    /** Ids of the records this call pushed or submitted (deterministic; usable for a later Storage check). */
    recordIds?: string[];
    /**
     * How many of the source objects (e.g. the objects an EPC upload just
     * stored) ended up described by a manifest record. Present only when the
     * caller supplied {@link ManifestFilter.coverageObjects}.
     */
    coverage?: ManifestCoverage;
}

/** A stored ETP object, as far as coverage is concerned. */
export interface CoverageObject {
    objectType: string;
    uuid: string;
}

/** Maximum number of uncovered objects listed verbatim (the rest is counted). */
export const COVERAGE_SAMPLE_LIMIT = 50;

/** Coverage of a set of source objects by the records of a manifest. */
export interface ManifestCoverage {
    objects: number;
    covered: number;
    uncoveredCount: number;
    /** Uncovered objects per ETP type (`family+version.type`). */
    uncoveredByType: Record<string, number>;
    /** First {@link COVERAGE_SAMPLE_LIMIT} uncovered objects. */
    uncovered: CoverageObject[];
}

/** Record ids of every record a manifest carries (any section). */
export function manifestRecordIds(manifest: IngestableManifest): string[] {
    const records = [
        ...(manifest.Data?.Datasets ?? []),
        ...(manifest.Data?.WorkProductComponents ?? []),
        ...(manifest.Data?.WorkProduct ? [manifest.Data.WorkProduct] : []),
        ...(manifest.MasterData ?? []),
        ...(manifest.ReferenceData ?? [])
    ];
    return records
        .map(r => (r as { id?: unknown }).id)
        .filter((id): id is string => typeof id === "string");
}

/**
 * Measure which source objects a manifest describes. The join is the one
 * every RDDMS converter uses for its record id: `<partition>:<entity>:<uuid>`,
 * i.e. the ETP object uuid is the last `:`-separated segment of the id.
 */
export function computeManifestCoverage(
    manifest: IngestableManifest,
    objects: CoverageObject[]
): ManifestCoverage {
    const described = new Set<string>();
    for (const id of manifestRecordIds(manifest)) {
        const tail = id.substring(id.lastIndexOf(":") + 1).toLowerCase();
        if (tail) described.add(tail);
    }
    const uncoveredAll = objects.filter(o => !described.has(o.uuid.toLowerCase()));
    const uncoveredByType: Record<string, number> = {};
    for (const o of uncoveredAll) {
        uncoveredByType[o.objectType] = (uncoveredByType[o.objectType] ?? 0) + 1;
    }
    return {
        objects: objects.length,
        covered: objects.length - uncoveredAll.length,
        uncoveredCount: uncoveredAll.length,
        uncoveredByType,
        uncovered: uncoveredAll.slice(0, COVERAGE_SAMPLE_LIMIT)
    };
}

/** Resolved caller identity for an ingestion call (framework-agnostic). */
export interface IngestionAuth {
    bearer: string;
    partition?: string;
    /**
     * OSDU collaboration context (`x-collaboration`, any form accepted by
     * `parseCollaborationHeader`). When set, the records this ingest emits
     * are written as work-in-progress of that collaboration project; shared
     * catalog reads (reference data, referenced master-data) stay untagged.
     */
    collaboration?: string;
    /** Record id of the CollaborationProject bound to the dataspace, when the caller resolved it. */
    collaborationProject?: string;
}

/** Optional manifest-shaping controls for an ingestion call. */
export interface ManifestFilter {
    /**
     * Object URIs to ingest instead of the whole dataspace. Every URI must
     * belong to `dataspaceId`.
     */
    uris?: string[];
    typePatterns?: string[];
    propertyFilter?: PropertyFilter;
    excludePatterns?: string[];
    /**
     * Source objects to measure the manifest against; the result then carries
     * {@link CatalogIngestionResult.coverage}. Objects the filters drop or no
     * converter maps show up as uncovered, so a caller can tell "stored but
     * not catalogued" apart from "catalogued".
     */
    coverageObjects?: CoverageObject[];
}

/**
 * True when the gateway is running standalone (no OSDU services connected), in
 * which case catalog ingestion is a no-op that must be reported as "skipped"
 * rather than a failure.
 */
export function isOsduConnected(): boolean {
    return !!osduUrl && osduUrl !== "http://localhost";
}

/** Parse the autoIngest / reingest query value into an ingest mode. */
export function parseIngestMode(
    autoIngest?: IngestOption | string
): IngestMode | undefined {
    if (autoIngest === undefined || autoIngest === false) return undefined;
    if (autoIngest === true) return DEFAULT_INGEST_MODE;
    if (autoIngest === "records" || autoIngest === "workflow") return autoIngest;
    if (autoIngest === "true" || autoIngest === "1") return DEFAULT_INGEST_MODE;
    return undefined;
}

/**
 * Parse a comma-separated query value into a trimmed pattern list.
 * Returns undefined when the value is absent (caller applies its default);
 * returns [] when the value is present but empty (caller: no patterns).
 */
export function parseCsvPatterns(value?: string): string[] | undefined {
    if (value === undefined) return undefined;
    return value.split(",").map(s => s.trim()).filter(s => s.length > 0);
}

/** Parse the propertyFilter query value, defaulting to undefined when invalid/absent. */
export function parsePropertyFilter(value?: string): PropertyFilter | undefined {
    if (value === "canonical" || value === "none" || value === "all") return value;
    return undefined;
}

/**
 * Build an OSDU manifest for a dataspace and push it to the catalog via the
 * Storage Service (`records`) or the ingestion workflow (`workflow`).
 *
 * Returns a structured {@link CatalogIngestionResult}. Notable non-fatal
 * outcomes: `skipped` when no OSDU is connected (standalone RDDMS) or when no
 * record has a registered schema; `partial` when some records failed.
 */
export async function performCatalogIngestion(
    mode: IngestMode,
    dataspaceId: string,
    auth: IngestionAuth,
    registerMissing = false,
    manifestFilter?: ManifestFilter
): Promise<CatalogIngestionResult> {
    const bearer = auth.bearer;
    const partition = auth.partition;
    const partitionStr = typeof partition === "string" ? partition : "osdu";

    if (!osduUrl || osduUrl === "http://localhost") {
        return {
            status: "skipped",
            mode,
            error: "RDMS_OSDU_URL not configured - cannot push to catalog"
        };
    }

    try {
        // Align stamped kind versions with the live instance using the request
        // token (the startup init runs unauthenticated and can silently no-op).
        await ensureSchemaVersions(osduUrl, bearer, partitionStr);

        logger.info(`[autoIngest] Building manifest for dataspace '${dataspaceId}' (mode=${mode})...`);

        // Create a fresh ETP session for manifest building
        const manifestClient = await createSession(bearer, partition);
        if (!manifestClient) {
            return { status: "failed", mode, error: "Failed to create ETP session for manifest" };
        }

        const jwt = bearer ? (decode(bearer) as JwtPayload) : {};
        const context = new OSDUContext(
            typeof partition === "string" ? partition : "osdu",
            jwt === null || typeof jwt === "string" ? undefined : jwt?.unique_name,
            undefined, // tags
            true,      // createMissingReferences
            false      // includeArrayData - skip for speed
        );
        context.bearer = bearer;

        context.collaboration = normalizeCollaborationHeader(auth.collaboration);
        context.collaborationProject = auth.collaborationProject;

        const dataspaceUri = `eml:///dataspace('${dataspaceId}')`;
        const manifestUris = manifestFilter?.uris?.length
            ? manifestFilter.uris
            : [dataspaceUri];
        // Filter defaults preserve the lean auto-ingest preset, but now also
        // hard-exclude Activity/ActivityTemplate so canonical property filtering
        // cannot leave dangling references that fail the OSDU ingestion workflow.
        const manifest = await createManifest(
            manifestClient,
            manifestUris,
            context,
            manifestFilter?.typePatterns ?? DEFAULT_DATASPACE_TYPE_PATTERNS,
            1000,
            manifestFilter?.propertyFilter ?? "canonical",
            manifestFilter?.excludePatterns ?? DEFAULT_INGEST_EXCLUDE_PATTERNS
        );
        await manifestClient.closeSession();

        const coverage = manifestFilter?.coverageObjects
            ? computeManifestCoverage(manifest, manifestFilter.coverageObjects)
            : undefined;
        if (coverage && coverage.uncoveredCount > 0) {
            logger.warn(
                `[autoIngest] Manifest covers ${coverage.covered}/${coverage.objects} stored object(s); uncovered by type: `
                + Object.entries(coverage.uncoveredByType).map(([t, n]) => `${t}×${n}`).join(", ")
            );
        }

        const result = await ingestManifest(manifest, mode, context, registerMissing);
        return coverage ? { ...result, coverage } : result;
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`[autoIngest] Failed: ${msg}`);
        return { status: "failed", mode, error: msg };
    }
}

/** Minimal manifest shape consumed by {@link ingestManifest}. */
export interface IngestableManifest {
    Data?: {
        Datasets?: unknown[];
        WorkProduct?: unknown;
        WorkProductComponents?: unknown[];
    };
    MasterData?: unknown[];
    ReferenceData?: unknown[];
}

/**
 * Push an ALREADY BUILT manifest to the catalog. Shared by every route that
 * ends in an ingest (EPC upload auto-ingest, dataspace re-ingest and
 * `POST /manifests/build` with `ingest`), so the schema guard, kind fallback
 * and the records/workflow transports are defined exactly once.
 *
 * `context` must carry the caller's bearer/partition (and collaboration, if
 * any) - the same context the manifest was built with.
 */
export async function ingestManifest(
    manifest: IngestableManifest,
    mode: IngestMode,
    context: OSDUContext,
    registerMissing = false
): Promise<CatalogIngestionResult> {
    if (!isOsduConnected()) {
        return {
            status: "skipped",
            mode,
            error: "RDMS_OSDU_URL not configured - cannot push to catalog"
        };
    }
    const bearer = context.bearer;
    const partitionStr = context.partition ?? "osdu";
    try {
        // Collect all records from manifest
        const records = [
            ...(manifest.Data?.Datasets ?? []),
            ...(manifest.Data?.WorkProductComponents ?? []),
            ...(manifest.Data?.WorkProduct ? [manifest.Data.WorkProduct] : []),
            ...(manifest.MasterData ?? []),
            ...(manifest.ReferenceData ?? [])
        ];

        if (records.length === 0) {
            return { status: "completed", mode, recordCount: 0 };
        }

        // Guard: drop records whose kind has no schema on the target instance
        // (optionally auto-registering first) so one unsupported kind cannot
        // fail the entire atomic batch / workflow.
        const { pushable, unsupportedKinds, registeredSchemas, remappedKinds } =
            await partitionBySchema(records, bearer, partitionStr, registerMissing);

        const unsupportedCount = records.length - pushable.length;
        if (unsupportedCount > 0) {
            logger.warn(
                `[autoIngest] Skipping ${unsupportedCount} record(s) with unregistered kinds: `
                + `${Object.entries(unsupportedKinds).map(([k, n]) => `${k}×${n}`).join(", ")}`
            );
        }
        if (Object.keys(remappedKinds).length > 0) {
            logger.info(
                `[autoIngest] Remapped ${Object.keys(remappedKinds).length} unregistered kind(s) to fallbacks: `
                + `${Object.entries(remappedKinds).map(([k, v]) => `${k}→${v}`).join(", ")}`
            );
        }

        const extra: Partial<CatalogIngestionResult> = {};
        if (Object.keys(unsupportedKinds).length > 0) extra.unsupportedKinds = unsupportedKinds;
        if (registeredSchemas.length > 0) extra.registeredSchemas = registeredSchemas;
        if (Object.keys(remappedKinds).length > 0) extra.remappedKinds = remappedKinds;

        if (pushable.length === 0) {
            return {
                status: "skipped",
                mode,
                recordCount: 0,
                error: "No records with a registered schema to ingest",
                ...extra
            };
        }

        logger.info(`[autoIngest] Manifest built: ${pushable.length}/${records.length} record(s) pushable. Pushing via ${mode}...`);

        if (mode === "workflow") {
            const pruned = pruneManifest(manifest, new Set(pushable));
            const result = await pushViaWorkflow(pruned, context);
            return { ...result, ...extra };
        } else {
            const result = await pushViaRecords(pushable, context);
            return { ...result, ...extra };
        }
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`[autoIngest] Failed: ${msg}`);
        return { status: "failed", mode, error: msg };
    }
}

/**
 * Partition manifest records into those whose OSDU `kind` can be ingested on
 * the target Schema Service (pushable) and those that cannot (unsupported).
 *
 * For each unregistered kind, before giving up, it is resolved via the shared
 * {@link resolveRegisteredKind} rule (nearest registered version, then a
 * registered generic sibling) - the same rule the manifest builder applies
 * under `schemaCompat`. When `registerMissing` is set, an unregistered kind is
 * first offered to {@link tryRegisterSchema}. Records whose kind is remapped
 * have their `kind` rewritten in place (and `data.Type` stamped for generic
 * substitutions) so the object is ingested rather than skipped.
 */
async function partitionBySchema(
    records: unknown[],
    bearer: string | undefined,
    partition: string,
    registerMissing: boolean
): Promise<{
    pushable: unknown[];
    unsupportedKinds: Record<string, number>;
    registeredSchemas: string[];
    remappedKinds: Record<string, string>;
}> {
    const distinctKinds = [...new Set(
        records.map((r: any) => r?.kind).filter((k): k is string => typeof k === "string")
    )];

    const resolution = new Map<string, KindResolution>();
    const registeredSchemas: string[] = [];
    const remappedKinds: Record<string, string> = {};

    for (const kind of distinctKinds) {
        // 1) exact schema already registered
        if (await isSchemaRegistered(kind, osduUrl, bearer, partition)) {
            resolution.set(kind, { action: "ok" });
            continue;
        }
        // 2) optionally auto-register the exact kind
        if (registerMissing && await tryRegisterSchema(kind, bearer, partition)) {
            setSchemaRegistered(kind, true);
            registeredSchemas.push(kind);
            resolution.set(kind, { action: "ok" });
            continue;
        }
        // 3) shared compatibility rule (nearest version, then generic sibling)
        const res = await resolveRegisteredKind(kind, osduUrl, bearer, partition);
        if (res.action === "remap") {
            remappedKinds[kind] = res.newKind;
            logger.info(`[autoIngest] Kind fallback: '${kind}' → '${res.newKind}'`
                + (res.genericType ? ` (Type='${res.genericType}')` : ""));
        }
        resolution.set(kind, res);
    }

    const pushable: unknown[] = [];
    const unsupportedKinds: Record<string, number> = {};
    for (const r of records as any[]) {
        const kind = r?.kind;
        if (typeof kind !== "string") continue;
        const res = resolution.get(kind);
        if (!res || res.action === "unsupported") {
            unsupportedKinds[kind] = (unsupportedKinds[kind] ?? 0) + 1;
            continue;
        }
        if (res.action === "remap") applyKindRemap(r, res);
        pushable.push(r);
    }
    return { pushable, unsupportedKinds, registeredSchemas, remappedKinds };
}

/**
 * Attempt to register a missing schema on the OSDU Schema Service from a JSON
 * file under `RDMS_SCHEMA_DIR` (named `<entityType>:<version>.json`).
 * Returns true if the schema is (now) registered, false if no source is
 * available or registration failed.
 */
async function tryRegisterSchema(
    kind: string,
    bearer: string | undefined,
    partition: string
): Promise<boolean> {
    const identity = parseKindIdentity(kind);
    if (!identity) return false;

    const schema = await loadSchemaJson(kind, identity.entityType,
        `${identity.schemaVersionMajor}.${identity.schemaVersionMinor}.${identity.schemaVersionPatch}`);
    if (!schema) {
        logger.warn(
            `[autoIngest] Cannot auto-register '${kind}': no schema JSON found `
            + `(set RDMS_SCHEMA_DIR and provide '${identity.entityType}:`
            + `${identity.schemaVersionMajor}.${identity.schemaVersionMinor}.${identity.schemaVersionPatch}.json'), `
            + "or register it in the OSDU Schema Service manually."
        );
        return false;
    }

    const body = JSON.stringify({
        schemaInfo: { schemaIdentity: identity, status: "PUBLISHED" },
        schema
    }, bigIntToString);

    try {
        const res = await safeFetch(`${osduUrl}/api/schema-service/v1/schema`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Content-Length": `${Buffer.byteLength(body)}`,
                "Authorization": `Bearer ${bearer}`,
                "data-partition-id": partition
            },
            body
        });
        if (res.status === 200 || res.status === 201) {
            logger.info(`[autoIngest] Registered schema '${kind}'`);
            return true;
        }
        if (res.status === 409) {
            logger.info(`[autoIngest] Schema '${kind}' already registered`);
            return true;
        }
        const errText = await res.text().catch(() => "unknown");
        logger.warn(`[autoIngest] Schema registration failed for '${kind}' (${res.status}): ${errText}`);
        return false;
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(`[autoIngest] Schema registration error for '${kind}': ${msg}`);
        return false;
    }
}

/** Load a schema JSON body from RDMS_SCHEMA_DIR, if configured and present. */
async function loadSchemaJson(
    kind: string,
    entityType: string,
    version: string
): Promise<unknown | undefined> {
    if (!SCHEMA_DIR) return undefined;
    const candidates = [
        `${entityType}:${version}.json`,
        `${entityType}.${version}.json`,
        `${kind}.json`
    ];
    for (const name of candidates) {
        try {
            const raw = await readFile(join(SCHEMA_DIR, name), "utf8");
            return JSON.parse(raw);
        } catch { /* try next candidate */ }
    }
    return undefined;
}

/** Return a shallow copy of the manifest keeping only the given records. */
function pruneManifest(manifest: any, keep: Set<unknown>): unknown {
    const pruned = { ...manifest, Data: { ...manifest.Data } };
    if (Array.isArray(pruned.Data?.Datasets)) {
        pruned.Data.Datasets = pruned.Data.Datasets.filter((r: unknown) => keep.has(r));
    }
    if (Array.isArray(pruned.Data?.WorkProductComponents)) {
        pruned.Data.WorkProductComponents = pruned.Data.WorkProductComponents.filter((r: unknown) => keep.has(r));
    }
    if (pruned.Data?.WorkProduct && !keep.has(pruned.Data.WorkProduct)) {
        delete pruned.Data.WorkProduct;
    }
    if (Array.isArray(pruned.MasterData)) {
        pruned.MasterData = pruned.MasterData.filter((r: unknown) => keep.has(r));
    }
    if (Array.isArray(pruned.ReferenceData)) {
        pruned.ReferenceData = pruned.ReferenceData.filter((r: unknown) => keep.has(r));
    }
    return pruned;
}

async function pushViaRecords(
    records: unknown[],
    context: OSDUContext
): Promise<CatalogIngestionResult> {
    let totalPushed = 0;
    const failures: Array<{ id?: string; kind?: string; status: number; error: string }> = [];

    // Deduplicate records by id - Storage API rejects batches with duplicate IDs
    const seenIds = new Set<string>();
    const uniqueRecords = records.filter((r: any) => {
        const id = r?.id;
        if (!id || seenIds.has(id)) return false;
        seenIds.add(id);
        return true;
    });
    if (uniqueRecords.length < records.length) {
        logger.info(`[autoIngest] Deduplicated ${records.length - uniqueRecords.length} duplicate record(s)`);
    }

    // Never overwrite shared reference-data catalog records (e.g. CoordinateReferenceSystem)
    // that already exist in Storage. The manifest builder synthesizes a low-fidelity
    // reference-data stub purely so downstream object references resolve; PUTting it over an
    // authoritative catalog record (loaded by the OSDU datafier from the IOGP manifests)
    // both clobbers the real content (nulling BaseCRS/PersistableReference/Wgs84Coordinates/…)
    // and churns the version history, stamping the ingesting user as the modifier. So we only
    // create reference-data records that are MISSING; existing ones are left untouched.
    // (Fail-open: if the existence check errors, we still PUT so genuine creates are not lost.)
    let skippedExisting = 0;
    const pushRecords: unknown[] = [];
    {
        const SKIP_CHECK_CONCURRENCY = 8;
        const checks = uniqueRecords.map(rec => ({ rec, skip: false }));
        for (let i = 0; i < checks.length; i += SKIP_CHECK_CONCURRENCY) {
            const slice = checks.slice(i, i + SKIP_CHECK_CONCURRENCY);
            await Promise.all(slice.map(async entry => {
                if (isReferenceDataRecord(entry.rec)) {
                    entry.skip = await referenceDataExists(entry.rec, context);
                }
            }));
        }
        for (const { rec, skip } of checks) {
            if (skip) {
                skippedExisting += 1;
            } else {
                pushRecords.push(rec);
            }
        }
    }
    if (skippedExisting > 0) {
        logger.info(`[autoIngest] Skipped ${skippedExisting} existing reference-data catalog record(s) (not overwriting authoritative content)`);
    }

    for (let i = 0; i < pushRecords.length; i += STORAGE_BATCH_SIZE) {
        const batch = pushRecords.slice(i, i + STORAGE_BATCH_SIZE);
        const res = await putRecords(batch, context);
        if (res.ok) {
            const result = await res.json() as { recordCount?: number };
            totalPushed += result?.recordCount ?? batch.length;
            continue;
        }

        // Storage validates a PUT batch atomically: one bad record fails the
        // whole batch. Retry each record individually so the valid ones still
        // land, and capture the offenders for the response.
        const errText = await res.text().catch(() => "unknown");
        logger.warn(
            `[autoIngest] Storage batch ${Math.floor(i / STORAGE_BATCH_SIZE) + 1} failed (${res.status}): `
            + `${errText.slice(0, 300)} - retrying ${batch.length} record(s) individually`
        );
        for (const rec of batch) {
            const single = await putRecords([rec], context);
            if (single.ok) {
                totalPushed += 1;
            } else {
                const et = await single.text().catch(() => "unknown");
                failures.push({
                    id: (rec as any)?.id,
                    kind: (rec as any)?.kind,
                    status: single.status,
                    error: et.slice(0, 300)
                });
            }
        }
    }

    if (failures.length > 0) {
        const byKind = failures.reduce<Record<string, number>>((acc, f) => {
            const k = f.kind ?? "unknown";
            acc[k] = (acc[k] ?? 0) + 1;
            return acc;
        }, {});
        logger.warn(
            `[autoIngest] ${failures.length} record(s) rejected by Storage: `
            + `${Object.entries(byKind).map(([k, n]) => `${k}×${n}`).join(", ")}`
        );
    }

    logger.info(`[autoIngest] Pushed ${totalPushed}/${pushRecords.length} records via Storage Service`);
    const failedIds = new Set(failures.map(f => f.id));
    return {
        status: failures.length > 0 ? "partial" : "completed",
        mode: "records",
        recordCount: totalPushed,
        verdict: failures.length > 0 ? "partial" : "ok",
        recordIds: pushRecords
            .map(r => (r as { id?: unknown }).id)
            .filter((id): id is string => typeof id === "string" && !failedIds.has(id)),
        ...(skippedExisting > 0 ? { skippedExisting } : {}),
        ...(failures.length > 0 ? { failedCount: failures.length, failures: failures.slice(0, 20) } : {})
    };
}

/** True when the record is an OSDU reference-data catalog record. */
function isReferenceDataRecord(rec: unknown): boolean {
    const kind = (rec as { kind?: unknown })?.kind;
    return typeof kind === "string" && kind.includes("reference-data--");
}

/**
 * Return true when the reference-data record already exists in Storage, so it must
 * NOT be overwritten by the manifest's synthesized stub. Returns false when the record
 * is missing (404) or the check cannot be made (fail-open so genuine creates still PUT).
 */
async function referenceDataExists(
    rec: unknown,
    context: OSDUContext
): Promise<boolean> {
    const id = (rec as { id?: unknown })?.id;
    if (typeof id !== "string" || id.length === 0) {
        return false;
    }
    try {
        // Shared scope: reference data is never collaboration-tagged.
        const res = await safeFetch(
            `${osduUrl}/api/storage/v2/records/${encodeURIComponent(id)}`,
            { method: "GET", headers: context.osduHeaders("shared") }
        );
        // 200 → exists (skip); 404 → missing (create); anything else → fail-open (PUT).
        return res.ok;
    } catch {
        return false;
    }
}

/**
 * PUT a batch of records to the OSDU Storage Service. Emitted records are
 * `collaboration`-scoped: inside a collaboration project they become WIP.
 */
async function putRecords(
    batch: unknown[],
    context: OSDUContext
): Promise<Response> {
    const body = JSON.stringify(batch, bigIntToString);
    return safeFetch(`${osduUrl}/api/storage/v2/records`, {
        method: "PUT",
        headers: {
            "Content-Type": "application/json",
            "Content-Length": `${Buffer.byteLength(body)}`,
            ...context.osduHeaders("collaboration")
        },
        body
    });
}

async function pushViaWorkflow(
    manifest: unknown,
    context: OSDUContext
): Promise<CatalogIngestionResult> {
    // The reference Osdu_ingest DAG reads executionContext.Payload
    // (AppKey + data-partition-id) in its validate step and fails the run
    // outright when it is absent - same envelope our rddms_pipeline DAG sends.
    const workflowBody = JSON.stringify({
        executionContext: {
            Payload: {
                AppKey: "rddms",
                "data-partition-id": context.partition
            },
            manifest
        }
    }, bigIntToString);

    const res = await safeFetch(
        `${osduUrl}/api/workflow/v1/workflow/Osdu_ingest/workflowRun`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Content-Length": `${Buffer.byteLength(workflowBody)}`,
                ...context.osduHeaders("collaboration")
            },
            body: workflowBody
        }
    );

    if (!res.ok) {
        const errText = await res.text().catch(() => "unknown");
        return {
            status: "failed",
            mode: "workflow",
            error: `Workflow service returned ${res.status}: ${errText}`
        };
    }

    const result = await res.json() as { runId?: string };
    logger.info(`[autoIngest] Workflow run submitted: ${result?.runId}`);
    return {
        status: "submitted",
        mode: "workflow",
        workflowRunId: result?.runId,
        verdict: "unverified",
        recordIds: manifestRecordIds(manifest as IngestableManifest)
    };
}
