/**
 * OSDU Schema Kind Resolution.
 *
 * At startup, queries the OSDU Schema Service to discover the latest registered
 * schema version for each entity type (forward-compatible with M28, M29, ...).
 * Falls back to a static table (aligned with data-definitions master) when the Schema Service
 * is unavailable (standalone/local mode).
 *
 * Usage:
 *   import { getKind, initSchemaVersions } from "./MilestoneKinds";
 *   await initSchemaVersions();       // call once at startup
 *   const kind = getKind("WellLog");  // → "osdu:wks:work-product-component--WellLog:1.3.0" (from Schema Service)
 *                                     // → "osdu:wks:work-product-component--WellLog:1.3.0" (static fallback)
 *
 * Env vars:
 *   RDMS_OSDU_URL - base URL for Schema Service query (optional)
 */

import logging from "../common/Logging";
import { safeFetch } from "../common/SafeFetch";
const logger = logging.getLogger({ name: "MilestoneKinds", level: "info" });

/** Runtime-resolved kinds from Schema Service (populated by initSchemaVersions). */
let resolvedKinds: Map<string, string> | undefined;

/** De-dupes concurrent lazy initialisation attempts (ensureSchemaVersions). */
let schemaInitPromise: Promise<void> | undefined;

/**
 * Timestamp (ms) of the last completed schema-sync attempt that resolved
 * nothing. On instances whose Schema Service LIST endpoint returns empty
 * (e.g. preship), `resolvedKinds` never populates, so without this guard the
 * 4 schema-service round-trips would re-fire on *every* manifest build. We
 * back off and reuse the static fallback for a cooldown window instead.
 */
let schemaInitEmptyAt: number | undefined;
const SCHEMA_INIT_COOLDOWN_MS = 5 * 60 * 1000;

/** Per-kind "is this schema registered on the target instance?" cache. */
const schemaExistsCache = new Map<string, boolean>();
/**
 * In-flight lookups keyed by kind so concurrent callers share one request, and
 * a short-lived "assume present" memo for transient failures (network/TLS/5xx).
 * Without the latter an unreachable schema service is re-probed once PER
 * RECORD (serial, ~0.3-10s each) instead of once per kind: observed 61s builds
 * on a 136-object dataspace. The memo expires so a later request with a valid
 * token / restored network still resolves the real answer.
 */
const schemaExistsInflight = new Map<string, Promise<boolean>>();
const schemaExistsTransient = new Map<string, number>();
const SCHEMA_EXISTS_TRANSIENT_TTL_MS = 60 * 1000;

/**
 * Query the OSDU Schema Service to discover the latest version of each
 * work-product-component, master-data, and dataset schema.
 *
 * Call once at server startup. If the service is unreachable, logs a warning
 * and falls back to the static table.
 */
