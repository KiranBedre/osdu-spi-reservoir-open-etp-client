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
 * Seismic horizon picks builder — the lightweight horizon ingestion contract
 * (rddmsmg `osdu/Lightweight_Horizon_Ingestion.md`).
 *
 * Input is a column table: `columns[{ name, role, uom? }]` + `rows`, where
 * `role` comes from one vocabulary shared with the geoconverter `.cbt`
 * templates and the JSON points profile (`x y z inline crossline segment
 * ignore attribute:<name>`). Output is the RESQML graph
 *
 *     GeneticBoundaryFeature (horizon) -> HorizonInterpretation
 *       -> PointSetRepresentation (xyz) [+ Seismic3dCoordinates -> bin grid]
 *            -> Discrete/ContinuousProperty per remaining column
 *
 * `inline`/`crossline` are the native `Seismic3dCoordinates` of the geometry
 * when a bin-grid `Grid2dRepresentation` is referenced (`binGridUuid`,
 * written by `buildSeismicBinGrid`); without a support they are kept as
 * discrete `index` properties so nothing is lost. The row filter drops any
 * row whose x/y/z is the `undefined` sentinel or non-finite.
 */

import { DataArrayInput, DataObject } from "./types";
import {
    BuiltObject,
    Domain,
    ResqmlVersion,
    arrayNode,
    etype,
    newUuid,
    ref,
    resolveIdentity,
    rtype,
    uuidV5
} from "./core";
import { buildPointSet } from "./geometry";
import { buildInterpretedFeature } from "./interpretation";
import { buildContinuousProperty, buildDiscreteProperty } from "./property";

/** Column roles - the one vocabulary shared with the geoconverter templates. */
export const HORIZON_COLUMN_ROLES = ["x", "y", "z", "inline", "crossline", "segment", "ignore"] as const;
export type HorizonColumnRole = (typeof HORIZON_COLUMN_ROLES)[number];
/** Open-ended per-node scalar: `attribute:<name>` (amplitude, coherence, ...). */
export const ATTRIBUTE_ROLE_PREFIX = "attribute:";

const COORDINATE_ROLES: readonly HorizonColumnRole[] = ["x", "y", "z"];

/** How a non-coordinate role lands as a property when it is not consumed by the geometry. */
const ROLE_PROPERTY: Record<"inline" | "crossline" | "segment", { kind: string; discrete: true }> = {
    inline: { kind: "index", discrete: true },
    crossline: { kind: "index", discrete: true },
    segment: { kind: "index", discrete: true }
};

export interface HorizonColumn {
    name: string;
    /** One of {@link HORIZON_COLUMN_ROLES} or `attribute:<name>`. Defaults to `name`. */
    role?: string;
    /** Unit of measure of the column (attribute columns default to `Euc`). */
    uom?: string;
    /** Property kind override for attribute columns (default: the attribute name). */
    kind?: string;
}

export interface SeismicHorizonSpec {
    /** Uuid for the PointSetRepresentation (generated when omitted). */
    uuid?: string;
    title: string;
    version?: ResqmlVersion;
    /** CRS the picks are expressed in (LocalDepth3dCrs / LocalTime3dCrs). */
    crsUuid: string;
    /** CRS object type; defaults from `domain`. */
    crsType?: string;
    /** Vertical domain of z. Default "depth". */
    domain?: Domain;
    originator?: string;
    /** HDF proxy the arrays hang off (default: derived from the representation uuid). */
    hdfUuid?: string;

    /** Column declarations, in file order. */
    columns: HorizonColumn[];
    /** Row-major values, one entry per column. */
    rows: number[][];
    /** Vendor null sentinel (e.g. -999.25, 1e30); such x/y/z rows are dropped. */
    undefined?: number;

    /** Existing bin grid `Grid2dRepresentation` -> `Seismic3dCoordinates.SeismicSupport`. */
    binGridUuid?: string;
    binGridTitle?: string;

