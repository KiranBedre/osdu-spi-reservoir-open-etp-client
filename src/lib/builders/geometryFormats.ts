/**
 * Geometry text-format parsers — the import filters behind
 * `PUT /dataspaces/{id}/import/{points|polylines|surface}`.
 *
 * One registry (`GEOMETRY_FORMATS`) maps a format name to a sniffer and a
 * parser; every parser emits the same `ParsedGeometry` pivot (flat XYZ nodes,
 * optional polyline partition, optional triangle topology, header facts such
 * as Z convention and axis units). The lanes only consume the pivot, so a new
 * vendor format is one registry entry, not a new route.
 *
 * Formats:
 *   - `xyz`    generic columnar X Y Z (whitespace / comma / semicolon separated,
 *              `#` `!` `//` comments, optional non-numeric header row);
 *              a `999 999 999` row ends a polyline (IRAP classic convention).
 *   - `rms`    RMS / Roxar "internal points" and "IRAP classic lines" ASCII —
 *              the columnar engine with the IRAP sniff.
 *   - `petrel` Petrel "Points with attributes" / polygon exports: `#` metadata
 *              lines, `VERSION`, `BEGIN HEADER … END HEADER` column names,
 *              then rows (X/Y/Z columns located by name).
 *   - `gocad`  GOCAD ASCII objects VSet (points), PLine (polylines) and TSurf
 *              (triangulated surface) with `GOCAD_ORIGINAL_COORDINATE_SYSTEM`
 *              (NAME / AXIS_UNIT / ZPOSITIVE) read into the header facts.
 */

export type GeometryKind = "points" | "polylines" | "surface";
export type GeometryFormatName = "xyz" | "rms" | "petrel" | "gocad";
export const GEOMETRY_FORMAT_NAMES: readonly GeometryFormatName[] = ["gocad", "petrel", "rms", "xyz"];

/** Facts a file header states about its coordinate frame (validated against the target CRS, never used to mint one). */
export interface GeometryHeaderFacts {
    /** Z convention declared by the file (GOCAD `ZPOSITIVE`). */
    zPositive?: "depth" | "elevation";
    /** Axis units declared by the file, normalised (`m`, `ft`), order X Y Z. */
    axisUnits?: string[];
    /** CRS name declared by the file (GOCAD `NAME`), informational only. */
    crsName?: string;
}

export interface ParsedGeometry {
    format: GeometryFormatName;
    /** What the file naturally holds. */
    kind: GeometryKind;
    /** Object name from the file (GOCAD `name:`), if any. */
    name?: string;
    /** Flat XYZ triples of every node, in file order. */
    points: number[];
    /** Per-polyline flat XYZ triples (polylines kind). */
    polylines?: number[][];
    /** Flat 0-based node-index triples (surface kind). */
    triangles?: number[];
    header: GeometryHeaderFacts;
}

