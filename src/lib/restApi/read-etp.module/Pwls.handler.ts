import {
    BadRequestException
    } from "@nestjs/common";

import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";

import { Allow, ArrayMaxSize, IsArray, IsOptional, IsString, MaxLength, ValidateNested } from "class-validator";
import { Type } from "class-transformer";
import type express from "express";


import {
  getPwlsStatus,
  getQuantityClassForProperty,
  getPropertyTypeIdForProperty,
  getPropertyEntries,
  getParentProperty,
  getParentPropertyTypeId,
  getPropertyHierarchy,
  loadVendorCatalog,
  getLoadedVendors,
  getLoadedMnemonicCount,
  getMnemonicMatch
} from "../../jsonTypes/PwlsCurveCatalog";
import type { MnemonicDisambiguation, MnemonicMatchVia, PwlsVendorCatalogRow, PwlsVendorMapping } from "../../jsonTypes/PwlsCurveCatalog";
import { validateCurves } from "../../validation/PwlsCurveValidation";
import {
  resolveRdfFormat
} from "./RdfSerialization";
import { serializeDocument } from "./RdfDocument";
import { buildPwlsSkosDocument } from "./RdfVocabulary";

// --- DTOs ---

export class PwlsStatusDto {
  @ApiProperty({ example: 875 })
  properties!: number;

  @ApiProperty({ example: 30201 })
  mnemonics!: number;

  @ApiProperty({ example: ["Schlumberger"] })
  vendors!: string[];
}

export class PwlsHierarchyNodeDto {
  @ApiProperty({ example: "bulk density" })
  property!: string;

  @ApiPropertyOptional({ example: "8cf38da3-e98e-4134-a186-1c6f562d6430" })
  propertyTypeId?: string;

  @ApiProperty({ example: "mass per volume" })
  quantityClass!: string;
}

const MATCHED_VIA_VALUES: MnemonicMatchVia[] = ["vendor", "vendor-ci", "alias", "property", "ambiguous", "none"];
const MATCHED_VIA_DESCRIPTION =
  "Which lookup tier produced the match (audit trail for §6.4 alias coverage). `ambiguous` = several loaded vendor " +
  "catalogs map the mnemonic to different properties and neither a vendor nor a unit hint settled it; `property` is then " +
  "the closest common PWLS ancestor (absent when there is none) and `candidates` lists the alternatives.";

/** One vendor's mapping for a mnemonic (returned in `candidates`). */
export class PwlsVendorCandidateDto {
  @ApiProperty({ example: "Halliburton Logging" })
  vendor!: string;

  @ApiProperty({ example: "CCL" })
  mnemonic!: string;

  @ApiProperty({ example: "electric potential" })
  property!: string;

  @ApiPropertyOptional({ example: "electric potential difference", description: "Quantity class declared by the vendor row" })
  quantityClass?: string;
}

export class PwlsResolveResultDto {
  @ApiProperty({ example: "RHOB", description: "The mnemonic that was looked up (or the property name when resolved by property)" })
  mnemonic!: string;

  @ApiPropertyOptional({ example: "bulk density" })
  property?: string;

  @ApiPropertyOptional({ example: "mass per volume" })
  quantityClass?: string;

  @ApiPropertyOptional({ example: "8cf38da3-e98e-4134-a186-1c6f562d6430", description: "OSDU PropertyType UUID of the resolved property" })
  propertyTypeId?: string;

  @ApiPropertyOptional({ example: "density", description: "Immediate parent PWLS property (v4 recursive tree)" })
  parent?: string;

  @ApiPropertyOptional({ example: "fd8a4e2e-63d7-43d9-926a-a23da337dc6c", description: "OSDU PropertyType UUID of the parent" })
  parentPropertyTypeId?: string;

  @ApiPropertyOptional({
    example: "vendor",
    enum: MATCHED_VIA_VALUES,
    description: MATCHED_VIA_DESCRIPTION
  })
  matchedVia?: MnemonicMatchVia;

  @ApiPropertyOptional({ example: "INC", description: "The intuitive-alias key that matched (only when matchedVia === 'alias'; e.g. INC → hole deviation)" })
  alias?: string;

  @ApiPropertyOptional({ example: "Schlumberger", description: "Vendor catalog whose row produced the match (vendor tiers only)" })
  vendor?: string;

