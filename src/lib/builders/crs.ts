/**
 * CRS builders — RESQML LocalDepth3dCrs / LocalTime3dCrs.
 *
 * CRS is the single biggest source of hollow OSDU records (ToDo O1
 * `LocalModelCompoundCrs` — the converter produces empty records because the
 * source identity is under-specified). This module makes the CRS identity
 * *complete by construction*:
 *
 *   - captures the full projected + vertical EPSG identity, local offsets,
 *     areal rotation, axis order, UOM and Z direction;
 *   - `crsCompleteness()` flags any field that would produce a hollow OSDU
 *     LocalModelCompoundCrs before the object is ever written;
 *   - `toOsduCompoundCrs()` projects the RESQML CRS onto the OSDU field set,
 *     so the manifest converter has a populated source rather than nulls.
 *
 * Domain drives the concrete type: `depth` → LocalDepth3dCrs (VerticalUom),
 * `time` → LocalTime3dCrs (TimeUom). This is the same classification the WPC
 * mapping uses (LocalDepth3d → StructureMap, LocalTime3d → SeismicHorizon).
 */

import type { DataObject } from "./types";
import { Domain, ResqmlVersion, citation, etype, newUuid, rtype, schemaVersion, uuidV5, versionInfo } from "./core";

export interface LocalCrsSpec {
    uuid?: string;
    title: string;
    domain: Domain;
    /** RESQML schema line to emit (default 2.0.1). */
    version?: ResqmlVersion;
    /** Projected easting offset of the local origin (in ProjectedUom). */
    xOffset: number;
    /** Projected northing offset of the local origin (in ProjectedUom). */
    yOffset: number;
    /** Vertical offset of the local origin (depth CRS only). Default 0. */
    zOffset?: number;
    /** Areal rotation of the local frame, radians. Default 0. */
    arealRotationRad?: number;
    /** Horizontal (projected) unit of measure. Default "m". */
    projectedUom?: string;
    /** Vertical unit for a depth CRS. Default "m". */
    verticalUom?: string;
    /** Time unit for a time CRS. Default "ms". */
    timeUom?: string;
    /** EPSG code of the projected CRS (e.g. 23031 ED50/UTM31N, 32631 WGS84/UTM31N). */
    epsgProjected?: number;
    /** EPSG code of the vertical CRS (e.g. 5714 MSL). */
    epsgVertical?: number;
    /**
     * EPSG code of the datum-transformation (CT) to WGS84. When present the OSDU
     * projected CRS id is emitted as `BoundProjected:EPSG::<code>_EPSG::<ct>`
     * (legacy datums like ED50); when absent, plain `Projected:EPSG::<code>`.
     */
    boundCtEpsg?: number;
    /** Human-readable projected CRS name (e.g. "ED50 / UTM zone 31N"). */
    projectedCrsName?: string;
    /** Human-readable vertical CRS name (e.g. "MSL depth"). */
    verticalCrsName?: string;
    /** OSDU namespace/data-partition prefix for reference ids. Default "namespace". */
    osduNamespace?: string;
    /** Projected axis order. Default "easting northing". */
    projectedAxisOrder?: string;
    /** Whether Z increases downward (depth). Default true. */
    zIncreasingDownward?: boolean;
    originator?: string;
    creation?: string;
}

/**
 * Build a RESQML LocalDepth3dCrs or LocalTime3dCrs with a fully-specified
 * identity. Returns `{ uuid, object }` so the caller can reference it.
 */
/**
 * RESQML LocalCrs has no slot for the OSDU bound-CRS datum transformation, so
 * it travels as an ExtraMetadata pair under this name (round-tripped by
 * `crsSpecFromObject`, so identity survives a store read).
 */
export const CRS_BOUND_CT_METADATA = "osdu/crs/boundCtEpsg";

