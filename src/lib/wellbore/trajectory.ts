/**
 * WITSML trajectory → RESQML `WellboreTrajectoryRepresentation`.
 *
 * The first of the two genuine WITSML→RESQML transforms (see
 * `rddmsmg/rddms/WellboreDdmsReplacement.md` §3): survey stations
 * (MD / inclination / azimuth) are turned into an XYZ parametric line in the
 * model's local CRS via the **minimum-curvature** method, so a RESQML-only
 * consumer (fesapi, geomodeller) reads a native trajectory representation
 * instead of a `witsml21.Trajectory`.
 *
 * Pure and I/O-free, mirroring `src/lib/builders/`.
 */

import type { DataObject, DataArrayInput } from "../builders/types";
import {
    BuiltObject,
    arrayNode,
    citation,
    etype,
    newUuid,
    ref,
    rtype,
    schemaVersion,
    versionInfo,
    type ResqmlVersion,
} from "../builders/core";
import { witsmlDor } from "./bridge";

const DEG2RAD = Math.PI / 180;

/** A single directional survey station. */
export interface TrajectoryStation {
    /** Measured depth. */
    md: number;
    /** Inclination in degrees (0 = vertical). */
    inclination: number;
    /** Azimuth in degrees (0 = grid north, clockwise). */
    azimuth: number;
}

/** A trajectory node in local model coordinates. */
export interface TrajectoryPoint {
    md: number;
    /** Easting offset from origin. */
    x: number;
    /** Northing offset from origin. */
    y: number;
    /** True vertical depth from origin (positive down). */
    z: number;
}

/**
 * Minimum-curvature survey computation. Returns one XYZ node per input station
 * (positions relative to `origin`, default the wellhead at 0,0,0). Stations
 * must be sorted by increasing MD.
 */
export function minimumCurvature(
    stations: TrajectoryStation[],
    origin: { x: number; y: number; z: number } = { x: 0, y: 0, z: 0 },
): TrajectoryPoint[] {
    const out: TrajectoryPoint[] = [];
    let x = origin.x;
    let y = origin.y;
    let z = origin.z;

    for (let i = 0; i < stations.length; i++) {
        const s = stations[i];
        if (i === 0) {
            out.push({ md: s.md, x, y, z });
            continue;
        }
        const p = stations[i - 1];
        const i1 = p.inclination * DEG2RAD;
        const i2 = s.inclination * DEG2RAD;
        const a1 = p.azimuth * DEG2RAD;
        const a2 = s.azimuth * DEG2RAD;
        const dMd = s.md - p.md;

        // Dogleg angle between the two station vectors.
        const cosBeta = Math.cos(i2 - i1) - Math.sin(i1) * Math.sin(i2) * (1 - Math.cos(a2 - a1));
        const beta = Math.acos(Math.min(1, Math.max(-1, cosBeta)));
        // Ratio factor; the limit as beta→0 is 1.
        const rf = beta < 1e-9 ? 1 : (2 / beta) * Math.tan(beta / 2);

        const half = (dMd / 2) * rf;
        const dNorth = half * (Math.sin(i1) * Math.cos(a1) + Math.sin(i2) * Math.cos(a2));
        const dEast = half * (Math.sin(i1) * Math.sin(a1) + Math.sin(i2) * Math.sin(a2));
        const dTvd = half * (Math.cos(i1) + Math.cos(i2));

        x += dEast;
        y += dNorth;
        z += dTvd;
        out.push({ md: s.md, x, y, z });
    }
    return out;
}

/** RESQML `MdReference` enum (2.0.1 Wells.xsd). */
export const MD_REFERENCES = [
    "ground level",
    "kelly bushing",
    "mean sea level",
    "derrick floor",
    "casing flange",
    "arbitrary point",
    "crown valve",
    "rotary bushing",
    "rotary table",
    "sea floor",
    "lowest astronomical tide",
    "mean higher high water",
    "mean high water",
    "mean lower low water",
    "mean low water",
    "mean tide level",
    "kickoff point",
] as const;
export type MdReference = (typeof MD_REFERENCES)[number];

