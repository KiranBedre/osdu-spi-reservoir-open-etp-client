// ============================================================================
// Copyright 2024-2026 Equinor ASA. All rights reserved.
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
 * Integration tests for the ETP protocols added in M28 against a LIVE store:
 *
 *   - DiscoveryQuery (13)  FindResources deep/scoped queries, P13 == P3 equivalence,
 *                          dataObjectTypes / storeLastWriteFilter / activeStatusFilter, guards
 *                          with their exact ETP codes and reasons
 *   - Discovery (3)        storeLastWriteFilter on the sources/targets of an object URI
 *                          (strictly after, P13 agreement)
 *   - Store (4)            diagnostics of rejected writes: EINVALID_OBJECT (Citation dates,
 *                          namespace, UUID, XML), EINVALID_STATE (dangling references,
 *                          still-referenced deletes, missing array containers), ENOT_FOUND
 *   - GrowingObject (6)    PutParts / GetParts / GetPartsByRange / GetPartsMetadata /
 *                          GetChangeAnnotations / DeleteParts round trips on depth and time indexes
 *   - ChannelSubscribe (21) GetChannelMetadata on a data object (index derived from parts) and on
 *                          a dataspace (Log/Channel/Trajectory listing), error keys
 *   - REST facade          /query/resources/find and /query/growing on the
 *                          in-process NestJS app (JSON serialisation of long/BigInt fields)
 *   - Key types            one seeded object per RESQML key type (IJK grid, strat column chain,
 *                          trajectory, marker frame, deviation survey): exact typed P3
 *                          sources/targets, P13 agreement, P9 array inventory, content probe
 *   - CoreOSDU (2400)      ResumeSession after a WebSocket drop, open write transaction kept
 *   - DataspaceOSDU (2424) PutDataspaceInfo merge / override round trips (ETP and
 *                          PATCH /dataspaces/{id}/info); CopyDataspaceToRemote push, only when
 *                          RDMS_TEST_PUSH_TARGET_URL is set (see that block)
 *
 * The suite is a CI gate (npm run test:integration, never part of `npm test`): it
 * FAILS when no ETP server is reachable or when the connected server does not
 * negotiate a protocol it is required to provide (CORE_PROTOCOLS plus
 * RDMS_ETP_PROTOCOLS in config.default.env, pinned together with RDMS_ETP_IMAGE).
 *
 * Everything else is decided by what the store actually negotiates, probed once
 * before registration by the jest globalSetup (fixtures/EtpCapabilities.ts): for
 * each optional protocol either its full block runs (store negotiates it) or the
 * client's FALLBACK block runs (P3 instead of P13, 501 on growing-object routes)
 * and the other twin is registered with describe.skip / it.skip, so it shows up
 * as SKIPPED in the junit report, never as passed. A silent early-return would
 * turn a regression such as "P13 no longer negotiated" into a green pipeline;
 * here it flips the report from the full block to the fallback block instead.
 *
 * Run: npm run env:set -- jest --testPathPattern TestProtocolsIntegration --forceExit
 */

import "jest";
import "reflect-metadata";
import request from "supertest";

import { Energistics, EtpDataValue, EtpUri, ResqmlClient, XmlUtils } from "../index";
import type { RemoteServer, Resource } from "../index";
import { ErrorCode, EtpError } from "../lib/common/EtpTypes";
import restApp from "../lib/restApi/App";
import { etpRequiredProtocols, etpServerUrl, restApiServerPath } from "../lib/common/config";
import Logging from "../lib/common/Logging";
import { getAtPath, seededDataset } from "./fixtures/SeededDataset";
import { negotiatedProtocolsFromEnv } from "./fixtures/EtpCapabilities";
import type { IDataArray } from "../index";

type ContextScopeKind = Energistics.Etp.v12.Datatypes.Object.ContextScopeKind;
type ContextInfo = Energistics.Etp.v12.Datatypes.Object.ContextInfo;
type ObjectPart = Energistics.Etp.v12.Datatypes.Object.ObjectPart;
type IndexInterval = Energistics.Etp.v12.Datatypes.Object.IndexInterval;

const Protocol = Energistics.Etp.v12.Datatypes.Protocol;
const logger = Logging.getLogger("Jest");
const jwt = XmlUtils.createDefaultJWT();

const partitionId = process.env.RDMS_TEST_DATA_PARTITION_ID || "osdu";
const seededDataspace = seededDataset.dataspace;
const testDataspace = `test/protocols-${Date.now().toString(36)}`;
const maxTime = 600000;

const Scope = Energistics.Etp.v12.Datatypes.Object.ContextScopeKind;
const IndexKind = Energistics.Etp.v12.Datatypes.ChannelData.ChannelIndexKind;
const SCOPES: ContextScopeKind[] = [
  Scope.self,
  Scope.sources,
  Scope.targets,
  Scope.sourcesOrSelf,
  Scope.targetsOrSelf
];

const context = (uri: string, depth = 1, dataObjectTypes: string[] = []): ContextInfo => ({
  uri,
  depth,
  dataObjectTypes,
  includeSecondarySources: false,
  includeSecondaryTargets: false,
  navigableEdges: Energistics.Etp.v12.Datatypes.Object.RelationshipKind.Primary
});

const uris = (r: { uri: string }[]) => r.map(x => x.uri).sort();

const indexValue = (v: number | bigint | null): Energistics.Etp.v12.Datatypes.IndexValue => {
  const iv = new Energistics.Etp.v12.Datatypes.IndexValue();
  if (v === null) {
    iv.item = null as any;
  } else if (typeof v === "bigint") {
    iv.item = { _long: v, __keyName: "_long" };
  } else {
    iv.item = { _double: v, __keyName: "_double" };
  }
  return iv;
};

const interval = (lo: number | bigint | null, hi: number | bigint | null, uom = "m"): IndexInterval => ({
  startIndex: indexValue(lo),
  endIndex: indexValue(hi),
  uom,
  depthDatum: ""
});

const numberOf = (iv: Energistics.Etp.v12.Datatypes.IndexValue): number => {
  const item: any = iv?.item;
  if (!item) {
    return NaN;
  }
  if (item._double !== undefined) {
    return Number(item._double);
  }
  if (item._long !== undefined) {
    return Number(item._long);
  }
  return NaN;
};

const stationPart = (uid: string, md: number): ObjectPart => {
  const xml =
    `<TrajectoryStation xmlns="http://www.energistics.org/energyml/data/witsmlv2" uid="${uid}">` +
    `<Md uom="m">${md}</Md><Incl uom="dega">1.5</Incl><Azi uom="dega">90</Azi></TrajectoryStation>`;
  return { uid, data: Buffer.from(xml) } as unknown as ObjectPart;
};

const timePart = (uid: string, iso: string): ObjectPart => {
  const xml = `<Row uid="${uid}"><DTim>${iso}</DTim><Value>1</Value></Row>`;
  return { uid, data: Buffer.from(xml) } as unknown as ObjectPart;
};

const opaquePart = (uid: string, text: string): ObjectPart =>
  ({ uid, data: Buffer.from(text) }) as unknown as ObjectPart;

const partText = (p: ObjectPart) => Buffer.from(p.data as any).toString("utf-8");

