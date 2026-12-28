/**
 * Bound CRS in OSDU manifest generation: a RESQML 2.0.1 local CRS that states
 * its datum transformation (ExtraMetadata) is catalogued as the bound CRS -
 * deterministic id + early-bound persistable reference, no catalog lookup.
 */
import {
    BOUND_CT_METADATA_NAME,
    osduPersistableReference,
    osduProjectedCrsCode,
    parseOsduCrsId,
    parsePersistableReference,
    transformationEpsgFromExtraMetadata
} from "../lib/common/boundCrs";
import { buildLocalCrs, CRS_BOUND_CT_METADATA } from "../lib/builders/crs";
import { ResqmlWorkProductComponent } from "../lib/jsonTypes/WorkProductComponent";

describe("bound CRS (datum transformation) -> OSDU", () => {
    it("reads the transformation the CRS builder writes (one name)", () => {
        expect(CRS_BOUND_CT_METADATA).toBe(BOUND_CT_METADATA_NAME);
        const { object } = buildLocalCrs({ version: "2.0.1", title: "ED50 / UTM 31N", epsgProjected: 23031, boundCtEpsg: 1133 } as any);
        expect(transformationEpsgFromExtraMetadata((object as any).ExtraMetadata)).toBe(1133);
    });

    it("accepts the later attribute name and ignores anything else", () => {
        expect(transformationEpsgFromExtraMetadata([{ Name: "TransformationEpsgCode", Value: "1613" }])).toBe(1613);
        expect(transformationEpsgFromExtraMetadata([{ Name: "osdu:TransformationEpsgCode", Value: { _: "1613" } as any }])).toBe(1613);
        expect(transformationEpsgFromExtraMetadata([{ Name: "other", Value: "1613" }])).toBeUndefined();
        expect(transformationEpsgFromExtraMetadata([{ Name: BOUND_CT_METADATA_NAME, Value: "x" }])).toBeUndefined();
        expect(transformationEpsgFromExtraMetadata(undefined)).toBeUndefined();
    });

    it("builds the deterministic id and reference, and parses them back", () => {
        expect(osduProjectedCrsCode(23031)).toBe("Projected:EPSG::23031");
        expect(osduProjectedCrsCode(23031, 1133)).toBe("BoundProjected:EPSG::23031_EPSG::1133");
        const lbc = JSON.parse(osduPersistableReference(32631));
        expect(lbc).toMatchObject({ type: "LBC", authCode: { auth: "EPSG", code: "32631" } });
        const ebc = JSON.parse(osduPersistableReference(23031, 1133));
        expect(ebc.type).toBe("EBC");
        expect(ebc.lateBoundCRS.authCode.code).toBe("23031");
        expect(ebc.singleCT).toMatchObject({ type: "ST", authCode: { auth: "EPSG", code: "1133" } });
        expect(parsePersistableReference(osduPersistableReference(23031, 1133))).toEqual({ epsgProjected: 23031, transformationEpsg: 1133 });
        expect(parsePersistableReference(osduPersistableReference(32631))).toEqual({ epsgProjected: 32631 });
        expect(parseOsduCrsId("osdu:reference-data--CoordinateReferenceSystem:BoundProjected:EPSG::23031_EPSG::1133:")).toEqual({ epsgProjected: 23031, transformationEpsg: 1133 });
        expect(parseOsduCrsId("Projected:EPSG::32631")).toEqual({ epsgProjected: 32631 });
    });

    it("falls back to the offline reference only when the catalog has no record", () => {
        const record = { id: "osdu:reference-data--CoordinateReferenceSystem:X", data: { PersistableReference: "from-catalog" } } as any;
        expect(ResqmlWorkProductComponent.persistableReferenceSystem(record, 23031, 1133)).toBe("from-catalog");
        expect(JSON.parse(ResqmlWorkProductComponent.persistableReferenceSystem(undefined, 23031, 1133)!).type).toBe("EBC");
        expect(JSON.parse(ResqmlWorkProductComponent.persistableReferenceSystem(undefined, 32631)!).type).toBe("LBC");
    });
});
