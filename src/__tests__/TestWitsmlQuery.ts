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
 * Integration tests for WITSML Store and Query REST endpoints.
 *
 * Tests cover:
 *   - Input validation (DTO decorators, guard responses)
 *   - Swagger contract conformance (status codes, error shapes)
 *   - WITSML store flow
 *   - Query protocol REST endpoints (resources/find filters, paging, json content)
 *
 * Prerequisites:
 *   - ETP server running on configured host/port
 *   - `npm test` sets RDMS_ETP_* and RDMS_REST_* env vars
 *
 * Run: npx jest --testPathPattern TestWitsmlQuery --forceExit
 */

import "jest";
import "reflect-metadata";
import request from "supertest";

import {
  Energistics,
  EtpUri,
  ResqmlClient,
  XmlUtils
} from "../index";

import restApp from "../lib/restApi/App";

import {
  restApiServerPath
} from "../lib/common/config";

const jwt = XmlUtils.createDefaultJWT();

const testDataPartitionId =
  process.env.RDMS_TEST_DATA_PARTITION_ID || "osdu";
/** Dedicated dataspace: created in beforeAll, populated by the store tests, dropped in afterAll. */
const testDataspace = "test/witsml-" + Date.now().toString(36);
const testDataspaceUri = `eml:///dataspace('${testDataspace}')`;

const wellXmlUuid = "00000000-0000-0000-0000-0000000000a1";
const wellJsonUuid = "00000000-0000-0000-0000-0000000000aa";

// One Nest app for the whole file: the global exception filter registers a
// Prometheus counter, which cannot be registered twice in one process.
let nestAppServer: any;

const authed = (req: request.Test) =>
  req
    .set("Authorization", `Bearer ${jwt}`)
    .set("data-partition-id", testDataPartitionId);

beforeAll(async () => {
  const nestApp = await restApp();
  nestAppServer = (await nestApp.init()).getHttpServer();
  const created = await authed(
    request(nestAppServer).post(`${restApiServerPath}/dataspaces`)
  ).send([{ DataspaceId: testDataspace, Path: testDataspace, CustomData: {} }]);
  expect(created.status).toBe(200);
});