const crsXml = (uuid: string, title: string) => `<?xml version="1.0" encoding="UTF-8"?>
<resqml2:LocalDepth3dCrs xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:resqml2="http://www.energistics.org/energyml/data/resqmlv2" xmlns:eml="http://www.energistics.org/energyml/data/commonv2" schemaVersion="2.0" uuid="${uuid}" xsi:type="resqml2:obj_LocalDepth3dCrs">
  <eml:Citation xsi:type="eml:Citation">
    <eml:Title xsi:type="eml:DescriptionString">${title}</eml:Title>
    <eml:Originator xsi:type="eml:NameString">TestProtocolsIntegration</eml:Originator>
    <eml:Creation xsi:type="xsd:dateTime">2026-01-01T00:00:00Z</eml:Creation>
    <eml:Format xsi:type="eml:DescriptionString">open-etp-client</eml:Format>
  </eml:Citation>
  <resqml2:YOffset xsi:type="xsd:double">0</resqml2:YOffset>
  <resqml2:ZOffset xsi:type="xsd:double">0</resqml2:ZOffset>
  <resqml2:ArealRotation xsi:type="eml:PlaneAngleMeasure" uom="dega">0</resqml2:ArealRotation>
  <resqml2:ProjectedAxisOrder xsi:type="eml:AxisOrder2d">easting northing</resqml2:ProjectedAxisOrder>
  <resqml2:ProjectedUom xsi:type="eml:LengthUom">m</resqml2:ProjectedUom>
  <resqml2:VerticalUom xsi:type="eml:LengthUom">m</resqml2:VerticalUom>
  <resqml2:XOffset xsi:type="xsd:double">0</resqml2:XOffset>
  <resqml2:ZIncreasingDownward xsi:type="xsd:boolean">true</resqml2:ZIncreasingDownward>
  <resqml2:VerticalCrs xsi:type="eml:VerticalUnknownCrs">
    <eml:Unknown xsi:type="eml:DescriptionString">unknown</eml:Unknown>
  </resqml2:VerticalCrs>
  <resqml2:ProjectedCrs xsi:type="eml:ProjectedUnknownCrs">
    <eml:Unknown xsi:type="eml:DescriptionString">WKT</eml:Unknown>
  </resqml2:ProjectedCrs>
</resqml2:LocalDepth3dCrs>
`;

// ---------------------------------------------------------------------------
// Shared live session
// ---------------------------------------------------------------------------

let client: ResqmlClient;

type ProtocolId = Energistics.Etp.v12.Datatypes.Protocol;

/** Every suite needs these; the per-protocol blocks below add their own. */
const CORE_PROTOCOLS: ProtocolId[] = [Protocol.Discovery, Protocol.Store, Protocol.DataArray];

const protocolByName = (name: string): ProtocolId => {
  const id = (Protocol as unknown as Record<string, ProtocolId | string>)[name];
  if (typeof id !== "number") {
    throw new Error(`RDMS_ETP_PROTOCOLS: unknown ETP protocol name '${name}'`);
  }
  return id;
};

/**
 * Protocols the pinned server image MUST negotiate: CORE_PROTOCOLS plus
 * RDMS_ETP_PROTOCOLS (config.default.env, next to RDMS_ETP_IMAGE). Asserted once
 * in beforeAll.
 */
const REQUIRED_PROTOCOLS: ProtocolId[] = [
  ...new Set([...CORE_PROTOCOLS, ...(etpRequiredProtocols ?? []).map(protocolByName)])
];

/**
 * What the live store negotiates, recorded by the globalSetup probe. Without a
 * probe result (store unreachable) assume the required set so the full blocks
 * register and beforeAll reports the connectivity failure.
 */
const NEGOTIATED_PROTOCOLS: ProtocolId[] = negotiatedProtocolsFromEnv() ?? REQUIRED_PROTOCOLS;

const negotiated = (...protocols: ProtocolId[]) => protocols.every(p => NEGOTIATED_PROTOCOLS.includes(p));

/** describe / it for a block that needs the given protocols; .skip (reported) otherwise. */
const describeFor = (...protocols: ProtocolId[]) => (negotiated(...protocols) ? describe : describe.skip);
const itFor = (...protocols: ProtocolId[]) => (negotiated(...protocols) ? it : it.skip);
/** The complement: the client's fallback when the store lacks the protocols. */
const itWithout = (...protocols: ProtocolId[]) => (negotiated(...protocols) ? it.skip : it);

const dsUri = `eml:///dataspace('${testDataspace}')`;
const seededUri = `eml:///dataspace('${seededDataspace}')`;
const crsUuid = "3f0e3a5e-9b8c-4e1f-a4f0-2c1a0f5b7d01";
const crsUri = `${dsUri}/resqml20.obj_LocalDepth3dCrs(${crsUuid})`;
const timeUuid = "3f0e3a5e-9b8c-4e1f-a4f0-2c1a0f5b7d02";
const timeUri = `${dsUri}/resqml20.obj_LocalDepth3dCrs(${timeUuid})`;

beforeAll(async () => {
  jest.setTimeout(maxTime);
  client = new ResqmlClient();
  client.setCallsTraceability(false);
  await client.openSession(etpServerUrl, jwt, partitionId);
  expect(client.isConnected()).toBe(true);
  const missing = REQUIRED_PROTOCOLS.filter(p => !client.isProtocolSupported(p));
  expect(missing.map(p => Protocol[p])).toEqual([]);
  // the blocks registered above were chosen from the probe; the live session must agree
  const live = NEGOTIATED_PROTOCOLS.filter(p => !client.isProtocolSupported(p));
  expect(live.map(p => Protocol[p])).toEqual([]);

  const ds = new Energistics.Etp.v12.Datatypes.Object.Dataspace();
  ds.uri = dsUri;
  ds.path = testDataspace;
  ds.storeCreated = BigInt(0);
  ds.storeLastWrite = BigInt(0);
  ds.customData = new Map();
  expect(await client.createDataspaces([ds])).toBe(true);
}, maxTime);

afterAll(async () => {
  if (client?.isConnected()) {
    try {
      await client.deleteDataspaces([dsUri]);
    } catch (e) {
      logger.warning(`cleanup failed: ${e}`);
    }
    await client.closeSession();
  }
});

// ---------------------------------------------------------------------------
// Key RESQML types of the seeded dataset, data-driven from SeededDataset.keyObjects
// ---------------------------------------------------------------------------

const typeHistogram = (r: Resource[], ignore: string[] = []): Record<string, number> => {
  const h: Record<string, number> = {};
  for (const x of r) {
    const t = new EtpUri(x.uri).dataObjectType as string;
    if (!ignore.includes(t)) {
      h[t] = (h[t] || 0) + 1;
    }
  }
  return h;
};

const activityType = "resqml20.obj_Activity";

describe.each(seededDataset.keyObjects)("Key type $label ($type)", key => {
  const uri = `${seededUri}/${key.type}(${key.uuid})`;

  it(
    "exists with its title and is one of countOfType objects of its type",
    async () => {
      const ofType = await client.getResources(context(seededUri, 1, [key.type]), Scope.self);
      expect(ofType).toHaveLength(key.countOfType);
      const self = ofType.find(r => r.uri === uri);
      expect(self?.name).toBe(key.name);
    },
    maxTime
  );

  it(
    "P3 getTargets has exactly the RESQML references the type must carry",
    async () => {
      const targets = await client.getTargets(uri);
      expect(typeHistogram(targets)).toEqual(key.targetTypes);
    },
    maxTime
  );

  it(
    "P3 getSources has exactly the expected referrers (auto-import Activity aside)",
    async () => {
      const sources = await client.getSources(uri);
      expect(typeHistogram(sources, [activityType])).toEqual(key.sourceTypes);
    },
    maxTime
  );

  it(
    "discovery is symmetric: every target lists the object among its sources and vice versa",
    async () => {
      const targets = await client.getTargets(uri);
      for (const t of targets) {
        expect(uris(await client.getSources(t.uri))).toContain(uri);
      }
      const sources = await client.getSources(uri);
      for (const src of sources) {
        expect(uris(await client.getTargets(src.uri))).toContain(uri);
      }
    },
    maxTime
  );

  itFor(Protocol.DiscoveryQuery)(
    "P13 FindResources agrees with P3 for sources and targets",
    async () => {
      for (const scope of [Scope.sources, Scope.targets]) {
        const p3 = uris(await client.getResources(context(uri), scope));
        const p13 = uris(await client.discoveryQuery.findResources(context(uri), scope));
        expect(p13).toEqual(p3);
      }
    },
    maxTime
  );

  it(
    "content resolves and references arrayCount Hdf5 datasets with readable metadata",
    async () => {
      const [obj] = await client.getObjects([uri]);
      expect(obj).not.toBeNull();
      expect((obj as any).Uuid ?? (obj as any).uuid).toBe(key.uuid);
      if (key.contentProbe) {
        const v = getAtPath(obj, key.contentProbe.path);
        expect(v).toBeDefined();
        if (key.contentProbe.length !== undefined) {
          expect(v).toHaveLength(key.contentProbe.length);
        }
      }
      const arrays = new Map<string, IDataArray>();
      client.findDataArrays(uri, obj as Record<string, any>, arrays);
      expect(arrays.size).toBe(key.arrayCount);
      for (const a of arrays.values()) {
        const meta = await client.getDataArrayMetadata(a.uid.uri, a.uid.pathInResource);
        expect(meta?.dimensions?.length).toBeGreaterThan(0);
      }
    },
    maxTime
  );
});