export function buildLocalCrs(spec: LocalCrsSpec): { uuid: string; object: DataObject } {
    const uuid = spec.uuid ?? newUuid();
    const v = spec.version;
    const projectedUom = spec.projectedUom ?? "m";
    const zDown = spec.zIncreasingDownward ?? true;

    const common = {
        Uuid: uuid,
        SchemaVersion: schemaVersion(v),
        Citation: citation(spec.title, { originator: spec.originator, creation: spec.creation }),
        ...(spec.boundCtEpsg !== undefined
            ? {
                ExtraMetadata: [{
                    Name: CRS_BOUND_CT_METADATA,
                    Value: String(spec.boundCtEpsg),
                    // NameValuePair is resqml20 in 2.0.1 and eml23 in the 2.2 line
                    $type: versionInfo(v).arrays === "external" ? etype("NameValuePair", v) : rtype("NameValuePair", v)
                }]
            }
            : {}),
        XOffset: spec.xOffset,
        YOffset: spec.yOffset,
        ZOffset: spec.zOffset ?? 0,
        ArealRotation: { _: spec.arealRotationRad ?? 0, $type: "eml20.PlaneAngleMeasure", Uom: "rad" },
        ProjectedAxisOrder: spec.projectedAxisOrder ?? "easting northing",
        ProjectedUom: projectedUom,
        ZIncreasingDownward: zDown,
        ...(spec.epsgProjected !== undefined
            ? { ProjectedCrs: { EpsgCode: spec.epsgProjected, $type: "eml20.ProjectedCrsEpsgCode" } }
            : {}),
        ...(spec.epsgVertical !== undefined
            ? { VerticalCrs: { EpsgCode: spec.epsgVertical, $type: "eml20.VerticalCrsEpsgCode" } }
            : {}),
    };

    const object: DataObject =
        spec.domain === "time"
            ? ({
                $type: rtype("obj_LocalTime3dCrs", v),
                ...common,
                TimeUom: spec.timeUom ?? "ms",
                VerticalUom: spec.verticalUom ?? "m",
            } as unknown as DataObject)
            : ({
                $type: rtype("obj_LocalDepth3dCrs", v),
                ...common,
                VerticalUom: spec.verticalUom ?? "m",
            } as unknown as DataObject);

    return { uuid, object };
}

export interface CrsCompletenessReport {
    complete: boolean;
    /** Fields whose absence would yield a hollow OSDU LocalModelCompoundCrs. */
    missing: string[];
    warnings: string[];
}

/**
 * Check whether a CRS spec carries enough identity to project to a non-hollow
 * OSDU LocalModelCompoundCrs (ToDo O1). Use before writing to catch the
 * "empty CRS record" problem at build time rather than in the manifest.
 */
export function crsCompleteness(spec: LocalCrsSpec): CrsCompletenessReport {
    const missing: string[] = [];
    const warnings: string[] = [];
    if (spec.epsgProjected === undefined) missing.push("epsgProjected");
    if (spec.epsgVertical === undefined) missing.push("epsgVertical");
    if (spec.xOffset === undefined) missing.push("xOffset");
    if (spec.yOffset === undefined) missing.push("yOffset");
    if (spec.domain === "time" && spec.timeUom === undefined) {
        warnings.push("timeUom defaulted to 'ms'");
    }
    if (!spec.projectedUom) warnings.push("projectedUom defaulted to 'm'");
    return { complete: missing.length === 0, missing, warnings };
}

/**
 * OSDU `work-product-component--LocalModelCompoundCrs:1.3.0` data fields — the
 * **pure geodetic** identification (datadef/crs O1). Local-frame parameters
 * (offsets, rotation, axis, Z direction) do NOT live here; the schema keeps
 * this record pure and puts the frame on dataset metadata — see
 * `OsduCrsLocalFrame` / `toOsduCrsLocalFrame`.
 */