export interface MdDatumSpec {
    uuid?: string;
    title: string;
    version?: ResqmlVersion;
    /** Local CRS the datum location is expressed in. */
    crsUuid: string;
    /** Datum location in that CRS (default 0,0,0). */
    location?: { x: number; y: number; z: number };
    /** What the measured depth is referenced to (default "kelly bushing"). */
    mdReference?: MdReference;
    originator?: string;
}

/**
 * Build a 2.0.1 `MdDatum`: the measured-depth origin a trajectory hangs from.
 * The 2.2 line has no standalone MdDatum object; callers pass an existing
 * datum reference instead (see {@link TrajectorySpec.mdDatumUuid}).
 */
export function buildMdDatum(spec: MdDatumSpec): BuiltObject {
    const v = spec.version;
    if (versionInfo(v).arrays === "external") {
        throw new Error("MdDatum is a RESQML 2.0.1 object; RESQML 2.2 trajectories reference an existing datum");
    }
    const uuid = spec.uuid ?? newUuid();
    const loc = spec.location ?? { x: 0, y: 0, z: 0 };
    const object = {
        $type: rtype("obj_MdDatum", v),
        Uuid: uuid,
        SchemaVersion: schemaVersion(v),
        Citation: citation(spec.title, { originator: spec.originator }),
        Location: { $type: rtype("Point3d", v), Coordinate1: loc.x, Coordinate2: loc.y, Coordinate3: loc.z },
        MdReference: spec.mdReference ?? "kelly bushing",
        LocalCrs: ref("obj_LocalDepth3dCrs", spec.crsUuid, "Local CRS", v),
    } as unknown as DataObject;
    return { object, arrays: [] };
}

export interface TrajectorySpec {
    uuid?: string;
    title: string;
    hdfUuid: string;
    version?: ResqmlVersion;
    /** Local CRS the control points are expressed in (`Geometry/LocalCrs`). */
    crsUuid: string;
    /** Directional survey stations (sorted by MD); converted with minimum curvature. */
    stations?: TrajectoryStation[];
    /** Pre-computed trajectory nodes (sorted by MD). Takes precedence over `stations`. */
    points?: TrajectoryPoint[];
    /** Wellhead / MD-datum origin in local model coordinates (used with `stations`). */
    origin?: { x: number; y: number; z: number };
    /** MD unit of measure (default "m"). */
    mdUom?: string;
    /** Who measured the depths: "driller" or "logger". */
    mdDomain?: "driller" | "logger";
    /** Wellbore interpretation this trajectory represents. */
    interpretationUuid?: string;
    interpretationType?: string;
    /**
     * MD-datum object the trajectory hangs from. Mandatory on 2.0.1
     * (`MdDatum` minOccurs=1); on 2.2 it becomes `MdInterval/Datum`.
     */
    mdDatumUuid?: string;
    mdDatumType?: string;
    /** WITSML 2.1 Trajectory this representation was derived from. */
    witsmlTrajectoryUuid?: string;
    originator?: string;
}

/** Resolve the XYZ nodes of a trajectory spec (points win over stations). */
export function trajectoryNodes(spec: Pick<TrajectorySpec, "stations" | "points" | "origin">): TrajectoryPoint[] {
    if (spec.points && spec.points.length > 0) return spec.points;
    if (spec.stations && spec.stations.length > 0) return minimumCurvature(spec.stations, spec.origin);
    throw new Error("trajectory needs at least one survey station or point");
}

/**
 * Build a `WellboreTrajectoryRepresentation` with a minimum-curvature
 * `ParametricLineGeometry` (control points + MD parameters). Element order
 * follows the XSD sequence of each line: 2.0.1 `StartMd, FinishMd, MdUom,
 * MdDomain, WitsmlTrajectory, Geometry, MdDatum`; 2.2 `MdInterval, MdDomain,
 * WitsmlTrajectory, Geometry`.
 */