export interface GeometryFormat {
    name: GeometryFormatName;
    /** True when `text` is recognisably this format. */
    sniff(text: string): boolean;
    parse(text: string): ParsedGeometry;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const UNIT_ALIASES: Record<string, string> = {
    m: "m", meter: "m", meters: "m", metre: "m", metres: "m",
    ft: "ft", feet: "ft", foot: "ft", ftus: "ftUS",
    ms: "ms", msec: "ms", s: "s", sec: "s",
};

/** Normalise a unit token to the RESQML uom symbol (`"m"` → `m`, `Meters` → `m`). */
export function normaliseUnit(token: string): string {
    const t = token.trim().replace(/^"|"$/g, "").toLowerCase();
    return UNIT_ALIASES[t] ?? t;
}

const IRAP_END = 999;
const isIrapTerminator = (xyz: number[]): boolean => xyz.length >= 3 && xyz.every(v => v === IRAP_END);

const COMMENT = /^\s*(#|!|\/\/)/;
const SPLIT = /[\s,;]+/;

function numericRow(line: string): number[] | undefined {
    const tokens = line.trim().split(SPLIT).filter(Boolean);
    if (tokens.length < 3) return undefined;
    const nums = tokens.map(Number);
    if (nums.slice(0, 3).some(n => !Number.isFinite(n))) return undefined;
    return nums;
}

/** Group XYZ rows by IRAP `999 999 999` terminators; a file with none is a point set. */
function columnarToGeometry(
    format: GeometryFormatName,
    rows: number[][],
    cols: { x: number; y: number; z: number },
    header: GeometryHeaderFacts,
    name?: string,
): ParsedGeometry {
    const polylines: number[][] = [];
    let current: number[] = [];
    let sawTerminator = false;
    for (const r of rows) {
        const x = r[cols.x], y = r[cols.y], z = r[cols.z];
        if (isIrapTerminator([x, y, z])) {
            sawTerminator = true;
            if (current.length) polylines.push(current);
            current = [];
            continue;
        }
        if (![x, y, z].every(Number.isFinite)) {
            throw new Error(`${format}: row has no numeric X/Y/Z (${r.join(" ")})`);
        }
        current.push(x, y, z);
    }
    if (current.length) polylines.push(current);
    const points = polylines.flat();
    if (points.length === 0) throw new Error(`${format}: no coordinate rows found`);
    return sawTerminator
        ? { format, kind: "polylines", name, points, polylines, header }
        : { format, kind: "points", name, points, header };
}

// ---------------------------------------------------------------------------
// xyz / rms — generic columnar
// ---------------------------------------------------------------------------

function parseColumnar(format: GeometryFormatName, text: string): ParsedGeometry {
    const rows: number[][] = [];
    const header: GeometryHeaderFacts = {};
    for (const line of text.split(/\r?\n/)) {
        if (!line.trim() || COMMENT.test(line)) continue;
        const r = numericRow(line);
        if (r) rows.push(r);
        else if (rows.length > 0) throw new Error(`${format}: non-numeric row after data started: "${line.trim()}"`);
        // else: header row (column names) — skipped
    }
    return columnarToGeometry(format, rows, { x: 0, y: 1, z: 2 }, header);
}

const xyzFormat: GeometryFormat = {
    name: "xyz",
    sniff: text => {
        for (const line of text.split(/\r?\n/).slice(0, 50)) {
            if (!line.trim() || COMMENT.test(line)) continue;
            return numericRow(line) !== undefined;
        }
        return false;
    },
    parse: text => parseColumnar("xyz", text),
};

const rmsFormat: GeometryFormat = {
    name: "rms",
    /** IRAP classic lines: at least one `999 999 999` terminator row. */
    sniff: text => /^\s*999(\.0+)?[\s,;]+999(\.0+)?[\s,;]+999(\.0+)?\s*$/m.test(text) && xyzFormat.sniff(text),
    parse: text => parseColumnar("rms", text),
};

// ---------------------------------------------------------------------------
// petrel — "# Petrel …" + BEGIN HEADER / END HEADER column list
// ---------------------------------------------------------------------------

const petrelFormat: GeometryFormat = {
    name: "petrel",
    sniff: text => /^#\s*Petrel\b/im.test(text) || /^\s*BEGIN HEADER\s*$/m.test(text),
    parse: text => {
        const header: GeometryHeaderFacts = {};
        const columns: string[] = [];
        const rows: number[][] = [];
        let inHeader = false;
        let name: string | undefined;
        for (const raw of text.split(/\r?\n/)) {
            const line = raw.trim();
            if (!line) continue;
            if (line.startsWith("#")) {
                const m = /^#\s*Unit in (X and Y direction|depth|Z direction)\s*:\s*(\S+)/i.exec(line);
                if (m) {
                    const u = normaliseUnit(m[2]);
                    header.axisUnits = header.axisUnits ?? ["m", "m", "m"];
                    if (/X and Y/i.test(m[1])) { header.axisUnits[0] = u; header.axisUnits[1] = u; }
                    else header.axisUnits[2] = u;
                }
                const n = /^#\s*Name\s*:\s*(.+)$/i.exec(line);
                if (n) name = n[1].trim();
                continue;
            }
            if (/^VERSION\b/i.test(line)) continue;
            if (/^BEGIN HEADER$/i.test(line)) { inHeader = true; continue; }
            if (/^END HEADER$/i.test(line)) { inHeader = false; continue; }
            if (inHeader) { columns.push(line.split(SPLIT)[0]); continue; }
            // Attribute columns may be strings (names, well ids): keep every
            // token, the header-driven column lookup picks the numeric X/Y/Z.
            const tokens = line.split(SPLIT).filter(Boolean);
            if (tokens.length < 3) throw new Error(`petrel: data row has fewer than 3 columns: "${line}"`);
            rows.push(tokens.map(Number));
        }
        const find = (re: RegExp, fallback: number): number => {
            const i = columns.findIndex(c => re.test(c));
            return i >= 0 ? i : fallback;
        };
        const cols = columns.length
            ? { x: find(/^x$/i, 0), y: find(/^y$/i, 1), z: find(/^(z|tvd|depth|tvdss)$/i, 2) }
            : { x: 0, y: 1, z: 2 };
        return columnarToGeometry("petrel", rows, cols, header, name);
    },
};

// ---------------------------------------------------------------------------
// gocad — VSet / PLine / TSurf
// ---------------------------------------------------------------------------

const GOCAD_CLASS_KIND: Record<string, GeometryKind> = { VSet: "points", PLine: "polylines", TSurf: "surface" };

interface GocadObject {
    cls: string;
    name?: string;
    header: GeometryHeaderFacts;
    /** node index per vertex id */
    ids: Map<number, number>;
    points: number[];
    lines: number[][]; // per ILINE: vertex ids in file order
    segs: Array<[number, number]>[]; // per ILINE
    triangles: number[];
}

function parseGocadObjects(text: string): GocadObject[] {
    const objects: GocadObject[] = [];
    let cur: GocadObject | undefined;
    let inCs = false;
    let inHeaderBlock = false;
    const nodeIndex = (o: GocadObject, id: number): number => {
        const i = o.ids.get(id);
        if (i === undefined) throw new Error(`gocad: reference to unknown vertex id ${id}`);
        return i;
    };
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        const m = /^GOCAD\s+(VSet|PLine|TSurf)\b/.exec(line);
        if (m) {
            cur = { cls: m[1], header: {}, ids: new Map(), points: [], lines: [], segs: [], triangles: [] };
            objects.push(cur);
            continue;
        }
        if (!cur) continue;
        if (/^HEADER\s*\{/.test(line)) { inHeaderBlock = true; continue; }
        if (inHeaderBlock) {
            if (line === "}") { inHeaderBlock = false; continue; }
            const n = /^name\s*:\s*(.+)$/i.exec(line);
            if (n) cur.name = n[1].trim();
            continue;
        }
        if (/^GOCAD_ORIGINAL_COORDINATE_SYSTEM$/.test(line)) { inCs = true; continue; }
        if (inCs) {
            if (/^END_ORIGINAL_COORDINATE_SYSTEM$/.test(line)) { inCs = false; continue; }
            const kv = /^(\S+)\s+(.*)$/.exec(line);
            if (!kv) continue;
            const [, key, val] = kv;
            if (key === "NAME") cur.header.crsName = val.replace(/^"|"$/g, "");
            else if (key === "AXIS_UNIT") cur.header.axisUnits = val.split(/\s+/).map(normaliseUnit);
            else if (key === "ZPOSITIVE") cur.header.zPositive = /elev/i.test(val) ? "elevation" : "depth";
            continue;
        }
        const tok = line.split(/\s+/);
        switch (tok[0]) {
            case "VRTX":
            case "PVRTX": {
                const [id, x, y, z] = [Number(tok[1]), Number(tok[2]), Number(tok[3]), Number(tok[4])];
                if (![x, y, z].every(Number.isFinite)) throw new Error(`gocad: bad vertex "${line}"`);
                cur.ids.set(id, cur.points.length / 3);
                cur.points.push(x, y, z);
                if (cur.cls === "PLine") (cur.lines[cur.lines.length - 1] ?? (cur.lines[0] = [])).push(id);
                break;
            }
            case "ATOM":
            case "PATOM": {
                const [id, refId] = [Number(tok[1]), Number(tok[2])];
                const ref = nodeIndex(cur, refId);
                cur.ids.set(id, cur.points.length / 3);
                cur.points.push(cur.points[ref * 3], cur.points[ref * 3 + 1], cur.points[ref * 3 + 2]);
                if (cur.cls === "PLine") (cur.lines[cur.lines.length - 1] ?? (cur.lines[0] = [])).push(id);
                break;
            }
            case "ILINE":
                cur.lines.push([]);
                cur.segs.push([]);
                break;
            case "SEG":
                (cur.segs[cur.segs.length - 1] ?? (cur.segs[0] = [])).push([Number(tok[1]), Number(tok[2])]);
                break;
            case "TRGL":
                cur.triangles.push(nodeIndex(cur, Number(tok[1])), nodeIndex(cur, Number(tok[2])), nodeIndex(cur, Number(tok[3])));
                break;
            default:
                break; // TFACE, BSTONE, BORDER, PROPERTIES, END, …
        }
    }
    if (objects.length === 0) throw new Error("gocad: no `GOCAD VSet|PLine|TSurf` object found");
    return objects;
}

/** Order one ILINE's vertex ids by walking its SEG chain; falls back to file order. */
function chainSegments(ids: number[], segs: Array<[number, number]>): number[] {
    if (segs.length === 0) return ids;
    const next = new Map<number, number[]>();
    const degree = new Map<number, number>();
    for (const [a, b] of segs) {
        next.set(a, [...(next.get(a) ?? []), b]);
        next.set(b, [...(next.get(b) ?? []), a]);
        degree.set(a, (degree.get(a) ?? 0) + 1);
        degree.set(b, (degree.get(b) ?? 0) + 1);
    }
    const start = ids.find(id => degree.get(id) === 1) ?? segs[0][0];
    const out = [start];
    const seen = new Set(out);
    let node = start;
    for (; ;) {
        const n = (next.get(node) ?? []).find(x => !seen.has(x));
        if (n === undefined) break;
        out.push(n);
        seen.add(n);
        node = n;
    }
    return out.length === ids.length ? out : ids;
}

const gocadFormat: GeometryFormat = {
    name: "gocad",
    sniff: text => /^\s*GOCAD\s+(VSet|PLine|TSurf)\b/m.test(text),
    parse: text => {
        const objs = parseGocadObjects(text);
        const cls = objs[0].cls;
        if (objs.some(o => o.cls !== cls)) {
            throw new Error(`gocad: mixed object classes in one file (${[...new Set(objs.map(o => o.cls))].join(", ")})`);
        }
        const kind = GOCAD_CLASS_KIND[cls];
        const points: number[] = [];
        const polylines: number[][] = [];
        const triangles: number[] = [];
        for (const o of objs) {
            const offset = points.length / 3;
            points.push(...o.points);
            triangles.push(...o.triangles.map(i => i + offset));
            o.lines.forEach((ids, li) => {
                const ordered = chainSegments(ids, o.segs[li] ?? []);
                polylines.push(ordered.flatMap(id => {
                    const i = o.ids.get(id) as number;
                    return [o.points[i * 3], o.points[i * 3 + 1], o.points[i * 3 + 2]];
                }));
            });
        }
        if (points.length === 0) throw new Error("gocad: object has no vertices");
        if (kind === "surface" && triangles.length === 0) throw new Error("gocad: TSurf has no TRGL records");
        return {
            format: "gocad",
            kind,
            name: objs[0].name,
            points,
            header: objs[0].header,
            ...(kind === "polylines" ? { polylines } : {}),
            ...(kind === "surface" ? { triangles } : {}),
        };
    },
};

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/** Sniff order matters: the specific formats go before the generic `xyz` fallback. */
export const GEOMETRY_FORMATS: ReadonlyMap<GeometryFormatName, GeometryFormat> = new Map<GeometryFormatName, GeometryFormat>([
    ["gocad", gocadFormat],
    ["petrel", petrelFormat],
    ["rms", rmsFormat],
    ["xyz", xyzFormat],
]);

export function isGeometryFormat(v: unknown): v is GeometryFormatName {
    return typeof v === "string" && GEOMETRY_FORMATS.has(v as GeometryFormatName);
}

/** Detect the format of a geometry text; undefined when nothing matches. */
export function detectGeometryFormat(text: string): GeometryFormatName | undefined {
    for (const name of GEOMETRY_FORMAT_NAMES) {
        if ((GEOMETRY_FORMATS.get(name) as GeometryFormat).sniff(text)) return name;
    }
    return undefined;
}

/** Parse geometry text with the named format, or by detection when `format` is omitted. */
export function parseGeometry(text: string, format?: GeometryFormatName): ParsedGeometry {
    const name = format ?? detectGeometryFormat(text);
    if (!name) throw new Error(`unrecognised geometry text; pass format (${GEOMETRY_FORMAT_NAMES.join(" | ")})`);
    return (GEOMETRY_FORMATS.get(name) as GeometryFormat).parse(text);
}