export interface OsduCompoundCrs {
    /** Projected CRS id: `Projected:EPSG::<code>` or `BoundProjected:EPSG::<code>_EPSG::<ct>`. */
    CoordinateReferenceSystemID?: string;
    /** Vertical CRS id: `Vertical:EPSG::<code>`. */
    VerticalCoordinateReferenceSystemID?: string;
    /** EPSG authority JSON for the projected CRS (self-contained fallback). */
    PersistableReferenceProjectedCrs?: string;
    /** EPSG authority JSON for the vertical CRS. */
    PersistableReferenceVerticalCrs?: string;
    ProjectedCrsName?: string;
    VerticalCrsName?: string;
}

/** Local-frame parameters — belong on the dataset's `FrameOfReferenceCRS`, not the CRS WPC. */
export interface OsduCrsLocalFrame {
    XOffset: number;
    YOffset: number;
    ZOffset: number;
    ArealRotation: number;
    ProjectedUnit: string;
    VerticalUnit: string;
    Domain: Domain;
    ZIncreasingDownward: boolean;
}

/**
 * Project a RESQML CRS spec onto the OSDU LocalModelCompoundCrs:1.3.0 data
 * fields (pure geodetic identity). Legacy datums (a `boundCtEpsg` is given)
 * emit a `BoundProjected` id with the datum-transform CT; otherwise `Projected`.
 * EPSG authority JSON is emitted as the persistable-reference fallback.
 */
export function toOsduCompoundCrs(spec: LocalCrsSpec): OsduCompoundCrs {
    const ns = spec.osduNamespace ?? "namespace";
    const crsRef = (id?: string) =>
        id === undefined ? undefined : `${ns}:reference-data--CoordinateReferenceSystem:${id}:`;
    const projectedId =
        spec.epsgProjected === undefined
            ? undefined
            : spec.boundCtEpsg !== undefined
                ? `BoundProjected:EPSG::${spec.epsgProjected}_EPSG::${spec.boundCtEpsg}`
                : `Projected:EPSG::${spec.epsgProjected}`;
    const verticalId = spec.epsgVertical === undefined ? undefined : `Vertical:EPSG::${spec.epsgVertical}`;
    const persistable = (code?: number, name?: string) =>
        code === undefined
            ? undefined
            : JSON.stringify({ authCode: { auth: "EPSG", code: String(code) }, ...(name ? { name } : {}), type: "LBC" });
    return {
        ...(projectedId ? { CoordinateReferenceSystemID: crsRef(projectedId) } : {}),
        ...(verticalId ? { VerticalCoordinateReferenceSystemID: crsRef(verticalId) } : {}),
        ...(spec.epsgProjected !== undefined
            ? { PersistableReferenceProjectedCrs: persistable(spec.epsgProjected, spec.projectedCrsName) }
            : {}),
        ...(spec.epsgVertical !== undefined
            ? { PersistableReferenceVerticalCrs: persistable(spec.epsgVertical, spec.verticalCrsName) }
            : {}),
        ...(spec.projectedCrsName ? { ProjectedCrsName: spec.projectedCrsName } : {}),
        ...(spec.verticalCrsName ? { VerticalCrsName: spec.verticalCrsName } : {}),
    };
}

/**
 * Project the RESQML CRS local frame onto OSDU dataset `FrameOfReferenceCRS`
 * metadata (offsets, rotation, units, Z direction) — kept separate from the
 * geodetic `LocalModelCompoundCrs` record per the v1.3.0 schema.
 */
export function toOsduCrsLocalFrame(spec: LocalCrsSpec): OsduCrsLocalFrame {
    return {
        XOffset: spec.xOffset,
        YOffset: spec.yOffset,
        ZOffset: spec.zOffset ?? 0,
        ArealRotation: spec.arealRotationRad ?? 0,
        ProjectedUnit: spec.projectedUom ?? "m",
        VerticalUnit: spec.verticalUom ?? "m",
        Domain: spec.domain,
        ZIncreasingDownward: spec.zIncreasingDownward ?? true,
    };
}

