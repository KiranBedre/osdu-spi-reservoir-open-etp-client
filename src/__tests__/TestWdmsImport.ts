import "jest";

import { buildChannelSet } from "../lib/builders/channelSet";
import { uuidV5 } from "../lib/builders/core";
import {
    OsduRecord,
    WdmsSplitData,
    WdmsTrajectoryData,
    WdmsWellLogData,
    checkWellboreIdentity,
    indexKind,
    splitDataToColumns,
    unitSymbol,
    wdmsTrajectoryToWitsml,
    wdmsWellLogToChannelSetSpec,
    wdmsWellToWitsml,
    wdmsWellboreToWitsml
} from "../lib/wellbore/wdms";
import { WDMS_COLLECTIONS, WdmsImportCaller, fetchWdms } from "../lib/restApi/wells.module/WdmsImport";
import { OSDUContext } from "../lib/jsonTypes/OsduContext";
import { wdmsPath } from "../lib/common/config";

/**
 * Pure mapping tests for the Wellbore DDMS import
 * (`PUT /dataspaces/{id}/import/logs`). No network: the WDMS record and
 * `orient=split` bulk are fixtures shaped like the real API responses.
 */

const WELLLOG_ID = "osdu:work-product-component--WellLog:drogon-55-33-1-gr";
const WELLBORE_ID = "osdu:master-data--Wellbore:55-33-1";
const WELL_ID = "osdu:master-data--Well:55-33";

const record: OsduRecord<WdmsWellLogData> = {
    id: WELLLOG_ID,
    kind: "osdu:wks:work-product-component--WellLog:1.3.0",
    version: 1700000000001,
    acl: { owners: ["data.default.owners@osdu.example.com"], viewers: ["data.default.viewers@osdu.example.com"] },
    legal: { legaltags: ["osdu-public-usa-dataset"] },
    data: {
        Name: "55/33-1 GR run 1",
        WellboreID: WELLBORE_ID,
        ReferenceCurveID: "MD",
        SamplingDomainTypeID: "osdu:reference-data--WellLogSamplingDomainType:MeasuredDepth:",
        Curves: [
            { CurveID: "MD", Mnemonic: "DEPTH", CurveUnit: "osdu:reference-data--UnitOfMeasure:m:" },
            { CurveID: "GR", Mnemonic: "GR", CurveUnit: "osdu:reference-data--UnitOfMeasure:gAPI:" },
            { CurveID: "RHOB", Mnemonic: "RHOB", CurveUnit: "osdu:reference-data--UnitOfMeasure:g/cm3:" },
            { CurveID: "WF", Mnemonic: "WF", NumberOfColumns: 2 },
            { CurveID: "MISSING", Mnemonic: "MISSING" }
        ]
    }
};

const bulk: WdmsSplitData = {
    columns: ["MD", "GR", "RHOB", "WF[0]", "WF[1]"],
    index: [0, 1, 2],
    data: [
        [1000.0, 45.2, 2.31, 1, 2],
        [1000.5, null, 2.33, 3, 4],
        [1001.0, 50.1, "2.35", 5, 6]
    ]
};

describe("WDMS unit / index kind helpers", () => {
    it("takes the last segment of a UnitOfMeasure reference and defaults to Euc", () => {
        expect(unitSymbol("osdu:reference-data--UnitOfMeasure:gAPI:")).toBe("gAPI");
        expect(unitSymbol("osdu:reference-data--UnitOfMeasure:g/cm3:")).toBe("g/cm3");
        expect(unitSymbol(undefined)).toBe("Euc");
        expect(unitSymbol("")).toBe("Euc");
    });

    it("maps SamplingDomainType to WITSML ChannelIndexType", () => {
        expect(indexKind("osdu:reference-data--WellLogSamplingDomainType:MeasuredDepth:", "m")).toBe("measured depth");
        expect(indexKind("osdu:reference-data--WellLogSamplingDomainType:TrueVerticalDepth:", "m")).toBe("vertical depth");
        expect(indexKind("osdu:reference-data--WellLogSamplingDomainType:DateTime:", "s")).toBe("date time");
        expect(indexKind("osdu:reference-data--WellLogSamplingDomainType:ElapsedTime:", "s")).toBe("elapsed time");
        expect(indexKind(undefined, "s")).toBe("date time");
        expect(indexKind(undefined, "ft")).toBe("measured depth");
    });
});

