import "jest";
import request from "supertest";
import restApp from "../lib/restApi/App";
import { restApiServerPath } from "../lib/common/config";

// ─────────────────────────────────────────────────────────────────────────────
// PWLS REST API Integration Tests
// ─────────────────────────────────────────────────────────────────────────────

describe("PWLS REST API", () => {
  let nestAppServer: any;

  beforeAll(async () => {
    const nestApp = await restApp();
    nestAppServer = (await nestApp.init()).getHttpServer();
  });

  describe("GET /vocab/pwls (status field)", () => {
    it("should return the load counts next to the property list", async () => {
      const response = await request(nestAppServer)
        .get(`${restApiServerPath}/vocab/pwls`)
        .set("Accept", "application/json")
        .expect("Content-Type", /json/)
        .expect(200);

      expect(Array.isArray(response.body.properties)).toBe(true);
      expect(response.body.status.properties).toBe(875);
      expect(response.body.status.mnemonics).toBeGreaterThan(30000);
      expect(response.body.status.vendors).toContain("Schlumberger");
    });

    it("should not serve the removed GET /pwls/status route", async () => {
      await request(nestAppServer).get(`${restApiServerPath}/pwls/status`).expect(404);
    });
  });

  describe("GET /vocab/pwls/skos", () => {
    it("defaults to Turtle even when the client accepts JSON", async () => {
      const response = await request(nestAppServer)
        .get(`${restApiServerPath}/vocab/pwls/skos`)
        .set("Accept", "application/json")
        .expect("Content-Type", /text\/turtle/)
        .expect(200);
      expect(response.text).toContain("a skos:ConceptScheme");
      expect(response.text).toContain("skos:broader");
      expect(response.text).toContain("skos:topConceptOf");
      expect(response.text).toContain("rddms:propertyTypeId");
      expect(response.text).toContain("skos:altLabel");
    });

    it("honours format=jsonld and mnemonics=false", async () => {
      const response = await request(nestAppServer)
        .get(`${restApiServerPath}/vocab/pwls/skos?format=jsonld&mnemonics=false`)
        .expect("Content-Type", /application\/ld\+json/)
        .expect(200);
      const text = JSON.stringify(response.body);
      expect(text).toContain("ConceptScheme");
      expect(text).not.toContain("altLabel");
    });

    it("negotiates N-Triples via Accept", async () => {
      const response = await request(nestAppServer)
        .get(`${restApiServerPath}/vocab/pwls/skos`)
        .set("Accept", "application/n-triples")
        .expect("Content-Type", /application\/n-triples/)
        .expect(200);
      expect(response.text).toContain("<http://www.w3.org/2004/02/skos/core#ConceptScheme>");
    });

    it("is 404 for vocabularies without a SKOS scheme", async () => {
      await request(nestAppServer).get(`${restApiServerPath}/vocab/seismic/skos`).expect(404);
    });
  });

  describe("PUT /vocab/pwls", () => {
    const mockHalliburtonCatalog = {
      schemaVersion: "1.0.0",
      LastUpdated: "2025-06-01",
      "Company Code": 280,
      "Company Name": "Halliburton_Test",
      data: [
        {
          "Curve Mnemonic": "ITEST_HAL_GR",
          Property: "gamma ray",
          "Curve Unit Quantity Class": "API gamma ray",
          "LIS Curve Mnemonic": null,
          "Curve Description": "Integration test gamma ray"
        },
        {
          "Curve Mnemonic": "ITEST_HAL_NPHI",
          Property: "neutron porosity",
          "Curve Unit Quantity Class": "dimensionless",
          "LIS Curve Mnemonic": "TNPH",
          "Curve Description": "Integration test neutron porosity"
        },
        {
          "Curve Mnemonic": "ITEST_HAL_RHOB",
          Property: "bulk density",
          "Curve Unit Quantity Class": "mass per volume",
          "LIS Curve Mnemonic": null,
          "Curve Description": "Integration test density"
        }
      ]
    };

    it("should load a vendor catalog and return added count", async () => {
      const response = await request(nestAppServer)
        .put(`${restApiServerPath}/vocab/pwls`)
        .send(mockHalliburtonCatalog)
        .set("Content-Type", "application/json")
        .expect(200);

      expect(response.body).toHaveProperty("added");
      expect(response.body).toHaveProperty("totalMnemonics");
      expect(response.body).toHaveProperty("vendors");

      expect(response.body.added).toBe(3);
      expect(response.body.totalMnemonics).toBeGreaterThan(30000);
      expect(response.body.vendors).toContain("Halliburton_Test");
    });

    it("should show new vendor in GET /vocab/pwls status after loading", async () => {
      const response = await request(nestAppServer)
        .get(`${restApiServerPath}/vocab/pwls`)
        .set("Accept", "application/json")
        .expect(200);

      expect(response.body.status.vendors).toContain("Halliburton_Test");
      expect(response.body.status.vendors).toContain("Schlumberger");
    });

    it("should not add duplicate mnemonics on re-POST", async () => {
      const response = await request(nestAppServer)
        .put(`${restApiServerPath}/vocab/pwls`)
        .send(mockHalliburtonCatalog)
        .set("Content-Type", "application/json")
        .expect(200);

      // All 3 mnemonics already exist from previous test
      expect(response.body.added).toBe(0);
    });

    it("should handle empty data array", async () => {
      const emptyCatalog = {
        schemaVersion: "1.0.0",
        LastUpdated: "2025-01-01",
        "Company Code": 999,
        "Company Name": "EmptyVendor",
        data: []
      };

      const response = await request(nestAppServer)
        .put(`${restApiServerPath}/vocab/pwls`)
        .send(emptyCatalog)
        .set("Content-Type", "application/json")
        .expect(200);

      expect(response.body.added).toBe(0);
      expect(response.body.vendors).toContain("EmptyVendor");
    });

    it("should handle large catalog body", async () => {
      // Generate a large catalog with 1000 entries
      const largeCatalog = {
        schemaVersion: "1.0.0",
        LastUpdated: "2025-01-01",
        "Company Code": 998,
        "Company Name": "LargeTestVendor",
        data: Array.from({ length: 1000 }, (_, i) => ({
          "Curve Mnemonic": `ITEST_LARGE_${i.toString().padStart(4, "0")}`,
          Property: "gamma ray",
          "Curve Unit Quantity Class": "API gamma ray",
          "LIS Curve Mnemonic": null
        }))
      };

      const response = await request(nestAppServer)
        .put(`${restApiServerPath}/vocab/pwls`)
        .send(largeCatalog)
        .set("Content-Type", "application/json")
        .expect(200);

      expect(response.body.added).toBe(1000);
      expect(response.body.vendors).toContain("LargeTestVendor");
    });
  });

  describe("GET /info?include=converters (existing, sanity check)", () => {
    it("should still work alongside PWLS endpoints", async () => {
      const response = await request(nestAppServer)
        .get(`${restApiServerPath}/info?include=converters`)
        .expect(200);

      expect(response.body.converters).toHaveProperty("count");
      expect(response.body.converters).toHaveProperty("types");
      expect(response.body.converters.count).toBeGreaterThan(0);
    });
  });
});