// ---------------------------------------------------------------------------
// CRS identity — the primitive every import lane resolves a CRS through.
// ---------------------------------------------------------------------------

/** Namespace for identity-derived CRS uuids (uuid v5 over the canonical identity). */
export const CRS_IDENTITY_UUID_NAMESPACE = "7a1d2f6e-3b4c-5d8e-9f01-23456789abcd";

/**
 * The fields that make two local CRSs *the same* CRS. Everything else on
 * `LocalCrsSpec` (title, names, originator, version) is presentation.
 */
export interface CrsIdentity {
    domain: Domain;
    epsgProjected?: number;
    epsgVertical?: number;
    boundCtEpsg?: number;
    xOffset: number;
    yOffset: number;
    zOffset: number;
    arealRotationRad: number;
    projectedAxisOrder: string;
    projectedUom: string;
    verticalUom: string;
    timeUom?: string;
    zIncreasingDownward: boolean;
}

/** Round to 1e-9 so float noise (e.g. 0.1+0.2) does not fork identities. */
const q = (n: number): number => Math.round(n * 1e9) / 1e9;

/** Canonical identity of a spec: defaults applied, numbers quantised, time fields only for time CRSs. */
export function crsIdentity(spec: Omit<LocalCrsSpec, "title"> & { title?: string }): CrsIdentity {
    return {
        domain: spec.domain,
        epsgProjected: spec.epsgProjected,
        epsgVertical: spec.epsgVertical,
        boundCtEpsg: spec.boundCtEpsg,
        xOffset: q(spec.xOffset ?? 0),
        yOffset: q(spec.yOffset ?? 0),
        zOffset: q(spec.zOffset ?? 0),
        arealRotationRad: q(spec.arealRotationRad ?? 0),
        projectedAxisOrder: spec.projectedAxisOrder ?? "easting northing",
        projectedUom: spec.projectedUom ?? "m",
        verticalUom: spec.verticalUom ?? "m",
        ...(spec.domain === "time" ? { timeUom: spec.timeUom ?? "ms" } : {}),
        zIncreasingDownward: spec.zIncreasingDownward ?? true,
    };
}

/** Key-sorted JSON of the identity (stable across property order). */
export function crsIdentityKey(id: CrsIdentity): string {
    const rec = id as unknown as Record<string, unknown>;
    const sorted = Object.fromEntries(
        Object.keys(rec)
            .sort()
            .filter(k => rec[k] !== undefined)
            .map(k => [k, rec[k]])
    );
    return JSON.stringify(sorted);
}

/**
 * Deterministic uuid for a CRS identity: same identity ⇒ same uuid, so
 * "does this CRS already exist in the dataspace?" is a single uuid lookup
 * instead of a scan-and-compare.
 */
export function crsIdentityUuid(spec: Omit<LocalCrsSpec, "title"> & { title?: string }): string {
    return uuidV5(`crs:${crsIdentityKey(crsIdentity(spec))}`, CRS_IDENTITY_UUID_NAMESPACE);
}

/** Default title for an identity-derived CRS. */
export function crsIdentityTitle(id: CrsIdentity): string {
    const proj = id.epsgProjected !== undefined
        ? (id.boundCtEpsg !== undefined ? `EPSG:${id.epsgProjected}+CT${id.boundCtEpsg}` : `EPSG:${id.epsgProjected}`)
        : "unknown projected CRS";
    const vert = id.epsgVertical !== undefined ? `EPSG:${id.epsgVertical}` : id.domain === "time" ? "time" : "depth";
    return `${proj} / ${vert}`;
}

/** Parsed OSDU `reference-data--CoordinateReferenceSystem` id. */
export interface OsduCrsIdParts {
    kind: "Projected" | "BoundProjected" | "Vertical";
    epsg: number;
    /** Datum-transformation (CT) EPSG code, BoundProjected only. */
    ct?: number;
}