// ---------------------------------------------------------------------------
// Store round trips (4) used as fixtures by the protocol blocks below
// ---------------------------------------------------------------------------

describe("Store round trip (fixtures)", () => {
  it(
    "put two CRS objects and read them back byte-identical",
    async () => {
      const mk = (uuid: string, title: string) => {
        const o = new Energistics.Etp.v12.Datatypes.Object.DataObject();
        o.data = Buffer.from(crsXml(uuid, title));
        o.format = "xml";
        o.resource = {
          uri: `${dsUri}/resqml20.obj_LocalDepth3dCrs(${uuid})`,
          name: title,
          alternateUris: [],
          sourceCount: null,
          targetCount: null,
          storeCreated: BigInt(0),
          storeLastWrite: BigInt(0),
          activeStatus: Energistics.Etp.v12.Datatypes.Object.ActiveStatusKind.Active,
          lastChanged: BigInt(0),
          customData: new Map()
        } as any;
        return o;
      };
      expect(await client.putDataObjects([mk(crsUuid, "Depth CRS"), mk(timeUuid, "Time CRS")])).toBe(true);
      const back = await client.getDataObjects([crsUri, timeUri]);
      expect(back.length).toBe(2);
      for (const o of back) {
        expect(o).not.toBeNull();
        const xml = Buffer.from(o!.data as any).toString("utf-8");
        expect(xml).toContain("obj_LocalDepth3dCrs");
        expect(xml).toContain(o!.resource.uri.includes(crsUuid) ? "Depth CRS" : "Time CRS");
      }
      const res = await client.getResources(dsUri, Scope.self);
      expect(uris(res)).toEqual([crsUri, timeUri].sort());
    },
    maxTime
  );
});

// ---------------------------------------------------------------------------
// DiscoveryQuery (13)
// ---------------------------------------------------------------------------

describeFor(Protocol.DiscoveryQuery)("DiscoveryQuery (13) FindResources", () => {
  let seeded: Resource[] = [];

  it(
    "dataspace self: P13 == P3 and non empty on the seeded dataspace",
    async () => {
      seeded = await client.getResources(seededUri, Scope.self);
      const p13 = await client.discoveryQuery.findResources(context(seededUri), Scope.self);
      expect(seeded.length).toBeGreaterThan(0);
      expect(uris(p13)).toEqual(uris(seeded));
    },
    maxTime
  );

  it(
    "deep queries: every scope x depth 1..3 on a sample of objects equals GetResources",
    async () => {
      // Deterministic sample: every Nth resource, at least 25, favouring well connected types.
      const step = Math.max(1, Math.floor(seeded.length / 25));
      const sample = seeded.filter((_, i) => i % step === 0);
      let pairs = 0;
      const mismatches: string[] = [];
      for (const r of sample) {
        for (const scope of SCOPES) {
          for (const depth of [1, 2, 3]) {
            const ctx = context(r.uri, depth);
            const a = uris(await client.getResources({ ...ctx }, scope));
            const b = uris(await client.discoveryQuery.findResources({ ...ctx }, scope));
            pairs++;
            if (JSON.stringify(a) !== JSON.stringify(b)) {
              mismatches.push(`${scope} d${depth} ${r.uri}: P3=${a.length} P13=${b.length}`);
            }
          }
        }
      }
      logger.info(`P13 == P3 over ${pairs} pairs, mismatches=${mismatches.length}`);
      expect(mismatches).toEqual([]);
      expect(pairs).toBeGreaterThanOrEqual(25 * SCOPES.length * 3);
    },
    maxTime
  );

  it(
    "dataObjectTypes filter restricts the type set and matches P3",
    async () => {
      const types = new Set(seeded.map(r => new EtpUri(r.uri).dataObjectType).filter(Boolean));
      expect(types.size).toBeGreaterThan(1);
      const [t1, t2] = [...types] as string[];
      const p13 = await client.discoveryQuery.findResources(context(seededUri, 1, [t1, t2]), Scope.self);
      const p3 = await client.getResources(context(seededUri, 1, [t1, t2]), Scope.self);
      expect(p13.length).toBeGreaterThan(0);
      expect(uris(p13)).toEqual(uris(p3));
      for (const r of p13) {
        expect([t1, t2]).toContain(new EtpUri(r.uri).dataObjectType);
      }
    },
    maxTime
  );

  it(
    "storeLastWriteFilter in the future returns nothing, in the past returns everything",
    async () => {
      const future = BigInt(Date.now() + 3600_000) * BigInt(1000);
      const fut = await client.discoveryQuery.findResources(context(seededUri), Scope.self, future);
      expect(fut.length).toBe(0);
      const past = await client.discoveryQuery.findResources(context(seededUri), Scope.self, BigInt(0));
      expect(uris(past)).toEqual(uris(seeded));
    },
    maxTime
  );

  it(
    "activeStatusFilter: the store tracks no active status, so Active selects nothing and Inactive everything (P13 == P3)",
    async () => {
      const Active = Energistics.Etp.v12.Datatypes.Object.ActiveStatusKind.Active;
      const Inactive = Energistics.Etp.v12.Datatypes.Object.ActiveStatusKind.Inactive;
      const all = await client.discoveryQuery.findResources(context(dsUri), Scope.self);
      expect(all.length).toBe(2);
      for (const r of all) expect(r.activeStatus).toBe(Inactive);

      const act = await client.discoveryQuery.findResources(context(dsUri), Scope.self, null, Active);
      const inact = await client.discoveryQuery.findResources(context(dsUri), Scope.self, null, Inactive);
      expect(act.length).toBe(0);
      expect(uris(inact)).toEqual(uris(all));

      // Same answer from Discovery (3) on the same store.
      const p3Act = await client.getResources(context(dsUri), Scope.self, undefined, false, null, Active);
      const p3Inact = await client.getResources(context(dsUri), Scope.self, undefined, false, null, Inactive);
      expect(p3Act.length).toBe(0);
      expect(uris(p3Inact)).toEqual(uris(all));
    },
    maxTime
  );

  it.each([
    ["negative depth", { uri: seededUri, depth: -1 }, ErrorCode.EINVALID_ARGUMENT, /^Invalid depth: -1$/],
    ["type URI", { uri: `${seededUri}/resqml20.obj_WellboreFeature`, depth: 1 }, ErrorCode.ENOTSUPPORTED, /^Invalid URI: Neither Dataspace or Object$/],
    ["missing dataspace", { uri: "eml:///dataspace('no/such-ds')", depth: 1 }, ErrorCode.ENOT_FOUND, /^Space no\/such-ds not found$/]
  ])(
    "guard: %s is rejected with the documented protocol exception",
    async (_label, ctx, code, message) => {
      const err = await client.discoveryQuery.findResources(context(ctx.uri, ctx.depth), Scope.self).catch(e => e);
      expect(err).toBeInstanceOf(EtpError);
      expect(err.code).toBe(code);
      expect(err.message).toMatch(message);
    },
    maxTime
  );

  it(
    "guard: a malformed URI is rejected (EINVALID_URI, or ENOT_FOUND on an empty dataspace name)",
    async () => {
      // open-etp-server main answers ENOT_FOUND "Space  not found" on P13 and
      // EINVALID_URI on P3 for the same input; both are rejections, the code
      // is not pinned so a server-side alignment does not break this gate.
      const err = await client.discoveryQuery.findResources(context("eml:///nonsense(", 1), Scope.self).catch(e => e);
      expect(err).toBeInstanceOf(EtpError);
      expect([ErrorCode.EINVALID_URI, ErrorCode.ENOT_FOUND]).toContain(err.code);
    },
    maxTime
  );
});

