// ─── PWLS curve validation (single canonicalisation choke-point) ─────────────
//
// `validateCurves` is the one place that turns a list of curve descriptors
// (mnemonic + optional UoM) into PWLS resolution results. It backs the
// stateless `POST /pwls/validate` route AND the ingest-time guard used by the
// store paths (WITSML today; LAS/DLIS when they get a store route), so both
// answer identically for the same curves.
//
// Ingest policy is opt-in and preserves existing semantics by default:
//   RDMS_PWLS_VALIDATION=off     (default) store as before, no PWLS lookup
//   RDMS_PWLS_VALIDATION=warn    store, log a structured warning per unknown
//                                mnemonic and echo them in the response
//   RDMS_PWLS_VALIDATION=reject  HTTP 422 listing the unknown mnemonic(s);
//                                nothing is written
// A request may override the deployment default via its own `pwlsValidation`
// field (see `resolvePwlsValidationMode`).

import { UnprocessableEntityException } from "@nestjs/common";

import {
  getMnemonicMatch,
  getPropertyTypeIdForProperty,
  getQuantityClassForProperty,
  isKnownPwlsProperty
} from "../jsonTypes/PwlsCurveCatalog";
import type {
  MnemonicDisambiguation,
  MnemonicMatchVia,
  PwlsVendorMapping
} from "../jsonTypes/PwlsCurveCatalog";
import { normalizeUnit } from "../jsonTypes/PwlsUnits";
import logging from "../common/Logging";

const logger = logging.getLogger("EtpClient");

export const PWLS_VALIDATION_MODES = ["off", "warn", "reject"] as const;
export type PwlsValidationMode = (typeof PWLS_VALIDATION_MODES)[number];

export const PWLS_VALIDATION_ENV = "RDMS_PWLS_VALIDATION";

export interface CurveDescriptor {
  mnemonic: string;
  uom?: string;
}

/** Request-level context shared by every curve of one validation. */
export interface CurveValidationOptions {
  /** Vendor hint (logging service company) settling multi-vendor collisions. */
  vendor?: string;
}

export interface CurveValidationResult {
  mnemonic: string;
  property?: string;
  quantityClass?: string;
  propertyTypeId?: string;
  knownProperty: boolean;
  mnemonicResolved: boolean;
  matchedVia?: MnemonicMatchVia;
  alias?: string;
  vendor?: string;
  candidates?: PwlsVendorMapping[];
  disambiguatedBy?: MnemonicDisambiguation;
  canonicalUom?: string;
  unitCompatible?: boolean;
  conversionFactor?: number;
  warnings?: string[];
}

export interface CurveValidationSummary {
  total: number;
  resolved: number;
  unresolved: number;
  withWarnings: number;
  results: CurveValidationResult[];
}

export function isPwlsValidationMode(v: unknown): v is PwlsValidationMode {
  return (
    typeof v === "string" &&
    (PWLS_VALIDATION_MODES as readonly string[]).includes(v)
  );
}

/**
 * Effective ingest policy: an explicit per-request override wins, else the
 * deployment default from `RDMS_PWLS_VALIDATION`, else `off`.
 * Unknown env values fall back to `off` (never silently reject).
 */
export function resolvePwlsValidationMode(
  override?: PwlsValidationMode
): PwlsValidationMode {
  if (override) return override;
  const env = process.env[PWLS_VALIDATION_ENV]?.trim().toLowerCase();
  return isPwlsValidationMode(env) ? env : "off";
}

function describeCandidates(candidates: PwlsVendorMapping[]): string {
  return candidates
    .map(c => `${c.vendor}: ${c.property}${c.quantityClass ? ` (${c.quantityClass})` : ""}`)
    .join("; ");
}

function validateCurve(
  entry: CurveDescriptor,
  options: CurveValidationOptions
): CurveValidationResult {
  if (!entry.mnemonic || typeof entry.mnemonic !== "string") {
    return {
      mnemonic: entry.mnemonic ?? "",
      knownProperty: false,
      mnemonicResolved: false,
      warnings: ["Invalid or missing mnemonic"]
    };
  }

  const result: CurveValidationResult = {
    mnemonic: entry.mnemonic,
    knownProperty: false,
    mnemonicResolved: false
  };
  const warnings: string[] = [];

  // Resolve mnemonic + record which lookup tier matched (§6.4 audit trail)
  const match = getMnemonicMatch(entry.mnemonic, {
    vendor: options.vendor,
    uom: entry.uom
  });
  result.matchedVia = match.matchedVia;
  result.alias = match.alias;
  result.vendor = match.vendor;
  result.candidates = match.candidates;
  result.disambiguatedBy = match.disambiguatedBy;
  if (match.property) {
    const property = match.property;
    result.mnemonicResolved =
      match.matchedVia === "vendor" ||
      match.matchedVia === "vendor-ci" ||
      match.matchedVia === "alias";
    result.property = property;
    result.quantityClass = getQuantityClassForProperty(property);
    result.propertyTypeId = getPropertyTypeIdForProperty(property);
    result.knownProperty = isKnownPwlsProperty(property);
  }
  if (match.matchedVia === "ambiguous" && match.candidates) {
    warnings.push(
      `Mnemonic '${entry.mnemonic}' is ambiguous across loaded vendor catalogs` +
        ` (${describeCandidates(match.candidates)})` +
        (match.property
          ? `; resolved to common PWLS ancestor '${match.property}'`
          : "; no common PWLS ancestor") +
        ". Pass a vendor hint or a unit to settle it."
    );
  }

  // UOM normalization + dimensional compatibility check (§6.4 unit normalization)
  const dimensionSource = result.quantityClass ?? result.property;
  if (entry.uom && dimensionSource) {
    // Vendor rows without a quantity class (e.g. Baker Hughes COMP) still carry a
    // PWLS property whose name may itself be a known class ("reservoir fluid
    // compressibility"); use it as the dimension source of last resort.
    const norm = normalizeUnit(entry.uom, dimensionSource);
    result.canonicalUom = norm.canonicalUom;
    result.unitCompatible = norm.compatible;
    result.conversionFactor = norm.factor;
    if (norm.compatible === false) {
      warnings.push(norm.note);
    } else if (!norm.recognized) {
      warnings.push(norm.note);
    } else if (norm.compatible === true && !norm.isCanonical) {
      warnings.push(norm.note);
    }
  } else if (!result.property && match.matchedVia !== "ambiguous") {
    warnings.push(
      `Mnemonic '${entry.mnemonic}' not found in PWLS catalog or loaded vendor catalogs`
    );
  }
  if (warnings.length > 0) result.warnings = warnings;
  return result;
}