const osduCrsIdRegex =
    /^(?:[^:]+:reference-data--CoordinateReferenceSystem:)?(Projected|BoundProjected|Vertical):EPSG::(\d+)(?:_EPSG::(\d+))?:?$/;

/**
 * Parse an OSDU CRS id in either bare (`Projected:EPSG::25832`) or fully
 * qualified (`osdu:reference-data--CoordinateReferenceSystem:Vertical:EPSG::5714:`)
 * form. Returns undefined when the string is not an EPSG-based OSDU CRS id.
 */
export function parseOsduCrsId(id: string): OsduCrsIdParts | undefined {
    const m = osduCrsIdRegex.exec(id.trim());
    if (!m) return undefined;
    const kind = m[1] as OsduCrsIdParts["kind"];
    if (kind === "BoundProjected" && !m[3]) return undefined;
    if (kind !== "BoundProjected" && m[3]) return undefined;
    return { kind, epsg: Number(m[2]), ...(m[3] ? { ct: Number(m[3]) } : {}) };
}

/** OSDU id reference → the EPSG part of a `LocalCrsSpec`. Throws on a non-EPSG id. */
export function crsSpecFromOsduIds(ids: { osduCrsId: string; osduVerticalCrsId?: string }): Pick<LocalCrsSpec, "epsgProjected" | "boundCtEpsg" | "epsgVertical"> {
    const p = parseOsduCrsId(ids.osduCrsId);
    if (!p || p.kind === "Vertical") {
        throw new Error(`osduCrsId must be a Projected or BoundProjected EPSG id (got "${ids.osduCrsId}")`);
    }
    const out: Pick<LocalCrsSpec, "epsgProjected" | "boundCtEpsg" | "epsgVertical"> = {
        epsgProjected: p.epsg,
        ...(p.ct !== undefined ? { boundCtEpsg: p.ct } : {}),
    };
    if (ids.osduVerticalCrsId !== undefined) {
        const v = parseOsduCrsId(ids.osduVerticalCrsId);
        if (!v || v.kind !== "Vertical") {
            throw new Error(`osduVerticalCrsId must be a Vertical EPSG id (got "${ids.osduVerticalCrsId}")`);
        }
        out.epsgVertical = v.epsg;
    }
    return out;
}

/** Bare OSDU CRS ids (no namespace prefix) for an identity. */
export function osduCrsIdsOf(id: Pick<CrsIdentity, "epsgProjected" | "epsgVertical" | "boundCtEpsg">): { osduCrsId?: string; osduVerticalCrsId?: string } {
    return {
        ...(id.epsgProjected !== undefined
            ? {
                osduCrsId: id.boundCtEpsg !== undefined
                    ? `BoundProjected:EPSG::${id.epsgProjected}_EPSG::${id.boundCtEpsg}`
                    : `Projected:EPSG::${id.epsgProjected}`,
            }
            : {}),
        ...(id.epsgVertical !== undefined ? { osduVerticalCrsId: `Vertical:EPSG::${id.epsgVertical}` } : {}),
    };
}

/** Read a scalar that the XML→JSON layer may wrap as `{ _: value }`. */
function scalar(v: unknown): unknown {
    return v !== null && typeof v === "object" && "_" in (v as Record<string, unknown>) ? (v as { _: unknown })._ : v;
}
function num(v: unknown): number | undefined {
    const s = scalar(v);
    if (s === undefined || s === null || s === "") return undefined;
    const n = Number(s);
    return Number.isFinite(n) ? n : undefined;
}
function bool(v: unknown): boolean | undefined {
    const s = scalar(v);
    if (typeof s === "boolean") return s;
    if (s === "true") return true;
    if (s === "false") return false;
    return undefined;
}
function str(v: unknown): string | undefined {
    const s = scalar(v);
    return typeof s === "string" ? s : undefined;
}

