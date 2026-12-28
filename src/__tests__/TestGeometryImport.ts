// ============================================================================
// Tests for the geometry import lane: vendor ASCII parsers (xyz/rms/petrel/
// gocad), the TriangulatedSet builder, CRS identity/OSDU-id helpers and the
// header-vs-CRS validation. I/O-free.
// ============================================================================

import "jest";
import { BadRequestException } from "@nestjs/common";
import {
    buildLocalCrs,
    buildTriangulatedSet,
    crsIdentity,
    crsIdentityUuid,
    crsSpecFromObject,
    crsSpecFromOsduIds,
    detectGeometryFormat,
    osduCrsIdsOf,
    parseGeometry,
    parseOsduCrsId,
    LocalCrsSpec
} from "../lib/builders";
import { crsInputToSpec } from "../lib/restApi/CrsResolver";
import { checkHeaderAgainstCrs } from "../lib/restApi/geometry.module/GeometryImport.handler";
import type { ResolvedCrs } from "../lib/restApi/CrsResolver";

const PETREL =
    "# Petrel Points with attributes\n# Unit in X and Y direction: m\n# Unit in depth: m\nVERSION 1\nBEGIN HEADER\nName\nX\nY\nZ\nEND HEADER\n" +
    "A 456100.0 5930200.0 1612.5\nB 456125.0 5930200.0 1614.1\n";
const RMS_LINES = "456100 5930200 1612.5\n456125 5930210 1614.1\n999 999 999\n456300 5930400 1620.0\n456325 5930410 1621.2\n456350 5930420 1622.0\n999 999 999\n";
const XYZ = "1 2 3\n4 5 6\n7 8 9\n";
const VSET = "GOCAD VSet 1\nHEADER {\nname: picks\n}\nVRTX 1 10 20 30\nPVRTX 2 11 21 31 0.5\nATOM 3 1\nEND\n";
const PLINE = "GOCAD PLine 1\nHEADER {\nname: stick\n}\nILINE\nVRTX 1 0 0 0\nVRTX 2 1 0 0\nVRTX 3 2 0 0\nSEG 1 2\nSEG 2 3\nILINE\nVRTX 4 0 1 0\nVRTX 5 1 1 0\nSEG 4 5\nEND\n";
const TSURF = (zpos = "Depth", unit = "m") =>
    "GOCAD TSurf 1\nHEADER {\nname: Top Volantis\n}\nGOCAD_ORIGINAL_COORDINATE_SYSTEM\nNAME Default\nAXIS_NAME \"X\" \"Y\" \"Z\"\n" +
    `AXIS_UNIT "${unit}" "${unit}" "${unit}"\nZPOSITIVE ${zpos}\nEND_ORIGINAL_COORDINATE_SYSTEM\n` +
    "TFACE\nVRTX 1 456100 5930200 1612.5\nVRTX 2 456200 5930200 1613.0\nVRTX 3 456150 5930300 1614.2\nVRTX 4 456250 5930300 1615.1\nTRGL 1 2 3\nTRGL 2 4 3\nEND\n";