  @ApiPropertyOptional({ type: [PwlsVendorCandidateDto], description: "Alternatives when several vendors disagree (ambiguous, or settled by a hint)" })
  candidates?: PwlsVendorMapping[];

  @ApiPropertyOptional({ enum: ["vendor", "uom"], description: "Which hint settled a multi-vendor collision" })
  disambiguatedBy?: MnemonicDisambiguation;

  @ApiProperty({ example: true })
  resolved!: boolean;

  @ApiPropertyOptional({
    type: [PwlsHierarchyNodeDto],
    description: "Only with include=hierarchy: ancestry from the property itself up towards the root (abstract 'property' root omitted)"
  })
  hierarchy?: PwlsHierarchyNodeDto[];

  @ApiPropertyOptional({ example: 2, description: "Only with include=hierarchy: number of levels in the ancestry chain" })
  depth?: number;
}

export class CurveValidationEntry {
  @IsString()
  @ApiProperty({ example: "GR", description: "Curve mnemonic or property name" })
  mnemonic!: string;

  @IsOptional()
  @IsString()
  @ApiPropertyOptional({ example: "gAPI", description: "Unit of measurement (optional)" })
  uom?: string;
}

export class CurveValidationResultEntry {
  @ApiProperty({ example: "GR" })
  mnemonic!: string;

  @ApiPropertyOptional({ example: "gamma ray" })
  property?: string;

  @ApiPropertyOptional({ example: "API gamma ray" })
  quantityClass?: string;

  @ApiPropertyOptional({ example: "26c54ec7-76a0-4fae-966a-c3bae13c81e0", description: "OSDU PropertyType UUID of the resolved property" })
  propertyTypeId?: string;

  @ApiProperty({ example: true, description: "Whether the mnemonic resolved to a known PWLS property" })
  knownProperty!: boolean;

  @ApiProperty({ example: true, description: "Whether the mnemonic resolved via vendor catalog" })
  mnemonicResolved!: boolean;

  @ApiPropertyOptional({
    example: "vendor",
    enum: MATCHED_VIA_VALUES,
    description: MATCHED_VIA_DESCRIPTION
  })
  matchedVia?: MnemonicMatchVia;

  @ApiPropertyOptional({ example: "INC", description: "The intuitive-alias key that matched (only when matchedVia === 'alias'; e.g. INC → hole deviation)" })
  alias?: string;

  @ApiPropertyOptional({ example: "Schlumberger", description: "Vendor catalog whose row produced the match (vendor tiers only)" })
  vendor?: string;

  @ApiPropertyOptional({ type: [PwlsVendorCandidateDto], description: "Alternatives when several vendors disagree (ambiguous, or settled by a hint)" })
  candidates?: PwlsVendorMapping[];

  @ApiPropertyOptional({ enum: ["vendor", "uom"], description: "Which hint settled a multi-vendor collision" })
  disambiguatedBy?: MnemonicDisambiguation;

  @ApiPropertyOptional({ example: "gAPI", description: "Canonical Energistics UoM for the resolved QuantityClass" })
  canonicalUom?: string;

  @ApiPropertyOptional({ example: true, description: "Whether the supplied UoM is dimensionally compatible with the QuantityClass" })
  unitCompatible?: boolean;

  @ApiPropertyOptional({ example: 1, description: "Linear factor to convert the supplied UoM to canonical (value*factor + offset); 1 when the UoM is already canonical, e.g. 0.3048 for ft → m" })
  conversionFactor?: number;

  @ApiPropertyOptional({
    example: ["Unit 'gAPI' is already canonical for API gamma ray."],
    description: "Validation warnings"
  })
  warnings?: string[];
}

export class CurveValidationRequestDto {
  @IsArray()
  @ArrayMaxSize(10000)
  @ValidateNested({ each: true })
  @Type(() => CurveValidationEntry)
  @ApiProperty({
    type: [CurveValidationEntry],
    description: "Array of curves to validate",
    example: [
      { mnemonic: "GR", uom: "gAPI" },
      { mnemonic: "NPHI" },
      { mnemonic: "UNKNOWN_XYZ" }
    ]
  })
  curves!: CurveValidationEntry[];