export async function initSchemaVersions(
  osduBaseUrl?: string,
  token?: string,
  dataPartitionId?: string
): Promise<void> {
  const baseUrl = osduBaseUrl || process.env.RDMS_OSDU_URL;
  if (!baseUrl) {
    logger.info("No RDMS_OSDU_URL configured - using static fallback");
    return;
  }

  const schemaUrl = `${baseUrl.replace(/\/$/, "")}/api/schema-service/v1/schema`;
  const headers: Record<string, string> = {
    "Accept": "application/json"
  };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (dataPartitionId) headers["data-partition-id"] = dataPartitionId;

  try {
    const kinds = new Map<string, string>();

    // Fire all entity-prefix queries concurrently. The previous sequential
    // loop paid up to 4 × 10s of latency per build; M26 never made these
    // calls at all, so this parallel wave is the closest fast-path equivalent.
    const entityPrefixes = ["work-product-component", "master-data", "dataset", "reference-data"];
    const results = await Promise.all(
      entityPrefixes.map(async entityPrefix => {
        const url = `${schemaUrl}?authority=osdu&source=wks&entityType=${entityPrefix}--*&status=PUBLISHED&limit=1000`;
        try {
          const resp = await safeFetch(url, { headers, signal: AbortSignal.timeout(10000) });
          if (!resp.ok) {
            logger.warn(`Schema Service returned ${resp.status} for ${entityPrefix} - skipping`);
            return [] as Array<{ schemaIdentity: { id: string } }>;
          }
          const body = await resp.json() as { schemaInfos?: Array<{ schemaIdentity: { id: string } }> };
          return body.schemaInfos ?? [];
        } catch (err: any) {
          logger.warn(`Schema Service query failed for ${entityPrefix} (${err?.message ?? err}) - skipping`);
          return [] as Array<{ schemaIdentity: { id: string } }>;
        }
      })
    );

    for (const infos of results) {
      for (const info of infos) {
        const id = info.schemaIdentity?.id;
        if (!id) continue;
        // id format: "osdu:wks:work-product-component--WellLog:1.3.0"
        const match = id.match(/^osdu:wks:[\w-]+--(\w+):/);
        if (!match) continue;
        const entityType = match[1];
        const existing = kinds.get(entityType);
        if (!existing || compareVersions(id, existing) > 0) {
          kinds.set(entityType, id);
        }
      }
    }

    if (kinds.size > 0) {
      resolvedKinds = kinds;
      schemaInitEmptyAt = undefined;
      logger.info(`Schema Service: resolved ${kinds.size} entity types from ${baseUrl}`);
    } else {
      schemaInitEmptyAt = Date.now();
      logger.warn("Schema Service returned no schemas - using static fallback");
    }
  } catch (err: any) {
    schemaInitEmptyAt = Date.now();
    logger.warn(`Schema Service unavailable (${err?.message ?? err}) - using static fallback`);
  }
}

/** Compare two kind strings by their trailing semver. Returns >0 if a > b. */
function compareVersions(a: string, b: string): number {
  const va = a.match(/:(\d+)\.(\d+)\.(\d+)$/);
  const vb = b.match(/:(\d+)\.(\d+)\.(\d+)$/);
  if (!va || !vb) return 0;
  for (let i = 1; i <= 3; i++) {
    const diff = parseInt(va[i]) - parseInt(vb[i]);
    if (diff !== 0) return diff;
  }
  return 0;
}

// ─── Static fallback table (aligned with data-definitions master) ────────────

const PREFIX_WPC = "osdu:wks:work-product-component--";
const PREFIX_MD = "osdu:wks:master-data--";
const PREFIX_REF = "osdu:wks:reference-data--";
const PREFIX_DS = "osdu:wks:dataset--";