describe("splitDataToColumns", () => {
    it("flattens single and multi-column curves row-major with null/strings normalised", () => {
        const cols = splitDataToColumns(bulk);
        expect([...cols.keys()]).toEqual(["MD", "GR", "RHOB", "WF"]);
        expect(cols.get("MD")).toEqual({ values: [1000.0, 1000.5, 1001.0], dimensions: [3] });
        const gr = cols.get("GR")!;
        expect(gr.dimensions).toEqual([3]);
        expect(gr.values[0]).toBe(45.2);
        expect(Number.isNaN(gr.values[1])).toBe(true);
        expect(cols.get("RHOB")!.values[2]).toBe(2.35);
        expect(cols.get("WF")).toEqual({ values: [1, 2, 3, 4, 5, 6], dimensions: [3, 2] });
    });
});

describe("wdmsWellLogToChannelSetSpec", () => {
    const spec = wdmsWellLogToChannelSetSpec(record, bulk, {
        originator: "tester",
        wellbore: { uuid: "f8158c5d-1265-429b-89ce-ea60bee1274c", title: "55/33-1" }
    });

    it("derives a deterministic uuid, title and osdu alias from the record", () => {
        expect(spec.uuid).toBe(uuidV5(WELLLOG_ID));
        expect(spec.title).toBe("55/33-1 GR run 1");
        expect(spec.aliases).toEqual([{ authority: "osdu", identifier: WELLLOG_ID }]);
        expect(spec.wellbore).toEqual({ uuid: "f8158c5d-1265-429b-89ce-ea60bee1274c", title: "55/33-1" });
    });

    it("uses the reference curve as Index and as first Channel; skips curves absent from the bulk", () => {
        expect(spec.index).toEqual({ mnemonic: "DEPTH", uom: "m", kind: "measured depth", direction: "increasing" });
        expect(spec.channels.map(c => c.mnemonic)).toEqual(["DEPTH", "GR", "RHOB", "WF"]);
        expect(spec.channels.map(c => c.uom)).toEqual(["m", "gAPI", "g/cm3", "Euc"]);
        expect(spec.channels[3].dimensions).toEqual([3, 2]);
    });

    it("carries source provenance as ExtraMetadata", () => {
        expect(spec.extraMetadata).toEqual({
            "osdu:sourceId": WELLLOG_ID,
            "osdu:sourceVersion": 1700000000001,
            "osdu:sourceKind": "osdu:wks:work-product-component--WellLog:1.3.0",
            "osdu:legalTags": "osdu-public-usa-dataset",
            "osdu:aclOwners": "data.default.owners@osdu.example.com",
            "osdu:aclViewers": "data.default.viewers@osdu.example.com",
            "osdu:wellboreId": WELLBORE_ID
        });
    });

    it("detects a decreasing index", () => {
        const dec = wdmsWellLogToChannelSetSpec(record, {
            columns: ["MD", "GR"],
            data: [[1001, 1], [1000, 2]]
        });
        expect(dec.index.direction).toBe("decreasing");
    });

    it("rejects records without curves or bulk", () => {
        expect(() => wdmsWellLogToChannelSetSpec({ id: "x", data: {} }, bulk)).toThrow(/no Curves/);
        expect(() => wdmsWellLogToChannelSetSpec(record, { columns: [], data: [] })).toThrow(/no bulk data/);
        expect(() =>
            wdmsWellLogToChannelSetSpec(record, { columns: ["GR"], data: [[1]] })
        ).toThrow(/reference curve MD missing/);
    });
});

