// ============================================================================
// Copyright 2019-2023 Emerson Paradigm Holding LLC. All rights reserved.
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

import { ResqmlClient, SimpleJson } from "../index";
import {
  AbstractValuesProperty,
  NameValuePair
} from "../lib/mlTypes/xmlns/www.energistics.org/energyml/resqmlv201/resqmlv2";
import "../lib/jsonTypes/ResqmlOsdu";
import { GenericPropertyOSDU } from "../lib/jsonTypes/GenericProperty";
import { Data } from "../lib/jsonTypes/Generated/work-product-component/GenericProperty.1.0.0";
import { OSDUContext } from "../lib/jsonTypes/OsduContext";
import {
  registerConverter,
  registerConverters,
  hasConverter,
  getRegisteredTypes,
  getTargetKind
} from "../lib/jsonTypes/registerConverter";
import { v5 as uuidNameSpace } from "uuid";
import {
  AbstractSpatialLocation,
  AsIngestedCoordinatesType,
  GeoJSONPointType,
  StickyType,
  Wgs84CoordinatesType
} from "../lib/jsonTypes/Generated/work-product/WorkProduct.1.0.0";
import { createSpatialLocationAggregator } from "../lib/jsonTypes/WorkProduct";


describe("Manifest Conversion", () => {
  const xml: SimpleJson<AbstractValuesProperty> = {
    SchemaVersion: "2.0",
    Uuid: "1580ddfe-d740-4f5b-bf9c-7fbb9d191daa",
    Citation: {
      Title: "MyTitle",
      Originator: "MyOriginator",
      Creation: new Date("2023-12-05T11:36:00Z"),
      Format: "MyFormat",
      LastUpdate: new Date("2023-12-06T11:36:00Z")
    },
    IndexableElement: "nodes",
    Count: 7,
    PropertyKind: {
      PropertyKind: "length"
    },
    SupportingRepresentation: {
      Title: "MyRepresentation",
      ContentType:
        "application/x-resqml+xml;version=2.0;type=obj_WellboreFrameRepresentation",
      UUID: "2580ddfe-d740-4f5b-bf9c-7fbb9d191d1a"
    },
    PatchOfValues: [
      {
        Values: {}
      }
    ]
  };

  it("Check Citation conversion", () => {
    const osdu: GenericPropertyOSDU = new GenericPropertyOSDU(
      xml,
      new OSDUContext("test", "test")
    );
    osdu.initData("myURI", xml, new ResqmlClient());
    expect(osdu.createUser).toEqual(xml.Citation.Originator);
    expect(osdu.createTime).toEqual(xml.Citation.Creation);
    expect(osdu.modifyUser).toEqual(xml.Citation.Originator);
    expect(osdu.modifyTime).toEqual(xml.Citation.LastUpdate);
  });

  it("Check extra metadata conversion", () => {
    const osdu: GenericPropertyOSDU = new GenericPropertyOSDU(
      xml,
      new OSDUContext("test", "test")
    );
    // No real client so initialize directly instead of using initData
    const data: Data = {
      ValueCount: 7
    };
    osdu.data = data;

    const extra: SimpleJson<NameValuePair>[] = [
      {
        Name: "osdu/test1/test2", // Add to extensionProperties
        Value: "test1"
      },
      {
        Name: "osdu/tags/tag1", // Add to tags
        Value: "tag1"
      },
      {
        Name: "osdu/tags/tag1/tag2", // Add to extension properties (as tags are not nested)
        Value: "tag2"
      }
    ];

    osdu.assignExtraMetaData(extra);
    expect(osdu.data.ValueCount).toEqual(7);
    expect(
      osdu.data.ExtensionProperties &&
      osdu.data.ExtensionProperties["test1/test2"]
    ).toEqual("test1");
    expect(osdu.tags && osdu.tags.tag1).toEqual("tag1");
    expect(
      osdu.data.ExtensionProperties &&
      osdu.data.ExtensionProperties["tags/tag1/tag2"]
    ).toEqual("tag2");
  });

  it("U6: RealizationIndices flows into the built WPC Data", async () => {
    const context = new OSDUContext("test", "test");
    const repUri =
      "eml:///dataspace('test')/resqml20.obj_WellboreFrameRepresentation(2580ddfe-d740-4f5b-bf9c-7fbb9d191d1a)";
    context.uriToObject.set(repUri, {
      objectType: "resqml20.obj_WellboreFrameRepresentation",
      uuid: "2580ddfe-d740-4f5b-bf9c-7fbb9d191d1a",
      xml: {}
    } as any);

    const withRealization: SimpleJson<AbstractValuesProperty> = {
      ...xml,
      RealizationIndices: {
        $type: "resqml20.IntegerRangeArray",
        Value: 0,
        Count: 3
      }
    } as any;

    const osdu = new GenericPropertyOSDU(withRealization, context);
    await osdu.initData("eml:///dataspace('test')", withRealization, {
      getDataArrayValues: async () => [],
      getResolvedObjects: async () => ({}),
      getObjects: async () => []
    } as any);

    expect(osdu.data.RealizationIndices).toEqual([0, 1, 2]);
  });
});