const FALLBACK_KINDS = new Map<string, string>([
  // ─── Master Data ───────────────────────────────────────────────────────────
  ["Well", `${PREFIX_MD}Well:1.3.0`],
  ["Wellbore", `${PREFIX_MD}Wellbore:1.3.0`],
  ["ActivityTemplate", `${PREFIX_MD}ActivityTemplate:1.1.0`],
  ["SeismicAcquisitionSurvey", `${PREFIX_MD}SeismicAcquisitionSurvey:1.4.0`],
  ["BoundaryFeature", `${PREFIX_MD}BoundaryFeature:1.1.0`],
  ["Reservoir", `${PREFIX_MD}Reservoir:2.0.0`],
  ["ReservoirSegment", `${PREFIX_MD}ReservoirSegment:2.0.0`],

  // ─── Work Product Components - Wells ───────────────────────────────────────
  ["WellLog", `${PREFIX_WPC}WellLog:1.3.0`],
  ["WellboreTrajectory", `${PREFIX_WPC}WellboreTrajectory:1.3.0`],

  // ─── Work Product Components - Interpretations ─────────────────────────────
  ["EarthModelInterpretation", `${PREFIX_WPC}EarthModelInterpretation:1.2.0`],
  ["FaultInterpretation", `${PREFIX_WPC}FaultInterpretation:1.3.0`],
  ["HorizonInterpretation", `${PREFIX_WPC}HorizonInterpretation:1.2.0`],
  ["GeobodyBoundaryInterpretation", `${PREFIX_WPC}GeobodyBoundaryInterpretation:1.2.0`],
  ["GeobodyInterpretation", `${PREFIX_WPC}GeobodyInterpretation:1.3.0`],
  ["FluidBoundaryInterpretation", `${PREFIX_WPC}FluidBoundaryInterpretation:1.2.0`],
  ["RockFluidOrganizationInterpretation", `${PREFIX_WPC}RockFluidOrganizationInterpretation:1.2.0`],
  ["RockFluidUnitInterpretation", `${PREFIX_WPC}RockFluidUnitInterpretation:1.3.0`],
  ["StructuralOrganizationInterpretation", `${PREFIX_WPC}StructuralOrganizationInterpretation:1.2.0`],
  ["StratigraphicColumn", `${PREFIX_WPC}StratigraphicColumn:1.2.0`],
  ["StratigraphicColumnRankInterpretation", `${PREFIX_WPC}StratigraphicColumnRankInterpretation:1.3.0`],
  ["StratigraphicUnitInterpretation", `${PREFIX_WPC}StratigraphicUnitInterpretation:1.3.0`],
  ["WellboreMarkerSet", `${PREFIX_WPC}WellboreMarkerSet:1.2.0`],
  ["WellboreInterpretation", `${PREFIX_WPC}WellboreInterpretation:1.2.0`],
  ["UnsealedSurfaceFramework", `${PREFIX_WPC}UnsealedSurfaceFramework:1.2.0`],
  ["SealedSurfaceFramework", `${PREFIX_WPC}SealedSurfaceFramework:1.2.0`],
  ["ReservoirCompartmentInterpretation", `${PREFIX_WPC}ReservoirCompartmentInterpretation:1.2.0`],

  // ─── Work Product Components - Representations / Properties ────────────────
  ["GenericRepresentation", `${PREFIX_WPC}GenericRepresentation:1.2.0`],
  ["GenericProperty", `${PREFIX_WPC}GenericProperty:1.2.0`],
  ["IjkGridRepresentation", `${PREFIX_WPC}IjkGridRepresentation:1.2.0`],
  ["UnstructuredGridRepresentation", `${PREFIX_WPC}UnstructuredGridRepresentation:1.2.0`],
  ["GridConnectionSetRepresentation", `${PREFIX_WPC}GridConnectionSetRepresentation:1.2.0`],
  ["SubRepresentation", `${PREFIX_WPC}SubRepresentation:1.2.0`],
  ["StructureMap", `${PREFIX_WPC}StructureMap:1.0.0`],
  ["LocalModelCompoundCrs", `${PREFIX_WPC}LocalModelCompoundCrs:1.2.0`],
  ["LocalBoundaryFeature", `${PREFIX_WPC}LocalBoundaryFeature:1.2.0`],
  ["LocalModelFeature", `${PREFIX_WPC}LocalModelFeature:1.2.0`],
  ["LocalRockVolumeFeature", `${PREFIX_WPC}LocalRockVolumeFeature:1.2.0`],
  ["PersistedCollection", `${PREFIX_WPC}PersistedCollection:1.1.0`],
  ["TimeSeries", `${PREFIX_WPC}TimeSeries:1.2.0`],
  ["ColumnBasedTable", `${PREFIX_WPC}ColumnBasedTable:1.3.0`],
  ["Activity", `${PREFIX_WPC}Activity:1.4.0`],

  // ─── Work Product Components - Seismic ─────────────────────────────────────
  ["SeismicBinGrid", `${PREFIX_WPC}SeismicBinGrid:1.3.0`],
  ["SeismicHorizon", `${PREFIX_WPC}SeismicHorizon:2.0.0`],
  ["SeismicFault", `${PREFIX_WPC}SeismicFault:2.0.0`],
  ["SeismicLineGeometry", `${PREFIX_WPC}SeismicLineGeometry:1.2.0`],
  ["GenericBinGrid", `${PREFIX_WPC}GenericBinGrid:1.0.0`],
  ["HorizonControlPoints", `${PREFIX_WPC}HorizonControlPoints:1.0.0`],

  // ─── Master Data - WITSML ──────────────────────────────────────────────────
  ["Rig", `${PREFIX_MD}Rig:1.3.0`],
  ["FluidsReport", `${PREFIX_MD}FluidsReport:1.3.0`],
  ["BHARun", `${PREFIX_MD}BHARun:1.3.0`],

  // ─── Work Product Components - Reservoir Management / Simulation ───────────
  ["FluidModel", `${PREFIX_WPC}FluidModel:1.0.0`],
  ["SaturationFunctionSet", `${PREFIX_WPC}SaturationFunctionSet:1.0.0`],
  ["ReservoirModelScenario", `${PREFIX_WPC}ReservoirModelScenario:1.0.0`],
  ["ReservoirSimulationModel", `${PREFIX_WPC}ReservoirSimulationModel:1.0.0`],
  ["ReservoirSimulationEquilibriumModel", `${PREFIX_WPC}ReservoirSimulationEquilibriumModel:1.0.0`],
  ["ReservoirSimulationRockPhysicsModel", `${PREFIX_WPC}ReservoirSimulationRockPhysicsModel:1.0.0`],
  ["ReservoirSimulationRunConfiguration", `${PREFIX_WPC}ReservoirSimulationRunConfiguration:1.0.0`],
  ["ReservoirEstimatedVolumes", `${PREFIX_WPC}ReservoirEstimatedVolumes:1.1.1`],
  ["ProductionValues", `${PREFIX_WPC}ProductionValues:1.1.1`],
  ["GeoLabelSet", `${PREFIX_WPC}GeoLabelSet:1.1.0`],

  // ─── Reference Data ────────────────────────────────────────────────────────
  ["PropertyType", `${PREFIX_REF}PropertyType:1.0.0`],

  // ─── Datasets ──────────────────────────────────────────────────────────────
  ["ETPDataspace", `${PREFIX_DS}ETPDataspace:1.0.1`],
]);

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Get the full OSDU kind string for a given entity type.
 *
 * Returns the Schema Service resolved version if available,
 * otherwise the static fallback.
 */