  @IsOptional()
  @IsString()
  @MaxLength(128)
  @ApiPropertyOptional({
    example: "Schlumberger",
    description:
      "Vendor hint (logging service company: `Company Name`, `Company Code` or a prefix) applied to every curve. " +
      "Settles mnemonics that several loaded vendor catalogs map differently; without it such curves come back `ambiguous` " +
      "unless their `uom` rules out all but one candidate."
  })
  vendor?: string;
}

export class CurveValidationResponseDto {
  @ApiProperty({ example: 3 })
  total!: number;

  @ApiProperty({ example: 2 })
  resolved!: number;

  @ApiProperty({ example: 1 })
  unresolved!: number;

  @ApiProperty({ example: 0 })
  withWarnings!: number;

  @ApiProperty({ type: [CurveValidationResultEntry] })
  results!: CurveValidationResultEntry[];
}

export class VendorCatalogUploadDto {
  @Allow()
  @ApiProperty({ example: "1.0.0" })
  schemaVersion!: string;

  @Allow()
  @ApiProperty({ example: 999 })
  "Company Code"!: number;

  @Allow()
  @ApiProperty({ example: "Halliburton" })
  "Company Name"!: string;

  @Allow()
  @IsOptional()
  @ApiPropertyOptional({ example: "2025-06-01" })
  LastUpdated?: string;

  @Allow()
  @ApiProperty({
    type: "array",
    description:
      "Rows of the pwls-curve-catalog `curve_mappings.json`. Both column spellings are accepted: " +
      "`Property` / `Curve Unit Quantity Class` (2025 exports) and `Property Kind` / `Quantity Class` (2026 catalogs).",
    items: {
      type: "object",
      required: ["Curve Mnemonic"],
      properties: {
        "Curve Mnemonic": { type: "string", example: "GR" },
        Property: { type: "string", example: "gamma ray" },
        "Property Kind": { type: "string", example: "gamma ray" },
        "Curve Unit Quantity Class": { type: "string", example: "API gamma ray" },
        "Quantity Class": { type: "string", example: "api gamma ray" },
        "LIS Curve Mnemonic": { type: "string", nullable: true, example: null },
        "Curve Description": { type: "string", example: "Gamma Ray" }
      }
    }
  })
  data!: PwlsVendorCatalogRow[];
}

// --- Controller ---

/**
 * PWLS (Professional Well Log Standard) reference data controller.
 * Provides mnemonic resolution, property lookup, curve validation,
 * and vendor catalog management.
 */

export default class PwlsController {
  /**
   * Resolve a mnemonic (or a PWLS property name) to its PWLS property,
   * QuantityClass and PropertyType UUID; optionally with the vendor-neutral
   * ancestry chain.
   *
   * PWLS v4 replaces the legacy v2 `MainFamily -> Family -> Type` model with a
   * single recursive `PropertyKind` tree (surfaced in OSDU as
   * `PropertyType.ParentPropertyTypeID`). `include=hierarchy` walks that tree
   * from the resolved property up towards the root, e.g. `RHOB` ->
   * `bulk density` -> `density`.
   */
  public resolve(
    mnemonic?: string,
    propertyName?: string,
    include?: string,
    hints: { vendor?: string; uom?: string } = {}
  ): PwlsResolveResultDto {
    const mnemonicKey = mnemonic?.trim();
    const explicitProperty = propertyName?.trim();
    if (!mnemonicKey && !explicitProperty) {
      throw new BadRequestException("Query parameter 'mnemonic' or 'property' is required");
    }
    const includes = (include ?? "")
      .split(",")
      .map(v => v.trim())
      .filter(v => v.length > 0);
    if (includes.some(v => v !== "hierarchy")) {
      throw new BadRequestException("Query parameter 'include' only accepts 'hierarchy'");
    }
    const withHierarchy = includes.includes("hierarchy");

    const match = mnemonicKey
      ? getMnemonicMatch(mnemonicKey, hints)
      : { property: explicitProperty, matchedVia: "property" as MnemonicMatchVia };
    const property = match.property;
    if (!property) {
      return {
        mnemonic: mnemonicKey ?? explicitProperty ?? "",
        matchedVia: match.matchedVia,
        candidates: match.candidates,
        resolved: false,
        ...(withHierarchy ? { hierarchy: [], depth: 0 } : {})
      };
    }
    const hierarchy = withHierarchy ? getPropertyHierarchy(property) : undefined;
    const quantityClass = getQuantityClassForProperty(property);
    return {
      mnemonic: mnemonicKey ?? property,
      property,
      quantityClass,
      propertyTypeId: getPropertyTypeIdForProperty(property),
      parent: getParentProperty(property),
      parentPropertyTypeId: getParentPropertyTypeId(property),
      matchedVia: match.matchedVia,
      alias: match.alias,
      vendor: match.vendor,
      candidates: match.candidates,
      disambiguatedBy: match.disambiguatedBy,
      // A mnemonic hit is resolved by construction; an explicit property name
      // counts as resolved only when the catalog knows it.
      resolved: mnemonicKey ? true : quantityClass !== undefined || (hierarchy?.length ?? 0) > 0,
      ...(hierarchy ? { hierarchy, depth: hierarchy.length } : {})
    };
  }