describe("buildChannelSet with WDMS spec", () => {
    const spec = wdmsWellLogToChannelSetSpec(record, bulk, {
        wellbore: { uuid: "f8158c5d-1265-429b-89ce-ea60bee1274c", title: "55/33-1" }
    });
    const built = buildChannelSet(spec);

    it("emits the osdu alias before Citation and the Wellbore reference after Index", () => {
        const alias = built.xml.indexOf(`<eml:Aliases authority="osdu">`);
        const citation = built.xml.indexOf("<eml:Citation>");
        const index = built.xml.indexOf("</Index>");
        const wellbore = built.xml.indexOf("<Wellbore>");
        expect(alias).toBeGreaterThan(-1);
        expect(alias).toBeLessThan(citation);
        expect(built.xml).toContain(`<eml:Identifier>${WELLLOG_ID}</eml:Identifier>`);
        expect(wellbore).toBeGreaterThan(index);
        expect(built.xml).toContain("<eml:Uuid>f8158c5d-1265-429b-89ce-ea60bee1274c</eml:Uuid>");
        expect(built.xml).toContain("<eml:QualifiedType>witsml21.Wellbore</eml:QualifiedType>");
        expect(built.xml).toContain(`<eml:Name>osdu:sourceId</eml:Name>`);
        expect(built.xml).toContain(`<eml:Value>${WELLLOG_ID}</eml:Value>`);
    });

    it("produces one external array per channel with the WDMS dimensions", () => {
        expect(built.uuid).toBe(uuidV5(WELLLOG_ID));
        expect(built.arrays.map(a => a.mnemonic)).toEqual(["DEPTH", "GR", "RHOB", "WF"]);
        expect(built.arrays[3].dimensions).toEqual([3, 2]);
        expect(built.arrays[0].data).toEqual([1000.0, 1000.5, 1001.0]);
    });
});

describe("master-data anchors", () => {
    it("builds a witsml21.Well with the osdu alias and a deterministic uuid", () => {
        const well = wdmsWellToWitsml(WELL_ID, { FacilityName: "55/33" }, undefined, { originator: "tester", creation: "2026-01-01T00:00:00Z" });
        expect(well.$type).toBe("witsml21.Well");
        expect(well.Uuid).toBe(uuidV5(WELL_ID));
        expect(well.Aliases).toEqual([{ $type: "eml23.ObjectAlias", Authority: "osdu", Identifier: WELL_ID }]);
        expect(well.Citation).toEqual({
            $type: "eml23.Citation",
            Title: "55/33",
            Originator: "tester",
            Creation: "2026-01-01T00:00:00Z",
            Format: "etpclient"
        });
    });

    it("builds a witsml21.Wellbore referencing its Well", () => {
        const wb = wdmsWellboreToWitsml(WELLBORE_ID, undefined, { uuid: uuidV5(WELL_ID), title: "55/33" });
        expect(wb.$type).toBe("witsml21.Wellbore");
        expect(wb.Uuid).toBe(uuidV5(WELLBORE_ID));
        expect((wb.Citation as { Title: string }).Title).toBe(WELLBORE_ID);
        expect(wb.Well).toEqual({
            $type: "eml23.DataObjectReference",
            Uuid: uuidV5(WELL_ID),
            QualifiedType: "witsml21.Well",
            Title: "55/33"
        });
    });

    it("T-W1.3: anchors carry exactly one osdu alias and the Wellbore points at the Well uuid", () => {
        const well = wdmsWellToWitsml(WELL_ID, { FacilityName: "55/33" });
        const wb = wdmsWellboreToWitsml(WELLBORE_ID, { FacilityName: "55/33-1", WellID: WELL_ID }, { uuid: well.Uuid as string, title: "55/33" });
        const osduAliases = (o: Record<string, unknown>) =>
            (o.Aliases as { Authority: string; Identifier: string }[]).filter(a => a.Authority === "osdu").map(a => a.Identifier);
        expect(osduAliases(well)).toEqual([WELL_ID]);
        expect(osduAliases(wb)).toEqual([WELLBORE_ID]);
        expect((wb.Well as { Uuid: string }).Uuid).toBe(uuidV5(WELL_ID));
        expect((wb.Citation as { Title: string }).Title).toBe("55/33-1");
    });
});

/**
 * Identity rules I1–I3, I6 of the master-data design
 * (rddmsmg rddms/WellboreDdmsReplacement.md §9): OSDU is the authority for
 * the SRN, RDDMS objects mirror it through `Aliases[osdu]` and `uuidV5(SRN)`.
 */