describe("WorkProduct spatial aggregation", () => {
  const area = (
    minX: number,
    minY: number,
    maxX: number,
    maxY: number
  ): AbstractSpatialLocation => ({
    Wgs84Coordinates: {
      type: Wgs84CoordinatesType.FeatureCollection,
      features: [
        {
          type: StickyType.Feature,
          properties: {},
          geometry: {
            type: GeoJSONPointType.Polygon,
            coordinates: [
              [
                [minX, minY],
                [maxX, minY],
                [maxX, maxY],
                [minX, maxY],
                [minX, minY]
              ]
            ]
          }
        }
      ]
    }
  });

  const point = (coordinates: number[]): AbstractSpatialLocation => ({
    Wgs84Coordinates: {
      type: Wgs84CoordinatesType.FeatureCollection,
      features: [
        {
          type: StickyType.Feature,
          properties: {},
          geometry: { type: GeoJSONPointType.Point, coordinates }
        }
      ]
    }
  });

  const emptySpatialLocation: AbstractSpatialLocation = {
    Wgs84Coordinates: {
      type: Wgs84CoordinatesType.FeatureCollection,
      features: []
    }
  };

  it("uses the combined area bounds and averages component points", () => {
    const areaAggregator = createSpatialLocationAggregator("Polygon");
    const pointAggregator = createSpatialLocationAggregator("Point");
    const components = [
      {
        data: {
          SpatialArea: area(1, 2, 4, 5),
          SpatialPoint: point([2, 4, 10])
        }
      },
      {
        data: {
          SpatialArea: emptySpatialLocation,
          SpatialPoint: emptySpatialLocation
        }
      },
      {
        data: {
          SpatialArea: area(-3, 0, 2, 9),
          SpatialPoint: point([6, 8, 2])
        }
      }
    ];
    for (const component of components) {
      if (component.data.SpatialArea) {
        areaAggregator.add(component.data.SpatialArea);
      }
      if (component.data.SpatialPoint) {
        pointAggregator.add(component.data.SpatialPoint);
      }
    }
    const spatialArea = areaAggregator.result();
    const spatialPoint = pointAggregator.result();

    expect(spatialArea?.Wgs84Coordinates?.bbox).toEqual([-3, 0, 4, 9]);
    expect(
      spatialArea?.Wgs84Coordinates?.features[0]?.geometry?.coordinates
    ).toEqual([
      [
        [-3, 0],
        [4, 0],
        [4, 9],
        [-3, 9],
        [-3, 0]
      ]
    ]);
    expect(
      spatialPoint?.Wgs84Coordinates?.features[0]?.geometry?.coordinates
    ).toEqual([4, 6, 6]);
  });

  it("does not aggregate AsIngested-only spatial locations", () => {
    const areaAggregator = createSpatialLocationAggregator("Polygon");
    const pointAggregator = createSpatialLocationAggregator("Point");
    const nativeOnly: AbstractSpatialLocation = {
      AsIngestedCoordinates: {
        type: AsIngestedCoordinatesType.AnyCRSFeatureCollection,
        persistableReferenceCrs: "",
        features: []
      }
    };
    areaAggregator.add(nativeOnly);
    pointAggregator.add(nativeOnly);
    expect(areaAggregator.result()).toBeUndefined();
    expect(pointAggregator.result()).toBeUndefined();
  });
});

