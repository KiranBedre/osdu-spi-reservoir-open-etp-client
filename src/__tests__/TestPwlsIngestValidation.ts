import "jest";

import { UnprocessableEntityException } from "@nestjs/common";

import {
  getLoadedVendors,
  getMnemonicMatch,
  getPropertyFromMnemonic,
  loadVendorCatalog,
  resolveVendorHint,
  unloadVendorCatalog
} from "../lib/jsonTypes/PwlsCurveCatalog";
import type { PwlsVendorCatalog } from "../lib/jsonTypes/PwlsCurveCatalog";
import {
  PWLS_VALIDATION_ENV,
  guardCurvesForIngest,
  isUnknownCurve,
  resolvePwlsValidationMode,
  validateCurves
} from "../lib/validation/PwlsCurveValidation";
import {
  extractCurveDescriptors,
  extractServiceCompany
} from "../lib/restApi/shared/channelArrays";

import halliburtonSample from "./fixtures/pwls/halliburton-sample.json";
import bakerHughesSample from "./fixtures/pwls/baker-hughes-sample.json";
import kansas from "./fixtures/pwls/kansas-curves.json";

const HALLIBURTON = halliburtonSample as unknown as PwlsVendorCatalog;
const BAKER = bakerHughesSample as unknown as PwlsVendorCatalog;

/** WITSML 1.4.1 log header with a service company and three curves. */
const LOG_141 = (curves: Array<[string, string]>, company = "Schlumberger") =>
  `<logs xmlns="http://www.witsml.org/schemas/1series" version="1.4.1.1">` +
  `<log uidWell="W1" uidWellbore="WB1" uid="L1"><nameWell>W</nameWell><nameWellbore>WB</nameWellbore>` +
  `<name>Run 1</name><serviceCompany>${company}</serviceCompany><indexType>measured depth</indexType>` +
  curves
    .map(
      ([m, u], i) =>
        `<logCurveInfo uid="${m}"><mnemonic>${m}</mnemonic><unit>${u}</unit><columnIndex>${i + 1}</columnIndex>` +
        `<typeLogData>double</typeLogData></logCurveInfo>`
    )
    .join("") +
  `</log></logs>`;

const CHANNELSET_21 =
  `<ChannelSet xmlns="http://www.energistics.org/energyml/data/witsmlv2" uuid="0b2b3f4e-1d2c-4e5f-8a9b-0c1d2e3f4a5b" schemaVersion="2.1">` +
  `<LoggingCompanyName>Halliburton</LoggingCompanyName>` +
  `<Index><Mnemonic>DEPTH</Mnemonic><Uom>m</Uom></Index>` +
  `<Channel uuid="1b2b3f4e-1d2c-4e5f-8a9b-0c1d2e3f4a5b"><Mnemonic>GR</Mnemonic><Uom>gAPI</Uom></Channel>` +
  `<Channel uuid="2b2b3f4e-1d2c-4e5f-8a9b-0c1d2e3f4a5b"><Mnemonic>POR(DEN)</Mnemonic><Uom>%</Uom></Channel>` +
  `</ChannelSet>`;