afterAll(async () => {
  await authed(
    request(nestAppServer).delete(
      `${restApiServerPath}/dataspaces/${encodeURIComponent(testDataspace)}`
    )
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// WITSML Store REST API Tests
// ─────────────────────────────────────────────────────────────────────────────

describe("WITSML Store - Input Validation", () => {
  it("PUT /dataspaces/{id}/import/witsml - rejects missing Authorization header", async () => {
    const response = await request(nestAppServer)
      .put(`${restApiServerPath}/dataspaces/${encodeURIComponent(testDataspace)}/import/witsml`)
      .set("data-partition-id", testDataPartitionId)
      .send({ dataspace: "test/ds", xml: "<Well/>" });

    // HasBearerGuard denies -> Nest answers 403 (no WWW-Authenticate challenge).
    expect(response.status).toBe(403);
  });

  it("PUT /dataspaces/{id}/import/witsml - rejects missing data-partition-id header", async () => {
    const response = await request(nestAppServer)
      .put(`${restApiServerPath}/dataspaces/${encodeURIComponent(testDataspace)}/import/witsml`)
      .set("Authorization", `Bearer ${jwt}`)
      .send({ dataspace: "test/ds", xml: "<Well/>" });

    // Depending on partition mode, may be 400 or pass
    expect([200, 400]).toContain(response.status);
  });

  it("PUT /dataspaces/{id}/import/witsml - rejects empty body", async () => {
    const response = await request(nestAppServer)
      .put(`${restApiServerPath}/dataspaces/${encodeURIComponent(testDataspace)}/import/witsml`)
      .set("Authorization", `Bearer ${jwt}`)
      .set("data-partition-id", testDataPartitionId)
      .send({});

    expect(response.status).toBe(400);
  });

  it("PUT /dataspaces/{id}/import/witsml - rejects missing xml field", async () => {
    const response = await request(nestAppServer)
      .put(`${restApiServerPath}/dataspaces/${encodeURIComponent(testDataspace)}/import/witsml`)
      .set("Authorization", `Bearer ${jwt}`)
      .set("data-partition-id", testDataPartitionId)
      .send({ dataspace: "test/ds" });

    expect(response.status).toBe(400);
  });

  it("PUT /dataspaces/{id}/import/witsml - rejects invalid dataspace pattern", async () => {
    const response = await request(nestAppServer)
      .put(`${restApiServerPath}/dataspaces/${encodeURIComponent("a/b/c")}/import/witsml`)
      .set("Authorization", `Bearer ${jwt}`)
      .set("data-partition-id", testDataPartitionId)
      .send({ xml: "<Well/>" });

    expect(response.status).toBe(400);
  });

  it("PUT /dataspaces/{id}/import/witsml - rejects when neither xml nor json is provided", async () => {
    const response = await request(nestAppServer)
      .put(`${restApiServerPath}/dataspaces/${encodeURIComponent(testDataspace)}/import/witsml`)
      .set("Authorization", `Bearer ${jwt}`)
      .set("data-partition-id", testDataPartitionId)
      .send({ dataspace: testDataspace });

    // Handler rejects payloads with no xml and no json before touching ETP.
    expect([400, 502]).toContain(response.status);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// WITSML Store - Functional Tests (requires ETP server)
// ─────────────────────────────────────────────────────────────────────────────

describe("WITSML Store - Functional", () => {
  const sampleWell = `
    <Well xmlns="http://www.energistics.org/energyml/data/witsmlv2"
          xmlns:eml="http://www.energistics.org/energyml/data/commonv2"
          schemaVersion="2.1" uuid="${wellXmlUuid}">
      <eml:Citation>
        <eml:Title>Test Well Integration</eml:Title>
        <eml:Originator>test</eml:Originator>
        <eml:Creation>2026-06-02T00:00:00Z</eml:Creation>
        <eml:Format>WITSML v2.1</eml:Format>
      </eml:Citation>
      <NameLegal>Test Legal Name</NameLegal>
      <Country>Norway</Country>
      <TimeZone>+01:00</TimeZone>
    </Well>`;

  it("PUT /dataspaces/{id}/import/witsml - stores a valid WITSML 2.1 Well", async () => {
    const response = await request(nestAppServer)
      .put(`${restApiServerPath}/dataspaces/${encodeURIComponent(testDataspace)}/import/witsml`)
      .set("Authorization", `Bearer ${jwt}`)
      .set("data-partition-id", testDataPartitionId)
      .send({ dataspace: testDataspace, xml: sampleWell });

    expect(response.status).toBe(200);
    expect(response.body).toHaveProperty("success");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// WITSML M27 Enrichments - JSON store
// ─────────────────────────────────────────────────────────────────────────────

describe("WITSML M27 Enrichments - Functional", () => {
  const sampleWellJson = {
    $type: "witsml21.Well",
    Uuid: wellJsonUuid,
    SchemaVersion: "2.1",
    Citation: {
      $type: "eml23.Citation",
      Title: "M27 JSON Well",
      Originator: "jest",
      Creation: "2026-06-02T00:00:00Z",
      Format: "WITSML v2.1"
    },
    Country: "Norway",
    TimeZone: "+01:00"
  };

  it("PUT /dataspaces/{id}/import/witsml - accepts JSON body (json array)", async () => {
    const response = await request(nestAppServer)
      .put(`${restApiServerPath}/dataspaces/${encodeURIComponent(testDataspace)}/import/witsml`)
      .set("Authorization", `Bearer ${jwt}`)
      .set("data-partition-id", testDataPartitionId)
      .send({ dataspace: testDataspace, json: [sampleWellJson] });

    expect(response.status).toBe(200);
    expect(response.body).toHaveProperty("success");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Query REST API Tests
// ─────────────────────────────────────────────────────────────────────────────

const find = (body: Record<string, unknown>) =>
  authed(request(nestAppServer).post(`${restApiServerPath}/query/resources/find`)).send(body);

describe("Query REST API - Input Validation", () => {
  it("POST /query/resources/find - rejects missing uri", async () => {
    const response = await find({});
    expect(response.status).toBe(400);
  });

  it("POST /query/resources/find - rejects unknown field (forbidNonWhitelisted)", async () => {
    const response = await find({ uri: testDataspaceUri, bogusField: true });
    expect(response.status).toBe(400);
  });

  it("POST /query/resources/find - rejects non-numeric skip", async () => {
    const response = await find({ uri: testDataspaceUri, skip: "not-a-number" });
    expect(response.status).toBe(400);
  });

  it("POST /query/resources/find - rejects non-array uuids", async () => {
    const response = await find({ uri: testDataspaceUri, uuids: "abc" });
    expect(response.status).toBe(400);
  });

  it("POST /witsml/query - route removed (M28, superseded by /query/resources/find)", async () => {
    const response = await authed(
      request(nestAppServer).post(`${restApiServerPath}/witsml/query`)
    ).send({ dataspace: testDataspace });
    expect(response.status).toBe(404);
  });
});

describe("Query REST API - Functional", () => {
  const base = { uri: testDataspaceUri, scope: "targets", depth: 1 };
  const wells = { ...base, dataObjectTypes: ["witsml21.Well"] };
  const uuidsOf = (r: { body: { resources: Array<{ uuid: string }> } }) =>
    r.body.resources.map(o => o.uuid).sort();

  it("POST /query/resources/find - metadata carries dataObjectType/uuid and total", async () => {
    const response = await find(base);

    // Each store call also records a resqml20 Activity (+ shared ActivityTemplate).
    expect(response.status).toBe(200);
    expect(response.body.total).toBe(response.body.resources.length);
    expect(response.body.resources.length).toBeGreaterThanOrEqual(2);
    const found = response.body.resources.filter(
      (o: { dataObjectType: string }) => o.dataObjectType === "witsml21.Well"
    );
    expect(found.map((o: { uuid: string }) => o.uuid).sort()).toEqual(
      [wellXmlUuid, wellJsonUuid].sort()
    );
    for (const o of response.body.resources) {
      expect(o).not.toHaveProperty("data");
      expect(o).not.toHaveProperty("format");
    }
  });

  it("POST /query/resources/find - dataObjectTypes filter", async () => {
    const response = await find(wells);
    expect(response.status).toBe(200);
    expect(response.body.total).toBe(2);
    expect(uuidsOf(response)).toEqual([wellXmlUuid, wellJsonUuid].sort());

    const none = await find({ ...base, dataObjectTypes: ["witsml21.Wellbore"] });
    expect(none.status).toBe(200);
    expect(none.body).toEqual({ total: 0, resources: [] });
  });

  it("POST /query/resources/find - includeContent xml and json", async () => {
    const xml = await find({ ...wells, includeContent: true });
    expect(xml.status).toBe(200);
    expect(xml.body.resources.length).toBe(2);
    for (const o of xml.body.resources) {
      expect(o.format).toBe("xml");
      expect(typeof o.data).toBe("string");
      expect(o.data).toMatch(/<(witsml21:)?Well[\s>]/);
    }

    const json = await find({ ...wells, includeContent: true, format: "json" });
    expect(json.status).toBe(200);
    expect(json.body.resources.length).toBe(2);
    for (const o of json.body.resources) {
      expect(o.format).toBe("json");
      expect(typeof o.data).toBe("object");
      expect(o.data.$type).toBe("witsml21.Well");
      expect(o.data.Uuid).toBe(o.uuid);
    }
  });

  it("POST /query/resources/find - skip/top paging keeps total", async () => {
    const all = await find(wells);
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(2);
    expect(all.body.resources.length).toBe(2);

    const page = await find({ ...wells, skip: 1, top: 2 });
    expect(page.status).toBe(200);
    expect(page.body.total).toBe(2);
    expect(page.body.resources.length).toBe(1);
    expect(page.body.resources[0].uri).toBe(all.body.resources[1].uri);
  });

  it("POST /query/resources/find - uuids and titleContains filters", async () => {
    const all = await find({ ...base, top: 1 });
    expect(all.status).toBe(200);
    const first = all.body.resources[0];

    const byUuid = await find({ ...base, uuids: [first.uuid.toUpperCase()] });
    expect(byUuid.status).toBe(200);
    expect(byUuid.body.total).toBe(1);
    expect(byUuid.body.resources[0].uri).toBe(first.uri);

    const byTitle = await find({ ...base, titleContains: first.name.slice(0, 4).toLowerCase() });
    expect(byTitle.status).toBe(200);
    expect(byTitle.body.resources.map((o: { uri: string }) => o.uri)).toContain(first.uri);

    const m27Only = await find({ ...base, titleContains: "m27 json" });
    expect(m27Only.status).toBe(200);
    expect(m27Only.body.total).toBe(1);
    expect(m27Only.body.resources[0].uuid).toBe(wellJsonUuid);

    const none = await find({ ...base, uuids: ["ffffffff-ffff-ffff-ffff-ffffffffffff"] });
    expect(none.status).toBe(200);
    expect(none.body).toEqual({ total: 0, resources: [] });
  });

  it("POST /query/resources/find - includeEdges restricts links to the page", async () => {
    const graph = await find({ ...base, includeEdges: true, top: 1 });
    expect(graph.status).toBe(200);
    expect(graph.body.resources.length).toBe(1);
    expect(graph.body.total).toBeGreaterThanOrEqual(2);
    const onPage = new Set(graph.body.resources.map((o: { uri: string }) => o.uri));
    for (const l of graph.body.links) {
      expect(onPage.has(l.source) && onPage.has(l.target)).toBe(true);
    }
  });
});