export function buildWellboreTrajectory(spec: TrajectorySpec): BuiltObject {
    const uuid = spec.uuid ?? newUuid();
    const v = spec.version;
    const external = versionInfo(v).arrays === "external";
    if (!external && !spec.mdDatumUuid) {
        throw new Error(`trajectory "${spec.title}": RESQML 2.0.1 requires an MdDatum (mdDatumUuid)`);
    }
    const pts = trajectoryNodes(spec);
    const n = pts.length;

    const mdPath = `/RESQML/${uuid}/controlPointParameters`;
    const xyzPath = `/RESQML/${uuid}/controlPoints`;
    const mds = pts.map((p) => p.md);
    const xyz: number[] = [];
    for (const p of pts) {
        xyz.push(p.x, p.y, p.z);
    }
    const mdUom = spec.mdUom ?? "m";
    const startMd = mds[0];
    const finishMd = mds[n - 1];

    const datumRef = spec.mdDatumUuid
        ? ref(spec.mdDatumType ?? "obj_MdDatum", spec.mdDatumUuid, spec.title, v)
        : undefined;

    const geometry = {
        $type: rtype("ParametricLineGeometry", v),
        LocalCrs: ref("obj_LocalDepth3dCrs", spec.crsUuid, "Local CRS", v),
        ControlPointParameters: arrayNode("double", { hdfUuid: spec.hdfUuid, path: mdPath, dims: [n], version: v }),
        ControlPoints: arrayNode("point3d", { hdfUuid: spec.hdfUuid, path: xyzPath, dims: [n, 3], version: v }),
        KnotCount: n,
        LineKindIndex: 5, // 5 = minimum-curvature spline (RESQML LineKind enum)
    };

    const object = {
        $type: rtype("obj_WellboreTrajectoryRepresentation", v),
        Uuid: uuid,
        SchemaVersion: schemaVersion(v),
        Citation: citation(spec.title, { originator: spec.originator }),
        ...(spec.interpretationUuid
            ? {
                RepresentedInterpretation: ref(
                    spec.interpretationType ?? "obj_WellboreInterpretation",
                    spec.interpretationUuid,
                    spec.title,
                    v,
                ),
            }
            : {}),
        ...(external
            ? {
                MdInterval: {
                    $type: etype("MdInterval", v),
                    MdMin: startMd,
                    MdMax: finishMd,
                    Uom: mdUom,
                    ...(datumRef ? { Datum: datumRef } : {}),
                },
            }
            : { StartMd: startMd, FinishMd: finishMd, MdUom: mdUom }),
        ...(spec.mdDomain ? { MdDomain: spec.mdDomain } : {}),
        ...(spec.witsmlTrajectoryUuid
            ? {
                WitsmlTrajectory: witsmlDor(
                    { uuid: spec.witsmlTrajectoryUuid, qualifiedType: "witsml21.Trajectory", title: spec.title },
                    v,
                ),
            }
            : {}),
        Geometry: geometry,
        ...(!external && datumRef ? { MdDatum: datumRef } : {}),
    } as unknown as DataObject;

    const arrays: DataArrayInput[] = [
        {
            ContainerType: etype("obj_EpcExternalPartReference", v),
            ContainerUuid: spec.hdfUuid,
            PathInResource: mdPath,
            Dimensions: [n],
            Data: mds,
            ArrayType: "Float64Array",
        },
        {
            ContainerType: etype("obj_EpcExternalPartReference", v),
            ContainerUuid: spec.hdfUuid,
            PathInResource: xyzPath,
            Dimensions: [n, 3],
            Data: xyz,
            ArrayType: "Float64Array",
        },
    ];

    return { object, arrays };
}