describe("master-data identity rules", () => {
    const TRAJ_ID = "osdu:work-product-component--WellboreTrajectory:drogon-55-33-1-def";
    const unit = (u: string) => `osdu:reference-data--UnitOfMeasure:${u}:`;
    const kind = (k: string) => `osdu:reference-data--TrajectoryStationPropertyType:${k}:`;
    const trajectory: OsduRecord<WdmsTrajectoryData> = {
        id: TRAJ_ID,
        version: 3,
        kind: "osdu:wks:work-product-component--WellboreTrajectory:1.3.0",
        data: {
            Name: "Definitive survey",
            WellboreID: WELLBORE_ID,
            AvailableTrajectoryStationProperties: [
                { TrajectoryStationPropertyTypeID: kind("MD"), StationPropertyUnitID: unit("m"), Name: "MD" },
                { TrajectoryStationPropertyTypeID: kind("Inclination"), StationPropertyUnitID: unit("dega"), Name: "INCL" },
                { TrajectoryStationPropertyTypeID: kind("AzimuthTN"), StationPropertyUnitID: unit("dega"), Name: "AZIM" }
            ]
        }
    };
    const stations = {
        columns: ["MD", "INCL", "AZIM"],
        data: [
            [0, 0, 0],
            [100, 1, 10],
            [200, 2, 20],
            [300, 3, 30],
            [400, 4, 40]
        ]
    };

    it("T-W1.2: trajectory uuid, alias and wellbore follow uuidV5(SRN); stations equal the bulk", () => {
        const traj = wdmsTrajectoryToWitsml(trajectory, stations) as {
            Uuid: string;
            Aliases: { Authority: string; Identifier: string }[];
            Wellbore: { Uuid: string };
            TrajectoryStation: { Md: { MeasuredDepth: { _: number } }; Incl: { _: number }; Azi: { _: number } }[];
            ExtensionNameValue: { Name: string; Value: { _: string | number } }[];
        };
        expect(traj.Uuid).toBe(uuidV5(TRAJ_ID));
        expect(traj.Aliases).toEqual([{ $type: "eml23.ObjectAlias", Authority: "osdu", Identifier: TRAJ_ID }]);
        expect(traj.Wellbore.Uuid).toBe(uuidV5(WELLBORE_ID));
        expect(traj.TrajectoryStation).toHaveLength(5);
        expect(traj.TrajectoryStation.map(s => [s.Md.MeasuredDepth._, s.Incl._, s.Azi._])).toEqual(stations.data);
        const provenance = Object.fromEntries(traj.ExtensionNameValue.map(e => [e.Name, e.Value._]));
        expect(provenance).toEqual({
            "osdu:sourceId": TRAJ_ID,
            "osdu:sourceVersion": 3,
            "osdu:sourceKind": "osdu:wks:work-product-component--WellboreTrajectory:1.3.0",
            "osdu:wellboreId": WELLBORE_ID
        });
    });

    it("T-W2.2: re-mapping a newer record version keeps the uuid and moves only the pinned version", () => {
        const v1 = wdmsWellLogToChannelSetSpec(record, bulk);
        const v2 = wdmsWellLogToChannelSetSpec({ ...record, version: 1700000000002 }, bulk);
        expect(v2.uuid).toBe(v1.uuid);
        expect(v2.aliases).toEqual(v1.aliases);
        expect(v1.extraMetadata!["osdu:sourceVersion"]).toBe(1700000000001);
        expect(v2.extraMetadata!["osdu:sourceVersion"]).toBe(1700000000002);
        const t1 = wdmsTrajectoryToWitsml(trajectory, stations) as { Uuid: string };
        const t2 = wdmsTrajectoryToWitsml({ ...trajectory, version: 4 }, stations) as { Uuid: string };
        expect(t2.Uuid).toBe(t1.Uuid);
    });

    it("T-W5.1: a stored Wellbore aliased to another master-data id is refused, naming both ids", () => {
        const stored = { uuid: "b1b1b1b1-0000-4000-8000-000000000001", osduId: "osdu:master-data--Wellbore:SYNTH-1-B" };
        expect(() => checkWellboreIdentity(stored, "osdu:master-data--Wellbore:OTHER", `WellLog ${WELLLOG_ID}`)).toThrow(
            /WellLog .* belongs to osdu:master-data--Wellbore:OTHER but Wellbore b1b1b1b1-0000-4000-8000-000000000001 is osdu:master-data--Wellbore:SYNTH-1-B/
        );
    });

    it("T-W5.2: a Wellbore without osdu alias, or a record without WellboreID, cannot contradict", () => {
        expect(() => checkWellboreIdentity({ uuid: "x", osduId: undefined }, "osdu:master-data--Wellbore:OTHER", "WellLog")).not.toThrow();
        expect(() => checkWellboreIdentity({ uuid: "x", osduId: WELLBORE_ID }, undefined, "WellLog")).not.toThrow();
        expect(() => checkWellboreIdentity({ uuid: "x", osduId: WELLBORE_ID }, WELLBORE_ID, "WellLog")).not.toThrow();
    });

    it("T-W5.3: a record without WellboreID needs an explicit wellbore", () => {
        const orphan = { ...trajectory, data: { ...trajectory.data, WellboreID: undefined } };
        expect(() => wdmsTrajectoryToWitsml(orphan, stations)).toThrow(/has no WellboreID; pass the wellbore/);
        expect((wdmsTrajectoryToWitsml(orphan, stations, { wellbore: { uuid: "w-1" } }) as { Wellbore: { Uuid: string } }).Wellbore.Uuid).toBe("w-1");
    });

    it("T-W1.2b: station kinds resolve from reference Code or Name, in any spelling (as written by the OSDU bootcamp on a live partition)", () => {
        // Live eqndev record (WellboreTrajectory 1.1.0): codes MeasuredDepth / Inclination / AzimuthTrueNorth / TVD, units m / rad,
        // bulk columns named by the reference Name ("Measured Depth", "Azimuth", ...).
        const bootcamp: OsduRecord<WdmsTrajectoryData> = {
            ...trajectory,
            data: {
                ...trajectory.data,
                AvailableTrajectoryStationProperties: [
                    { TrajectoryStationPropertyTypeID: kind("MeasuredDepth"), StationPropertyUnitID: unit("m"), Name: "Measured Depth" },
                    { TrajectoryStationPropertyTypeID: kind("Inclination"), StationPropertyUnitID: unit("rad"), Name: "Inclination" },
                    { TrajectoryStationPropertyTypeID: kind("AzimuthTrueNorth"), StationPropertyUnitID: unit("rad"), Name: "Azimuth" },
                    { TrajectoryStationPropertyTypeID: kind("TVD"), StationPropertyUnitID: unit("m"), Name: "True Vertical Depth" }
                ]
            }
        };
        const bulk = { columns: ["Azimuth", "Inclination", "Measured Depth", "True Vertical Depth"], data: [[6.2645097, 0, 0, 0], [6.2645097, 0, 30, 29.9999975]] };
        const traj = wdmsTrajectoryToWitsml(bootcamp, bulk) as {
            TrajectoryStation: { Md: { MeasuredDepth: { _: number; uom: string } }; Incl: { _: number; uom: string }; Azi: { _: number; uom: string } }[];
        };
        expect(traj.TrajectoryStation.map(s => [s.Md.MeasuredDepth._, s.Incl._, s.Azi._])).toEqual([[0, 0, 6.2645097], [30, 0, 6.2645097]]);
        expect([traj.TrajectoryStation[0].Md.MeasuredDepth.uom, traj.TrajectoryStation[0].Azi.uom]).toEqual(["m", "rad"]);
        // Standard names alone (no usable code) also resolve; a bare "Azimuth" (which north?) or unknown kinds do not.
        const named = (p: { Name?: string }, name: string) => ({ ...p, TrajectoryStationPropertyTypeID: kind("Unknown"), Name: name });
        const props = bootcamp.data.AvailableTrajectoryStationProperties!;
        const byNameOnly = { ...bootcamp, data: { ...bootcamp.data, AvailableTrajectoryStationProperties: props.map(p => named(p, p.Name === "Azimuth" ? "Azimuth True North" : p.Name!)) } };
        const byNameBulk = { ...bulk, columns: bulk.columns.map(c => (c === "Azimuth" ? "Azimuth True North" : c)) };
        expect((wdmsTrajectoryToWitsml(byNameOnly, byNameBulk) as { TrajectoryStation: unknown[] }).TrajectoryStation).toHaveLength(2);
        expect(() => wdmsTrajectoryToWitsml({ ...bootcamp, data: { ...bootcamp.data, AvailableTrajectoryStationProperties: props.map(p => named(p, p.Name!)) } }, bulk)).toThrow(/no azi column/);
    });

    it("T-W5.4: OSDU reference forms `id:` and `id:<version>` denote the same record id", () => {
        expect(OSDUContext.recordIdOfReference(WELLBORE_ID)).toBe(WELLBORE_ID);
        expect(OSDUContext.recordIdOfReference(`${WELLBORE_ID}:`)).toBe(WELLBORE_ID);
        expect(OSDUContext.recordIdOfReference(`${WELLBORE_ID}:1700000000001`)).toBe(WELLBORE_ID);
        expect(OSDUContext.recordIdOfReference("dev:master-data--Wellbore:1.3.0:3178f0f4-345d-4683-8826-33d949f0587d:")).toBe(
            "dev:master-data--Wellbore:1.3.0:3178f0f4-345d-4683-8826-33d949f0587d"
        );
    });

    it("T-W5.4: identity points are reference-form agnostic (wellbore uuid, conflict check, raw provenance)", () => {
        const anyVersion = wdmsTrajectoryToWitsml({ ...trajectory, data: { ...trajectory.data, WellboreID: `${WELLBORE_ID}:` } }, stations) as {
            Wellbore: { Uuid: string };
            ExtensionNameValue: { Name: string; Value: { _: string | number } }[];
        };
        const pinned = wdmsTrajectoryToWitsml({ ...trajectory, data: { ...trajectory.data, WellboreID: `${WELLBORE_ID}:7` } }, stations) as {
            Wellbore: { Uuid: string };
        };
        expect(anyVersion.Wellbore.Uuid).toBe(uuidV5(WELLBORE_ID));
        expect(pinned.Wellbore.Uuid).toBe(uuidV5(WELLBORE_ID));
        expect(anyVersion.ExtensionNameValue.find(e => e.Name === "osdu:wellboreId")!.Value._).toBe(`${WELLBORE_ID}:`);
        const stored = { uuid: "x", osduId: WELLBORE_ID };
        expect(() => checkWellboreIdentity(stored, `${WELLBORE_ID}:`, "WellLog")).not.toThrow();
        expect(() => checkWellboreIdentity(stored, `${WELLBORE_ID}:7`, "WellLog")).not.toThrow();
        expect(() => checkWellboreIdentity(stored, "osdu:master-data--Wellbore:OTHER:", "WellLog")).toThrow(
            /belongs to osdu:master-data--Wellbore:OTHER but/
        );
    });
});

