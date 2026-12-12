import PwlsPropertiesData from "./PwlsProperties.json";
import PwlsVendorSLB from "./PwlsVendorCatalogSLB.json";
import { getPropertyTypeIDFromResqmlAlias } from "./PropertyTypes";
import { normalizeUnit } from "./PwlsUnits";

/**
 * PWLS v4.0 Curve Catalog integration for RDDMS.
 *
 * Provides lookup of PWLS standard properties and their QuantityClass,
 * plus resolution of curve mnemonics to PWLS properties when a vendor
 * catalog is loaded.
 *
 * Default: Schlumberger catalog (30,201 mnemonics) auto-loaded at startup.
 * Additional vendor catalogs can be loaded via `loadVendorCatalog()` or
 * the REST endpoint `PUT /vocab/pwls`.
 *
 * Hierarchy note: PWLS v4 replaces the legacy PWLS v2 two-tier
 * `LogCurveMainFamily -> LogCurveFamily` taxonomy with a single recursive
 * `PropertyKind` tree (surfaced in OSDU as `PropertyType.ParentPropertyTypeID`).
 * The vendor-neutral ancestry is therefore walked via `parent` /
 * `getPropertyHierarchy()` here - not via the deprecated family record types.
 * Parent lineage is regenerated from the official EML2.3 dictionary by
 * `devops/scripts/generate_pwls_properties.py`.
 *
 * Source: https://community.opengroup.org/energistics/pwls-curve-catalog
 * License: Apache-2.0
 */

interface PwlsPropertyEntry {
  property: string;
  quantityClass: string;
  /** Parent PWLS property name (from the EML2.3 PropertyKind Parent tree). */
  parent?: string;
  /** Parent OSDU PropertyType UUID. */
  parentPropertyTypeId?: string;
}

interface PwlsPropertiesJson {
  schemaVersion: string;
  source: string;
  license: string;
  lastUpdated: string;
  properties: PwlsPropertyEntry[];
}

/**
 * A vendor `curve_mappings.json` row. The pwls-curve-catalog repository has
 * shipped two spellings of the same columns (`Property` / `Curve Unit Quantity
 * Class` in the 2025 SLB export, `Property Kind` / `Quantity Class` in the
 * 2026 catalogs); both are accepted via {@link VENDOR_ROW_KEYS}.
 */
export interface PwlsVendorCatalogRow {
  "Curve Mnemonic": string;
  Property?: string;
  "Property Kind"?: string;
  "Curve Unit Quantity Class"?: string;
  "Quantity Class"?: string;
  "LIS Curve Mnemonic"?: string | null;
  "Curve Description"?: string;
}

export interface PwlsVendorCatalog {
  schemaVersion: string;
  "Company Code": number;
  "Company Name": string;
  data: PwlsVendorCatalogRow[];
}

/** Column aliases per logical field, first present key wins. */
const VENDOR_ROW_KEYS = {
  property: ["Property", "Property Kind"],
  quantityClass: ["Curve Unit Quantity Class", "Quantity Class"]
} as const satisfies Record<string, readonly (keyof PwlsVendorCatalogRow)[]>;

