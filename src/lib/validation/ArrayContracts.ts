/**
 * Array contracts: what a representation's scalar metadata promises about the
 * bulk arrays it references.
 *
 * A RESQML representation carries its array shapes twice: once as scalars in
 * the object (`FastestAxisCount`, `Count`, `KnotCount`, `NodeCount`, ...) and
 * once as the dimensions of the dataset the array node points at. The store
 * enforces neither side against the other, so a Grid2d whose z-value array is
 * one row short is accepted and only fails in the consumer. This module makes
 * that promise explicit and checkable, independent of any write route:
 *
 *   object (gateway JSON encoding)
 *     -> {@link arrayExpectations}:  [{ member, path, dims, kind }]
 *     -> {@link checkArrayContract}: compared with store array metadata
 *
 * The table {@link ARRAY_CONTRACTS} is the single source of truth. Rules are
 * keyed by the type local name (no namespace, no `obj_`), so the same entry
 * serves 2.0.1 (`Hdf5Dataset`) and 2.2 (`ExternalDataArrayPart`) encodings;
 * only the dataset descriptor differs and that is handled once, generically.
 *
 * Nothing here talks to a store. Resolving the actual array metadata is the
 * caller's job (see `ArrayContractPreflight` on the resource write lane).
 */

import { Severity, ValidationCategory, ValidationError } from "./ResqmlValidator";

/** Number family a dataset must hold. */
export type ArrayKind = "floating" | "integer" | "boolean";

/** One external array a representation promises, with the shape it promises. */
export interface ArrayExpectation {
    /** Dotted member path of the array node inside the object (for messages). */
    member: string;
    /** `PathInHdfFile` / `PathInExternalFile` of the dataset. */
    path: string;
    /** UUID of the array container (HDF proxy / EpcExternalPartReference) when the node names one. */
    containerUuid?: string;
    /** Expected dimensions in storage order; `undefined` when the object does not pin them. */
    dims?: number[];
    /** Number family the array node declares. */
    kind: ArrayKind;
}

type Scope = Record<string, unknown>;

interface ContractRule {
    /**
     * Member path from the object root to the element that owns the counts
     * (a patch, the geometry, or `""` for the object itself). `[]` descends
     * into every element of a repeated element, so one rule covers
     * multi-patch objects.
     */
    scope: string;
    /** Member path from the scope to the array node. */
    array: string;
    /**
     * Node-count dimensions promised by the scope. The resolver appends the
     * coordinate axis for point arrays, so rules only state how many nodes
     * there are. Return `undefined` when the scope does not carry enough to
     * know (the array is then only checked for existence and number family).
     */
    dims: (scope: Scope) => number[] | undefined;
}

const num = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined;

const dim = (...values: unknown[]): number[] | undefined => {
    const out = values.map(num);
    return out.every((n): n is number => n !== undefined && n >= 0) ? out : undefined;
};

/**
 * Total node count encoded by an inline integer array (`IntegerConstantArray`,
 * `IntegerLatticeArray` with one offset, or a literal `Values` list); `undefined`
 * when the counts themselves live in an external array.
 */
function inlineIntegerSum(node: unknown): number | undefined {
    if (!node || typeof node !== "object") return undefined;
    const n = node as Scope;
    const type = String(n.$type ?? "");
    if (type.endsWith("ConstantArray")) {
        const value = num(n.Value);
        const count = num(n.Count);
        return value !== undefined && count !== undefined ? value * count : undefined;
    }
    if (type.endsWith("LatticeArray")) {
        const start = num(n.StartValue);
        const offsets = Array.isArray(n.Offset) ? n.Offset : n.Offset ? [n.Offset] : [];
        if (start === undefined || offsets.length !== 1) return undefined;
        const o = offsets[0] as Scope;
        const step = num(o.Value);
        const count = num(o.Count);
        if (step === undefined || count === undefined) return undefined;
        // start, start+step, ... (count+1 values)
        return (count + 1) * start + (step * count * (count + 1)) / 2;
    }
    if (Array.isArray(n.Values) && n.Values.every(v => num(v) !== undefined)) {
        return (n.Values as unknown[]).reduce<number>((a, v) => a + (num(v) as number), 0);
    }
    return undefined;
}

/**
 * Per-type array contracts. Member names follow the RESQML schemas, which are
 * identical for these elements across 2.0.1 and 2.2.
 */