  /**
   * Validate a set of curves against the PWLS catalog.
   * Returns resolution status and warnings for each curve.
   */
  public validate(body: CurveValidationRequestDto): CurveValidationResponseDto {
    if (!body?.curves || !Array.isArray(body.curves)) {
      throw new BadRequestException("Body must contain a 'curves' array");
    }

    if (body.curves.length > 10000) {
      throw new BadRequestException("Maximum 10,000 curves per request");
    }

    return validateCurves(body.curves, { vendor: body.vendor });
  }

  /**
   * Get the PWLS curve-property catalogue.
   *
   * Default JSON returns the catalogue summary and property list. Send
   * `Accept: text/turtle` / `application/ld+json` / `application/n-triples`
   * (or `?format=`) to receive the catalogue as a SKOS concept scheme, with
   * vendor mnemonics attached as `skos:altLabel` on each property concept.
   */
  public getCatalog(
    format?: string,
    mnemonics?: string,
    request?: express.Request,
    response?: express.Response
  ):
    | { schemaVersion: string; properties: Array<{ property: string; quantityClass: string }>; status: PwlsStatusDto }
    | string
    | Record<string, unknown> {
    const rdfFormat = resolveRdfFormat(request?.headers.accept, format);
    if (rdfFormat) {
      const includeMnemonics = mnemonics !== "false";
      const { body, contentType } = serializeDocument(
        buildPwlsSkosDocument({ includeMnemonics }),
        rdfFormat
      );
      response?.type(contentType);
      return body;
    }
    return {
      schemaVersion: "PWLS v4.0",
      properties: getPropertyEntries(),
      status: getPwlsStatus()
    };
  }

  /**
   * Get the PWLS catalogue as a SKOS concept scheme, always as RDF.
   *
   * Same document as the content-negotiated `getCatalog`, but the serialization
   * defaults to Turtle when neither `format` nor an RDF `Accept` is given, so
   * RDF tooling has a stable URL that never falls back to JSON.
   */
  public getSkos(
    format?: string,
    mnemonics?: string,
    request?: express.Request,
    response?: express.Response
  ): string | Record<string, unknown> {
    const rdfFormat = resolveRdfFormat(request?.headers.accept, format) ?? "turtle";
    const { body, contentType } = serializeDocument(
      buildPwlsSkosDocument({ includeMnemonics: mnemonics !== "false" }),
      rdfFormat
    );
    response?.type(contentType);
    return body;
  }

  /**
   * Load an additional vendor curve catalog (PWLS v4 format).
   */
  public loadCatalog(
    body: VendorCatalogUploadDto
  ): { added: number; totalMnemonics: number; vendors: string[] } {
    if (!body?.data || !Array.isArray(body.data)) {
      throw new BadRequestException("Body must contain a 'data' array of curve mappings");
    }

    if (!body["Company Name"] || typeof body["Company Name"] !== "string") {
      throw new BadRequestException("Body must contain 'Company Name'");
    }

    if (!body["Company Code"] || typeof body["Company Code"] !== "number") {
      throw new BadRequestException("Body must contain numeric 'Company Code'");
    }

    const added = loadVendorCatalog(body);

    return {
      added,
      totalMnemonics: getLoadedMnemonicCount(),
      vendors: getLoadedVendors()
    };
  }
}