export function getKind(entityType: string): string | undefined {
  if (resolvedKinds) {
    return resolvedKinds.get(entityType);
  }
  return FALLBACK_KINDS.get(entityType);
}

/**
 * Get the full OSDU kind string, falling back to GenericRepresentation if
 * the requested type doesn't exist.
 */
export function getKindOrFallback(entityType: string): string {
  return getKind(entityType) ?? getKind("GenericRepresentation") as string;
}

/**
 * Returns true if the given entity type has a known kind.
 */
export function isKindAvailable(entityType: string): boolean {
  return getKind(entityType) !== undefined;
}

/**
 * Get all kind strings (for schema registration).
 */
export function getAllKinds(): string[] {
  if (resolvedKinds) {
    return Array.from(resolvedKinds.values());
  }
  return Array.from(FALLBACK_KINDS.values());
}

/**
 * Lazily resolve schema versions against the live Schema Service using a real
 * request token.
 *
 * `initSchemaVersions()` runs once at startup, but on a secured OSDU instance it
 * has no bearer token / data-partition-id and the Schema Service call is rejected,
 * so we silently keep the static fallback. This helper re-attempts resolution the
 * first time an authenticated request flows through, and caches the result. If the
 * attempt fails (or nothing resolves) it stays on the static fallback and allows a
 * later request to retry.
 */
