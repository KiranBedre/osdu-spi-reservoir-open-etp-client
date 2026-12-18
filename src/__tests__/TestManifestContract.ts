// Copyright (c) Microsoft Corporation.

/**
 * Contract of the manifest a downstream orchestrator consumes (e.g. the
 * enyparser `Enyparser_Pipeline` route B, which calls `POST /manifests/build`
 * on the URIs it just pushed and feeds the answer to `Osdu_ingest_by_reference`):
 *
 *  - the body is one `osdu:wks:Manifest:1.0.0` object;
 *  - no record carries a Storage-owned system field (`version`, `createTime`,
 *    `createUser`, `modifyTime`, `modifyUser`, `legal.status`), including a
 *    record that was reconciled with (read back from) Storage;
 *  - every record id ends with the source object's uuid, which is the join
 *    callers use to measure coverage.
 */

import "jest";

import {
  Energistics,
  EtpUri,
  IResqmlDataObject,
  ResqmlClient
} from "../lib/client/ResqmlClient";
import {
  createManifest,
  STORAGE_LEGAL_SYSTEM_FIELDS,
  STORAGE_SYSTEM_FIELDS,
  stripStorageSystemFields
} from "../lib/jsonTypes/Manifest";
import { OSDUContext, OSDUResourceType } from "../lib/jsonTypes/OsduContext";
import ResqmlOSDU from "../lib/jsonTypes/ResqmlOsdu";
import {
  computeManifestCoverage,
  manifestRecordIds
} from "../lib/restApi/write-etp.module/catalogIngestion";

jest.mock("../lib/common/Logging", () => ({
  __esModule: true,
  ...jest.requireActual("../lib/common/Logging"),
  default: {
    getLogger: jest.fn().mockReturnValue({
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      warning: jest.fn(),
      error: jest.fn()
    })
  }
}));

const UUID = "1580ddfe-d740-4f5b-bf9c-7fbb9d191daa";

/** Every record of a manifest, whatever the section. */
const allRecords = (manifest: unknown): Record<string, unknown>[] => {
  const m = manifest as {
    Data?: { Datasets?: unknown[]; WorkProductComponents?: unknown[]; WorkProduct?: unknown };
    MasterData?: unknown[];
    ReferenceData?: unknown[];
  };
  return [
    ...(m.Data?.Datasets ?? []),
    ...(m.Data?.WorkProductComponents ?? []),
    ...(m.Data?.WorkProduct ? [m.Data.WorkProduct] : []),
    ...(m.MasterData ?? []),
    ...(m.ReferenceData ?? [])
  ] as Record<string, unknown>[];
};

const expectIngestClean = (record: Record<string, unknown>): void => {
  for (const f of STORAGE_SYSTEM_FIELDS) {
    expect(record).not.toHaveProperty(f);
  }
  const legal = record.legal as Record<string, unknown> | undefined;
  if (legal) {
    for (const f of STORAGE_LEGAL_SYSTEM_FIELDS) {
      expect(legal).not.toHaveProperty(f);
    }
  }
};

