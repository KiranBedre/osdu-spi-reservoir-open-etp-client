/**
 * WITSML 2.1 `Trajectory` -> RESQML trajectory derivation (pure, I/O-free).
 *
 * The WITSML `Trajectory` is the industry input for a directional survey and
 * stays the single source of truth in the store. This module reads the survey
 * out of a WITSML 2.1 Trajectory in the gateway's JSON encoding (the same
 * encoding `PUT /dataspaces/{dataspaceId}/import/witsml` accepts, measures as `{ _: value, uom }`) and
 * derives the RESQML geomodelling objects that reference it:
 *
 *   witsml21.Trajectory  <--WitsmlTrajectory--  WellboreTrajectoryRepresentation
 *   witsml21.Wellbore    <--WitsmlWellbore----  WellboreFeature <- WellboreInterpretation
 *                                               MdDatum (2.0.1 only)
 *
 * Geometry rule: when every station carries `Tvd`, `DispNs` and `DispEw` the
 * survey's own positions are used (the survey contractor's computation is the
 * authority); otherwise the XYZ nodes are computed by minimum curvature from
 * `Md`/`Incl`/`Azi`. Nothing else is invented: titles, UUIDs and the wellbore
 * link all come from the WITSML object. Derived objects get deterministic
 * UUIDs (see `derivedUuid`) so re-deriving the same trajectory is idempotent.
 */

import type { BuiltObject, ResqmlVersion } from "../builders/core";
import { versionInfo } from "../builders/core";
import { bridgeWellbore, derivedUuid } from "./bridge";
import {
    buildMdDatum,
    buildWellboreTrajectory,
    type MdReference,
    type TrajectoryPoint,
    type TrajectoryStation,
} from "./trajectory";

/**
 * EML measure in the gateway JSON encoding (`<Md uom="m">1000</Md>`). Hand
 * written JSON carries the attribute as `uom`; the XML parser emits `Uom`.
 */
export interface WitsmlMeasure {
    _: number | string;
    uom?: string;
    Uom?: string;
}

const uomOf = (m: WitsmlMeasure | undefined): string | undefined => m?.uom ?? m?.Uom;

/** The members of a WITSML 2.1 `TrajectoryStation` this module reads. */
export interface WitsmlTrajectoryStationInput {
    Uid?: string;
    Md: { MeasuredDepth: WitsmlMeasure; Datum?: unknown };
    Incl?: WitsmlMeasure;
    Azi?: WitsmlMeasure;
    Tvd?: { VerticalDepth: WitsmlMeasure };
    DispNs?: WitsmlMeasure;
    DispEw?: WitsmlMeasure;
    [k: string]: unknown;
}

/** The members of a WITSML 2.1 `Trajectory` this module reads. */
export interface WitsmlTrajectoryInput {
    $type?: string;
    Uuid: string;
    Citation?: { Title?: string; [k: string]: unknown };
    Wellbore?: { Uuid: string; Title?: string; QualifiedType?: string; [k: string]: unknown };
    TrajectoryStation?: WitsmlTrajectoryStationInput[];
    [k: string]: unknown;
}

/** Plane-angle UOM symbols (EML `PlaneAngleUom`) to degrees. */
const ANGLE_TO_DEGREES: Record<string, number> = {
    dega: 1,
    rad: 180 / Math.PI,
    grad: 0.9,
    gon: 0.9,
    mila: 0.001,
    rev: 360,
};

function measureValue(m: WitsmlMeasure | undefined, what: string, station: number): number {
    if (!m || m._ === undefined || m._ === null) {
        throw new Error(`trajectory station ${station}: missing ${what}`);
    }
    const v = typeof m._ === "number" ? m._ : Number(m._);
    if (!Number.isFinite(v)) {
        throw new Error(`trajectory station ${station}: ${what} is not a number (${String(m._)})`);
    }
    return v;
}