describe("PWLS ingest-time validation (#170)", () => {
  const savedEnv = process.env[PWLS_VALIDATION_ENV];
  afterEach(() => {
    if (savedEnv === undefined) delete process.env[PWLS_VALIDATION_ENV];
    else process.env[PWLS_VALIDATION_ENV] = savedEnv;
  });

  describe("policy resolution", () => {
    it("defaults to off and ignores garbage env values", () => {
      delete process.env[PWLS_VALIDATION_ENV];
      expect(resolvePwlsValidationMode()).toBe("off");
      process.env[PWLS_VALIDATION_ENV] = "yes please";
      expect(resolvePwlsValidationMode()).toBe("off");
    });
    it("reads the deployment default and lets the request override it", () => {
      process.env[PWLS_VALIDATION_ENV] = " Reject ";
      expect(resolvePwlsValidationMode()).toBe("reject");
      expect(resolvePwlsValidationMode("warn")).toBe("warn");
    });
  });

  describe("curve descriptor extraction", () => {
    it("reads WITSML 1.4.1 logCurveInfo mnemonic + unit and the service company", () => {
      const xml = LOG_141([["DEPT", "ft"], ["GR", "GAPI"], ["RILD", "OHMM"]], "Cornish Wireline");
      expect(extractCurveDescriptors(xml)).toEqual([
        { mnemonic: "DEPT", uom: "ft" },
        { mnemonic: "GR", uom: "GAPI" },
        { mnemonic: "RILD", uom: "OHMM" }
      ]);
      expect(extractServiceCompany(xml)).toBe("Cornish Wireline");
    });
    it("reads WITSML 2.1 Index/Channel Mnemonic + Uom and LoggingCompanyName", () => {
      expect(extractCurveDescriptors(CHANNELSET_21)).toEqual([
        { mnemonic: "DEPTH", uom: "m" },
        { mnemonic: "GR", uom: "gAPI" },
        { mnemonic: "POR(DEN)", uom: "%" }
      ]);
      expect(extractServiceCompany(CHANNELSET_21)).toBe("Halliburton");
    });
    it("returns nothing for objects without curves", () => {
      expect(extractCurveDescriptors("<Well uuid='x'><Citation/></Well>")).toEqual([]);
      expect(extractServiceCompany("<Well uuid='x'/>")).toBeUndefined();
    });
  });

  describe("guard modes (single bundled vendor)", () => {
    const curves = [
      { mnemonic: "GR", uom: "gAPI" },
      { mnemonic: "POR(DEN)", uom: "%" },
      { mnemonic: "RES(DI)", uom: "OHM-M" },
      { mnemonic: "GR", uom: "gAPI" } // duplicate, must be deduplicated
    ];
    const ctx = { route: "import/witsml", dataspace: "test/pwls" };

    it("off: no lookup at all", () => {
      const out = guardCurvesForIngest(curves, "off", ctx);
      expect(out).toEqual({ mode: "off", warnings: [], unknownMnemonics: [], ambiguousMnemonics: [] });
    });

    it("warn: reports the unknown mnemonics but does not throw", () => {
      const out = guardCurvesForIngest(curves, "warn", ctx);
      expect(out.mode).toBe("warn");
      expect(out.unknownMnemonics).toEqual(["POR(DEN)", "RES(DI)"]);
      expect(out.ambiguousMnemonics).toEqual([]);
      expect(out.summary?.total).toBe(3);
      expect(out.summary?.resolved).toBe(1);
      expect(out.warnings.some(w => w.includes("'POR(DEN)' not found"))).toBe(true);
    });

    it("reject: 422 carrying the offending mnemonic(s) and the per-curve results", () => {
      let caught: unknown;
      try {
        guardCurvesForIngest(curves, "reject", ctx);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(UnprocessableEntityException);
      const body = (caught as UnprocessableEntityException).getResponse() as Record<string, unknown>;
      expect(body.statusCode).toBe(422);
      expect(body.unknownMnemonics).toEqual(["POR(DEN)", "RES(DI)"]);
      expect(String(body.message)).toContain("POR(DEN), RES(DI)");
      expect(Array.isArray(body.results)).toBe(true);
    });

    it("reject: fully resolved curves pass", () => {
      const out = guardCurvesForIngest([{ mnemonic: "GR" }, { mnemonic: "RHOB", uom: "g/cm3" }], "reject", ctx);
      expect(out.unknownMnemonics).toEqual([]);
      expect(out.summary?.unresolved).toBe(0);
    });
  });

  describe("multi-vendor catalogs (loaded in the test only, nothing bundled)", () => {
    beforeAll(() => {
      loadVendorCatalog(HALLIBURTON);
      loadVendorCatalog(BAKER);
    });
    afterAll(() => {
      unloadVendorCatalog(HALLIBURTON["Company Name"]);
      unloadVendorCatalog(BAKER["Company Name"]);
      expect(getLoadedVendors()).toEqual(["Schlumberger"]);
    });

    it("keeps catalogs per vendor; later vendors never shadow earlier ones", () => {
      expect(getLoadedVendors()).toEqual(["Schlumberger", "Halliburton Logging", "Baker Hughes Inteq"]);
      expect(getMnemonicMatch("RHOB")).toMatchObject({ property: "bulk density", matchedVia: "vendor" });
      expect(getMnemonicMatch("RHOB").candidates).toBeUndefined();
    });

    it("accepts both catalog column spellings (Property Kind / Quantity Class)", () => {
      expect(getMnemonicMatch("MI")).toMatchObject({
        property: "electric current",
        matchedVia: "vendor",
        vendor: "Baker Hughes Inteq"
      });
    });

    it("resolves vendor hints by name, code and prefix", () => {
      expect(resolveVendorHint("Halliburton")).toBe("Halliburton Logging");
      expect(resolveVendorHint("halliburton logging")).toBe("Halliburton Logging");
      expect(resolveVendorHint(15)).toBe("Baker Hughes Inteq");
      expect(resolveVendorHint("SLB")).toBeUndefined();
      expect(resolveVendorHint("Cornish Wireline")).toBeUndefined();
      // a prefix shared by several loaded vendors is not a hint (never first-wins)
      expect(resolveVendorHint("Baker")).toBe("Baker Hughes Inteq");
      loadVendorCatalog({ schemaVersion: "4.0", "Company Name": "Baker Test", "Company Code": 9998, data: [] });
      try {
        expect(resolveVendorHint("Baker")).toBeUndefined();
        expect(resolveVendorHint("Baker Test")).toBe("Baker Test");
      } finally {
        unloadVendorCatalog("Baker Test");
      }
    });

    it("CCL: no hint -> ambiguous with candidates and no common ancestor", () => {
      const m = getMnemonicMatch("CCL");
      expect(m.matchedVia).toBe("ambiguous");
      expect(m.property).toBeUndefined();
      expect(m.candidates?.map(c => [c.vendor, c.property])).toEqual([
        ["Schlumberger", "casing collar locator"],
        ["Halliburton Logging", "electric potential"],
        ["Baker Hughes Inteq", "electric potential"]
      ]);
      expect(getPropertyFromMnemonic("CCL")).toBeUndefined();
    });

    it("TEMP: no hint -> ambiguous but resolved to the common PWLS ancestor", () => {
      const m = getMnemonicMatch("TEMP");
      expect(m.matchedVia).toBe("ambiguous");
      expect(m.property).toBe("temperature");
      expect(getPropertyFromMnemonic("TEMP")).toBe("temperature");
    });

    it("a vendor hint settles the collision deterministically", () => {
      expect(getMnemonicMatch("CCL", { vendor: "Schlumberger" })).toMatchObject({
        property: "casing collar locator",
        matchedVia: "vendor",
        vendor: "Schlumberger",
        disambiguatedBy: "vendor"
      });
      expect(getMnemonicMatch("CCL", { vendor: "Halliburton" })).toMatchObject({
        property: "electric potential",
        vendor: "Halliburton Logging",
        disambiguatedBy: "vendor"
      });
      // a vendor that has no row for the mnemonic falls back to the hint-less rule
      expect(getMnemonicMatch("MI", { vendor: "Halliburton" })).toMatchObject({
        property: "electric current",
        vendor: "Baker Hughes Inteq"
      });
    });

    it("a unit hint drops dimensionally incompatible candidates", () => {
      expect(getMnemonicMatch("CCL", { uom: "mV" })).toMatchObject({
        property: "electric potential",
        disambiguatedBy: "uom"
      });
      // unit compatible with every candidate: still ambiguous
      expect(getMnemonicMatch("TEMP", { uom: "degF" }).matchedVia).toBe("ambiguous");
    });

    it("validateCurves: ambiguous curves warn but are never 'unknown'", () => {
      const s = validateCurves([{ mnemonic: "CCL", uom: "CPS" }, { mnemonic: "TEMP", uom: "DEG F" }]);
      const [ccl, temp] = s.results;
      expect(ccl.matchedVia).toBe("ambiguous");
      expect(ccl.candidates?.length).toBe(3);
      expect(isUnknownCurve(ccl)).toBe(false);
      expect(ccl.warnings?.[0]).toMatch(/ambiguous across loaded vendor catalogs/);
      expect(ccl.warnings?.[0]).toContain("Schlumberger: casing collar locator (unitless)");
      expect(temp.property).toBe("temperature");
      expect(temp.knownProperty).toBe(true);
      expect(temp.warnings?.[0]).toContain("common PWLS ancestor 'temperature'");
    });

    it("validateCurves: the request-level vendor hint applies to every curve", () => {
      const s = validateCurves([{ mnemonic: "CCL" }, { mnemonic: "GR" }], { vendor: "Baker Hughes" });
      expect(s.results[0]).toMatchObject({ property: "electric potential", vendor: "Baker Hughes Inteq" });
      expect(s.results[1]).toMatchObject({ property: "gamma ray", vendor: "Baker Hughes Inteq" });
      expect(s.unresolved).toBe(0);
    });

    it("guard: ambiguous curves never reject; the service company is the vendor hint", () => {
      const noHint = guardCurvesForIngest([{ mnemonic: "CCL" }, { mnemonic: "GR" }], "reject", { route: "t" });
      expect(noHint.unknownMnemonics).toEqual([]);
      expect(noHint.ambiguousMnemonics).toEqual(["CCL"]);

      const hinted = guardCurvesForIngest([{ mnemonic: "CCL" }], "reject", { route: "t", vendor: "Halliburton" });
      expect(hinted.ambiguousMnemonics).toEqual([]);
      expect(hinted.vendor).toBe("Halliburton");
      expect(hinted.summary?.results[0].property).toBe("electric potential");
    });

    it("unit conflicts flagged in the Kansas study come back unitCompatible=false with both classes named", () => {
      // MI with a resistivity unit vs the Baker Hughes 'electric current' row
      const mi = validateCurves([{ mnemonic: "MI", uom: "OHM-M" }]).results[0];
      expect(mi.property).toBe("electric current");
      expect(mi.unitCompatible).toBe(false);
      expect(mi.warnings?.[0]).toMatch(/OHM-M.*electric current/);
      expect(isUnknownCurve(mi)).toBe(false);

      // every flagged (name, unit) pair whose catalog row is loaded here must get
      // an explicit verdict: ambiguous, or a recognized unit checked against the
      // quantity class. DTEMP/'DEG F' is the one pair the study flagged on label
      // grounds only - dimensionally it IS temperature, so it verifies as compatible.
      const flagged = kansas.possibleUnitConflicts.filter(c =>
        c.catalogues.some(v => ["Baker_Hughes", "Halliburton"].includes(v))
      );
      expect(flagged.length).toBeGreaterThan(0);
      const verdicts = flagged.map(c => {
        const r = validateCurves([{ mnemonic: c.name, uom: c.unit }]).results[0];
        return { name: c.name, unit: c.unit, via: r.matchedVia, unitCompatible: r.unitCompatible };
      });
      for (const v of verdicts) {
        expect(v.via === "ambiguous" || typeof v.unitCompatible === "boolean").toBe(true);
      }
      expect(verdicts.filter(v => v.unitCompatible === true)).toEqual([
        { name: "DTEMP", unit: "DEG F", via: "vendor", unitCompatible: true }
      ]);
    });

    it("re-loading a vendor is idempotent (adds nothing, no duplicate vendor)", () => {
      const n = loadVendorCatalog(HALLIBURTON);
      expect(n).toBe(0);
      expect(getLoadedVendors().filter(v => v === "Halliburton Logging")).toHaveLength(1);
    });
  });

  describe("Kansas LAS corpus (516 curve names, bundled SLB catalog only)", () => {
    const curves = kansas.curves.map(c => ({ mnemonic: c.name, uom: c.units[0] }));

    it("locks the resolution tiers so catalog/alias changes are visible", () => {
      const s = validateCurves(curves);
      const byTier = new Map<string, number>();
      for (const r of s.results) byTier.set(r.matchedVia ?? "none", (byTier.get(r.matchedVia ?? "none") ?? 0) + 1);
      const tiers = Object.fromEntries([...byTier].sort());
      expect(s.total).toBe(516);
      // Petroniq's upper bound: 268 of 516 names have a primary-field match in
      // at least one of eight catalogs; with SLB alone we resolve the share below.
      expect(tiers).toEqual({ alias: 1, none: 342, property: 1, vendor: 167, "vendor-ci": 5 });
      expect(s.resolved).toBe(174);
      expect(s.results.filter(isUnknownCurve)).toHaveLength(342);
    });

    it("the most frequent unresolved names are the ones petroniq reported", () => {
      const s = validateCurves(curves);
      const unresolved = new Set(s.results.filter(isUnknownCurve).map(r => r.mnemonic));
      for (const name of ["POR(DEN)", "RES(DI)", "ABHV"]) expect(unresolved.has(name)).toBe(true);
      for (const name of ["GR", "SP", "RHOB", "RILD"]) expect(unresolved.has(name)).toBe(false);
    });
  });
});