describe("Manifest contract for downstream ingestion", () => {
  const dataspaceName = "test/contract";
  const dataspaceUri = EtpUri.createDataSpaceUri(dataspaceName).uri;
  const objectUri = EtpUri.createObjectUri(
    dataspaceName,
    "resqml",
    "20",
    "obj_ContinuousProperty",
    UUID
  ).uri;
  const object: IResqmlDataObject = {
    $type: "resqml20.obj_ContinuousProperty",
    SchemaVersion: "2.0",
    Uuid: UUID,
    Citation: {
      Title: "Synthetic property",
      Originator: "Unit test",
      Creation: new Date("2026-01-01T00:00:00Z"),
      Format: "Unit test"
    }
  };
  let context: OSDUContext;
  let client: ResqmlClient;

  /** A record shaped like one read back from Storage: system fields and all. */
  const storageShapedRecord = (): OSDUResourceType =>
    ({
      id: `test:work-product-component--GenericProperty:${UUID}`,
      kind: "osdu:wks:work-product-component--GenericProperty:1.0.0",
      version: 1766000000000000,
      createTime: "2026-01-01T00:00:00Z",
      createUser: "someone@example.com",
      modifyTime: "2026-01-02T00:00:00Z",
      modifyUser: "someone@example.com",
      acl: { owners: ["data.default.owners@test"], viewers: ["data.default.viewers@test"] },
      legal: {
        legaltags: ["osdu-demo-legaltag"],
        otherRelevantDataCountries: ["US"],
        status: "compliant"
      },
      data: { Name: "Synthetic property" }
    }) as unknown as OSDUResourceType;

  beforeEach(() => {
    jest.clearAllMocks();
    context = new OSDUContext("test", "test", undefined, false);
    context.generateLineageActivity = false;
    client = new ResqmlClient();
    jest.spyOn(context, "fetchOSDU").mockResolvedValue(undefined);
    jest.spyOn(context, "pushOSDU").mockResolvedValue(undefined);
    jest.spyOn(context, "filterOSDUResources").mockResolvedValue([]);
    jest.spyOn(context, "filterOSDUReferenceData").mockResolvedValue([]);
    jest.spyOn(context, "getVersions").mockResolvedValue(new Map());
    jest.spyOn(context, "getOSDUResourceVersion").mockResolvedValue(undefined);
    const dataspace = new Energistics.Etp.v12.Datatypes.Object.Dataspace();
    dataspace.uri = dataspaceUri;
    dataspace.path = dataspaceName;
    dataspace.storeCreated = BigInt(Date.now()) * BigInt(1000);
    jest.spyOn(client, "getDataspaceInfo").mockResolvedValue([dataspace]);
    jest.spyOn(client, "getDataspaceResources").mockResolvedValue([]);
    jest.spyOn(client, "getResolvedObjects").mockResolvedValue([object]);
    const converter = ResqmlOSDU.get(object.$type ?? "");
    if (converter === undefined) {
      throw new Error("ContinuousProperty converter is not registered");
    }
    jest.spyOn(converter, "convert").mockResolvedValue(storageShapedRecord());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("emits one osdu:wks:Manifest:1.0.0 whose records are ingest-clean", async () => {
    const manifest = await createManifest(client, [objectUri], context, ["*"]);

    expect(manifest.kind).toBe("osdu:wks:Manifest:1.0.0");
    const records = allRecords(manifest);
    expect(records.length).toBeGreaterThan(0);
    // The WorkProduct is built from dataspace timestamps (createTime/version
    // as class state) and the WPC was read back "from Storage": both must be
    // clean on the wire.
    expect(manifest.Data?.WorkProduct).toBeDefined();
    expect(manifest.Data?.WorkProductComponents).toHaveLength(1);
    records.forEach(expectIngestClean);
    // The strip is applied to the object the caller gets, not a copy: a second
    // pass finds nothing left to remove.
    expect(stripStorageSystemFields(manifest)).toBe(0);
    // Governance is the dataspace's (stamped over the converter's) and keeps
    // only the caller-owned keys.
    const wpc = manifest.Data?.WorkProductComponents?.[0] as unknown as Record<string, unknown>;
    expect(Object.keys(wpc.legal as object).sort()).toEqual([
      "legaltags",
      "otherRelevantDataCountries"
    ]);
  });

  it("keys every work-product-component record on the source object uuid", async () => {
    const manifest = await createManifest(client, [objectUri], context, ["*"]);

    const ids = manifestRecordIds(manifest);
    const wpcIds = (manifest.Data?.WorkProductComponents ?? []).map(
      r => (r as { id: string }).id
    );
    expect(wpcIds).toHaveLength(1);
    wpcIds.forEach(id => {
      expect(ids).toContain(id);
      expect(id.endsWith(`:${UUID}`)).toBe(true);
    });

    const coverage = computeManifestCoverage(manifest, [
      { objectType: "resqml20.obj_ContinuousProperty", uuid: UUID },
      { objectType: "resqml20.obj_IjkGridRepresentation", uuid: "00000000-0000-4000-8000-000000000001" }
    ]);
    expect(coverage).toEqual({
      objects: 2,
      covered: 1,
      uncoveredCount: 1,
      uncoveredByType: { "resqml20.obj_IjkGridRepresentation": 1 },
      uncovered: [
        { objectType: "resqml20.obj_IjkGridRepresentation", uuid: "00000000-0000-4000-8000-000000000001" }
      ]
    });
  });

  it("strips system fields from every manifest section", () => {
    const dirty = () => ({
      id: "test:x:1",
      version: 1,
      createTime: "t",
      createUser: "u",
      modifyTime: "t",
      modifyUser: "u",
      legal: { legaltags: ["a"], status: "compliant" }
    });
    const manifest = {
      kind: "osdu:wks:Manifest:1.0.0",
      Data: { Datasets: [dirty()], WorkProductComponents: [dirty()], WorkProduct: dirty() },
      MasterData: [dirty()],
      ReferenceData: [dirty()]
    };

    // 5 records × (5 top-level + 1 legal) fields
    expect(stripStorageSystemFields(manifest as never)).toBe(30);
    allRecords(manifest).forEach(expectIngestClean);
    allRecords(manifest).forEach(r => expect(r.legal).toEqual({ legaltags: ["a"] }));
  });
});