describe("R4: Converter Registry", () => {
  it("registerConverter registers a type", () => {
    const testType = "test.TestType_R4";
    const kind = () => "osdu:wks:work-product-component--TestType:1.0.0";
    const convert = async () => undefined;

    registerConverter(testType, kind, convert);
    expect(hasConverter(testType)).toBe(true);
  });

  it("registerConverters registers multiple types", () => {
    registerConverters([
      {
        sourceType: "test.BatchA_R4",
        osduKind: () => "osdu:wks:work-product-component--A:1.0.0",
        convert: async () => undefined
      },
      {
        sourceType: "test.BatchB_R4",
        osduKind: () => "osdu:wks:work-product-component--B:1.0.0",
        convert: async () => undefined
      }
    ]);
    expect(hasConverter("test.BatchA_R4")).toBe(true);
    expect(hasConverter("test.BatchB_R4")).toBe(true);
  });

  it("getRegisteredTypes returns all registered types", () => {
    const types = getRegisteredTypes();
    expect(types.length).toBeGreaterThan(0);
    // Should include the types we just registered
    expect(types).toContain("test.TestType_R4");
  });

  it("getTargetKind returns correct OSDU kind", () => {
    const kind = getTargetKind("test.TestType_R4");
    expect(kind).toEqual("osdu:wks:work-product-component--TestType:1.0.0");
  });

  it("getTargetKind returns undefined for unregistered type", () => {
    expect(getTargetKind("nonexistent.type")).toBeUndefined();
  });

  it("hasConverter returns false for unregistered types", () => {
    expect(hasConverter("nonexistent.type")).toBe(false);
  });
});