// ---------------------------------------------------------------------------
// Discovery (3) storeLastWriteFilter on object scopes (open-etp-server !583 fixed
// the filter being ignored on sources/targets of an object URI; P13 shares the
// implementation, so the two protocols must agree wherever both are negotiated).
// ---------------------------------------------------------------------------

describe("Discovery (3) storeLastWriteFilter on object scopes", () => {
  const key = seededDataset.keyObjects[0];
  const uri = `${seededUri}/${key.type}(${key.uuid})`;
  const future = BigInt(Date.now() + 3600_000) * BigInt(1000);

  it.each([
    ["targets", Scope.targets],
    ["sources", Scope.sources],
    ["targetsOrSelf", Scope.targetsOrSelf]
  ])(
    "%s: filter strictly after storeLastWrite hides a resource, filter before it keeps it",
    async (_label, scope) => {
      const all = await client.getResources(context(uri), scope);
      expect(all.length).toBeGreaterThan(0);
      const writes = all.map(r => BigInt(r.storeLastWrite));
      const min = writes.reduce((a, b) => (a < b ? a : b));
      const max = writes.reduce((a, b) => (a > b ? a : b));

      expect(await client.getResources(context(uri), scope, undefined, false, future)).toEqual([]);
      expect(uris(await client.getResources(context(uri), scope, undefined, false, min - BigInt(1)))).toEqual(uris(all));
      // the filter is "written after", so the newest write itself is excluded
      const after = await client.getResources(context(uri), scope, undefined, false, max);
      expect(after.every(r => BigInt(r.storeLastWrite) > max)).toBe(true);
      expect(after.length).toBeLessThan(all.length);
    },
    maxTime
  );

  itFor(Protocol.DiscoveryQuery)(
    "P13 FindResources applies the same filter as P3 on object scopes",
    async () => {
      for (const scope of [Scope.targets, Scope.sources]) {
        const all = await client.getResources(context(uri), scope);
        const min = all.map(r => BigInt(r.storeLastWrite)).reduce((a, b) => (a < b ? a : b));
        expect(await client.discoveryQuery.findResources(context(uri), scope, future)).toEqual([]);
        const p13 = await client.discoveryQuery.findResources(context(uri), scope, min - BigInt(1));
        expect(uris(p13)).toEqual(uris(all));
      }
    },
    maxTime
  );
});

// ---------------------------------------------------------------------------
// Store (4) diagnostics (open-etp-server !617): rejected writes carry a code and
// a reason the REST layer forwards verbatim, so the exact shape is the contract.
// ---------------------------------------------------------------------------