    featureUuid?: string;
    featureSrn?: string;
    interpretationUuid?: string;
    interpretationSrn?: string;
    featureTitle?: string;
    interpretationTitle?: string;
}

export interface SeismicHorizonBuild {
    /** Ordered parts: feature -> interpretation -> point set -> properties. */
    parts: BuiltObject[];
    representationUuid: string;
    interpretationUuid: string;
    featureUuid: string;
    /** Rows kept after the undefined / non-finite x/y/z filter. */
    nodeCount: number;
    droppedRows: number;
    /** Property uuid per emitted column (attribute name or role). */
    propertyUuids: Record<string, string>;
    /** True when inline/crossline were written as `Seismic3dCoordinates` on the geometry. */
    seismicSupport: boolean;
}

interface ResolvedColumn extends HorizonColumn {
    role: string;
    index: number;
    /** Property / attribute title this column produces. */
    attributeName: string;
}

function resolveColumns(columns: HorizonColumn[]): ResolvedColumn[] {
    if (!Array.isArray(columns) || columns.length === 0) {
        throw new Error("horizon: `columns` must declare at least x, y and z");
    }
    const resolved = columns.map((c, index) => {
        const role = c.role ?? c.name;
        const isAttribute = role.startsWith(ATTRIBUTE_ROLE_PREFIX);
        if (!isAttribute && !(HORIZON_COLUMN_ROLES as readonly string[]).includes(role)) {
            throw new Error(
                `horizon: column "${c.name}" has unknown role "${role}" ` +
                    `(known: ${HORIZON_COLUMN_ROLES.join(", ")}, ${ATTRIBUTE_ROLE_PREFIX}<name>)`
            );
        }
        const attributeName = isAttribute ? role.slice(ATTRIBUTE_ROLE_PREFIX.length) || c.name : role;
        return { ...c, role, index, attributeName };
    });
    const roles = resolved.map(c => c.role);
    const missing = COORDINATE_ROLES.filter(r => !roles.includes(r));
    if (missing.length > 0) {
        throw new Error(`horizon: columns lack coordinate role(s): ${missing.join(", ")}`);
    }
    const dupes = [...new Set(roles.filter(r => r !== "ignore" && roles.indexOf(r) !== roles.lastIndexOf(r)))];
    if (dupes.length > 0) {
        throw new Error(`horizon: role(s) declared twice: ${dupes.join(", ")}`);
    }
    return resolved;
}