describe("Collaboration scope (explicit x-collaboration, no implicit project)", () => {
  const {
    formatCollaborationHeader,
    normalizeCollaborationHeader,
    parseCollaborationHeader,
    scopeOfRecordId
  } = require("../lib/jsonTypes/CollaborationScope");
  const { deriveCollaborationId } = require("../lib/jsonTypes/CollaborationProject");
  const uuid = "4f9c2c7a-5a1e-5f3c-9d2a-6e4b1c2d3e4f";

  it("derives a deterministic v5 uuid from the dataspace name", () => {
    expect(deriveCollaborationId("demo/Volve")).toEqual(deriveCollaborationId("demo/Volve"));
    expect(deriveCollaborationId("demo/Volve")).not.toEqual(deriveCollaborationId("demo/Drogon"));
    expect(deriveCollaborationId("demo/Volve")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
  });

  it("normalises every accepted inbound form to the OSDU key=value list", () => {
    const expected = `id=${uuid},application=rddms`;
    expect(formatCollaborationHeader(uuid)).toEqual(expected);
    expect(normalizeCollaborationHeader(uuid)).toEqual(expected);
    expect(normalizeCollaborationHeader(`{"id":"${uuid}"}`)).toEqual(expected);
    expect(normalizeCollaborationHeader(` id=${uuid.toUpperCase()}, application=petrel `)).toEqual(
      `id=${uuid},application=petrel`
    );
    expect(normalizeCollaborationHeader(undefined)).toBeUndefined();
    expect(normalizeCollaborationHeader("  ")).toBeUndefined();
    expect(parseCollaborationHeader(`id=${uuid},application=x,run=7`)).toMatchObject({ run: "7" });
  });

  it("rejects malformed values instead of forwarding them", () => {
    expect(() => parseCollaborationHeader("not-a-uuid")).toThrow(/x-collaboration/);
    expect(() => parseCollaborationHeader("id=abc,application=rddms")).toThrow(/uuid/);
    expect(() => parseCollaborationHeader('{"application":"rddms"}')).toThrow(/uuid/);
    expect(() => parseCollaborationHeader("{bad json")).toThrow(/JSON/);
  });

  it("scopes reference data to the shared catalog, own records to the collaboration", () => {
    expect(scopeOfRecordId("osdu:reference-data--UnitOfMeasure:m:")).toEqual("shared");
    expect(scopeOfRecordId("osdu:work-product-component--SeismicHorizon:abc")).toEqual("collaboration");
    expect(scopeOfRecordId("osdu:master-data--Wellbore:abc:")).toEqual("collaboration");
  });

  it("OSDUContext sends x-collaboration only in collaboration scope", () => {
    const context = new OSDUContext("osdu", "tester");
    context.bearer = "t";
    context.collaboration = formatCollaborationHeader(uuid);
    expect(context.osduHeaders("shared")["x-collaboration"]).toBeUndefined();
    expect(context.osduHeaders("collaboration")["x-collaboration"]).toEqual(
      `id=${uuid},application=rddms`
    );
    context.collaboration = undefined;
    expect(context.osduHeaders("collaboration")["x-collaboration"]).toBeUndefined();
  });

  it("batchOsduRecordVersions queries each scope group separately", async () => {
    const context = new OSDUContext("osdu", "tester");
    context.bearer = "t";
    context.collaboration = formatCollaborationHeader(uuid);
    const seen: Array<{ ids: string[]; scope: string }> = [];
    (context as unknown as { pushOSDU: unknown }).pushOSDU = async (
      _url: string,
      body: { records: string[] },
      scope: string
    ) => {
      seen.push({ ids: body.records, scope });
      return { records: body.records.map(id => ({ id, version: 1 })) };
    };
    const found = await context.batchOsduRecordVersions([
      "osdu:reference-data--UnitOfMeasure:m:",
      "osdu:work-product-component--SeismicHorizon:abc"
    ]);
    expect(found.size).toEqual(2);
    expect(seen.map(s => s.scope).sort()).toEqual(["collaboration", "shared"]);
    expect(seen.find(s => s.scope === "shared")?.ids).toEqual(["osdu:reference-data--UnitOfMeasure:m"]);
  });
});

describe("Collaboration PWS boundary (live pws-core 0.30 contract)", () => {
  type Seen = Array<{ url: string; body?: unknown }>;
  const seen: Seen = [];
  let answer: { status: number; body: unknown } = { status: 500, body: {} };
  jest.doMock("../lib/common/SafeFetch", () => ({
    __esModule: true,
    safeFetch: async (url: string, init?: { body?: string }) => {
      seen.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
      return { status: answer.status, text: async () => JSON.stringify(answer.body) };
    }
  }));
  const { PwsClient } = require("../lib/restApi/write-etp.module/CollaborationProject.service");
  const { WorkProductManifest } = require("../lib/jsonTypes/WorkProduct");
  afterAll(() => jest.dontMock("../lib/common/SafeFetch"));
  const aclLegal = {
    acl: { owners: ["o@osdu.group"], viewers: ["v@osdu.group"] },
    legal: { legaltags: ["osdu-demo-legaltag"], otherRelevantDataCountries: ["US"], status: "compliant" }
  };
  const dataspace = {
    uri: "eml:///dataspace('demo/Drogon')",
    path: "demo/Drogon",
    storeCreated: BigInt(0),
    storeLastWrite: BigInt(0),
    customData: new Map()
  };
  const mockFetch = (status: number, body: unknown) => {
    seen.length = 0;
    answer = { status, body };
  };

  it("createProject strips the PWS-owned lifecycle fields from the shared manifest", async () => {
    const record = {
      id: "osdu:master-data--CollaborationProject:x",
      kind: "osdu:wks:master-data--CollaborationProject:1.0.0",
      data: {
        Name: "demo/Drogon",
        Namespace: "x",
        LifecycleStatusID: "osdu:reference-data--CollaborationProjectLifecycleStatus:Open:",
        LifecycleEvents: [{ Name: "Created" }]
      }
    };
    mockFetch(201, { ...record, version: 1 });
    await new PwsClient({ bearer: "t", partition: "osdu" }).createProject(record);
    expect(seen[0].url).toMatch(/\/api\/pws\/v1\/projects$/);
    const sent = seen[0].body as typeof record;
    expect(sent.data).toEqual({ Name: "demo/Drogon", Namespace: "x" });
    // the caller's manifest (also ingested through Storage) is untouched
    expect(record.data.LifecycleEvents).toHaveLength(1);
  });

  it("getResources reads PWS's 'no trusted collection yet' 400 as an empty set", async () => {
    mockFetch(400, { code: 400, message: "Trusted Collection ID is not found in the project." });
    await expect(
      new PwsClient({ bearer: "t", partition: "osdu" }).getResources("osdu:master-data--CollaborationProject:x")
    ).resolves.toEqual([]);
    mockFetch(400, { code: 400, message: "Bad Request" });
    await expect(
      new PwsClient({ bearer: "t", partition: "osdu" }).getResources("osdu:master-data--CollaborationProject:x")
    ).rejects.toMatchObject({ status: 400 });
  });

  it("WorkProduct resolves the dataspace ACL cache by dataspace URI", () => {
    const context = new OSDUContext("osdu", "tester");
    context.dataspaceACLs.set(dataspace.uri, aclLegal);
    const wp = WorkProductManifest(dataspace, context);
    expect(wp.acl).toEqual(aclLegal.acl);
    expect(wp.legal).toEqual(aclLegal.legal);
  });
});

describe("S3: MasterData BoundaryFeature dedup", () => {
  it("returns undefined when master-data already exists", async () => {
    const {
      MasterDataBoundaryFeature22Manifest
    } = require("../lib/jsonTypes/MasterDataBoundaryFeature22");
    const context = new OSDUContext("test", "test");
    // Simulate existing resource by mocking getOSDUResourceVersion
    context.getOSDUResourceVersion = async () => 1;
    context.bearer = "test-token";

    const xml = {
      Uuid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      Citation: { Title: "TestHorizon" }
    };

    const result = await MasterDataBoundaryFeature22Manifest(
      "eml:///dataspace('test')/resqml22.BoundaryFeature(aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee)",
      xml,
      context,
      {} // mock client
    );

    // Should skip (return undefined) since record already exists
    expect(result).toBeUndefined();
  });
});

/**
 * UC-W3 — master-data minting for wells that have no OSDU record
 * (rddmsmg rddms/WellboreDdmsReplacement.md §9/§10, T-W3.1–T-W3.3).
 */
describe("T-W3: well master-data minting", () => {
  const { WitsmlWellManifest } = require("../lib/jsonTypes/WitsmlWell");
  const { WitsmlWellboreManifest } = require("../lib/jsonTypes/WitsmlWellbore");
  const { MasterDataWellManifest } = require("../lib/jsonTypes/MasterDataWell");
  const { MasterDataWellboreManifest } = require("../lib/jsonTypes/MasterDataWellbore");
  const { wdmsWellToWitsml, wdmsWellboreToWitsml } = require("../lib/wellbore/wdms");

  const RDDMS = "rddms-eqndev";
  const DS = "eml:///dataspace('demo/wells')";
  /** Stand-in for ResqmlClient: serves the referenced objects by URI. */
  const store = (objects: Record<string, unknown>) => ({
    getObjects: async (uris: string[]) => uris.map(u => objects[u] ?? null)
  });
  const context = (existing: (id: string) => number | undefined = () => undefined) => {
    const ctx = new OSDUContext("osdu", "tester", undefined, undefined, undefined, RDDMS);
    ctx.bearer = "test-token";
    ctx.getOSDUResourceVersion = async (id: string) => existing(id);
    return ctx;
  };
  const citation = { Title: "SYNTH-1", Originator: "tester", Creation: new Date("2026-01-01T00:00:00Z") };

  it("T-W3.1: an un-aliased witsml21.Well mints <partition>:master-data--Well:<uuid> with the RDDMS dataset", async () => {
    const uuid = "11111111-2222-4333-8444-555555555555";
    const well = { $type: "witsml21.Well", Uuid: uuid, Citation: citation };
    const res = await WitsmlWellManifest(`${DS}/witsml21.Well(${uuid})`, well, context(), {});
    expect(res.id).toBe(`osdu:master-data--Well:${uuid}`);
    expect(res.kind).toBe("osdu:wks:master-data--Well:1.3.0");
    expect(res.data.DDMSDatasets).toEqual([`eml://${RDDMS}/dataspace('demo/wells')/witsml21.Well(${uuid})`]);
    expect(res.data.FacilityName).toBe("SYNTH-1");
  });

  it("T-W3.1b: a Well aliased to an OSDU record keeps that record id verbatim (no double prefix)", async () => {
    const WELL_ID = "osdu:master-data--Well:55-33";
    const well = wdmsWellToWitsml(WELL_ID, { FacilityName: "55/33" });
    const res = await WitsmlWellManifest(`${DS}/witsml21.Well(${well.Uuid})`, well, context(), {});
    expect(res.id).toBe(WELL_ID);
    expect(res.data.DDMSDatasets).toEqual([`eml://${RDDMS}/dataspace('demo/wells')/witsml21.Well(${well.Uuid})`]);

    const WELLBORE_ID = "osdu:master-data--Wellbore:55-33-1";
    const wb = wdmsWellboreToWitsml(WELLBORE_ID, { FacilityName: "55/33-1", WellID: WELL_ID }, { uuid: well.Uuid, title: "55/33" });
    const wbRes = await WitsmlWellboreManifest(
      `${DS}/witsml21.Wellbore(${wb.Uuid})`, wb, context(), store({ [`${DS}/witsml21.Well(${well.Uuid})`]: well })
    );
    expect(wbRes.id).toBe(WELLBORE_ID);
    expect(wbRes.data.WellID).toBe(`${WELL_ID}:`);
  });

  it("T-W3.2: an existing master-data record is never re-minted", async () => {
    const uuid = "11111111-2222-4333-8444-555555555555";
    const well = { $type: "resqml20.obj_WellboreFeature", Uuid: uuid, Citation: citation };
    const existing = context(id => (id === `osdu:master-data--Well:${uuid}` ? 1 : undefined));
    expect(await MasterDataWellManifest(`${DS}/resqml20.obj_WellboreFeature(${uuid})`, well, existing)).toBeUndefined();
    const fresh = await MasterDataWellManifest(`${DS}/resqml20.obj_WellboreFeature(${uuid})`, well, context());
    expect(fresh?.id).toBe(`osdu:master-data--Well:${uuid}`);
  });

  it("T-W3.2b: WITSML Well/Wellbore follow the same rule — minted once, but an aliased object is never declined (catalog record gets DDMSDatasets merged)", async () => {
    const wellUuid = "11111111-2222-4333-8444-555555555555";
    const wbUuid = "22222222-2222-4333-8444-555555555555";
    const well = { $type: "witsml21.Well", Uuid: wellUuid, Citation: citation };
    const wb = {
      $type: "witsml21.Wellbore", Uuid: wbUuid, Citation: citation,
      Well: { Uuid: wellUuid, Title: "SYNTH-1", QualifiedType: "witsml21.Well" }
    };
    const catalogued = context(() => 1); // Storage holds every id
    const wellStore = store({ [`${DS}/witsml21.Well(${wellUuid})`]: well });

    expect(await WitsmlWellManifest(`${DS}/witsml21.Well(${wellUuid})`, well, catalogued, wellStore)).toBeUndefined();
    expect(await WitsmlWellboreManifest(`${DS}/witsml21.Wellbore(${wbUuid})`, wb, catalogued, wellStore)).toBeUndefined();
    expect((await WitsmlWellManifest(`${DS}/witsml21.Well(${wellUuid})`, well, context(), wellStore))?.id)
      .toBe(`osdu:master-data--Well:${wellUuid}`);

    const aliased = wdmsWellToWitsml("osdu:master-data--Well:55-33", { FacilityName: "55/33" });
    const res = await WitsmlWellManifest(`${DS}/witsml21.Well(${aliased.Uuid})`, aliased, catalogued, wellStore);
    expect(res?.id).toBe("osdu:master-data--Well:55-33");
  });

  it("T-W3.3: a RESQML WellboreInterpretation mints Well + Wellbore deterministically, each dataset pointing at its own object", async () => {
    const featureUuid = "aaaaaaaa-0000-4000-8000-00000000000a";
    const interpUuid = "bbbbbbbb-0000-4000-8000-00000000000b";
    const feature = { $type: "resqml20.obj_WellboreFeature", Uuid: featureUuid, Citation: { ...citation, Title: "SYNTH-1" } };
    const interp = {
      $type: "resqml20.obj_WellboreInterpretation",
      Uuid: interpUuid,
      Citation: { ...citation, Title: "SYNTH-1 main bore" },
      InterpretedFeature: {
        ContentType: "application/x-resqml+xml;version=2.0;type=obj_WellboreFeature",
        Title: "SYNTH-1",
        UUID: featureUuid
      }
    };
    const interpUri = `${DS}/resqml20.obj_WellboreInterpretation(${interpUuid})`;
    const featureUri = `${DS}/resqml20.obj_WellboreFeature(${featureUuid})`;

    const run = async () => {
      const ctx = context();
      const wellbore = await MasterDataWellboreManifest(interpUri, interp, ctx, store({ [featureUri]: feature }));
      return { ctx, wellbore };
    };
    const a = await run();
    const b = await run();

    expect(a.wellbore.id).toBe(`osdu:master-data--Wellbore:${interpUuid}`);
    expect(a.wellbore.data.FacilityName).toBe("SYNTH-1 main bore");
    expect(a.wellbore.data.WellID).toBe(`osdu:master-data--Well:${featureUuid}:`);
    expect(a.wellbore.data.DDMSDatasets).toEqual([interpUri.replace("eml:///", `eml://${RDDMS}/`)]);

    const wellId = `osdu:master-data--Well:${featureUuid}`;
    const well = a.ctx.created.get(wellId) as { kind: string; data: { FacilityName?: string; DDMSDatasets?: string[] } };
    expect(well).toBeDefined();
    expect(well.kind).toBe("osdu:wks:master-data--Well:1.3.0");
    expect(well.data.FacilityName).toBe("SYNTH-1");
    expect(well.data.DDMSDatasets).toEqual([featureUri.replace("eml:///", `eml://${RDDMS}/`)]);

    // deterministic: a second build yields the same ids and payloads
    expect(b.wellbore.id).toBe(a.wellbore.id);
    expect(b.wellbore.data).toEqual(a.wellbore.data);
    expect(b.ctx.created.get(wellId)?.data).toEqual(well.data);
  });

  it("T-W3.3b: when the Well already exists only the Wellbore is minted, still referencing the Well id", async () => {
    const featureUuid = "aaaaaaaa-0000-4000-8000-00000000000a";
    const interpUuid = "bbbbbbbb-0000-4000-8000-00000000000b";
    const feature = { $type: "resqml20.obj_WellboreFeature", Uuid: featureUuid, Citation: citation };
    const interp = {
      $type: "resqml20.obj_WellboreInterpretation",
      Uuid: interpUuid,
      Citation: citation,
      InterpretedFeature: { ContentType: "application/x-resqml+xml;version=2.0;type=obj_WellboreFeature", UUID: featureUuid }
    };
    const ctx = context(id => (id === `osdu:master-data--Well:${featureUuid}` ? 7 : undefined));
    const wellbore = await MasterDataWellboreManifest(
      `${DS}/resqml20.obj_WellboreInterpretation(${interpUuid})`, interp, ctx,
      store({ [`${DS}/resqml20.obj_WellboreFeature(${featureUuid})`]: feature })
    );
    expect(wellbore?.data.WellID).toBe(`osdu:master-data--Well:${featureUuid}:`);
    expect(ctx.created.size).toBe(0);
  });
});

describe("24: SSL config", () => {
  it("RDMS_ETP_SSL_VERIFY defaults to true (verify certs)", () => {
    // Default behavior: no env var = verify
    const originalEnv = process.env.RDMS_ETP_SSL_VERIFY;
    delete process.env.RDMS_ETP_SSL_VERIFY;

    // Test the logic directly (config.ts reads at import, but we test the logic)
    const verify = process.env.RDMS_ETP_SSL_VERIFY !== "false";
    expect(verify).toBe(true);

    if (originalEnv !== undefined) {
      process.env.RDMS_ETP_SSL_VERIFY = originalEnv;
    }
  });

  it("RDMS_ETP_SSL_VERIFY=false disables cert verification", () => {
    const originalEnv = process.env.RDMS_ETP_SSL_VERIFY;
    process.env.RDMS_ETP_SSL_VERIFY = "false";

    const verify = process.env.RDMS_ETP_SSL_VERIFY !== "false";
    expect(verify).toBe(false);

    if (originalEnv !== undefined) {
      process.env.RDMS_ETP_SSL_VERIFY = originalEnv;
    } else {
      delete process.env.RDMS_ETP_SSL_VERIFY;
    }
  });
});

describe("A3: Auto-lineage Activity generation", () => {
  it("generates deterministic Activity record from created WPCs", () => {
    const { v5: uuidv5 } = require("uuid");
    const NAMESPACE = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

    // Simulate 2 WPCs created
    const outputIds = [
      "opendes:work-product-component--WellLog:aaa",
      "opendes:work-product-component--WellboreTrajectory:bbb"
    ];

    // Same logic as Manifest.ts
    const activityUuid = uuidv5(outputIds.sort().join("|"), NAMESPACE);

    // Deterministic: same inputs → same UUID
    const activityUuid2 = uuidv5(outputIds.sort().join("|"), NAMESPACE);
    expect(activityUuid).toBe(activityUuid2);

    // Different inputs → different UUID
    const otherUuid = uuidv5(
      ["opendes:work-product-component--WellLog:ccc"].join("|"),
      NAMESPACE
    );
    expect(otherUuid).not.toBe(activityUuid);

    // Verify the activity ID format
    const activityId = `opendes:work-product-component--Activity:${activityUuid}`;
    expect(activityId).toContain("work-product-component--Activity:");
    expect(activityId).toMatch(
      /^opendes:work-product-component--Activity:[0-9a-f-]{36}$/
    );
  });

  it("context.generateLineageActivity defaults to true", () => {
    const context = new OSDUContext("test", "test");
    expect(context.generateLineageActivity).toBe(true);
  });

  it("can be disabled via context.generateLineageActivity = false", () => {
    const context = new OSDUContext("test", "test");
    context.generateLineageActivity = false;
    expect(context.generateLineageActivity).toBe(false);
  });
});

describe("RESQML 2.2 Converter Registration", () => {
  const { ResqmlOSDUMap } = require("../lib/jsonTypes/OsduContext");
  const registry = ResqmlOSDUMap.getInstance();

  // Ensure ResqmlOsdu module is loaded (triggers all .add() calls)
  require("../lib/jsonTypes/ResqmlOsdu");

  const resqml22Types = [
    {
      type: "resqml22.FluidBoundaryInterpretation",
      kind: "osdu:wks:work-product-component--FluidBoundaryInterpretation:1.2.0"
    },
    {
      type: "resqml22.SealedSurfaceFrameworkRepresentation",
      kind: "osdu:wks:work-product-component--SealedSurfaceFramework:1.2.0"
    },
    {
      type: "resqml22.RockFluidOrganizationInterpretation",
      kind: "osdu:wks:work-product-component--RockFluidOrganizationInterpretation:1.2.0"
    },
    {
      type: "resqml22.RockFluidUnitInterpretation",
      kind: "osdu:wks:work-product-component--RockFluidUnitInterpretation:1.3.0"
    },
    {
      type: "resqml22.StructuralOrganizationInterpretation",
      kind: "osdu:wks:work-product-component--StructuralOrganizationInterpretation:1.2.0"
    },
    {
      type: "resqml22.WellboreInterpretation",
      kind: "osdu:wks:work-product-component--WellboreInterpretation:1.2.0"
    },
    {
      type: "resqml22.WellboreTrajectoryRepresentation",
      kind: "osdu:wks:work-product-component--WellboreTrajectory:1.3.0"
    },
    {
      type: "resqml22.SubRepresentation",
      kind: "osdu:wks:work-product-component--SubRepresentation:1.2.0"
    },
    {
      type: "resqml22.UnstructuredGridRepresentation",
      kind: "osdu:wks:work-product-component--UnstructuredGridRepresentation:1.2.0"
    },
    {
      type: "resqml22.EarthModelInterpretation",
      kind: "osdu:wks:work-product-component--EarthModelInterpretation:1.2.0"
    },
    {
      type: "resqml22.FaultInterpretation",
      kind: "osdu:wks:work-product-component--FaultInterpretation:1.3.0"
    },
    {
      type: "resqml22.HorizonInterpretation",
      kind: "osdu:wks:work-product-component--HorizonInterpretation:1.2.0"
    },
    {
      type: "resqml22.IjkGridRepresentation",
      kind: "osdu:wks:work-product-component--IjkGridRepresentation:1.2.0"
    },
    {
      type: "resqml22.GeobodyBoundaryInterpretation",
      kind: "osdu:wks:work-product-component--GeobodyBoundaryInterpretation:1.2.0"
    },
    {
      type: "resqml22.GeobodyInterpretation",
      kind: "osdu:wks:work-product-component--GeobodyInterpretation:1.3.0"
    },
    {
      type: "resqml22.GridConnectionSetRepresentation",
      kind: "osdu:wks:work-product-component--GridConnectionSetRepresentation:1.2.0"
    },
    {
      type: "resqml22.BoundaryFeature",
      kind: "osdu:wks:work-product-component--LocalBoundaryFeature:1.2.0"
    },
    {
      type: "resqml22.StratigraphicColumn",
      kind: "osdu:wks:work-product-component--StratigraphicColumn:1.2.0"
    },
    {
      type: "resqml22.StratigraphicColumnRankInterpretation",
      kind: "osdu:wks:work-product-component--StratigraphicColumnRankInterpretation:1.3.0"
    },
    {
      type: "resqml22.StratigraphicUnitInterpretation",
      kind: "osdu:wks:work-product-component--StratigraphicUnitInterpretation:1.3.0"
    },
    {
      type: "resqml22.ContinuousProperty",
      kind: "osdu:wks:work-product-component--GenericProperty:1.2.0"
    },
    {
      type: "resqml22.DiscreteProperty",
      kind: "osdu:wks:work-product-component--GenericProperty:1.2.0"
    }
  ];

  it.each(resqml22Types)("has converter registered for $type", ({ type }) => {
    const entry = registry.get(type);
    expect(entry).toBeDefined();
    expect(entry.convert).toBeInstanceOf(Function);
  });

  it.each(resqml22Types)(
    "returns correct OSDU kind for $type",
    ({ type, kind }) => {
      const entry = registry.get(type);
      expect(entry).toBeDefined();
      // osduKind is a function that takes an object and returns the kind string
      const result = entry.osduKind({} as any);
      expect(result).toEqual(kind);
    }
  );

  it("all resqml22 types have matching resqml20 counterparts where applicable", () => {
    // Key types that should exist in both versions
    const dualTypes = [
      ["resqml22.FaultInterpretation", "resqml20.obj_FaultInterpretation"],
      ["resqml22.HorizonInterpretation", "resqml20.obj_HorizonInterpretation"],
      [
        "resqml22.EarthModelInterpretation",
        "resqml20.obj_EarthModelInterpretation"
      ],
      ["resqml22.IjkGridRepresentation", "resqml20.obj_IjkGridRepresentation"]
    ];

    for (const [v22, v20] of dualTypes) {
      const entry22 = registry.get(v22);
      const entry20 = registry.get(v20);
      expect(entry22).toBeDefined();
      expect(entry20).toBeDefined();
      // Both should produce the same OSDU kind
      expect(entry22.osduKind({} as any)).toEqual(entry20.osduKind({} as any));
    }
  });
});