function degrees(m: WitsmlMeasure | undefined, what: string, station: number): number {
    const v = measureValue(m, what, station);
    const factor = ANGLE_TO_DEGREES[uomOf(m) ?? "dega"];
    if (factor === undefined) {
        throw new Error(`trajectory station ${station}: unsupported ${what} uom '${uomOf(m)}'`);
    }
    return v * factor;
}

/** Survey extracted from a WITSML trajectory, ready for the RESQML builder. */
export interface WitsmlSurvey {
    /** MD unit shared by all stations. */
    mdUom: string;
    /** Md/Incl/Azi per station (sorted by MD). */
    stations: TrajectoryStation[];
    /** Survey-supplied positions (only when every station has Tvd, DispNs and DispEw). */
    points?: TrajectoryPoint[];
}

/**
 * Read the directional survey out of a WITSML 2.1 Trajectory. Stations must be
 * sorted by increasing MD and share one MD unit; the gateway does not convert
 * units silently.
 */
export function surveyFromWitsml(
    traj: WitsmlTrajectoryInput,
    origin: { x: number; y: number; z: number } = { x: 0, y: 0, z: 0 },
): WitsmlSurvey {
    const raw = traj.TrajectoryStation;
    if (!Array.isArray(raw) || raw.length === 0) {
        throw new Error(`trajectory ${traj.Uuid}: no TrajectoryStation`);
    }
    const mdUom = uomOf(raw[0].Md?.MeasuredDepth);
    if (!mdUom) {
        throw new Error(`trajectory ${traj.Uuid}: station 0 has no Md uom`);
    }
    const stations: TrajectoryStation[] = [];
    const points: TrajectoryPoint[] = [];
    let positional = true;
    raw.forEach((s, i) => {
        const md = measureValue(s.Md?.MeasuredDepth, "Md", i);
        if (uomOf(s.Md.MeasuredDepth) !== mdUom) {
            throw new Error(`trajectory ${traj.Uuid}: station ${i} Md uom '${uomOf(s.Md.MeasuredDepth)}' differs from '${mdUom}'`);
        }
        if (i > 0 && md <= stations[i - 1].md) {
            throw new Error(`trajectory ${traj.Uuid}: stations must be sorted by increasing Md (station ${i})`);
        }
        stations.push({
            md,
            inclination: s.Incl ? degrees(s.Incl, "Incl", i) : 0,
            azimuth: s.Azi ? degrees(s.Azi, "Azi", i) : 0,
        });
        const hasPosition =
            s.Tvd?.VerticalDepth !== undefined && s.DispNs !== undefined && s.DispEw !== undefined;
        if (hasPosition && positional) {
            const uoms = [uomOf(s.Tvd!.VerticalDepth), uomOf(s.DispNs), uomOf(s.DispEw)];
            if (uoms.some((u) => u !== mdUom)) {
                throw new Error(`trajectory ${traj.Uuid}: station ${i} Tvd/DispNs/DispEw uom must equal the Md uom '${mdUom}'`);
            }
            points.push({
                md,
                x: origin.x + measureValue(s.DispEw, "DispEw", i),
                y: origin.y + measureValue(s.DispNs, "DispNs", i),
                z: origin.z + measureValue(s.Tvd!.VerticalDepth, "Tvd", i),
            });
        } else {
            positional = false;
        }
    });
    return { mdUom, stations, ...(positional ? { points } : {}) };
}

/** What the RESQML side needs and WITSML does not carry. */
export interface ResqmlTrajectoryContext {
    /** RESQML line of the derived objects (default from core). */
    version?: ResqmlVersion;
    /** Local depth CRS (`LocalDepth3dCrs`) the control points are expressed in. Must exist in the dataspace. */
    crsUuid: string;
    /** HDF proxy the control-point arrays hang off. Omitted: derived from the WITSML trajectory UUID like the other parts; the write lane stores the proxy when it is absent. */
    hdfUuid?: string;
    /** Representation UUID (default: derived from the WITSML trajectory UUID). */
    uuid?: string;
    /** Existing MdDatum. On 2.0.1 one is derived at `origin` when omitted; 2.2 needs none. */
    mdDatumUuid?: string;
    /** MdReference of the derived MdDatum (default "kelly bushing"). */
    mdReference?: MdReference;
    /** Existing WellboreInterpretation. Omitted: derived from the trajectory's Wellbore DOR. */
    interpretationUuid?: string;
    interpretationType?: string;
    /** Wellhead position in the local CRS (default 0,0,0); also the derived MdDatum location. */
    origin?: { x: number; y: number; z: number };
    mdDomain?: "driller" | "logger";
    originator?: string;
}

