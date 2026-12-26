/**
 * Array contracts: the representation's scalar counts vs the dimensions of
 * the arrays it references. The fixtures are the real builders, so the table
 * in `validation/ArrayContracts.ts` is checked against what the client
 * actually emits on both schema lines.
 */

import {
    ARRAY_CONTRACTS,
    arrayExpectations,
    checkArrayContract,
    typeLocalName
} from "../lib/validation/ArrayContracts";
import { Severity, ValidationCategory } from "../lib/validation/ResqmlValidator";
import { buildGrid2d, buildPointSet, buildPolylineSet } from "../lib/builders/geometry";
import { buildWellboreFrame } from "../lib/builders/wellbore";
import { buildWellboreTrajectory } from "../lib/wellbore/trajectory";
import { ResqmlVersion } from "../lib/builders/core";

const CRS = "11111111-1111-4111-8111-111111111111";
const HDF = "22222222-2222-4222-8222-222222222222";
const VERSIONS: ResqmlVersion[] = ["2.0.1", "2.2.0"];

type Obj = Record<string, unknown>;

describe("typeLocalName", () => {
    it("strips namespace and obj_ prefix on both schema lines", () => {
        expect(typeLocalName({ $type: "resqml20.obj_Grid2dRepresentation" })).toBe("Grid2dRepresentation");
        expect(typeLocalName({ $type: "resqml22.Grid2dRepresentation" })).toBe("Grid2dRepresentation");
        expect(typeLocalName({ $type: "eml23.ColumnBasedTable" })).toBe("ColumnBasedTable");
        expect(typeLocalName({})).toBeUndefined();
    });
});

describe.each(VERSIONS)("arrayExpectations on builder output (%s)", version => {
    it("Grid2d promises [slowest, fastest] for the z values", () => {
        const built = buildGrid2d({
            title: "h", crsUuid: CRS, hdfUuid: HDF, version,
            ni: 4, nj: 3, origin: { x: 0, y: 0 }, iSpacing: 1, jSpacing: 1,
            zValues: new Array(12).fill(0)
        });
        const exp = arrayExpectations(built.object as unknown as Obj);
        expect(exp).toHaveLength(1);
        expect(exp[0]).toMatchObject({ dims: [3, 4], kind: "floating", containerUuid: HDF });
        expect(exp[0].path).toBe(built.arrays[0].PathInResource);
        expect(exp[0].member).toMatch(/^Grid2dPatch\.Geometry\.Points/);
        // The builder writes exactly what the contract promises.
        expect(built.arrays[0].Dimensions).toEqual(exp[0].dims);
    });

    it("PointSet promises [Count, 3] for the coordinates", () => {
        const built = buildPointSet({ title: "p", crsUuid: CRS, hdfUuid: HDF, version, points: [0, 0, 0, 1, 1, 1, 2, 2, 2] });
        const exp = arrayExpectations(built.object as unknown as Obj);
        expect(exp).toHaveLength(1);
        expect(exp[0]).toMatchObject({ dims: [3, 3], kind: "floating", member: "NodePatch[0].Geometry.Points" });
        expect(built.arrays[0].Dimensions).toEqual(exp[0].dims);
    });

    it("PolylineSet pins the node-count array and leaves external-count points unpinned", () => {
        const built = buildPolylineSet({
            title: "f", crsUuid: CRS, hdfUuid: HDF, version,
            polylines: [[0, 0, 0, 1, 1, 1], [0, 0, 0, 1, 1, 1, 2, 2, 2]]
        });
        const exp = arrayExpectations(built.object as unknown as Obj);
        const counts = exp.find(e => e.member.endsWith("NodeCountPerPolyline"));
        const points = exp.find(e => e.member.includes("Geometry.Points"));
        expect(counts).toMatchObject({ dims: [2], kind: "integer" });
        expect(points).toMatchObject({ kind: "floating" });
        // Node counts live in an external array, so the total is not knowable
        // from the object alone: existence is checked, the shape is not pinned.
        expect(points?.dims).toBeUndefined();
    });

    it("PolylineSet with an inline constant node count pins the points", () => {
        const built = buildPolylineSet({ title: "f", crsUuid: CRS, hdfUuid: HDF, version, polylines: [[0, 0, 0, 1, 1, 1], [2, 2, 2, 3, 3, 3]] });
        const obj = built.object as unknown as { LinePatch: Obj[] };
        obj.LinePatch[0].NodeCountPerPolyline = { $type: "resqml20.IntegerConstantArray", Value: 2, Count: 2 };
        const exp = arrayExpectations(obj as unknown as Obj);
        expect(exp).toHaveLength(1);
        expect(exp[0]).toMatchObject({ dims: [4, 3] });
    });

    it("WellboreFrame promises [NodeCount] for NodeMd", () => {
        const built = buildWellboreFrame({ title: "fr", trajectoryUuid: CRS, hdfUuid: HDF, version, nodeMd: [100, 200, 300] });
        const exp = arrayExpectations(built.object as unknown as Obj);
        expect(exp).toHaveLength(1);
        expect(exp[0]).toMatchObject({ member: "NodeMd", dims: [3], kind: "floating" });
    });

    it("Trajectory promises [KnotCount] parameters and [KnotCount, 3] control points", () => {
        const built = buildWellboreTrajectory({
            title: "t", crsUuid: CRS, hdfUuid: HDF, version,
            interpretationUuid: CRS, mdDatumUuid: version === "2.0.1" ? CRS : undefined,
            stations: [{ md: 0, incl: 0, azi: 0 }, { md: 100, incl: 5, azi: 10 }, { md: 200, incl: 10, azi: 10 }]
        } as never);
        const exp = arrayExpectations(built.object as unknown as Obj);
        const params = exp.find(e => e.member === "Geometry.ControlPointParameters");
        const points = exp.find(e => e.member === "Geometry.ControlPoints");
        expect(params).toMatchObject({ dims: [3], kind: "floating" });
        expect(points).toMatchObject({ dims: [3, 3], kind: "floating" });
    });
});

