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

import "jest";

import { buildSeismicHorizon } from "../lib/builders";

const COLUMNS = [
    { name: "x", role: "x", uom: "m" },
    { name: "y", role: "y", uom: "m" },
    { name: "z", role: "z", uom: "ms" },
    { name: "il", role: "inline" },
    { name: "xl", role: "crossline" },
    { name: "amp", role: "attribute:amplitude" }
];
const ROWS = [
    [456000.0, 6780000.0, 1850.5, 1000, 2000, 0.42],
    [456050.0, 6780000.0, 1851.0, 1000, 2001, 0.4],
    [456000.0, 6780050.0, -999.25, 1001, 2000, 0.1],
    [456050.0, 6780050.0, 1849.0, 1001, 2001, 0.38]
];
const BASE = { title: "Top Volantis", crsUuid: "crs-1", domain: "time" as const, undefined: -999.25, columns: COLUMNS, rows: ROWS };

const types = (b: ReturnType<typeof buildSeismicHorizon>) => b.parts.map(p => (p.object as any).$type);

describe("buildSeismicHorizon — picks with a bin grid support", () => {
    const built = buildSeismicHorizon({ ...BASE, binGridUuid: "bg-1", version: "2.0.1" });

    it("emits feature → interpretation → point set → amplitude property", () => {
        expect(types(built)).toEqual([
            "resqml20.obj_GeneticBoundaryFeature",
            "resqml20.obj_HorizonInterpretation",
            "resqml20.obj_PointSetRepresentation",
            "resqml20.obj_ContinuousProperty"
        ]);
        expect(built.nodeCount).toBe(3);
        expect(built.droppedRows).toBe(1);
        expect(built.seismicSupport).toBe(true);
    });

    it("horizon FIRP chain is wired by uuid", () => {
        const [feature, interp, rep] = built.parts.map(p => p.object as any);
        expect(feature.GeneticBoundaryKind).toBe("horizon");
        expect(interp.Domain).toBe("time");
        expect(interp.InterpretedFeature.UUID).toBe(built.featureUuid);
        expect(rep.RepresentedInterpretation.UUID).toBe(built.interpretationUuid);
        expect(rep.RepresentedInterpretation.ContentType).toContain("HorizonInterpretation");
        expect(rep.NodePatch[0].Geometry.LocalCrs.ContentType).toContain("LocalTime3dCrs");
    });

    it("inline/crossline are Seismic3dCoordinates on the geometry, not properties", () => {
        const rep = built.parts[2];
        const sc = (rep.object as any).NodePatch[0].Geometry.SeismicCoordinates;
        expect(sc.$type).toBe("resqml20.Seismic3dCoordinates");
        expect(sc.SeismicSupport.UUID).toBe("bg-1");
        expect(sc.SeismicSupport.ContentType).toContain("Grid2dRepresentation");
        expect(rep.arrays.map(a => a.PathInResource)).toEqual([
            `/RESQML/${built.representationUuid}/points`,
            `/RESQML/${built.representationUuid}/inlineCoordinates`,
            `/RESQML/${built.representationUuid}/crosslineCoordinates`
        ]);
        expect(rep.arrays[0].Data).toEqual([456000, 6780000, 1850.5, 456050, 6780000, 1851, 456050, 6780050, 1849]);
        expect(rep.arrays[1].Data).toEqual([1000, 1000, 1001]);
        expect(Object.keys(built.propertyUuids)).toEqual(["amplitude"]);
    });

    it("attribute column becomes a node ContinuousProperty on the point set", () => {
        const prop = built.parts[3].object as any;
        expect(prop.IndexableElement).toBe("nodes");
        expect(prop.UOM).toBe("Euc");
        expect(prop.SupportingRepresentation.UUID).toBe(built.representationUuid);
        expect(built.parts[3].arrays[0].Data).toEqual([0.42, 0.4, 0.38]);
    });
});

describe("buildSeismicHorizon — contract", () => {
    it("without a bin grid inline/crossline survive as discrete index properties", () => {
        const built = buildSeismicHorizon({ ...BASE, version: "2.0.1" });
        expect(built.seismicSupport).toBe(false);
        expect((built.parts[2].object as any).NodePatch[0].Geometry.SeismicCoordinates).toBeUndefined();
        expect(Object.keys(built.propertyUuids).sort()).toEqual(["amplitude", "crossline", "inline"]);
        const inline = built.parts.find(p => (p.object as any).Citation.Title === "inline")!;
        expect((inline.object as any).$type).toBe("resqml20.obj_DiscreteProperty");
        expect((inline.object as any).PropertyKind.Kind).toBe("index");
        expect(inline.arrays[0].ArrayType).toBe("Int32Array");
    });

    it("reuses the caller's feature uuid and derives one from an SRN", () => {
        const a = buildSeismicHorizon({ ...BASE, featureUuid: "feat-1" });
        expect(a.featureUuid).toBe("feat-1");
        const b = buildSeismicHorizon({ ...BASE, featureSrn: "osdu:master-data--LocalBoundaryFeature:top:" });
        const c = buildSeismicHorizon({ ...BASE, featureSrn: "osdu:master-data--LocalBoundaryFeature:top:" });
        expect(b.featureUuid).toBe(c.featureUuid);
    });

    it("2.2.0 emits EML 2.3 array shapes", () => {
        const built = buildSeismicHorizon({ ...BASE, binGridUuid: "bg-1", version: "2.2.0" });
        const sc = (built.parts[2].object as any).NodePatch[0].Geometry.SeismicCoordinates;
        expect(sc.$type).toBe("resqml22.Seismic3dCoordinates");
        expect(sc.SeismicSupport.QualifiedType).toContain("Grid2dRepresentation");
        expect(sc.InlineCoordinates.$type).toBe("eml23.FloatingPointExternalArray");
    });

    it.each([
        [{ columns: COLUMNS.filter(c => c.role !== "z") }, /lack coordinate role\(s\): z/],
        [{ columns: [...COLUMNS, { name: "il2", role: "inline" }] }, /declared twice: inline/],
        [{ columns: [...COLUMNS.slice(0, 3), { name: "foo", role: "bar" }] }, /unknown role "bar"/],
        [{ rows: [[1, 2, 3]] }, /row 0 has 3 values, expected 6/],
        [{ rows: [[1, 2, -999.25, 0, 0, 0]] }, /no row has a defined x, y and z/]
    ])("rejects %j", (patch, message) => {
        expect(() => buildSeismicHorizon({ ...BASE, ...patch } as any)).toThrow(message);
    });
});