export async function ensureSchemaVersions(
  osduBaseUrl?: string,
  token?: string,
  dataPartitionId?: string
): Promise<void> {
  if (resolvedKinds) return;
  // A recent attempt resolved nothing (e.g. Schema Service LIST is empty on
  // this instance). Reuse the static fallback for the cooldown window instead
  // of re-firing the schema-service queries on every single manifest build.
  if (schemaInitEmptyAt !== undefined &&
      Date.now() - schemaInitEmptyAt < SCHEMA_INIT_COOLDOWN_MS) {
    return;
  }
  if (!schemaInitPromise) {
    schemaInitPromise = initSchemaVersions(osduBaseUrl, token, dataPartitionId)
      .catch(err => {
        logger.warn(`ensureSchemaVersions failed (${err?.message ?? err}) - keeping static fallback`);
      })
      .finally(() => {
        // Allow a later authenticated request to retry if nothing resolved.
        if (!resolvedKinds) schemaInitPromise = undefined;
      });
  }
  return schemaInitPromise;
}

/**
 * Returns true if the exact kind (authority:source:entityType:version) is
 * registered on the target OSDU Schema Service. Results are cached per kind.
 *
 * When no OSDU base URL is configured (standalone/local mode) this returns true
 * so ingest is never blocked. On a transient lookup error it also returns true
 * and defers to the resilient per-record ingest path.
 */
export async function isSchemaRegistered(
  kind: string,
  osduBaseUrl?: string,
  token?: string,
  dataPartitionId?: string
): Promise<boolean> {
  const baseUrl = osduBaseUrl || process.env.RDMS_OSDU_URL;
  if (!baseUrl || baseUrl === "http://localhost") return true;
  const cached = schemaExistsCache.get(kind);
  if (cached !== undefined) return cached;
  const transientUntil = schemaExistsTransient.get(kind);
  if (transientUntil !== undefined) {
    if (transientUntil > Date.now()) return true;
    schemaExistsTransient.delete(kind);
  }
  const inflight = schemaExistsInflight.get(kind);
  if (inflight) return inflight;
  const lookup = probeSchemaRegistered(kind, baseUrl, token, dataPartitionId)
    .finally(() => schemaExistsInflight.delete(kind));
  schemaExistsInflight.set(kind, lookup);
  return lookup;
}

async function probeSchemaRegistered(
  kind: string,
  baseUrl: string,
  token?: string,
  dataPartitionId?: string
): Promise<boolean> {
  const url = `${baseUrl.replace(/\/$/, "")}/api/schema-service/v1/schema/${kind}`;
  const headers: Record<string, string> = { "Accept": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (dataPartitionId) headers["data-partition-id"] = dataPartitionId;

  try {
    const resp = await safeFetch(url, { headers, signal: AbortSignal.timeout(10000) });
    // Only cache DEFINITIVE answers: 200 = registered, 404 = not registered.
    // Transient/auth failures (401/403/5xx/etc.) must NOT poison the cache with
    // `false`, otherwise a single stale-token lookup would silently drop every
    // record of that kind for the rest of the process lifetime. Treat those as
    // "assume present" (do not drop) and leave the cache untouched so a later
    // call with a valid token can resolve the real answer.
    if (resp.status === 200) {
      schemaExistsCache.set(kind, true);
      return true;
    }
    if (resp.status === 404) {
      schemaExistsCache.set(kind, false);
      return false;
    }
    logger.warn(
      `Schema existence check for '${kind}' returned HTTP ${resp.status} (transient/auth) - assuming present, not caching`
    );
    schemaExistsTransient.set(kind, Date.now() + SCHEMA_EXISTS_TRANSIENT_TTL_MS);
    return true;
  } catch (err: any) {
    logger.warn(`Schema existence check failed for '${kind}' (${err?.message ?? err}) - assuming present`);
    schemaExistsTransient.set(kind, Date.now() + SCHEMA_EXISTS_TRANSIENT_TTL_MS);
    return true;
  }
}

/** Record that a kind is (now) registered, e.g. after a successful auto-registration. */
export function setSchemaRegistered(kind: string, registered = true): void {
  schemaExistsCache.set(kind, registered);
}

/** Cache of registered versions (highest-first) per authority:source:entityType. */
const schemaVersionsCache = new Map<string, string[]>();

/** Compare two "MAJOR.MINOR.PATCH" version strings, highest first. */
function compareSemverDesc(a: string, b: string): number {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if (pb[i] !== pa[i]) return pb[i] - pa[i];
  }
  return 0;
}