describe("Store (4) diagnostics on rejected writes", () => {
  const diagUuid = (n: number) => `3f0e3a5e-9b8c-4e1f-a4f0-2c1a0f5b7e${String(n).padStart(2, "0")}`;
  const dataObject = (uri: string, xml: string) => {
    const o = new Energistics.Etp.v12.Datatypes.Object.DataObject();
    o.data = Buffer.from(xml);
    o.format = "xml";
    o.resource = {
      uri,
      name: "diag",
      alternateUris: [],
      sourceCount: null,
      targetCount: null,
      storeCreated: BigInt(0),
      storeLastWrite: BigInt(0),
      activeStatus: Energistics.Etp.v12.Datatypes.Object.ActiveStatusKind.Active,
      lastChanged: BigInt(0),
      customData: new Map()
    } as any;
    return o;
  };
  const crsAt = (uuid: string) => `${dsUri}/resqml20.obj_LocalDepth3dCrs(${uuid})`;
  const rejectedPut = async (uri: string, xml: string): Promise<EtpError> => {
    const err = await client.putDataObjects([dataObject(uri, xml)], { throwOnError: true }).catch(e => e);
    expect(err).toBeInstanceOf(EtpError);
    return err;
  };

  const eml = `xmlns:eml="http://www.energistics.org/energyml/data/commonv2"`;
  const citation = (creation: string) =>
    `<eml:Citation><eml:Title>diag</eml:Title><eml:Originator>TestProtocolsIntegration</eml:Originator>` +
    `<eml:Creation>${creation}</eml:Creation><eml:Format>open-etp-client</eml:Format></eml:Citation>`;

  const proxyUuid = diagUuid(20);
  const proxyUri = `${dsUri}/eml20.obj_EpcExternalPartReference(${proxyUuid})`;
  const proxyXml =
    `<?xml version="1.0" encoding="UTF-8"?><eml:obj_EpcExternalPartReference ${eml} schemaVersion="2.0" uuid="${proxyUuid}">` +
    `${citation("2026-01-01T00:00:00Z")}<eml:MimeType>application/x-hdf5</eml:MimeType></eml:obj_EpcExternalPartReference>`;

  const pointSetUuid = diagUuid(21);
  const pointSetUri = `${dsUri}/resqml20.obj_PointSetRepresentation(${pointSetUuid})`;
  const dor = (type: string, uuid: string) =>
    `<eml:ContentType>application/x-resqml+xml;version=2.0;type=${type}</eml:ContentType><eml:Title>${type}</eml:Title><eml:UUID>${uuid}</eml:UUID>`;
  // Schema-correct RESQML 2.0.1 (PathInHdfFile / HdfProxy live in the common namespace).
  // NOTE: the store's reference scan does not treat the eml:HdfProxy DOR as a
  // reference (neither for missing-reference checks nor for delete protection),
  // so the second dangling reference used below is RepresentedInterpretation.
  const pointSetXml = (crs: string, proxy: string, interpretation?: string) =>
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<resqml2:obj_PointSetRepresentation xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:resqml2="http://www.energistics.org/energyml/data/resqmlv2" ${eml} schemaVersion="2.0" uuid="${pointSetUuid}">` +
    citation("2026-01-01T00:00:00Z") +
    (interpretation ? `<resqml2:RepresentedInterpretation>${dor("obj_HorizonInterpretation", interpretation)}</resqml2:RepresentedInterpretation>` : "") +
    `<resqml2:NodePatch><resqml2:PatchIndex>0</resqml2:PatchIndex><resqml2:Count>1</resqml2:Count>` +
    `<resqml2:Geometry xsi:type="resqml2:PointGeometry"><resqml2:LocalCrs>${dor("obj_LocalDepth3dCrs", crs)}</resqml2:LocalCrs>` +
    `<resqml2:Points xsi:type="resqml2:Point3dHdf5Array"><resqml2:Coordinates><eml:PathInHdfFile>/RESQML/${pointSetUuid}/points</eml:PathInHdfFile><eml:HdfProxy>` +
    `<eml:ContentType>application/x-eml+xml;version=2.0;type=obj_EpcExternalPartReference</eml:ContentType><eml:Title>h5</eml:Title><eml:UUID>${proxy}</eml:UUID></eml:HdfProxy></resqml2:Coordinates></resqml2:Points>` +
    `</resqml2:Geometry></resqml2:NodePatch></resqml2:obj_PointSetRepresentation>`;

  it(
    "EINVALID_OBJECT: a Citation/Creation that is not an ISO 8601 date-time",
    async () => {
      const err = await rejectedPut(crsAt(diagUuid(10)), crsXml(diagUuid(10), "bad creation").replace("2026-01-01T00:00:00Z", "yesterday"));
      expect(err.code).toBe(ErrorCode.EINVALID_OBJECT);
      expect(err.message).toMatch(
        /Invalid Citation\/Creation 'yesterday' \(expected an ISO 8601 date-time such as 2024-01-31T12:00:00Z\)$/
      );
    },
    maxTime
  );

  it(
    "EINVALID_OBJECT: a root element outside the supported Energistics namespaces",
    async () => {
      const xml =
        `<?xml version="1.0" encoding="UTF-8"?><x:Thing xmlns:x="http://example.org/unknown" ${eml} schemaVersion="9.9" uuid="${diagUuid(11)}">` +
        `${citation("2026-01-01T00:00:00Z")}</x:Thing>`;
      const err = await rejectedPut(crsAt(diagUuid(11)), xml);
      expect(err.code).toBe(ErrorCode.EINVALID_OBJECT);
      expect(err.message).toMatch(
        /Unsupported data object type: namespace 'http:\/\/example\.org\/unknown' schemaVersion '9\.9' type 'Thing' \(supported: eml20, eml23, resqml20, resqml22, witsml21, prodml22, prodml23\)$/
      );
    },
    maxTime
  );

  it(
    "EINVALID_OBJECT: a UUID that is not a UUID, and a body that is not XML",
    async () => {
      const badUuid = await rejectedPut(crsAt(diagUuid(12)), crsXml("not-a-uuid", "bad uuid"));
      expect(badUuid.code).toBe(ErrorCode.EINVALID_OBJECT);
      expect(badUuid.message).toMatch(/Invalid UUID 'not-a-uuid' on root element <resqml2:LocalDepth3dCrs>$/);

      const notXml = await rejectedPut(crsAt(diagUuid(13)), "<nope");
      expect(notXml.code).toBe(ErrorCode.EINVALID_OBJECT);
      expect(notXml.message).toMatch(/Cannot parse XML: .+ at line 1 \(offset \d+\)/);
    },
    maxTime
  );

  it(
    "EINVALID_STATE: an auto-commit put with dangling references lists every missing target with its path",
    async () => {
      const missingCrs = diagUuid(30);
      const missingInterpretation = diagUuid(31);
      const err = await rejectedPut(pointSetUri, pointSetXml(missingCrs, proxyUuid, missingInterpretation));
      expect(err.code).toBe(ErrorCode.EINVALID_STATE);
      expect(err.message).toContain(`2 Missing reference(s) in space ${testDataspace}: `);
      expect(err.message).toContain(
        `from obj_PointSetRepresentation(${pointSetUuid}) to obj_HorizonInterpretation(${missingInterpretation}) using rsq:RepresentedInterpretation`
      );
      expect(err.message).toContain(
        `from obj_PointSetRepresentation(${pointSetUuid}) to obj_LocalDepth3dCrs(${missingCrs}) using rsq:NodePatch/rsq:Geometry/rsq:LocalCrs`
      );
      // nothing of the batch was kept
      expect(uris(await client.getResources(dsUri, Scope.self))).not.toContain(pointSetUri);
    },
    maxTime
  );

  it(
    "EINVALID_STATE: deleting an object that is still referenced names the referrer and keeps the object",
    async () => {
      expect(await client.putDataObjects([dataObject(proxyUri, proxyXml)], { throwOnError: true })).toBe(true);
      expect(await client.putDataObjects([dataObject(pointSetUri, pointSetXml(crsUuid, proxyUuid))], { throwOnError: true })).toBe(true);

      const err = await client.deleteObjects([crsUri]).catch(e => e);
      expect(err).toBeInstanceOf(EtpError);
      expect(err.code).toBe(ErrorCode.EINVALID_STATE);
      expect(err.message).toBe(
        `Cannot delete, still referenced in space ${testDataspace}: ` +
          `${crsUri} is referenced by resqml20.obj_PointSetRepresentation(${pointSetUuid}) ` +
          "(delete or update the referencing object(s) first, or do both in one transaction)"
      );
      // everything is still there (the store also keeps its auto-import Activity records)
      const kept = (await client.getResources(dsUri, Scope.self)).filter(r => !/obj_Activity(Template)?\(/.test(r.uri));
      expect(uris(kept)).toEqual(uris([{ uri: crsUri }, { uri: timeUri }, { uri: proxyUri }, { uri: pointSetUri }]));
    },
    maxTime
  );

  it(
    "EINVALID_STATE: an array whose container does not exist is refused naming the container URI",
    async () => {
      const missing = `${dsUri}/eml20.obj_EpcExternalPartReference(${diagUuid(32)})`;
      const path = `/RESQML/${pointSetUuid}/points`;
      const err = await client.putDataArray({ uri: missing, pathInResource: path }, [1, 3], new Float64Array([1, 2, 3])).catch(e => e);
      expect(err).toBeInstanceOf(EtpError);
      expect(err.code).toBe(ErrorCode.EINVALID_STATE);
      expect(err.message).toBe(
        `Missing array container(s): ${missing} ` +
          "(the owner object or EpcExternalPartReference of a data array must already exist in the dataspace, " +
          "or be written in the same transaction as the array)"
      );
      // the same array on the existing proxy is accepted
      expect(await client.putDataArray({ uri: proxyUri, pathInResource: path }, [1, 3], new Float64Array([1, 2, 3]))).toBe(true);
    },
    maxTime
  );

  it(
    "ENOT_FOUND: deleting the referrer first, then its targets, succeeds; deleting again reports Object not Found per URI",
    async () => {
      expect(await client.deleteObjects([pointSetUri])).toEqual([{ code: ErrorCode.IS_OK, message: "" }]);
      expect(await client.deleteObjects([proxyUri])).toEqual([{ code: ErrorCode.IS_OK, message: "" }]);
      const again = await client.deleteObjects([pointSetUri, proxyUri]);
      expect(again).toEqual([
        { code: ErrorCode.ENOT_FOUND, message: "Object not Found" },
        { code: ErrorCode.ENOT_FOUND, message: "Object not Found" }
      ]);
    },
    maxTime
  );
});

// ---------------------------------------------------------------------------
// GrowingObject (6)
// ---------------------------------------------------------------------------

describeFor(Protocol.GrowingObject)("GrowingObject (6) parts round trip", () => {
  const mds = [100, 200, 300, 400];
  const uid = (md: number) => `st-${md}`;

  it(
    "PutParts then GetParts by uid returns the same XML",
    async () => {
      const parts = new Map<string, ObjectPart>();
      for (const md of mds) {
        parts.set(uid(md), stationPart(uid(md), md));
      }
      expect(await client.growingObject.putParts(crsUri, parts)).toBe(true);

      const want = new Map<string, string>([["0", uid(100)], ["1", uid(300)]]);
      const got = await client.growingObject.getParts(crsUri, want);
      expect(got.map(p => p.uid).sort()).toEqual([uid(100), uid(300)]);
      for (const p of got) {
        expect(partText(p)).toBe(partText(stationPart(p.uid, Number(p.uid.slice(3)))));
      }
    },
    maxTime
  );

  it(
    "GetPartsByRange honours closed, half open and unbounded depth intervals",
    async () => {
      const range = async (lo: number | null, hi: number | null) =>
        (await client.growingObject.getPartsByRange(crsUri, interval(lo, hi))).map(p => p.uid);
      expect(await range(null, null)).toEqual(mds.map(uid));
      expect(await range(150, 350)).toEqual([uid(200), uid(300)]);
      expect(await range(200, 300)).toEqual([uid(200), uid(300)]);
      expect(await range(300, null)).toEqual([uid(300), uid(400)]);
      expect(await range(null, 100)).toEqual([uid(100)]);
      expect(await range(401, null)).toEqual([]);
    },
    maxTime
  );

  it(
    "GetPartsMetadata reports the measured depth index interval covering all parts",
    async () => {
      const meta = await client.growingObject.getPartsMetadata(crsUri);
      expect(meta.length).toBe(1);
      expect(meta[0].uri).toBe(crsUri);
      expect(meta[0].index.indexKind).toBe(IndexKind.MeasuredDepth);
      expect(numberOf(meta[0].index.interval.startIndex)).toBe(100);
      expect(numberOf(meta[0].index.interval.endIndex)).toBe(400);
    },
    maxTime
  );

  it(
    "PutParts upserts: same uid, new depth moves the part in the index",
    async () => {
      const moved = new Map<string, ObjectPart>([[uid(400), stationPart(uid(400), 450)]]);
      expect(await client.growingObject.putParts(crsUri, moved)).toBe(true);
      const hi = await client.growingObject.getPartsByRange(crsUri, interval(440, 460));
      expect(hi.map(p => p.uid)).toEqual([uid(400)]);
      expect(partText(hi[0])).toContain("<Md uom=\"m\">450</Md>");
      const meta = await client.growingObject.getPartsMetadata(crsUri);
      expect(numberOf(meta[0].index.interval.endIndex)).toBe(450);
      // restore
      await client.growingObject.putParts(crsUri, new Map([[uid(400), stationPart(uid(400), 400)]]));
    },
    maxTime
  );

  it(
    "GetChangeAnnotations lists one change per indexed part since epoch and none in the future",
    async () => {
      const all = await client.growingObject.getChangeAnnotations(crsUri, BigInt(0));
      expect(all.length).toBe(1);
      const changes = [...all[0].changes.values()].flat();
      expect(changes.length).toBe(mds.length);
      const starts = changes.map(c => numberOf(c.interval.startIndex)).sort((a, b) => a - b);
      expect(starts).toEqual(mds);
      const future = BigInt(Date.now() + 3600_000) * BigInt(1000);
      const none = await client.growingObject.getChangeAnnotations(crsUri, future);
      expect(none.length).toBe(1);
      expect(none[0].changes.size).toBe(0);
    },
    maxTime
  );

  it(
    "unindexed (non XML or index-less) parts are stored, listed last on an unbounded range and never on a bounded one",
    async () => {
      const blobs = new Map<string, ObjectPart>([
        ["a", opaquePart("blob-1", "not xml at all")],
        ["b", opaquePart("blob-2", "<a><b/></a>")]
      ]);
      expect(await client.growingObject.putParts(crsUri, blobs)).toBe(true);
      const got = await client.growingObject.getParts(crsUri, new Map([["0", "blob-1"], ["1", "blob-2"]]));
      expect(got.map(p => p.uid).sort()).toEqual(["blob-1", "blob-2"]);
      expect(partText(got.find(p => p.uid === "blob-1")!)).toBe("not xml at all");
      const all = await client.growingObject.getPartsByRange(crsUri, interval(null, null));
      expect(all.map(p => p.uid)).toEqual([...mds.map(uid), "blob-1", "blob-2"]);
      const bounded = await client.growingObject.getPartsByRange(crsUri, interval(0, 1000));
      expect(bounded.map(p => p.uid)).toEqual(mds.map(uid));
      await client.growingObject.deleteParts(crsUri, new Map([["0", "blob-1"], ["1", "blob-2"]]));
    },
    maxTime
  );

  it(
    "time indexed parts: DTim becomes a DateTime index in microseconds",
    async () => {
      const t0 = Date.UTC(2026, 0, 1, 12, 0, 0);
      const iso = (s: number) => new Date(t0 + s * 1000).toISOString();
      const parts = new Map<string, ObjectPart>();
      for (const [k, s] of [["t1", 0], ["t2", 60], ["t3", 120]] as const) {
        parts.set(k, timePart(k, iso(s)));
      }
      expect(await client.growingObject.putParts(timeUri, parts)).toBe(true);
      const meta = await client.growingObject.getPartsMetadata(timeUri);
      expect(meta[0].index.indexKind).toBe(IndexKind.DateTime);
      expect(numberOf(meta[0].index.interval.startIndex)).toBe(t0 * 1000);
      expect(numberOf(meta[0].index.interval.endIndex)).toBe((t0 + 120_000) * 1000);
      const lo = BigInt((t0 + 30_000) * 1000);
      const win = await client.growingObject.getPartsByRange(timeUri, interval(lo, null, "us"));
      expect(win.map(p => p.uid)).toEqual(["t2", "t3"]);
    },
    maxTime
  );

  it(
    "DeleteParts removes parts and GetParts on a missing uid yields a protocol error",
    async () => {
      expect(await client.growingObject.deleteParts(crsUri, new Map([["0", uid(100)], ["1", uid(200)]]))).toBe(true);
      const left = await client.growingObject.getPartsByRange(crsUri, interval(null, null));
      expect(left.map(p => p.uid)).toEqual([uid(300), uid(400)]);
      const meta = await client.growingObject.getPartsMetadata(crsUri);
      expect(numberOf(meta[0].index.interval.startIndex)).toBe(300);
      await expect(
        client.growingObject.getParts(crsUri, new Map([["0", "does-not-exist"]]))
      ).rejects.toBeDefined();
    },
    maxTime
  );

  it.each([
    ["type URI", `${dsUri}/resqml20.obj_LocalDepth3dCrs`],
    ["dataspace URI", dsUri],
    ["unknown object", `${dsUri}/resqml20.obj_LocalDepth3dCrs(00000000-0000-0000-0000-000000000000)`]
  ])(
    "guard: PutParts on %s is rejected",
    async (_label, badUri) => {
      await expect(
        client.growingObject.putParts(badUri, new Map([["0", stationPart("x", 1)]]))
      ).rejects.toBeDefined();
    },
    maxTime
  );
});

// ---------------------------------------------------------------------------
// ChannelSubscribe (21)
// ---------------------------------------------------------------------------

describeFor(Protocol.ChannelSubscribe)("ChannelSubscribe (21) GetChannelMetadata", () => {
  itFor(Protocol.GrowingObject)(
    "object URI: one record whose index interval is derived from the stored parts",
    async () => {
      const recs = await client.channelSubscribe.getChannelMetadata(crsUri);
      expect(recs.length).toBe(1);
      expect(recs[0].uri).toBe(crsUri);
      expect(recs[0].channelName).toBe("Depth CRS");
      expect(recs[0].indexes.length).toBeGreaterThanOrEqual(1);
      const idx = recs[0].indexes[0];
      expect(idx.indexKind).toBe(IndexKind.MeasuredDepth);
      expect(numberOf(idx.interval.startIndex)).toBe(300);
      expect(numberOf(idx.interval.endIndex)).toBe(400);
    },
    maxTime
  );

  itFor(Protocol.GrowingObject)(
    "object URI with a time index reports DateTime with uom us",
    async () => {
      const recs = await client.channelSubscribe.getChannelMetadata(timeUri);
      expect(recs.length).toBe(1);
      expect(recs[0].indexes[0].indexKind).toBe(IndexKind.DateTime);
      expect(recs[0].indexes[0].uom).toBe("us");
    },
    maxTime
  );

  it(
    "dataspace URI: lists exactly the Log/Channel/Trajectory objects of the seeded dataspace",
    async () => {
      // The seeded dataset may have no growing objects, so the
      // expected set is derived from P3 and may legitimately be empty. The
      // check is that P21 agrees with P3 for a dataspace context.
      const recs = await client.channelSubscribe.getChannelMetadata(seededUri);
      const types = recs.map(r => new EtpUri(r.uri).dataObjectType ?? "");
      for (const t of types) {
        expect(/Log|Channel|Trajectory/.test(t)).toBe(true);
      }
      const p3 = await client.getResources(seededUri, Scope.self);
      expect(p3.length).toBeGreaterThan(0);
      const expected = p3
        .map(r => r.uri)
        .filter(u => /Log|Channel|Trajectory/.test(new EtpUri(u).dataObjectType ?? ""))
        .sort();
      expect(uris(recs)).toEqual(expected);
      // channel ids are unique longs
      expect(new Set(recs.map(r => String(r.id))).size).toBe(recs.length);
      // the fixture dataspace holds CRS objects with parts but no growing types
      const own = await client.channelSubscribe.getChannelMetadata(dsUri);
      expect(uris(own)).toEqual(
        (await client.getResources(dsUri, Scope.self))
          .map(r => r.uri)
          .filter(u => /Log|Channel|Trajectory/.test(new EtpUri(u).dataObjectType ?? ""))
          .sort()
      );
    },
    maxTime
  );

  it.each([
    ["unknown object", `${dsUri}/resqml20.obj_LocalDepth3dCrs(00000000-0000-0000-0000-000000000000)`],
    ["missing dataspace", "eml:///dataspace('no/such-ds')"],
    ["type URI", `${dsUri}/resqml20.obj_LocalDepth3dCrs`]
  ])(
    "guard: %s is rejected",
    async (_label, badUri) => {
      await expect(client.channelSubscribe.getChannelMetadata(badUri)).rejects.toBeDefined();
    },
    maxTime
  );
});

// ---------------------------------------------------------------------------
// REST facade on the in-process NestJS app
// ---------------------------------------------------------------------------

describe("REST /query facade for protocols 13/6/21", () => {
  let app: any;
  let server: any;
  let token = "";

  beforeAll(async () => {
    app = await restApp();
    server = (await app.init()).getHttpServer();
    const res = await request(server).get(`${restApiServerPath}/auth/token`).expect(200);
    token = res.body.token;
  }, maxTime);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  const post = (path: string, body: object) =>
    request(server)
      .post(`${restApiServerPath}${path}`)
      .set("Authorization", `Bearer ${token}`)
      .set("data-partition-id", partitionId)
      .send(body);

  it(
    "POST /query/resources/find returns the seeded resources (P13, or P3 fallback)",
    async () => {
      const res = await post("/query/resources/find", {
        uri: seededUri,
        scope: "self",
        depth: 1,
        dataObjectTypes: []
      });
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.resources)).toBe(true);
      const p3 = await client.getResources(seededUri, Scope.self);
      expect(res.body.resources.length).toBe(p3.length);
    },
    maxTime
  );

  itFor(Protocol.GrowingObject)(
    "POST /query/growing (metadata) serialises the index interval as JSON numbers",
    async () => {
      const res = await post("/query/growing", { uri: crsUri });
      expect(res.status).toBe(200);
      const metadata = res.body.metadata;
      expect(Array.isArray(metadata)).toBe(true);
      expect(metadata.length).toBe(1);
      expect(metadata[0].uri).toBe(crsUri);
      expect(metadata[0].index.indexKind).toBe(IndexKind.MeasuredDepth);
      expect(JSON.stringify(metadata[0].index.interval)).toContain("300");
      expect(res.body.parts).toBeUndefined();
    },
    maxTime
  );

  itFor(Protocol.GrowingObject)(
    "POST /query/growing (range) returns uid + decoded XML for the window",
    async () => {
      const res = await post("/query/growing", { uri: crsUri, startIndex: 350, endIndex: 450 });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ parts: [{ uid: "st-400", data: partText(stationPart("st-400", 400)) }] });
    },
    maxTime
  );

  itFor(Protocol.GrowingObject, Protocol.ChannelSubscribe)(
    "POST /query/growing includeChannels serialises long channel ids and the index",
    async () => {
      const res = await post("/query/growing", { uri: crsUri, includeChannels: true });
      expect(res.status).toBe(200);
      const channels = res.body.channels;
      expect(Array.isArray(channels)).toBe(true);
      expect(channels.length).toBe(1);
      expect(channels[0].channelName).toBe("Depth CRS");
      expect(channels[0].indexes[0].indexKind).toBe(IndexKind.MeasuredDepth);
      expect(Array.isArray(res.body.metadata)).toBe(true);
    },
    maxTime
  );

  itFor(Protocol.GrowingObject).each([
    ["/query/growing", { uri: dsUri }],
    ["/query/growing", { uri: dsUri, startIndex: 0, endIndex: 1 }],
    ["/query/growing", { uri: `${dsUri}/resqml20.obj_LocalDepth3dCrs`, includeChannels: true }]
  ])(
    "guard: %s with a non object URI is a 4xx, never a 5xx",
    async (path, body) => {
      const res = await post(path, body);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    },
    maxTime
  );

  itFor(Protocol.GrowingObject)(
    "guard: unknown object on /query/growing maps ENOT_FOUND to 404",
    async () => {
      const res = await post("/query/growing", {
        uri: `${dsUri}/resqml20.obj_LocalDepth3dCrs(00000000-0000-0000-0000-000000000000)`
      });
      expect(res.status).toBe(404);
    },
    maxTime
  );

  itWithout(Protocol.GrowingObject)(
    "fallback: /query/growing answers 501 Not Implemented when the store lacks GrowingObject (6)",
    async () => {
      for (const body of [{ uri: crsUri }, { uri: crsUri, startIndex: 0, endIndex: 1 }, { uri: crsUri, includeChannels: true }]) {
        const res = await post("/query/growing", body);
        expect(res.status).toBe(501);
      }
    },
    maxTime
  );
});

// ---------------------------------------------------------------------------
// open-etp-server extensions: CoreOSDU (2400) and DataspaceOSDU (2424).
// Each block works in its own dataspaces, the blocks above are unaffected.
// ---------------------------------------------------------------------------

const dataspaceOf = (path: string) => {
  const ds = new Energistics.Etp.v12.Datatypes.Object.Dataspace();
  ds.uri = `eml:///dataspace('${path}')`;
  ds.path = path;
  ds.storeCreated = BigInt(0);
  ds.storeLastWrite = BigInt(0);
  ds.customData = new Map();
  return ds;
};

const crsObject = (dataspaceUri: string, uuid: string, title: string) => {
  const o = new Energistics.Etp.v12.Datatypes.Object.DataObject();
  o.data = Buffer.from(crsXml(uuid, title));
  o.format = "xml";
  o.resource = {
    uri: `${dataspaceUri}/resqml20.obj_LocalDepth3dCrs(${uuid})`,
    name: title,
    alternateUris: [],
    sourceCount: null,
    targetCount: null,
    storeCreated: BigInt(0),
    storeLastWrite: BigInt(0),
    activeStatus: Energistics.Etp.v12.Datatypes.Object.ActiveStatusKind.Active,
    lastChanged: BigInt(0),
    customData: new Map()
  } as any;
  return o;
};

const openClient = async (url = etpServerUrl, partition = partitionId) => {
  const c = new ResqmlClient();
  c.setCallsTraceability(false);
  await c.openSession(url, jwt, partition);
  return c;
};

const closeClient = async (c?: ResqmlClient) => {
  if (c?.isInSession()) {
    await c.closeSession();
  } else if (c?.isConnected()) {
    await c.disconnect();
  }
};

const deleteQuietly = async (c: ResqmlClient, dataspaceUris: string[]) => {
  try {
    await c.deleteDataspaces(dataspaceUris);
  } catch (e) {
    logger.warning(`cleanup failed: ${e}`);
  }
};

describeFor(Protocol.CoreOSDU)("CoreOSDU (2400) ResumeSession", () => {
  const path = `${testDataspace}-resume`;
  const uri = `eml:///dataspace('${path}')`;
  let session: ResqmlClient | undefined;

  beforeAll(async () => {
    expect(await client.createDataspaces([dataspaceOf(path)])).toBe(true);
  }, maxTime);

  afterAll(() => deleteQuietly(client, [uri]));

  beforeEach(async () => {
    session = await openClient();
  }, maxTime);

  // Closing the session rolls back a transaction a failed test left open.
  afterEach(() => closeClient(session));

  /** Lose the WebSocket without Core.CloseSession, as a network failure would, then resume. */
  const dropAndResume = async (c: ResqmlClient) => {
    await c.disconnect();
    expect(c.isConnected()).toBe(false);
    expect(c.canResumeSession()).toBe(true);
    // Let the store file the lost session before the new socket asks for it.
    await new Promise(resolve => setTimeout(resolve, 250));
    await c.resumeSession({ jwToken: jwt });
    expect(c.isInSession()).toBe(true);
  };

  it(
    "resumes a dropped session with the protocols it negotiated",
    async () => {
      const supported = (c: ResqmlClient) => NEGOTIATED_PROTOCOLS.filter(p => c.isProtocolSupported(p));
      const before = supported(session!);
      await dropAndResume(session!);
      expect(supported(session!)).toEqual(before);
      const [info] = await session!.getDataspaceInfo([uri]);
      expect(info?.path).toBe(path);
    },
    maxTime
  );

  itFor(Protocol.CoreOSDU, Protocol.Transaction)(
    "keeps the open write transaction of the dropped session",
    async () => {
      const uuid = "3f0e3a5e-9b8c-4e1f-a4f0-2c1a0f5b7d10";
      const objectUri = `${uri}/resqml20.obj_LocalDepth3dCrs(${uuid})`;
      const tx = await session!.startTransaction(false, [uri], "ResumeSession live test");
      expect(await session!.putDataObjects([crsObject(uri, uuid, "Resumed CRS")], { throwOnError: true })).toBe(true);
      await dropAndResume(session!);
      expect(await session!.commitTransaction(tx)).toBe(true);
      const [back] = await client.getDataObjects([objectUri]);
      expect(back).not.toBeNull();
      expect(Buffer.from(back!.data as any).toString("utf-8")).toContain("Resumed CRS");
    },
    maxTime
  );
});

describeFor(Protocol.DataspaceOSDU)("DataspaceOSDU (2424) PutDataspaceInfo", () => {
  const path = `${testDataspace}-info`;
  const uri = `eml:///dataspace('${path}')`;
  const str = EtpDataValue.avroString;

  /** Custom data as read back from the store. */
  const stored = async () => {
    const [info] = await client.getDataspaceInfo([uri]);
    expect(info).not.toBeNull();
    return info!.customData;
  };
  const strings = (m: Map<string, Energistics.Etp.v12.Datatypes.DataValue>) =>
    Object.fromEntries([...m].map(([k, v]) => [k, EtpDataValue.toAvroString(v)]));

  beforeAll(async () => {
    expect(await client.createDataspaces([dataspaceOf(path)])).toBe(true);
  }, maxTime);

  afterAll(() => deleteQuietly(client, [uri]));

  it(
    "merges entries into the stored custom data",
    async () => {
      expect(await client.updateDataspaceCustomData(uri, new Map([["liveA", str("1")], ["liveB", str("2")]]))).toBe(true);
      expect(await client.updateDataspaceCustomData(uri, new Map([["liveB", str("3")], ["liveC", str("4")]]))).toBe(true);
      expect(strings(await stored())).toMatchObject({ liveA: "1", liveB: "3", liveC: "4" });
    },
    maxTime
  );

  it(
    "override replaces the whole map",
    async () => {
      // The store does not protect any key: resend what it put there (ACL, legal tags...)
      // so the dataspace stays accessible for the cleanup.
      const kept = new Map([...(await stored())].filter(([k]) => !k.startsWith("live")));
      kept.set("liveD", str("5"));
      expect(await client.updateDataspaceCustomData(uri, kept, true)).toBe(true);
      const after = await stored();
      expect([...after.keys()].sort()).toEqual([...kept.keys()].sort());
      expect(EtpDataValue.toAvroString(after.get("liveD")!)).toBe("5");
    },
    maxTime
  );

  it(
    "answers ENOT_FOUND for an unknown dataspace",
    async () => {
      const missing = `eml:///dataspace('${path}-missing')`;
      await expect(client.updateDataspaceCustomData(missing, new Map([["liveA", str("1")]]))).rejects.toMatchObject({
        code: ErrorCode.ENOT_FOUND
      });
    },
    maxTime
  );

  describe("REST PATCH /dataspaces/{id}/info", () => {
    let app: any;
    let server: any;
    let token = "";

    beforeAll(async () => {
      app = await restApp();
      server = (await app.init()).getHttpServer();
      const res = await request(server).get(`${restApiServerPath}/auth/token`).expect(200);
      token = res.body.token;
    }, maxTime);

    afterAll(async () => {
      if (app) {
        await app.close();
      }
    });

    const patch = (dataspacePath: string, body: object) =>
      request(server)
        .patch(`${restApiServerPath}/dataspaces/${encodeURIComponent(dataspacePath)}/info`)
        .set("Authorization", `Bearer ${token}`)
        .set("data-partition-id", partitionId)
        .send(body);

    it(
      "merges and answers the dataspace info read back from the store",
      async () => {
        const before = [...(await stored()).keys()];
        const res = await patch(path, { CustomData: { liveRest: "rest" } });
        expect(res.status).toBe(200);
        expect(res.body.path).toBe(path);
        expect(res.body.customData).toMatchObject({ liveRest: "rest" });
        expect(Object.keys(res.body.customData)).toEqual(expect.arrayContaining(before));
      },
      maxTime
    );

    it(
      "maps an unknown dataspace to 404",
      async () => {
        const res = await patch(`${path}-missing`, { CustomData: { liveRest: "rest" } });
        expect(res.status).toBe(404);
      },
      maxTime
    );
  });
});

/**
 * Push copy: the store under test connects to the target store itself, so the target URL
 * is the one the STORE can reach, not this test. Opt-in, reported as skipped otherwise:
 *
 *   RDMS_TEST_PUSH_TARGET_URL        target URL as seen by the store; must be ANOTHER store:
 *                                    a single-threaded store (no -j) blocks on the connect
 *                                    to itself and the push times out
 *   RDMS_TEST_PUSH_TARGET_CLIENT_URL target URL as seen by this test (default: the store under test)
 *   RDMS_TEST_PUSH_TARGET_PARTITION  target data partition (default: the test partition)
 */
const pushTargetUrl = process.env.RDMS_TEST_PUSH_TARGET_URL;
const pushTargetClientUrl = process.env.RDMS_TEST_PUSH_TARGET_CLIENT_URL || etpServerUrl;
const pushTargetPartition = process.env.RDMS_TEST_PUSH_TARGET_PARTITION || partitionId;

(pushTargetUrl ? describeFor(Protocol.DataspaceOSDU) : describe.skip)(
  "DataspaceOSDU (2424) CopyDataspaceToRemote push",
  () => {
    const srcPath = `${testDataspace}-push-src`;
    const srcUri = `eml:///dataspace('${srcPath}')`;
    const dstPath = `${testDataspace}-push-dst`;
    const dstUri = `eml:///dataspace('${dstPath}')`;
    const targetServer = (): RemoteServer => ({
      sourceServer: pushTargetUrl!,
      sourceJwt: jwt,
      sourcePartition: pushTargetPartition,
      sourceDataspacePath: dstPath
    });
    let target: ResqmlClient | undefined;

    beforeAll(async () => {
      target = await openClient(pushTargetClientUrl, pushTargetPartition);
      expect(await client.createDataspaces([dataspaceOf(srcPath)])).toBe(true);
      expect(await target.createDataspaces([dataspaceOf(dstPath)])).toBe(true);
      const objects = [crsObject(srcUri, crsUuid, "Pushed Depth CRS"), crsObject(srcUri, timeUuid, "Pushed Time CRS")];
      expect(await client.putDataObjects(objects, { throwOnError: true })).toBe(true);
    }, maxTime);

    afterAll(async () => {
      await deleteQuietly(client, [srcUri]);
      if (target) {
        await deleteQuietly(target, [dstUri]);
        await closeClient(target);
      }
    });

    // Runs first, while the target dataspace is still empty.
    it(
      "answers ENOT_FOUND for an unknown source dataspace",
      async () => {
        await expect(client.copyDataspaceToRemote(`${srcPath}-missing`, targetServer())).rejects.toMatchObject({
          code: ErrorCode.ENOT_FOUND
        });
      },
      maxTime
    );

    it(
      "pushes every table and the target lists the same objects",
      async () => {
        const tables = await client.copyDataspaceToRemote(srcPath, targetServer());
        expect(tables.length).toBeGreaterThan(0);
        // copyStatus is the store's SpaceStreamStatus: 0 failed, 1 ongoing, 2 done
        expect(tables.filter(t => t.copyStatus === 0).map(t => t.tableName)).toEqual([]);
        const source = uris(await client.getResources(srcUri, Scope.self));
        const copied = uris(await target!.getResources(dstUri, Scope.self));
        expect(source.length).toBe(2);
        expect(copied).toEqual(source.map(u => u.replace(srcUri, dstUri)).sort());
      },
      maxTime
    );
  }
);