export const ARRAY_CONTRACTS: Readonly<Record<string, readonly ContractRule[]>> = {
    Grid2dRepresentation: [
        { scope: "Grid2dPatch", array: "Geometry.Points", dims: patch => dim(patch.SlowestAxisCount, patch.FastestAxisCount) }
    ],
    PointSetRepresentation: [
        { scope: "NodePatch[]", array: "Geometry.Points", dims: patch => dim(patch.Count) }
    ],
    PolylineSetRepresentation: [
        { scope: "LinePatch[]", array: "NodeCountPerPolyline", dims: patch => dim(patch.Count) },
        {
            scope: "LinePatch[]",
            array: "Geometry.Points",
            dims: patch => {
                const total = inlineIntegerSum(patch.NodeCountPerPolyline);
                return total === undefined ? undefined : [total];
            }
        }
    ],
    PolylineRepresentation: [
        { scope: "NodePatch", array: "Geometry.Points", dims: patch => dim(patch.Count) }
    ],
    WellboreTrajectoryRepresentation: [
        { scope: "Geometry", array: "ControlPointParameters", dims: geometry => dim(geometry.KnotCount) },
        { scope: "Geometry", array: "ControlPoints", dims: geometry => dim(geometry.KnotCount) },
        { scope: "Geometry", array: "TangentVectors", dims: geometry => dim(geometry.KnotCount) }
    ],
    WellboreFrameRepresentation: [{ scope: "", array: "NodeMd", dims: frame => dim(frame.NodeCount) }],
    SeismicWellboreFrameRepresentation: [
        { scope: "", array: "NodeMd", dims: frame => dim(frame.NodeCount) },
        { scope: "", array: "NodeTimeValues", dims: frame => dim(frame.NodeCount) }
    ],
    WellboreMarkerFrameRepresentation: [{ scope: "", array: "NodeMd", dims: frame => dim(frame.NodeCount) }]
};

/** Type local name of an object in the gateway JSON encoding (`resqml20.obj_X` -> `X`). */
export function typeLocalName(obj: Scope): string | undefined {
    const t = obj.$type;
    if (typeof t !== "string") return undefined;
    return t.replace(/^[a-z]+\d*\./i, "").replace(/^obj_/, "");
}

/**
 * Resolve a `[]`-aware member path to every node it addresses, with the
 * concrete path (`LinePatch[1].Geometry.Points`) for messages. An empty path
 * addresses the root itself.
 */
function resolveMember(root: unknown, member: string): { node: unknown; at: string }[] {
    let frontier: { node: unknown; at: string }[] = [{ node: root, at: "" }];
    if (member === "") return frontier;
    for (const step of member.split(".")) {
        const repeated = step.endsWith("[]");
        const name = repeated ? step.slice(0, -2) : step;
        const next: typeof frontier = [];
        for (const f of frontier) {
            if (!f.node || typeof f.node !== "object") continue;
            const value = (f.node as Scope)[name];
            if (value === undefined) continue;
            const items = repeated ? (Array.isArray(value) ? value : [value]) : [value];
            items.forEach((item, i) =>
                next.push({ node: item, at: `${f.at}${f.at ? "." : ""}${name}${repeated ? `[${i}]` : ""}` })
            );
        }
        frontier = next;
    }
    return frontier;
}

/** Whether an array element holds XYZ triples (one extra trailing axis of 3). */
const isPointArray = (type: string): boolean => /Point3d(?!ZValue)\w*Array$/.test(type);

function kindOf(type: string): ArrayKind {
    if (/Boolean\w*Array$/.test(type)) return "boolean";
    if (/Integer\w*Array$/.test(type)) return "integer";
    return "floating";
}

interface ExternalArray {
    /** `$type` of the innermost array element that owns the dataset(s). */
    ownerType: string;
    /** Concrete member path of that element, relative to the array node. */
    at: string;
    /** One per `Hdf5Dataset` (2.0.1) or `ExternalDataArrayPart` (2.2 / EML 2.3). */
    parts: { path: string; containerUuid?: string }[];
}

/**
 * External arrays under an array node, grouped by the array element that owns
 * them. A `Point3dZValueArray` yields its `ZValues` array and, when the
 * supporting geometry is explicit, the supporting `Point3dHdf5Array`, each
 * with its own owner type so point-ness and number family are judged per
 * dataset. Inline arrays (constant, lattice, literal values) yield nothing.
 */
function externalArraysOf(node: unknown): ExternalArray[] {
    const out: ExternalArray[] = [];
    const partOf = (s: Scope): { path: string; containerUuid?: string } | undefined => {
        if (typeof s.PathInHdfFile === "string") {
            const proxy = s.HdfProxy as Scope | undefined;
            const uuid = proxy?.UUID ?? proxy?.Uuid;
            return { path: s.PathInHdfFile, containerUuid: typeof uuid === "string" ? uuid : undefined };
        }
        if (typeof s.PathInExternalFile === "string") {
            const m = typeof s.URI === "string" ? /\(([0-9a-f-]{36})\)/i.exec(s.URI) : null;
            return { path: s.PathInExternalFile, containerUuid: m?.[1] };
        }
        return undefined;
    };
    const collectParts = (n: unknown, acc: { path: string; containerUuid?: string }[]): void => {
        if (!n || typeof n !== "object") return;
        if (Array.isArray(n)) {
            n.forEach(x => collectParts(x, acc));
            return;
        }
        const part = partOf(n as Scope);
        if (part) {
            acc.push(part);
            return;
        }
        Object.values(n as Scope).forEach(x => collectParts(x, acc));
    };
    const visit = (n: unknown, at: string): void => {
        if (!n || typeof n !== "object") return;
        if (Array.isArray(n)) {
            n.forEach((x, i) => visit(x, `${at}[${i}]`));
            return;
        }
        const s = n as Scope;
        const type = String(s.$type ?? "");
        // Leaf array elements: the ones whose own children carry the dataset.
        const leaf = /(Hdf5|External)Array$/.test(type);
        if (leaf) {
            const parts: { path: string; containerUuid?: string }[] = [];
            collectParts(s, parts);
            if (parts.length > 0) out.push({ ownerType: type, at, parts });
            return;
        }
        for (const [k, v] of Object.entries(s)) visit(v, `${at}${at ? "." : ""}${k}`);
    };
    visit(node, "");
    return out;
}