describe("geometry formats", () => {
    test("detects each format", () => {
        expect(detectGeometryFormat(PETREL)).toBe("petrel");
        expect(detectGeometryFormat(TSURF())).toBe("gocad");
        expect(detectGeometryFormat(RMS_LINES)).toBe("rms");
        expect(detectGeometryFormat(XYZ)).toBe("xyz");
    });

    test("xyz without terminators is a point set", () => {
        const g = parseGeometry(XYZ);
        expect(g.kind).toBe("points");
        expect(g.points).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    });

    test("IRAP 999 terminators split polylines", () => {
        const g = parseGeometry(RMS_LINES, "rms");
        expect(g.kind).toBe("polylines");
        expect(g.polylines).toHaveLength(2);
        expect(g.polylines?.[0]).toHaveLength(6);
        expect(g.polylines?.[1]).toHaveLength(9);
        expect(g.points).toHaveLength(15);
    });

    test("petrel header locates X/Y/Z columns and declares units", () => {
        const g = parseGeometry(PETREL);
        expect(g.format).toBe("petrel");
        expect(g.kind).toBe("points");
        expect(g.points).toEqual([456100, 5930200, 1612.5, 456125, 5930200, 1614.1]);
        expect(g.header.axisUnits).toEqual(["m", "m", "m"]);
    });

    test("petrel polygons: string attribute column + 999 terminators", () => {
        const g = parseGeometry(PETREL + "999 999 999 999\nC 1 2 3\nD 4 5 6\n999 999 999 999\n", "petrel");
        expect(g.kind).toBe("polylines");
        expect(g.polylines).toEqual([[456100, 5930200, 1612.5, 456125, 5930200, 1614.1], [1, 2, 3, 4, 5, 6]]);
    });

    test("gocad VSet: VRTX/PVRTX/ATOM nodes", () => {
        const g = parseGeometry(VSET);
        expect(g.format).toBe("gocad");
        expect(g.kind).toBe("points");
        expect(g.name).toBe("picks");
        expect(g.points).toEqual([10, 20, 30, 11, 21, 31, 10, 20, 30]);
    });

    test("gocad PLine: ILINE blocks chained by SEG", () => {
        const g = parseGeometry(PLINE);
        expect(g.kind).toBe("polylines");
        expect(g.polylines).toEqual([[0, 0, 0, 1, 0, 0, 2, 0, 0], [0, 1, 0, 1, 1, 0]]);
    });

    test("gocad TSurf: triangles 0-based, header facts captured", () => {
        const g = parseGeometry(TSURF("Elevation", "ft"));
        expect(g.kind).toBe("surface");
        expect(g.name).toBe("Top Volantis");
        expect(g.points).toHaveLength(12);
        expect(g.triangles).toEqual([0, 1, 2, 1, 3, 2]);
        expect(g.header.zPositive).toBe("elevation");
        expect(g.header.axisUnits).toEqual(["ft", "ft", "ft"]);
        expect(g.header.crsName).toBe("Default");
    });

    test("unknown format name / empty text are rejected", () => {
        expect(() => parseGeometry("", "xyz")).toThrow();
        expect(() => parseGeometry("# only comments\n")).toThrow();
    });
});

describe("buildTriangulatedSet", () => {
    const g = parseGeometry(TSURF());
    const crsUuid = "11111111-1111-4111-8111-111111111111";
    const hdfUuid = "22222222-2222-4222-8222-222222222222";

    test("one patch with points + triangles arrays", () => {
        const built = buildTriangulatedSet({ title: "T", crsUuid, hdfUuid, points: g.points, triangles: g.triangles as number[] });
        expect(built.object.$type).toBe("resqml20.obj_TriangulatedSetRepresentation");
        const patch = (built.object as any).TrianglePatch[0];
        expect(patch.Count).toBe(2);
        expect(patch.NodeCount).toBe(4);
        expect(built.arrays).toHaveLength(2);
        const dims = built.arrays.map(a => a.Dimensions);
        expect(dims).toEqual(expect.arrayContaining([[4, 3], [2, 3]]));
    });

    test("rejects out-of-range node indices", () => {
        expect(() => buildTriangulatedSet({ title: "T", crsUuid, hdfUuid, points: g.points, triangles: [0, 1, 9] })).toThrow();
    });
});