describe("fetchWdms upstream status mapping", () => {
    it("WDMS collections are spelled as Wellbore DDMS v3 exposes them (openapi 0.29: /ddms/v3/welllogs, /ddms/v3/wellboretrajectories)", () => {
        // Verified live against WDMS 0.29 openapi.json: `/trajectories` does not exist (404 for every record).
        expect(WDMS_COLLECTIONS).toEqual({ WellLog: "welllogs", WellboreTrajectory: "wellboretrajectories" });
    });

    const callerAnswering = (status: number, body?: unknown): WdmsImportCaller =>
        ({
            bearer: "t", partition: "osdu", userInfo: "u", originator: "o",
            osdu: { osduUrl: "http://wdms", fetchOSDUResponse: async () => ({ status, body }) }
        }) as unknown as WdmsImportCaller;
    const statusOf = (p: Promise<unknown>) => p.then(() => undefined, (e: { getStatus(): number }) => e.getStatus());

    it("2xx returns the body, 404 returns undefined", async () => {
        expect(await fetchWdms(callerAnswering(200, { id: "x" }), "/p")).toEqual({ id: "x" });
        expect(await fetchWdms(callerAnswering(404), "/p")).toBeUndefined();
    });

    it("401/403 pass the caller's authorization outcome through", async () => {
        expect(await statusOf(fetchWdms(callerAnswering(401), "/p"))).toBe(401);
        expect(await statusOf(fetchWdms(callerAnswering(403), "/p"))).toBe(403);
    });

    it.each([400, 500, 503, 0])("upstream %s is a 502 naming the upstream", async status => {
        await expect(fetchWdms(callerAnswering(status), "/p")).rejects.toMatchObject({
            status: 502,
            response: { description: status === 0 ? expect.stringContaining("unreachable") : expect.stringContaining(`answered ${status}`) }
        });
    });

    it("names the upstream service by path: WDMS for its base path, OSDU Storage otherwise", async () => {
        await expect(fetchWdms(callerAnswering(500), `${wdmsPath}/welllogs/x`)).rejects.toMatchObject({
            response: { description: expect.stringContaining("Wellbore DDMS answered 500") }
        });
        await expect(fetchWdms(callerAnswering(500), "/api/storage/v2/records/x")).rejects.toMatchObject({
            response: { description: expect.stringContaining("OSDU Storage answered 500") }
        });
    });
});