/** Build the horizon picks graph from a role-tagged column table. */
export function buildSeismicHorizon(spec: SeismicHorizonSpec): SeismicHorizonBuild {
    const v = spec.version;
    const columns = resolveColumns(spec.columns);
    const byRole = new Map(columns.map(c => [c.role, c]));
    const width = columns.length;

    const isUndefined = (x: number): boolean =>
        !Number.isFinite(x) || (spec.undefined !== undefined && x === spec.undefined);
    const xyzIdx = COORDINATE_ROLES.map(r => byRole.get(r)!.index);
    const kept: number[][] = [];
    for (const [i, row] of (spec.rows ?? []).entries()) {
        if (!Array.isArray(row) || row.length !== width) {
            throw new Error(`horizon: row ${i} has ${row?.length ?? 0} values, expected ${width}`);
        }
        if (!xyzIdx.some(k => isUndefined(row[k]))) {
            kept.push(row);
        }
    }
    if (kept.length === 0) {
        throw new Error("horizon: no row has a defined x, y and z");
    }
    const column = (c: ResolvedColumn): number[] => kept.map(r => r[c.index]);

    const representationUuid = spec.uuid ?? newUuid();
    const hdfUuid = spec.hdfUuid ?? uuidV5(`hdfproxy:${representationUuid}`);
    const domain: Domain = spec.domain ?? "depth";
    const crsType = spec.crsType ?? (domain === "time" ? "obj_LocalTime3dCrs" : "obj_LocalDepth3dCrs");

    const firp = buildInterpretedFeature({
        title: spec.interpretationTitle ?? spec.title,
        featureTitle: spec.featureTitle ?? spec.title,
        kind: "horizon",
        domain,
        version: v,
        featureUuid: spec.featureUuid ?? (spec.featureSrn ? resolveIdentity({ srn: spec.featureSrn }).uuid : undefined),
        interpretationUuid:
            spec.interpretationUuid ?? (spec.interpretationSrn ? resolveIdentity({ srn: spec.interpretationSrn }).uuid : undefined),
        originator: spec.originator
    });

    const pointSet = buildPointSet({
        uuid: representationUuid,
        title: spec.title,
        hdfUuid,
        crsUuid: spec.crsUuid,
        crsType,
        version: v,
        interpretationUuid: firp.interpretationUuid,
        interpretationType: "obj_HorizonInterpretation",
        points: kept.flatMap(r => xyzIdx.map(k => r[k])),
        originator: spec.originator
    });

    // Seismic3dCoordinates: inline/crossline are geometry when a support exists.
    const inline = byRole.get("inline");
    const crossline = byRole.get("crossline");
    const seismicSupport = Boolean(spec.binGridUuid && inline && crossline);
    const consumed = new Set<string>(["x", "y", "z", "ignore"]);
    if (seismicSupport) {
        const ilPath = `/RESQML/${representationUuid}/inlineCoordinates`;
        const xlPath = `/RESQML/${representationUuid}/crosslineCoordinates`;
        const geometry = (pointSet.object as unknown as { NodePatch: Array<{ Geometry: Record<string, unknown> }> }).NodePatch[0].Geometry;
        geometry.SeismicCoordinates = {
            $type: rtype("Seismic3dCoordinates", v),
            SeismicSupport: ref("obj_Grid2dRepresentation", spec.binGridUuid!, spec.binGridTitle, v),
            InlineCoordinates: arrayNode("double", { hdfUuid, path: ilPath, dims: [kept.length], version: v }),
            CrosslineCoordinates: arrayNode("double", { hdfUuid, path: xlPath, dims: [kept.length], version: v })
        };
        const arr = (path: string, c: ResolvedColumn): DataArrayInput => ({
            ContainerType: etype("obj_EpcExternalPartReference", v),
            ContainerUuid: hdfUuid,
            PathInResource: path,
            Dimensions: [kept.length],
            Data: column(c),
            ArrayType: "Float64Array"
        });
        pointSet.arrays.push(arr(ilPath, inline!), arr(xlPath, crossline!));
        consumed.add("inline").add("crossline");
    }

    const propertyUuids: Record<string, string> = {};
    const properties: BuiltObject[] = columns
        .filter(c => !consumed.has(c.role))
        .map(c => {
            const support = { supportingRepUuid: representationUuid, supportingRepType: "obj_PointSetRepresentation", hdfUuid, version: v, originator: spec.originator, indexable: "nodes" as const };
            const roleProperty = ROLE_PROPERTY[c.role as keyof typeof ROLE_PROPERTY];
            const built = roleProperty
                ? buildDiscreteProperty({ ...support, title: c.attributeName, kind: roleProperty.kind, values: column(c).map(Math.round) })
                : buildContinuousProperty({ ...support, title: c.attributeName, kind: c.kind ?? c.attributeName, uom: c.uom ?? "Euc", values: column(c) });
            propertyUuids[c.attributeName] = (built.object as DataObject).Uuid;
            return built;
        });

    return {
        parts: [...firp.objects.map(object => ({ object, arrays: [] as DataArrayInput[] })), pointSet, ...properties],
        representationUuid,
        interpretationUuid: firp.interpretationUuid,
        featureUuid: firp.featureUuid,
        nodeCount: kept.length,
        droppedRows: (spec.rows ?? []).length - kept.length,
        propertyUuids,
        seismicSupport
    };
}