describe("arrayExpectations edge cases", () => {
    it("objects without a contract produce nothing", () => {
        expect(arrayExpectations({ $type: "resqml20.obj_HorizonInterpretation", Uuid: "x" })).toEqual([]);
    });

    it("missing counts leave dims undefined but keep the array", () => {
        const exp = arrayExpectations({
            $type: "resqml20.obj_WellboreFrameRepresentation",
            NodeMd: { $type: "resqml20.DoubleHdf5Array", Values: { $type: "eml20.Hdf5Dataset", PathInHdfFile: "/x", HdfProxy: { UUID: HDF } } }
        });
        expect(exp).toEqual([{ member: "NodeMd", path: "/x", containerUuid: HDF, dims: undefined, kind: "floating" }]);
    });

    it("multi-part EML 2.3 arrays are not pinned per part", () => {
        const part = (p: string) => ({ $type: "eml23.ExternalDataArrayPart", PathInExternalFile: p, URI: `eml:///eml23.EpcExternalPartReference(${HDF})` });
        const exp = arrayExpectations({
            $type: "resqml22.WellboreFrameRepresentation",
            NodeCount: 10,
            NodeMd: { $type: "eml23.FloatingPointExternalArray", Values: { $type: "eml23.ExternalDataArray", ExternalDataArrayPart: [part("/a"), part("/b")] } }
        });
        expect(exp.map(e => e.path)).toEqual(["/a", "/b"]);
        expect(exp.every(e => e.dims === undefined)).toBe(true);
    });

    it("every contract entry names real RESQML representation types", () => {
        for (const type of Object.keys(ARRAY_CONTRACTS)) expect(type).toMatch(/Representation$/);
    });
});

describe("checkArrayContract", () => {
    const expectation = { member: "NodeMd", path: "/x", containerUuid: HDF, dims: [3], kind: "floating" as const };

    it("missing array is a warning that says how to fix it", () => {
        const e = checkArrayContract(expectation, null, "u", "WellboreFrameRepresentation");
        expect(e).toMatchObject({ severity: Severity.WARNING, category: ValidationCategory.ARRAY_CONTRACT, object_uuid: "u", xpath: "NodeMd" });
        expect(e?.message).toContain("PUT /resources/arrays");
        expect(e?.message).toContain("[3]");
    });

    it("matching array passes", () => {
        expect(checkArrayContract(expectation, { dimensions: [3], logicalType: "arrayOfDouble64LE" })).toBeUndefined();
    });

    it("value-count mismatch is an error", () => {
        const e = checkArrayContract(expectation, { dimensions: [4] });
        expect(e?.severity).toBe(Severity.ERROR);
        expect(e?.message).toMatch(/promises \[3\].*stored array has \[4\]/);
    });

    it("same count, different shape is a warning", () => {
        const e = checkArrayContract({ ...expectation, dims: [2, 3] }, { dimensions: [6] });
        expect(e?.severity).toBe(Severity.WARNING);
    });

    it("number-family mismatch is an error, boolean satisfies integer", () => {
        expect(checkArrayContract({ ...expectation, kind: "integer" }, { dimensions: [3], logicalType: "arrayOfDouble64LE" })?.severity).toBe(Severity.ERROR);
        expect(checkArrayContract({ ...expectation, kind: "integer" }, { dimensions: [3], logicalType: "arrayOfBoolean" })).toBeUndefined();
        expect(checkArrayContract(expectation, { dimensions: [3], logicalType: "arrayOfInt32LE" })?.severity).toBe(Severity.ERROR);
    });

    it("unpinned dims only check existence and family", () => {
        expect(checkArrayContract({ ...expectation, dims: undefined }, { dimensions: [99, 7], logicalType: "arrayOfFloat32LE" })).toBeUndefined();
    });
});