describe("CRS identity and OSDU ids", () => {
    const spec: LocalCrsSpec = { title: "ED50 31N", domain: "depth", xOffset: 0, yOffset: 0, epsgProjected: 23031, epsgVertical: 5714, boundCtEpsg: 1612 };

    test("same identity → same uuid regardless of title/order", () => {
        const a = crsIdentityUuid(spec);
        const b = crsIdentityUuid({ epsgVertical: 5714, boundCtEpsg: 1612, epsgProjected: 23031, domain: "depth", title: "other", xOffset: 0, yOffset: 0 });
        expect(a).toBe(b);
        expect(crsIdentityUuid({ ...spec, epsgProjected: 25832 })).not.toBe(a);
        expect(crsIdentityUuid({ ...spec, zIncreasingDownward: false })).not.toBe(a);
    });

    test("parseOsduCrsId handles bare and qualified Projected/BoundProjected/Vertical", () => {
        expect(parseOsduCrsId("Projected:EPSG::25832")).toMatchObject({ kind: "Projected", epsg: 25832 });
        expect(parseOsduCrsId("BoundProjected:EPSG::23031_EPSG::1612")).toMatchObject({ kind: "BoundProjected", epsg: 23031, ct: 1612 });
        expect(parseOsduCrsId("osdu:reference-data--CoordinateReferenceSystem:Vertical:EPSG::5714:")).toMatchObject({ kind: "Vertical", epsg: 5714 });
        expect(parseOsduCrsId("Geographic2D:EPSG::4230")).toBeUndefined();
        expect(() => crsSpecFromOsduIds({ osduCrsId: "Geographic2D:EPSG::4230" })).toThrow();
    });

    test("crsSpecFromOsduIds ↔ osduCrsIdsOf round-trip", () => {
        const epsg = crsSpecFromOsduIds({ osduCrsId: "BoundProjected:EPSG::23031_EPSG::1612", osduVerticalCrsId: "Vertical:EPSG::5714" });
        expect(epsg).toEqual({ epsgProjected: 23031, boundCtEpsg: 1612, epsgVertical: 5714 });
        const ids = osduCrsIdsOf(crsIdentity({ ...spec, ...epsg }));
        expect(ids.osduCrsId).toBe("BoundProjected:EPSG::23031_EPSG::1612");
        expect(ids.osduVerticalCrsId).toBe("Vertical:EPSG::5714");
    });

    test("crsSpecFromObject reverses buildLocalCrs", () => {
        const full: LocalCrsSpec = { ...spec, uuid: crsIdentityUuid(spec), xOffset: 100, yOffset: 200, arealRotationRad: 0.1, projectedUom: "m", verticalUom: "ft" };
        const built = buildLocalCrs(full);
        const back = crsSpecFromObject(built.object);
        expect(back).toBeDefined();
        expect(crsIdentity(back as LocalCrsSpec)).toEqual(crsIdentity(full));
        expect(back?.uuid).toBe(full.uuid);
    });

    test("crsInputToSpec: uuid passthrough, anchor required, osdu ids parsed", () => {
        expect(crsInputToSpec({ uuid: "abc" })).toEqual({ uuid: "abc" });
        expect(() => crsInputToSpec({ domain: "depth" })).toThrow(BadRequestException);
        expect(() => crsInputToSpec({ osduCrsId: "Vertical:EPSG::5714" })).toThrow(BadRequestException);
        const s = crsInputToSpec({ osduCrsId: "Projected:EPSG::25832", osduVerticalCrsId: "Vertical:EPSG::5714" }) as LocalCrsSpec;
        expect(s.epsgProjected).toBe(25832);
        expect(s.epsgVertical).toBe(5714);
        expect(s.domain).toBe("depth");
    });
});

describe("checkHeaderAgainstCrs", () => {
    const resolved = (over: Partial<LocalCrsSpec> = {}): ResolvedCrs => {
        const s: LocalCrsSpec = { title: "c", domain: "depth", xOffset: 0, yOffset: 0, epsgProjected: 23031, ...over };
        return {
            uuid: "u", crsType: "obj_LocalDepth3dCrs", domain: s.domain, version: "2.0.1",
            identity: crsIdentity(s), created: false, osdu: {} as any, completeness: {} as any
        };
    };

    test("agreeing header passes", () => {
        expect(() => checkHeaderAgainstCrs(parseGeometry(TSURF("Depth", "m")), resolved())).not.toThrow();
        expect(() => checkHeaderAgainstCrs(parseGeometry(XYZ), resolved(), "depth")).not.toThrow();
    });

    test("ZPOSITIVE mismatch is a 400", () => {
        expect(() => checkHeaderAgainstCrs(parseGeometry(TSURF("Elevation", "m")), resolved())).toThrow(BadRequestException);
        expect(() => checkHeaderAgainstCrs(parseGeometry(XYZ), resolved({ zIncreasingDownward: false }), "depth")).toThrow(BadRequestException);
    });

    test("AXIS_UNIT mismatch is a 400", () => {
        expect(() => checkHeaderAgainstCrs(parseGeometry(TSURF("Depth", "ft")), resolved())).toThrow(BadRequestException);
        expect(() => checkHeaderAgainstCrs(parseGeometry(TSURF("Depth", "ft")), resolved({ projectedUom: "ft", verticalUom: "ft" }))).not.toThrow();
    });
});