/**
 * Expectations a single object makes about its external arrays, derived from
 * {@link ARRAY_CONTRACTS}. Objects without a contract, or array nodes that are
 * inline (constant, lattice, literal values), produce none.
 */
export function arrayExpectations(obj: Scope): ArrayExpectation[] {
    const type = typeLocalName(obj);
    const rules = type ? ARRAY_CONTRACTS[type] : undefined;
    if (!rules) return [];
    const out: ArrayExpectation[] = [];
    for (const rule of rules) {
        for (const scope of resolveMember(obj, rule.scope)) {
            if (!scope.node || typeof scope.node !== "object") continue;
            const nodeDims = rule.dims(scope.node as Scope);
            for (const { node, at } of resolveMember(scope.node, rule.array)) {
                for (const ext of externalArraysOf(node)) {
                    const dims = nodeDims && isPointArray(ext.ownerType) ? [...nodeDims, 3] : nodeDims;
                    // Several ExternalDataArrayParts tile one logical array: the
                    // promise is for the whole, so per-part dims are not pinned.
                    const pinned = ext.parts.length === 1 ? dims : undefined;
                    const member = [scope.at, at, ext.at].filter(Boolean).join(".");
                    for (const p of ext.parts) {
                        out.push({ member, path: p.path, containerUuid: p.containerUuid, dims: pinned, kind: kindOf(ext.ownerType) });
                    }
                }
            }
        }
    }
    return out;
}

/** What the store reports for an array, reduced to what a contract can check. */
export interface StoredArrayShape {
    dimensions: number[];
    /** ETP `AnyLogicalArrayType` enum name, e.g. `arrayOfDouble64LE`; omitted when unknown. */
    logicalType?: string;
}

const kindOfLogicalType = (t: string): ArrayKind | undefined =>
    /Boolean/.test(t) ? "boolean" : /Int/.test(t) ? "integer" : /Float|Double/.test(t) ? "floating" : undefined;

const product = (d: number[]): number => d.reduce((a, b) => a * b, 1);

/**
 * Compare one expectation with the stored array (or its absence).
 *
 * - absent: warning, the object is writable but unusable until the array is
 *   put (same transaction is fine, the store checks nothing at commit);
 * - element count differs from the promise: error;
 * - same count but different rank/shape: warning (readers that flatten will
 *   cope, strict ones will not);
 * - number family differs (integer counts stored as floats, ...): error.
 */
export function checkArrayContract(
    expectation: ArrayExpectation,
    stored: StoredArrayShape | null,
    objectUuid?: string,
    objectType?: string
): ValidationError | undefined {
    const base = { category: ValidationCategory.ARRAY_CONTRACT, object_uuid: objectUuid, object_type: objectType, xpath: expectation.member };
    const where = `${expectation.member} -> '${expectation.path}'`;
    if (!stored) {
        return {
            ...base,
            severity: Severity.WARNING,
            message: `${where}: array not found in the store` +
                (expectation.containerUuid ? ` (container ${expectation.containerUuid})` : "") +
                (expectation.dims ? `; expected dimensions [${expectation.dims.join(", ")}]` : "") +
                ". Write it with PUT /resources/arrays before the transaction commits."
        };
    }
    if (expectation.dims) {
        const expected = expectation.dims;
        const actual = stored.dimensions;
        if (product(expected) !== product(actual)) {
            return {
                ...base,
                severity: Severity.ERROR,
                message: `${where}: the object promises [${expected.join(", ")}] (${product(expected)} values) but the stored array has [${actual.join(", ")}] (${product(actual)} values)`
            };
        }
        if (expected.length !== actual.length || expected.some((n, i) => n !== actual[i])) {
            return {
                ...base,
                severity: Severity.WARNING,
                message: `${where}: same value count but the object promises shape [${expected.join(", ")}] and the stored array is [${actual.join(", ")}]`
            };
        }
    }
    const storedKind = stored.logicalType ? kindOfLogicalType(stored.logicalType) : undefined;
    if (storedKind && storedKind !== expectation.kind && !(expectation.kind === "integer" && storedKind === "boolean")) {
        return {
            ...base,
            severity: Severity.ERROR,
            message: `${where}: the array node is ${expectation.kind} but the stored array is ${storedKind} (${stored.logicalType})`
        };
    }
    return undefined;
}