/**
 * List every registered schema version for an entityType on the target Schema
 * Service, sorted highest-first (e.g. ["1.2.0", "1.1.0", "1.0.0"]).
 *
 * Returns [] when none are registered, the base URL is not configured, or the
 * lookup fails. Results are cached per authority:source:entityType.
 */
export async function listRegisteredVersions(
  entityType: string,
  authority = "osdu",
  source = "wks",
  osduBaseUrl?: string,
  token?: string,
  dataPartitionId?: string
): Promise<string[]> {
  const baseUrl = osduBaseUrl || process.env.RDMS_OSDU_URL;
  if (!baseUrl || baseUrl === "http://localhost") return [];
  const cacheKey = `${authority}:${source}:${entityType}`;
  const cached = schemaVersionsCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const url = `${baseUrl.replace(/\/$/, "")}/api/schema-service/v1/schema`
    + `?authority=${encodeURIComponent(authority)}&source=${encodeURIComponent(source)}`
    + `&entityType=${encodeURIComponent(entityType)}&latestVersion=false&status=PUBLISHED&limit=1000`;
  const headers: Record<string, string> = { "Accept": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (dataPartitionId) headers["data-partition-id"] = dataPartitionId;

  try {
    const resp = await safeFetch(url, { headers, signal: AbortSignal.timeout(10000) });
    if (resp.status !== 200) {
      schemaVersionsCache.set(cacheKey, []);
      return [];
    }
    const body: any = await resp.json();
    const items: any[] = Array.isArray(body?.schemaInfos)
      ? body.schemaInfos
      : Array.isArray(body) ? body : [];
    const versions = items
      .map((i) => i?.schemaIdentity)
      .filter((si) => si && si.entityType === entityType)
      .map((si) => `${si.schemaVersionMajor}.${si.schemaVersionMinor}.${si.schemaVersionPatch}`);
    const sorted = [...new Set(versions)].sort(compareSemverDesc);
    schemaVersionsCache.set(cacheKey, sorted);
    return sorted;
  } catch (err: any) {
    logger.warn(`Version listing failed for '${entityType}' (${err?.message ?? err})`);
    schemaVersionsCache.set(cacheKey, []);
    return [];
  }
}

/**
 * Parse a full kind string into its Schema Service identity components.
 * e.g. "osdu:wks:work-product-component--StructureMap:1.0.0"
 */
export function parseKindIdentity(kind: string): {
  authority: string;
  source: string;
  entityType: string;
  schemaVersionMajor: number;
  schemaVersionMinor: number;
  schemaVersionPatch: number;
} | undefined {
  const m = kind.match(/^([^:]+):([^:]+):(.+):(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return undefined;
  return {
    authority: m[1],
    source: m[2],
    entityType: m[3],
    schemaVersionMajor: parseInt(m[4], 10),
    schemaVersionMinor: parseInt(m[5], 10),
    schemaVersionPatch: parseInt(m[6], 10)
  };
}

/**
 * When a kind is not registered at any version, remap it to a registered generic
 * work-product-component sibling instead of dropping the record. Lossy but keeps
 * the object; the original type is preserved in `data.Type`.
 * Opt out with RDMS_INGEST_GENERIC_FALLBACK=false. Default on.
 */
const GENERIC_FALLBACK =
  (process.env.RDMS_INGEST_GENERIC_FALLBACK ?? "true") !== "false";

const WPC_GENERIC_REPRESENTATION = "work-product-component--GenericRepresentation";

/**
 * Ordered candidate generic sibling entityTypes for a work-product-component,
 * classified by role and (for representations) geometry. Grid-derived
 * representations prefer GenericBinGrid (keeps origin / bin widths / node
 * counts). GenericRepresentation is the universal last resort for every WPC
 * role, so an instance that lacks e.g. GenericInterpretation still keeps the
 * object rather than silently dropping it. Returns [] for non-WPC groups and
 * for kinds that are already generic.
 */
export function genericSiblingsFor(entityType: string): string[] {
  const m = entityType.match(/^work-product-component--(.+)$/);
  if (!m) return [];
  const name = m[1];
  if (name.startsWith("Generic")) return [];
  const byRole: string[] = [];
  if (name.endsWith("Interpretation")) byRole.push("work-product-component--GenericInterpretation");
  else if (name.endsWith("Feature")) byRole.push("work-product-component--GenericFeature");
  else if (name.endsWith("Property")) byRole.push("work-product-component--GenericProperty");
  else if (/BinGrid|Grid2d|StructureMap|SeismicHorizon/i.test(name)) {
    byRole.push("work-product-component--GenericBinGrid");
  }
  return [...byRole, WPC_GENERIC_REPRESENTATION];
}

/** Outcome of {@link resolveRegisteredKind}. */
export type KindResolution =
  | { action: "ok" }
  | { action: "remap"; newKind: string; genericType?: string }
  | { action: "unsupported" };

/**
 * SINGLE kind-compatibility rule shared by the manifest builder
 * (`schemaCompat`) and the catalog ingestion guard, so both stages reach the
 * same verdict for the same kind. Order:
 *   1. the exact kind is registered -> ok;
 *   2. nearest registered version of the SAME entityType (same major first,
 *      then highest) -> remap (backward-compatible, id unchanged);
 *   3. a registered generic WPC sibling (see {@link genericSiblingsFor}) ->
 *      remap with `genericType` = original short type, to be stamped into
 *      `data.Type` (only when RDMS_INGEST_GENERIC_FALLBACK is on);
 *   4. otherwise unsupported (reference-data / master-data are never
 *      remapped across entity types).
 *
 * Record ids are intentionally NOT rewritten on remap: ids are the identity
 * other manifest records reference; rewriting them would dangle every
 * reference. OSDU Storage only requires the partition prefix of an id to be
 * consistent, not the entity segment.
 */
export async function resolveRegisteredKind(
  kind: string,
  osduBaseUrl?: string,
  token?: string,
  dataPartitionId?: string
): Promise<KindResolution> {
  if (await isSchemaRegistered(kind, osduBaseUrl, token, dataPartitionId)) {
    return { action: "ok" };
  }
  const id = parseKindIdentity(kind);
  if (!id) return { action: "unsupported" };

  const versions = await listRegisteredVersions(
    id.entityType, id.authority, id.source, osduBaseUrl, token, dataPartitionId
  );
  if (versions.length > 0) {
    const sameMajor = versions.find(
      v => parseInt(v.split(".")[0], 10) === id.schemaVersionMajor
    );
    const newKind = `${id.authority}:${id.source}:${id.entityType}:${sameMajor ?? versions[0]}`;
    if (newKind !== kind) return { action: "remap", newKind };
  }

  if (!GENERIC_FALLBACK) return { action: "unsupported" };
  for (const genericEntity of genericSiblingsFor(id.entityType)) {
    const gVersions = await listRegisteredVersions(
      genericEntity, id.authority, id.source, osduBaseUrl, token, dataPartitionId
    );
    if (gVersions.length === 0) continue;
    return {
      action: "remap",
      newKind: `${id.authority}:${id.source}:${genericEntity}:${gVersions[0]}`,
      genericType: id.entityType.split("--").pop()
    };
  }
  return { action: "unsupported" };
}

/**
 * Apply a {@link KindResolution} of kind `remap` to a record in place: rewrite
 * `kind` and, for generic substitutions, preserve the original type in
 * `data.Type` when the record does not already carry one.
 */
export function applyKindRemap(
  rec: { kind?: string; data?: Record<string, unknown> },
  res: Extract<KindResolution, { action: "remap" }>
): void {
  rec.kind = res.newKind;
  if (res.genericType && rec.data && typeof rec.data === "object" && rec.data.Type == null) {
    rec.data.Type = res.genericType;
  }
}