/** Validate curve descriptors against the PWLS catalog + loaded vendor catalogs. */
export function validateCurves(
  curves: CurveDescriptor[],
  options: CurveValidationOptions = {}
): CurveValidationSummary {
  const results = curves.map(c => validateCurve(c, options));
  const resolved = results.filter(
    r => r.mnemonicResolved || r.knownProperty
  ).length;
  const withWarnings = results.filter(r => (r.warnings?.length ?? 0) > 0).length;
  return {
    total: results.length,
    resolved,
    unresolved: results.length - resolved,
    withWarnings,
    results
  };
}

/**
 * A curve is "unknown" when neither the mnemonic nor a property name resolved.
 * An ambiguous multi-vendor hit is NOT unknown: it is a warning, never a reject.
 */
export function isUnknownCurve(r: CurveValidationResult): boolean {
  return !r.mnemonicResolved && !r.knownProperty && r.matchedVia !== "ambiguous";
}

export interface IngestGuardOutcome {
  mode: PwlsValidationMode;
  /** Vendor hint applied to the lookup (service company), if any. */
  vendor?: string;
  /** Human-readable warnings (unknown mnemonics + UoM notes); empty in `off` mode. */
  warnings: string[];
  unknownMnemonics: string[];
  /** Mnemonics that several loaded vendors map differently (warning only). */
  ambiguousMnemonics: string[];
  summary?: CurveValidationSummary;
}

/**
 * Ingest-time guard. Deduplicates descriptors by mnemonic, validates them and
 * applies the policy:
 *  - `off`    -> no lookup, empty outcome
 *  - `warn`   -> structured warning log per unknown mnemonic, outcome echoed
 *  - `reject` -> 422 with the offending mnemonic(s) and the full per-curve results
 * Ambiguous and unit-incompatible curves are reported in `warnings` in both
 * active modes but never cause a reject.
 */
export function guardCurvesForIngest(
  curves: CurveDescriptor[],
  mode: PwlsValidationMode,
  context: { route: string; dataspace?: string; vendor?: string }
): IngestGuardOutcome {
  if (mode === "off" || curves.length === 0) {
    return { mode, warnings: [], unknownMnemonics: [], ambiguousMnemonics: [] };
  }

  const byMnemonic = new Map<string, CurveDescriptor>();
  for (const c of curves) {
    if (c.mnemonic && !byMnemonic.has(c.mnemonic)) byMnemonic.set(c.mnemonic, c);
  }
  const summary = validateCurves([...byMnemonic.values()], { vendor: context.vendor });
  const unknownMnemonics = summary.results
    .filter(isUnknownCurve)
    .map(r => r.mnemonic);
  const ambiguousMnemonics = summary.results
    .filter(r => r.matchedVia === "ambiguous")
    .map(r => r.mnemonic);
  const warnings = summary.results.flatMap(r => r.warnings ?? []);

  if (unknownMnemonics.length > 0 || ambiguousMnemonics.length > 0) {
    logger.warn(
      JSON.stringify({
        event: "pwls.curve_validation",
        route: context.route,
        dataspace: context.dataspace,
        vendor: context.vendor,
        mode,
        unknownMnemonics,
        ambiguousMnemonics,
        total: summary.total,
        unresolved: summary.unresolved
      })
    );
    if (mode === "reject" && unknownMnemonics.length > 0) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        error: "Unprocessable Entity",
        message: `PWLS validation rejected ${unknownMnemonics.length} unknown mnemonic(s): ${unknownMnemonics.join(", ")}`,
        unknownMnemonics,
        ambiguousMnemonics,
        results: summary.results
      });
    }
  }

  return { mode, vendor: context.vendor, warnings, unknownMnemonics, ambiguousMnemonics, summary };
}