/**
 * Reverse of `buildLocalCrs`: a stored RESQML LocalDepth3dCrs / LocalTime3dCrs
 * (gateway JSON encoding, 2.0.1 or 2.2) → `LocalCrsSpec`, so a CRS found in a
 * dataspace can be identity-compared, completeness-checked and projected to
 * OSDU with the same functions as one being written. Returns undefined when
 * the object is not a local 3d CRS.
 */
export function crsSpecFromObject(obj: DataObject): LocalCrsSpec | undefined {
    const o = obj as unknown as Record<string, unknown>;
    const type = String(o.$type ?? "");
    const domain: Domain | undefined = /LocalTime3dCrs$/.test(type) ? "time" : /LocalDepth3dCrs$/.test(type) ? "depth" : undefined;
    if (!domain) return undefined;
    const projected = o.ProjectedCrs as Record<string, unknown> | undefined;
    const vertical = o.VerticalCrs as Record<string, unknown> | undefined;
    const rotation = o.ArealRotation as Record<string, unknown> | undefined;
    const rotUom = str(rotation?.Uom) ?? str(rotation?.uom);
    const rot = num(rotation);
    const citationObj = o.Citation as Record<string, unknown> | undefined;
    const extra = Array.isArray(o.ExtraMetadata) ? (o.ExtraMetadata as Record<string, unknown>[]) : [];
    const boundCt = num(extra.find(e => str(e.Name) === CRS_BOUND_CT_METADATA)?.Value);
    return {
        uuid: str(o.Uuid),
        title: str(citationObj?.Title) ?? "",
        domain,
        version: /^resqml22\./.test(type) ? "2.2.0" : "2.0.1",
        xOffset: num(o.XOffset) ?? 0,
        yOffset: num(o.YOffset) ?? 0,
        zOffset: num(o.ZOffset) ?? 0,
        arealRotationRad: rot === undefined ? 0 : rotUom === "dega" ? (rot * Math.PI) / 180 : rot,
        projectedAxisOrder: str(o.ProjectedAxisOrder),
        projectedUom: str(o.ProjectedUom),
        verticalUom: str(o.VerticalUom),
        ...(domain === "time" ? { timeUom: str(o.TimeUom) } : {}),
        zIncreasingDownward: bool(o.ZIncreasingDownward) ?? true,
        epsgProjected: num(projected?.EpsgCode),
        epsgVertical: num(vertical?.EpsgCode),
        ...(boundCt !== undefined ? { boundCtEpsg: boundCt } : {}),
        originator: str(citationObj?.Originator),
    };
}

/** Typed CRS summary — what a caller needs to pick a CRS uuid or see why one is hollow. */
export interface CrsSummary {
    uuid: string;
    type: string;
    title: string;
    domain: Domain;
    version: ResqmlVersion;
    identity: CrsIdentity;
    /** True when `uuid` equals the identity-derived uuid (written by the `crs` import lane). */
    identityUuid: boolean;
    osduCrsId?: string;
    osduVerticalCrsId?: string;
    osdu: OsduCompoundCrs;
    localFrame: OsduCrsLocalFrame;
    completeness: CrsCompletenessReport;
}

/** Build the typed summary of a stored CRS object; undefined when it is not a local 3d CRS. */
export function crsSummaryOf(obj: DataObject): CrsSummary | undefined {
    const spec = crsSpecFromObject(obj);
    if (!spec || !spec.uuid) return undefined;
    const identity = crsIdentity(spec);
    return {
        uuid: spec.uuid,
        type: String((obj as unknown as Record<string, unknown>).$type),
        title: spec.title,
        domain: spec.domain,
        version: spec.version ?? "2.0.1",
        identity,
        identityUuid: crsIdentityUuid(spec) === spec.uuid,
        ...osduCrsIdsOf(identity),
        osdu: toOsduCompoundCrs(spec),
        localFrame: toOsduCrsLocalFrame(spec),
        completeness: crsCompleteness(spec),
    };
}