export interface DerivedTrajectory {
    /** Objects to write, in dependency order (datum, feature, interpretation, representation). */
    parts: BuiltObject[];
    uuid: string;
    mdDatumUuid?: string;
    interpretationUuid?: string;
    featureUuid?: string;
    /** How the XYZ nodes were obtained. */
    geometry: "survey positions" | "minimum curvature";
    stationCount: number;
}

/**
 * Derive the RESQML objects for a WITSML 2.1 Trajectory. The representation
 * references the WITSML trajectory (`WitsmlTrajectory`), the wellbore
 * interpretation (reused or derived from the trajectory's `Wellbore` DOR via
 * {@link bridgeWellbore}) and, on 2.0.1, an MdDatum (reused or derived).
 */
export function deriveResqmlTrajectory(traj: WitsmlTrajectoryInput, ctx: ResqmlTrajectoryContext): DerivedTrajectory {
    if (!traj?.Uuid) {
        throw new Error("trajectory: missing Uuid");
    }
    const title = traj.Citation?.Title ?? traj.Uuid;
    const v = ctx.version;
    const origin = ctx.origin ?? { x: 0, y: 0, z: 0 };
    const survey = surveyFromWitsml(traj, origin);
    const parts: BuiltObject[] = [];

    let mdDatumUuid = ctx.mdDatumUuid;
    if (!mdDatumUuid && versionInfo(v).arrays !== "external") {
        const datum = buildMdDatum({
            uuid: derivedUuid("MdDatum", traj.Uuid),
            title: `${title} MD datum`,
            version: v,
            crsUuid: ctx.crsUuid,
            location: origin,
            mdReference: ctx.mdReference,
            originator: ctx.originator,
        });
        parts.push(datum);
        mdDatumUuid = datum.object.Uuid;
    }

    let interpretationUuid = ctx.interpretationUuid;
    let featureUuid: string | undefined;
    if (!interpretationUuid) {
        if (!traj.Wellbore?.Uuid) {
            throw new Error(`trajectory ${traj.Uuid}: no Wellbore DOR and no interpretationUuid; cannot derive the wellbore interpretation`);
        }
        const bridged = bridgeWellbore({
            version: v,
            originator: ctx.originator,
            witsmlWellbore: {
                uuid: traj.Wellbore.Uuid,
                title: traj.Wellbore.Title,
                qualifiedType: traj.Wellbore.QualifiedType,
            },
        });
        parts.push({ object: bridged.feature, arrays: [] }, { object: bridged.interpretation, arrays: [] });
        featureUuid = bridged.feature.Uuid;
        interpretationUuid = bridged.interpretation.Uuid;
    }

    const built = buildWellboreTrajectory({
        uuid: ctx.uuid ?? derivedUuid("WellboreTrajectoryRepresentation", traj.Uuid),
        title,
        hdfUuid: ctx.hdfUuid ?? derivedUuid("EpcExternalPartReference", traj.Uuid),
        version: v,
        crsUuid: ctx.crsUuid,
        stations: survey.stations,
        points: survey.points,
        origin,
        mdUom: survey.mdUom,
        mdDomain: ctx.mdDomain,
        interpretationUuid,
        interpretationType: ctx.interpretationType,
        mdDatumUuid,
        witsmlTrajectoryUuid: traj.Uuid,
        originator: ctx.originator,
    });
    parts.push(built);

    return {
        parts,
        uuid: built.object.Uuid,
        mdDatumUuid,
        interpretationUuid,
        featureUuid,
        geometry: survey.points ? "survey positions" : "minimum curvature",
        stationCount: survey.stations.length,
    };
}