function rowField(
  row: PwlsVendorCatalogRow,
  field: keyof typeof VENDOR_ROW_KEYS
): string | undefined {
  for (const key of VENDOR_ROW_KEYS[field]) {
    const v = row[key];
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return undefined;
}

// --- Static property lookup (bundled, 875 PWLS v4 properties) ---

const propertiesJson = PwlsPropertiesData as PwlsPropertiesJson;

/** Map: lowercase property name → entry */
const propertyMap = new Map<string, PwlsPropertyEntry>();
for (const entry of propertiesJson.properties) {
  propertyMap.set(entry.property.toLowerCase(), entry);
}

/** Set of all known PWLS property names (lowercase) */
export const PwlsPropertyNames = new Set(propertyMap.keys());

/**
 * Get the EML QuantityClass for a PWLS property name.
 * @param property - PWLS property name (case-insensitive)
 */
export function getQuantityClassForProperty(
  property: string
): string | undefined {
  return propertyMap.get(property.toLowerCase())?.quantityClass;
}

/**
 * Resolve a PWLS property name through the shared PropertyType manifest.
 * @param property - PWLS property name (case-insensitive)
 */
export function getPropertyTypeIdForProperty(
  property: string
): string | undefined {
  const canonicalProperty = propertyMap.get(property.toLowerCase())?.property ?? property;
  return getPropertyTypeIDFromResqmlAlias(canonicalProperty) || undefined;
}

/**
 * Check if a string is a known PWLS v4 property name.
 */
export function isKnownPwlsProperty(property: string): boolean {
  return propertyMap.has(property.toLowerCase());
}

/** A single node in a PWLS property ancestry chain. */
export interface PwlsHierarchyNode {
  property: string;
  propertyTypeId?: string;
  quantityClass: string;
}

/**
 * Get the immediate parent PWLS property name for a property.
 *
 * PWLS v4 replaces the legacy v2 "Main Family / Family" two-tier taxonomy with
 * a single recursive PropertyKind tree. Walk this repeatedly (or use
 * {@link getPropertyHierarchy}) to obtain the full vendor-neutral ancestry.
 *
 * @param property - PWLS property name (case-insensitive)
 * @returns Parent property name, or undefined for top-level properties.
 */
export function getParentProperty(property: string): string | undefined {
  return propertyMap.get(property.toLowerCase())?.parent;
}

/**
 * Get the OSDU PropertyType UUID of the immediate parent property.
 *
 * @param property - PWLS property name (case-insensitive)
 */
export function getParentPropertyTypeId(property: string): string | undefined {
  return propertyMap.get(property.toLowerCase())?.parentPropertyTypeId;
}

/**
 * Resolve the full vendor-neutral ancestry for a PWLS property, from the
 * property itself up towards the root (e.g. `bulk density` -> `density`).
 *
 * The abstract root `property` is not included. Depth is variable (PWLS v4 is a
 * recursive tree, not a fixed 3-tier `MainFamily -> Family -> Type` model).
 *
 * @param property - PWLS property name (case-insensitive)
 * @returns Ancestry chain (self first), or empty array if unknown.
 */
export function getPropertyHierarchy(property: string): PwlsHierarchyNode[] {
  const chain: PwlsHierarchyNode[] = [];
  const seen = new Set<string>();
  let name: string | undefined = property.toLowerCase();
  while (name && !seen.has(name)) {
    const entry = propertyMap.get(name);
    if (!entry) break;
    seen.add(name);
    chain.push({
      property: entry.property,
      propertyTypeId: getPropertyTypeIdForProperty(entry.property),
      quantityClass: entry.quantityClass
    });
    name = entry.parent?.toLowerCase();
  }
  return chain;
}

// --- Vendor mnemonic catalog ---

/** One vendor's mapping for one mnemonic. */
export interface PwlsVendorMapping {
  /** `Company Name` of the catalog the row came from. */
  vendor: string;
  /** Mnemonic as spelled in that catalog. */
  mnemonic: string;
  /** PWLS property (kind) name. */
  property: string;
  /** Quantity class declared by the vendor row (may differ from the PWLS property's). */
  quantityClass?: string;
}

interface VendorCatalogState {
  code: number;
  /** Exact-case mnemonic → mapping (one row per spelling per vendor). */
  byMnemonic: Map<string, PwlsVendorMapping>;
}

/** Loaded catalogs keyed by `Company Name` (insertion order = load order). */
const vendorCatalogs = new Map<string, VendorCatalogState>();

/** Cross-vendor index: UPPERCASE mnemonic → every vendor mapping for it. */
const mnemonicIndex = new Map<string, PwlsVendorMapping[]>();

function rebuildMnemonicIndex(): void {
  mnemonicIndex.clear();
  for (const state of vendorCatalogs.values()) {
    for (const mapping of state.byMnemonic.values()) {
      const key = mapping.mnemonic.toUpperCase();
      const list = mnemonicIndex.get(key);
      if (list) list.push(mapping);
      else mnemonicIndex.set(key, [mapping]);
    }
  }
}

/**
 * Load a PWLS v4 vendor curve catalog JSON.
 *
 * Catalogs are kept **per vendor**: loading a second vendor never shadows the
 * first, and re-loading a vendor (same `Company Name`) is additive and
 * idempotent (existing rows win; use {@link unloadVendorCatalog} to drop one).
 * A mnemonic mapped by several vendors to different properties is reported as
 * ambiguous by {@link getMnemonicMatch} unless a vendor or unit hint settles it.
 *
 * @param catalog - Parsed vendor curve_mappings.json content
 * @returns Number of mnemonics newly added for this vendor (0 on a pure re-load)
 */
export function loadVendorCatalog(catalog: PwlsVendorCatalog): number {
  const vendor = catalog["Company Name"];
  const existing = vendorCatalogs.get(vendor);
  const byMnemonic = existing?.byMnemonic ?? new Map<string, PwlsVendorMapping>();
  let added = 0;
  for (const row of catalog.data) {
    const mnemonic = row["Curve Mnemonic"]?.trim();
    const property = rowField(row, "property");
    if (!mnemonic || !property || byMnemonic.has(mnemonic)) continue;
    byMnemonic.set(mnemonic, {
      vendor,
      mnemonic,
      property,
      quantityClass: rowField(row, "quantityClass")
    });
    added++;
  }
  vendorCatalogs.set(vendor, { code: catalog["Company Code"] ?? existing?.code, byMnemonic });
  rebuildMnemonicIndex();
  return added;
}

/** Normalise a vendor name / hint for comparison (lowercase alphanumerics). */
function vendorKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Resolve a vendor hint (a `Company Name`, a `Company Code`, or a prefix such
 * as `Halliburton` for `Halliburton Logging`) to the loaded vendor name.
 * Unknown hints return undefined; callers then fall back to the hint-less rule.
 */
export function resolveVendorHint(hint?: string | number): string | undefined {
  if (hint === undefined || hint === null || hint === "") return undefined;
  if (typeof hint === "number") {
    for (const [name, state] of vendorCatalogs) if (state.code === hint) return name;
    return undefined;
  }
  const key = vendorKey(hint);
  if (!key) return undefined;
  for (const name of vendorCatalogs.keys()) if (vendorKey(name) === key) return name;
  // Prefix match either way (`Halliburton` ~ `Halliburton Logging`), but only
  // when it is unique among the loaded vendors - never first-wins.
  const byPrefix = [...vendorCatalogs.keys()].filter(name => {
    const k = vendorKey(name);
    return k.startsWith(key) || key.startsWith(k);
  });
  return byPrefix.length === 1 ? byPrefix[0] : undefined;
}

/**
 * Curated intuitive-alias → canonical PWLS property map.
 *
 * Covers common, unambiguous curve spellings that are NOT present in the vendor
 * mnemonic catalog but map 1:1 to a standard PWLS v4 property. Each target was
 * verified to resolve via `/vocab/pwls?mnemonic=` (e.g. `INCL`→hole deviation,
 * `x coordinate`→x coordinate). Keep this list conservative: only add aliases
 * with a single obvious canonical meaning.
 */
const intuitiveAliasMap = new Map<string, string>([
  ["INC", "hole deviation"],       // inclination; canonical mnemonics INCL/DEVI/GDEV
  ["INCLINATION", "hole deviation"],
  ["INCL", "hole deviation"],
  ["DEVI", "hole deviation"],      // common directional-survey spelling
  ["AZM", "hole azimuth"],         // canonical mnemonic HAZI
  ["AZI", "hole azimuth"],
  ["AZIMUTH", "hole azimuth"],
  ["HAZI", "hole azimuth"],
  ["EAST", "x coordinate"],        // projected easting → PWLS "x coordinate"
  ["EASTING", "x coordinate"],
  ["NORTH", "y coordinate"],       // projected northing → PWLS "y coordinate"
  ["NORTHING", "y coordinate"],
  ["TVD", "true vertical depth"],  // true vertical depth
  ["TVDSS", "true vertical depth"],
  ["CAL", "caliper"],              // caliper
  ["CALI", "caliper"],
  ["T2_DIST", "transverse relaxation time"], // NMR T2 distribution bins
  ["T2DIST", "transverse relaxation time"],
  ["DOD", "radius"],               // depth-of-detection envelope → length "radius"
  ["PORO", "porosity"],            // modelled/geocellular porosity grid (not in vendor catalog)
  ["KLOGH", "horizontal permeability"], // horizontal-permeability log/model (Petrel/Eclipse KLOGH)
  ["NTG", "net gross thickness ratio"], // net-to-gross ratio
  ["SW_ECL", "water saturation"]   // Eclipse water-saturation grid
]);

/**
 * How a mnemonic was matched to its canonical PWLS property.
 * `ambiguous` = several loaded vendors map the mnemonic to different
 * properties and no hint settled it; `property` is then the closest common
 * PWLS ancestor (if any) and `candidates` lists the alternatives.
 */
export type MnemonicMatchVia =
  | "vendor"
  | "vendor-ci"
  | "alias"
  | "property"
  | "ambiguous"
  | "none";

/** What settled a multi-vendor collision. */
export type MnemonicDisambiguation = "vendor" | "uom";

/** Optional hints for {@link getMnemonicMatch}. */
export interface MnemonicMatchOptions {
  /** Vendor hint (service company name / code); see {@link resolveVendorHint}. */
  vendor?: string | number;
  /** Declared unit of the curve; used to drop dimensionally incompatible candidates. */
  uom?: string;
}

/** Resolution provenance for a single mnemonic. */
export interface MnemonicMatch {
  /** Canonical PWLS property name, if resolved (common ancestor when ambiguous). */
  property?: string;
  /** Which lookup tier produced the match. */
  matchedVia: MnemonicMatchVia;
  /** The alias key that matched (only when matchedVia === "alias"). */
  alias?: string;
  /** Vendor whose row produced the match (vendor tiers only). */
  vendor?: string;
  /** Alternatives when several vendors disagree (ambiguous, or settled by a hint). */
  candidates?: PwlsVendorMapping[];
  /** Which hint settled a collision (absent when there was none). */
  disambiguatedBy?: MnemonicDisambiguation;
}

/** Distinct PWLS property names among mappings (case-insensitive). */
function distinctProperties(mappings: PwlsVendorMapping[]): string[] {
  const seen = new Map<string, string>();
  for (const m of mappings) {
    const k = m.property.toLowerCase();
    if (!seen.has(k)) seen.set(k, m.property);
  }
  return [...seen.values()];
}

/** Closest PWLS ancestor shared by all properties (self included), if any. */
function commonAncestor(properties: string[]): string | undefined {
  const chains = properties.map(p => getPropertyHierarchy(p).map(n => n.property.toLowerCase()));
  if (chains.some(c => c.length === 0)) return undefined;
  const [first, ...rest] = chains;
  return first.find(name => rest.every(c => c.includes(name)));
}

/**
 * Resolve a curve mnemonic AND report which lookup tier matched, so callers can
 * surface the chosen alias for auditability (PWLS §6.4 improvement).
 *
 * Tiers, in order: vendor catalogs (exact spelling preferred over
 * case-insensitive) → curated intuitive-alias map → the mnemonic already being
 * a PWLS property name.
 *
 * With several vendor catalogs loaded a mnemonic may map to different
 * properties. The rule is generic and data-driven:
 *  1. a `vendor` hint selects that vendor's row when it has one;
 *  2. else candidates whose vendor quantity class is dimensionally incompatible
 *     with the `uom` hint are dropped;
 *  3. if exactly one property remains it is the match; otherwise the result is
 *     `ambiguous` with `candidates` and `property` = closest common ancestor.
 */
export function getMnemonicMatch(
  mnemonic: string,
  options: MnemonicMatchOptions = {}
): MnemonicMatch {
  const upper = mnemonic.toUpperCase();
  const all = mnemonicIndex.get(upper) ?? [];
  if (all.length > 0) {
    const exact = all.filter(m => m.mnemonic === mnemonic);
    const pool = exact.length > 0 ? exact : all;
    const via: MnemonicMatchVia = exact.length > 0 ? "vendor" : "vendor-ci";

    const vendor = resolveVendorHint(options.vendor);
    const byVendor = vendor ? pool.filter(m => m.vendor === vendor) : [];
    if (byVendor.length > 0) {
      const hit = byVendor[0];
      const others = distinctProperties(pool).length > 1 ? pool : undefined;
      return {
        property: hit.property,
        matchedVia: via,
        vendor: hit.vendor,
        ...(others ? { candidates: others, disambiguatedBy: "vendor" } : {})
      };
    }

    const properties = distinctProperties(pool);
    if (properties.length === 1) {
      return { property: properties[0], matchedVia: via, vendor: pool[0].vendor };
    }

    if (options.uom) {
      const compatible = pool.filter(m => {
        const qc = m.quantityClass ?? getQuantityClassForProperty(m.property);
        return qc ? normalizeUnit(options.uom, qc).compatible === true : false;
      });
      const narrowed = distinctProperties(compatible);
      if (narrowed.length === 1) {
        return {
          property: narrowed[0],
          matchedVia: via,
          vendor: compatible[0].vendor,
          candidates: pool,
          disambiguatedBy: "uom"
        };
      }
    }

    return {
      property: commonAncestor(properties),
      matchedVia: "ambiguous",
      candidates: pool
    };
  }

  const alias = intuitiveAliasMap.get(upper);
  if (alias) return { property: alias, matchedVia: "alias", alias: upper };

  if (isKnownPwlsProperty(mnemonic)) {
    return { property: mnemonic.toLowerCase(), matchedVia: "property" };
  }
  return { matchedVia: "none" };
}


/**
 * Resolve a curve mnemonic to its PWLS property name.
 * Requires a vendor catalog to be loaded via `loadVendorCatalog()`.
 * For an unsettled multi-vendor collision this is the common PWLS ancestor
 * (or undefined when there is none); use {@link getMnemonicMatch} for details.
 *
 * @param mnemonic - Curve mnemonic (e.g., "NPHI", "GR", "DT")
 * @returns PWLS property name or undefined if not found
 */
export function getPropertyFromMnemonic(
  mnemonic: string,
  options?: MnemonicMatchOptions
): string | undefined {
  const match = getMnemonicMatch(mnemonic, options);
  return match.matchedVia === "property" ? undefined : match.property;
}

/**
 * Resolve a curve mnemonic to the OSDU PropertyType UUID.
 * Combines mnemonic→property→UUID lookup in one call.
 *
 * @param mnemonic - Curve mnemonic (e.g., "NPHI", "GR", "DT")
 * @returns OSDU PropertyType UUID or undefined
 */
export function getPropertyTypeIdFromMnemonic(
  mnemonic: string
): string | undefined {
  const property = getPropertyFromMnemonic(mnemonic);
  if (!property) return undefined;
  return getPropertyTypeIdForProperty(property);
}

/**
 * Resolve a curve mnemonic to the EML QuantityClass.
 *
 * @param mnemonic - Curve mnemonic (e.g., "NPHI", "GR", "DT")
 * @returns EML QuantityClass string or undefined
 */
export function getQuantityClassFromMnemonic(
  mnemonic: string
): string | undefined {
  const property = getPropertyFromMnemonic(mnemonic);
  if (!property) return undefined;
  return getQuantityClassForProperty(property);
}

/**
 * Get the number of loaded vendor mnemonics (rows summed over vendors).
 */
export function getLoadedMnemonicCount(): number {
  let n = 0;
  for (const state of vendorCatalogs.values()) n += state.byMnemonic.size;
  return n;
}

/**
 * Get all loaded mnemonic → PWLS property mappings, in vendor load order.
 * Read-only snapshot for exports (e.g. the SKOS concept scheme); a mnemonic
 * mapped by several vendors appears once per vendor.
 */
export function getMnemonicEntries(): Array<[string, string]> {
  return getVendorMappings().map(m => [m.mnemonic, m.property]);
}

/** Every loaded vendor mapping (vendor load order, then catalog row order). */
export function getVendorMappings(): PwlsVendorMapping[] {
  const out: PwlsVendorMapping[] = [];
  for (const state of vendorCatalogs.values()) out.push(...state.byMnemonic.values());
  return out;
}

/**
 * Remove a loaded vendor catalog (by `Company Name`). Returns false when the
 * vendor was not loaded. Intended for tests and catalog administration.
 */
export function unloadVendorCatalog(vendor: string): boolean {
  const removed = vendorCatalogs.delete(vendor);
  if (removed) rebuildMnemonicIndex();
  return removed;
}

/**
 * Get all known PWLS property names with their EML QuantityClass.
 * Read-only snapshot for exports.
 */
export function getPropertyEntries(): Array<{
  property: string;
  quantityClass: string;
}> {
  return [...propertyMap.values()].map(e => ({
    property: e.property,
    quantityClass: e.quantityClass
  }));
}

/**
 * Check if any vendor catalog has been loaded.
 */
export function hasVendorCatalog(): boolean {
  return mnemonicIndex.size > 0;
}

/**
 * Get list of loaded vendor names (load order).
 */
export function getLoadedVendors(): string[] {
  return [...vendorCatalogs.keys()];
}

/**
 * Get PWLS catalog status summary (for health/status endpoints).
 */
export function getPwlsStatus(): {
  properties: number;
  mnemonics: number;
  vendors: string[];
} {
  return {
    properties: propertyMap.size,
    mnemonics: getLoadedMnemonicCount(),
    vendors: getLoadedVendors()
  };
}

// --- Auto-load default vendor catalog (Schlumberger, 30,201 mnemonics) ---
loadVendorCatalog(PwlsVendorSLB as PwlsVendorCatalog);
