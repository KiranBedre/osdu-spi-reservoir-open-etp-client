import "jest";
import request from "supertest";
import restApp from "../lib/restApi/App";
import { restApiServerPath } from "../lib/common/config";
import { XmlUtils } from "../index";

const jwt = XmlUtils.createDefaultJWT();

/**
 * Route-shape tests for the M28 route fold. Exercises the dispatch layer of the
 * overloaded endpoints (parameter validation, 404 for the removed post-M26
 * paths) without a store backend; the handlers behind each branch have their
 * own suites (TestCypher, TestSparql, TestPwls*, TestSeismicValidate, ...).
 */
describe("M28 route fold", () => {
  let server: any;
  const p = restApiServerPath;

  beforeAll(async () => {
    const nestApp = await restApp();
    server = (await nestApp.init()).getHttpServer();
  });

  describe("removed post-M26 paths answer 404", () => {
    it.each([
      ["post", "/cypher"],
      ["post", "/sparql"],
      ["post", "/dataspaces/test%2Fds/arrays/compute"],
      ["put", "/dataspaces/test%2Fds/resources/tables/column-based"],
      ["put", "/witsml/store"],
      ["put", "/dataspaces/test%2Fds/wells/trajectory"],
      ["put", "/dataspaces/test%2Fds/wells/logs"],
      ["put", "/dataspaces/test%2Fds/wells/markers"],
      ["put", "/dataspaces/test%2Fds/seismic/bingrid"],
      ["get", "/pwls/resolve?mnemonic=GR"],
      ["get", "/pwls/catalog"],
      ["post", "/pwls/validate"],
      ["post", "/seismic/validate"]
    ])("%s %s", async (method, path) => {
      const res = await (request(server) as any)[method](`${p}${path}`).send({});
      expect(res.status).toBe(404);
    });
  });

  describe("POST /query/graph", () => {
    it("rejects a missing language", async () => {
      const res = await request(server)
        .post(`${p}/query/graph`)
        .set("Authorization", `Bearer ${jwt}`)
        .set("data-partition-id", "opendes")
        .send({ dataspaceUri: "eml:///dataspace('a/b')", query: "MATCH (n) RETURN n" });
      expect(res.status).toBe(400);
    });

    it("rejects an unknown language", async () => {
      const res = await request(server)
        .post(`${p}/query/graph`)
        .set("Authorization", `Bearer ${jwt}`)
        .set("data-partition-id", "opendes")
        .send({ language: "gremlin", dataspaceUri: "eml:///dataspace('a/b')", query: "g.V()" });
      expect(res.status).toBe(400);
    });

    it("routes cypher syntax errors to the cypher engine (400, not 404/500)", async () => {
      const res = await request(server)
        .post(`${p}/query/graph`)
        .set("Authorization", `Bearer ${jwt}`)
        .set("data-partition-id", "opendes")
        .send({ language: "cypher", dataspaceUri: "eml:///dataspace('a/b')", query: "MATCH (" });
      expect(res.status).toBe(400);
    });

    it("routes unsupported SPARQL forms to the sparql engine (400, not 404/500)", async () => {
      const res = await request(server)
        .post(`${p}/query/graph`)
        .set("Authorization", `Bearer ${jwt}`)
        .set("data-partition-id", "opendes")
        .send({
          language: "sparql",
          dataspaceUri: "eml:///dataspace('a/b')",
          query: "SELECT ?s WHERE { ?s ?p ?o OPTIONAL { ?s ?p ?o } }"
        });
      expect(res.status).toBe(400);
    });
  });

  describe("POST /query/arrays", () => {
    it("is served (no longer under /dataspaces/{id})", async () => {
      const res = await request(server).post(`${p}/query/arrays`).send({});
      expect(res.status).not.toBe(404);
    });
  });

  describe("PUT /dataspaces/{id}/import/{kind}", () => {
    it("rejects an unknown kind", async () => {
      const res = await request(server)
        .put(`${p}/dataspaces/test%2Fds/import/bogus`)
        .set("data-partition-id", "opendes")
        .send({});
      expect([400, 403]).toContain(res.status);
      expect(res.status).not.toBe(404);
    });

    it.each(["witsml", "trajectory", "logs", "markers", "bingrid"])("serves kind %s", async kind => {
      const res = await request(server).put(`${p}/dataspaces/test%2Fds/import/${kind}`).send({});
      expect(res.status).not.toBe(404);
    });
  });

  describe("/vocab/{vocabulary}", () => {
    it("GET /vocab/seismic lists the canonical seismic kinds", async () => {
      const res = await request(server).get(`${p}/vocab/seismic`).expect(200);
      expect(res.body.schemaVersion).toBe("seismic-property-kinds");
      expect(Array.isArray(res.body.kinds)).toBe(true);
      expect(res.body.kinds.length).toBeGreaterThan(0);
    });

    it("GET /vocab/pwls?mnemonic= resolves a mnemonic", async () => {
      const res = await request(server).get(`${p}/vocab/pwls?mnemonic=GR`).expect(200);
      expect(res.body).toHaveProperty("mnemonic", "GR");
    });

    it("rejects an unknown vocabulary", async () => {
      await request(server).get(`${p}/vocab/bogus`).expect(400);
    });

    it("PUT /vocab/seismic is not a catalog target", async () => {
      await request(server).put(`${p}/vocab/seismic`).send({}).expect(404);
    });

    it("POST /vocab/seismic/validate validates kinds", async () => {
      const res = await request(server)
        .post(`${p}/vocab/seismic/validate`)
        .send({ properties: [{ kind: "AI", uom: "kg/(m2.s)", name: "acoustic_impedance" }] });
      expect(res.status).toBe(200);
    });
  });

  describe("PUT /dataspaces/{id}/resources?format=", () => {
    it("rejects an unknown format before touching the store", async () => {
      const res = await request(server)
        .put(`${p}/dataspaces/test%2Fds/resources?format=csv`)
        .set("data-partition-id", "opendes")
        .send([]);
      expect([400, 403]).toContain(res.status);
    });
  });
});
