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

import { BadRequestException } from "@nestjs/common";

import {
    ApiProperty,
    ApiPropertyOptional,
    ApiBodyOptions,
    ApiOperationOptions
} from "@nestjs/swagger";

import {
  IsNotEmpty,
  IsOptional,
  IsString,
  IsArray,
  IsIn,
  IsNumber,
  Matches,
  MaxLength
} from "class-validator";

import express from "express";

import {
  DataObject,
  Energistics,
  EtpUri,
  IArrayId,
  ResqmlClient
  } from "../../client/ResqmlClient";

import {
  createSession,
  dataspaceNamePattern,
  extractDataPartitionId,
  extractToken,
  extractUserInfo,
  httpErrorFromEtpError,
  patternString,
  requireProtocol,
  swaggerServers
  } from "../ControllerUtils";

import { XMLBuilder } from "../../mlTypes/Json2Xml";
import { bigIntToString } from "../../mlTypes/XmlJsonUtil";

import {
  ChannelArray,
  arrayPathFor,
  extractChannelArrays,
  extractCurveDescriptors,
  extractServiceCompany,
  extractTrajectoryArrays,
  injectExternalArrayRefs
} from "../shared/channelArrays";
import {
  PWLS_VALIDATION_ENV,
  PWLS_VALIDATION_MODES,
  guardCurvesForIngest,
  resolvePwlsValidationMode
} from "../../validation/PwlsCurveValidation";
import type { IngestGuardOutcome, PwlsValidationMode } from "../../validation/PwlsCurveValidation";
import { mapLimit, concurrency } from "../../common/Util";

import { createHash } from "crypto";
import { escapeRegExp } from "../../common/SafeRegex";

import logging from "../../common/Logging";
const logger = logging.getLogger("EtpClient");

// ─── DTOs ────────────────────────────────────────────────────────────────────

class WitsmlArrayDto {
  @ApiProperty({
    description:
      "Channel/curve mnemonic this array belongs to. Must match a `<Channel>`/`<Index>` " +
      "mnemonic in the accompanying metadata XML. The array is stored at " +
      "`/WITSML/<containerUuid>/<mnemonic>`.",
    example: "T2_DIST"
  })
  @IsString()
  @IsNotEmpty()
  mnemonic!: string;

  @ApiProperty({
    description:
      "Array shape. `[rows]` for a scalar curve, `[rows, width, ...]` for an N-D channel " +
      "(e.g. an NMR distribution `[1385, 30]`). Row-major (C) order.",
    type: [Number],
    example: [1385, 30]
  })
  @IsArray()
  @IsNumber({}, { each: true })
  dimensions!: number[];

  @ApiPropertyOptional({
    description:
      "Array values as a flat JSON number array in row-major order (length = product of " +
      "`dimensions`). `null` entries are stored as NaN. Provide either `data` or `base64`.",
    type: [Number]
  })
  @IsOptional()
  @IsArray()
  data?: (number | null)[];

  @ApiPropertyOptional({
    description:
      "Array values as base64-encoded little-endian bytes of the declared `arrayType` " +
      "(avoids JSON number-array inflation for large arrays). Provide either `data` or `base64`.",
    example: "AAAAAAAA8D8="
  })
  @IsOptional()
  @IsString()
  base64?: string;

  @ApiPropertyOptional({
    description:
      "Element type of the array. Only `Float64Array` (the default) is supported for the " +
      "binary/base64 path today.",
    example: "Float64Array",
    default: "Float64Array"
  })
  @IsOptional()
  @IsString()
  arrayType?: string;

  @ApiPropertyOptional({
    description:
      "UUID of the container object (ChannelSet/Log) this array belongs to. Optional when the " +
      "payload stores exactly one object - then that object's UUID is used.",
    example: "f8158c5d-1265-429b-89ce-ea60bee1274c"
  })
  @IsOptional()
  @IsString()
  containerUuid?: string;
}

export class WitsmlStoreDto {
  @ApiProperty({
    description: "Target dataspace path",
    example: "demo/drogon",
    pattern: patternString(dataspaceNamePattern)
  })
  @IsString()
  @IsNotEmpty()
  @Matches(dataspaceNamePattern)
  @MaxLength(256)
  dataspace!: string;

  @ApiPropertyOptional({
    description: "WITSML 2.1 or EnergyML Common v2 XML document(s) to store. Provide either `xml` or `json`.",
    example:
      `<Well xmlns="http://www.energistics.org/energyml/data/witsmlv2" ` +
      `xmlns:eml="http://www.energistics.org/energyml/data/commonv2" ` +
      `uuid="2b8f1c5e-9d34-4a7e-b016-7c3e5f0a9d21" schemaVersion="2.1">` +
      `<eml:Citation><eml:Title>55/33-1</eml:Title><eml:Originator>Equinor</eml:Originator>` +
      `<eml:Creation>2024-03-12T08:15:00Z</eml:Creation><eml:Format>RDDMS client</eml:Format></eml:Citation>` +
      `<Field>Drogon</Field><Country>Norway</Country><TimeZone>+01:00</TimeZone></Well>`
  })
  @IsOptional()
  @IsString()
  xml?: string;

  @ApiPropertyOptional({
    description:
      "Array of Energistics/WITSML objects in JSON form (each with `$type` and `Uuid`). " +
      "Alternative to `xml`; converted to Energistics XML server-side before storing.",
    type: [Object]
  })
  @IsOptional()
  @IsArray()
  json?: Record<string, unknown>[];

  @ApiPropertyOptional({
    description:
      "Pre-computed binary channel arrays to store alongside **metadata-only** XML, all in one " +
      "transaction. This is the efficient, lossless path for large N-D data (e.g. NMR " +
      "distributions, resistivity cubes): send a `ChannelSet` whose `<Channel>`/`<Index>` carry " +
      "no inline `<Data>`, plus one `arrays` entry per mnemonic. The handler injects the required " +
      "`ExternalDataArrayPart` references, stores the object, writes the arrays, and commits " +
      "together - so neither 'Orphan array(s)' nor 'Missing array(s)' can occur. Shapes are " +
      "preserved exactly (an N-D `dimensions` round-trips unchanged).",
    type: [WitsmlArrayDto]
  })
  @IsOptional()
  @IsArray()
  arrays?: WitsmlArrayDto[];

  @ApiPropertyOptional({
    description:
      "PWLS curve validation applied to every declared curve (`<logCurveInfo>` / `<Channel>` mnemonic + unit) " +
      "before anything is written. `off` (default) stores as before; `warn` stores and echoes unknown / ambiguous " +
      "mnemonics and unit conflicts in `pwls`; `reject` answers 422 with the unknown mnemonic(s) and writes nothing. " +
      `Overrides the deployment default \`${PWLS_VALIDATION_ENV}\`. Ambiguous (multi-vendor) and unit-incompatible curves only ever warn.`,
    enum: PWLS_VALIDATION_MODES,
    example: "warn"
  })
  @IsOptional()
  @IsIn(PWLS_VALIDATION_MODES)
  pwlsValidation?: PwlsValidationMode;

  @ApiPropertyOptional({
    description:
      "Vendor hint for PWLS resolution when several vendor catalogs are loaded (`Company Name`, `Company Code` or a " +
      "prefix such as `Halliburton`). Defaults to the document's `<serviceCompany>` / `<LoggingCompanyName>` when present.",
    example: "Schlumberger"
  })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  pwlsVendor?: string;
}

// ─── WITSML XML Parser Utilities ─────────────────────────────────────────────

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Upper bound on XML size fed to the backtracking strip regexes below to
 * bound worst-case ReDoS cost (CWE-1333). Default 5 MB.
 */
const MAX_WITSML_REGEX_INPUT = Number(
  process.env.RDMS_MAX_WITSML_REGEX_INPUT ?? 5 * 1024 * 1024
);

interface ParsedWitsmlObject {
  objectType: string;
  uuid: string;
  xml: string;
  title: string;
}

/**
 * Parse WITSML 2.1 / EnergyML Common v2 XML into individual data objects.
 * Supports single root elements, plural container wrappers (1.4.1/1.3.1),
 * and auto-generates UUIDs from uid attributes when no uuid is present.
 */
function parseWitsmlXml(xmlInput: string): ParsedWitsmlObject[] {
  const objects: ParsedWitsmlObject[] = [];

  // Detect WITSML 1.4.1 / 1.3.1 container elements (plural wrappers)
  const containerMatch = xmlInput.match(
    /<(wells|logs|trajectorys|wellbores|rigs|tubulars|mudLogs|bhaRuns|cementJobs|messages)\b[^>]*>/i
  );

  if (containerMatch) {
    // Split container into individual child elements
    const containerTag = containerMatch[1].toLowerCase();
    const childTag = containerTag.replace(/s$/, "").replace(/ys$/, "y");

    // Map 1.4.1 element names to WITSML 2.1 objectType
    const typeMap: Record<string, string> = {
      well: "Well",
      log: "Log",
      trajectory: "Trajectory",
      wellbore: "Wellbore",
      rig: "Rig",
      tubular: "Tubular",
      mudlog: "MudLogReport",
      bharun: "BhaRun",
      cementjob: "CementJob",
      message: "Message"
    };

    // Extract child elements using regex
    const childRegex = new RegExp(
      `<${escapeRegExp(childTag)}\\b[^>]*>([\\s\\S]*?)<\\/${escapeRegExp(childTag)}>`,
      "gi"
    );
    let childMatch: RegExpExecArray | null;

    while ((childMatch = childRegex.exec(xmlInput)) !== null) {
      const childXml = childMatch[0];
      const childContent = childMatch[1];

      // Extract uid attribute
      const uidMatch = childXml.match(/\buid\s*=\s*"([^"]+)"/);
      const uid = uidMatch?.[1] ?? `auto-${objects.length}`;

      // Generate deterministic UUID from uid using uuid5-like hash
      const uuid = uidToUuid(uid);

      // Extract name/title
      const nameMatch = childContent.match(
        /<(?:[\w]+:)?name>([^<]+)<\/(?:[\w]+:)?name>/i
      );
      const title =
        nameMatch?.[1] ??
        childContent.match(/<(?:[\w]+:)?Title>([^<]+)<\//)?.[1] ??
        uid;

      const objectType = typeMap[childTag.toLowerCase()] ?? capitalize(childTag);

      // Wrap in WITSML 2.1 format with proper namespaces for ETP server
      const wrappedXml = wrapAs21(objectType, uuid, title, childXml, xmlInput);

      objects.push({ objectType, uuid, xml: wrappedXml, title });
    }

    if (objects.length > 0) return objects;
  }

  // Single WITSML 2.1 / EML object (existing path)
  const uuidAttrMatch = xmlInput.match(/\buuid\s*=\s*"([^"]+)"/);
  const uuidElemMatch = xmlInput.match(/<(?:[\w]+:)?Uuid>([^<]+)<\//);
  // Also support uid for single elements
  const uidFallback = xmlInput.match(/\buid\s*=\s*"([^"]+)"/);
  const uuid =
    uuidAttrMatch?.[1] ??
    uuidElemMatch?.[1] ??
    (uidFallback ? uidToUuid(uidFallback[1]) : undefined);

  if (!uuid) {
    throw new BadRequestException(
      "WITSML object must have a uuid attribute, <Uuid> element, or uid attribute"
    );
  }

  if (!UUID_REGEX.test(uuid)) {
    throw new BadRequestException(
      `Invalid UUID "${uuid}" - ETP requires standard UUID format (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx)`
    );
  }

  // Determine object type from root element (strip namespace prefix, skip XML decl)
  const typeMatch = xmlInput.match(
    /<(?:[\w]+:)?([A-Z]\w*)[\s>]/
  );
  const objectType = typeMatch?.[1] ?? "Unknown";

  const titleMatch = xmlInput.match(
    /<(?:[\w]+:)?Title>([^<]*)<\/(?:[\w]+:)?Title>/
  );
  const title = titleMatch?.[1] ?? uuid;

  // Ensure XML has required namespaces
  let xml = xmlInput;
  if (!xml.includes('xmlns:eml=') && !xml.includes('energyml/data/commonv2')) {
    // Inject xmlns:eml into root element for ETP server compatibility
    xml = xml.replace(
      /(<[\w:]+)(\s)/,
      `$1 xmlns:eml="http://www.energistics.org/energyml/data/commonv2"$2`
    );
  }
  // Prefix-agnostic Citation detection: accepts <Citation>, <eml:Citation>,
  // <eml23:Citation ...> etc. Injecting a second Citation when one already
  // exists under another prefix produces XML the ETP server cannot parse.
  if (!/<(?:[\w]+:)?Citation[\s>]/.test(xml)) {
    // Inject minimal Citation if missing. It uses the eml prefix, so make sure
    // that prefix is declared on the root element first.
    if (!xml.includes('xmlns:eml=')) {
      xml = xml.replace(
        /(<[\w:]+)(\s)/,
        `$1 xmlns:eml="http://www.energistics.org/energyml/data/commonv2"$2`
      );
    }
    const insertPoint = xml.match(/<[\w:]+[^>]*>/);
    if (insertPoint && insertPoint.index != null) {
      const after = insertPoint.index + insertPoint[0].length;
      const citation =
        `<eml:Citation><eml:Title>${escapeXml(title)}</eml:Title>` +
        `<eml:Originator>rddms</eml:Originator>` +
        `<eml:Creation>${new Date().toISOString()}</eml:Creation>` +
        `<eml:Format>RDDMS WITSML Store</eml:Format></eml:Citation>`;
      xml = xml.slice(0, after) + citation + xml.slice(after);
    }
  }
  // Ensure uuid attribute is on root element
  if (!xml.match(/\buuid\s*=\s*"/)) {
    xml = xml.replace(/(<[\w:]+)/, `$1 uuid="${uuid}"`);
  }

  objects.push({ objectType, uuid, xml, title });
  return objects;
}

/**
 * Generate a deterministic UUID v5-like hash from a uid string.
 * SHA-1 is mandated by RFC 4122 §4.3 for name-based (v5) UUIDs and is used
 * here purely for identity derivation, not for integrity or secrecy. The
 * derived ids are persisted, so the algorithm must stay stable.
 */
function uidToUuid(uid: string): string {
  // nosemgrep: weak-hash -- RFC 4122 v5 UUID derivation, non-cryptographic use
  const hash = createHash("sha1")
    .update("6ba7b810-9dad-11d1-80b4-00c04fd430c8") // UUID namespace URL
    .update(uid)
    .digest("hex");
  // Format as UUID v5: set version nibble to 5, variant bits to 10xx
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    "5" + hash.slice(13, 16),
    ((parseInt(hash[16], 16) & 0x3) | 0x8).toString(16) + hash.slice(17, 20),
    hash.slice(20, 32)
  ].join("-");
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Wrap a WITSML 1.4.1 child element in WITSML 2.1 format for ETP storage. */
function wrapAs21(
  objectType: string,
  uuid: string,
  title: string,
  originalChildXml: string,
  containerXml: string
): string {
  // Detect version from container namespace
  const isWitsml21 = containerXml.includes("energistics.org/energyml/data/witsmlv2");
  if (isWitsml21) {
    // Already 2.1 format - just ensure uuid attribute
    let xml = originalChildXml;
    if (!xml.match(/\buuid\s*=\s*"/)) {
      xml = xml.replace(/(<[\w:]+)/, `$1 uuid="${uuid}"`);
    }
    return xml;
  }

  // Build WITSML 2.1 wrapper
  return (
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<${objectType} xmlns="http://www.energistics.org/energyml/data/witsmlv2" ` +
    `xmlns:eml="http://www.energistics.org/energyml/data/commonv2" ` +
    `schemaVersion="2.1" uuid="${uuid}">` +
    `<eml:Citation>` +
    `<eml:Title>${escapeXml(title)}</eml:Title>` +
    `<eml:Originator>rddms</eml:Originator>` +
    `<eml:Creation>${new Date().toISOString()}</eml:Creation>` +
    `<eml:Format>RDDMS WITSML Store</eml:Format>` +
    `</eml:Citation>` +
    originalChildXml +
    `</${objectType}>`
  );
}

/**
 * Determine the ETP domain family and version from the XML namespaces.
 */
function detectDomainInfo(xml: string): {
  domainFamily: string;
  domainVersion: string;
} {
  if (xml.includes("energistics.org/energyml/data/witsmlv2")) {
    return { domainFamily: "witsml", domainVersion: "2.1" };
  }
  if (xml.includes("energistics.org/energyml/data/resqmlv2")) {
    return { domainFamily: "resqml", domainVersion: "2.0.1" };
  }
  if (xml.includes("energistics.org/energyml/data/prodmlv2")) {
    return { domainFamily: "prodml", domainVersion: "2.2" };
  }
  // Default to EML Common
  return { domainFamily: "eml", domainVersion: "2.3" };
}

/** Decode base64 little-endian float64 bytes into a Float64Array. */
function decodeFloat64Base64(b64: string): Float64Array {
  const buf = Buffer.from(b64, "base64");
  if (buf.length % 8 !== 0) {
    throw new BadRequestException(
      `base64 array length ${buf.length} is not a multiple of 8 (Float64Array)`
    );
  }
  const out = new Float64Array(buf.length / 8);
  for (let i = 0; i < out.length; i++) out[i] = buf.readDoubleLE(i * 8);
  return out;
}

/**
 * Convert a caller-supplied binary array DTO into the internal ChannelArray
 * shape, validating element type, dimensions, and value count.
 */
function witsmlArrayDtoToChannelArray(a: WitsmlArrayDto): ChannelArray {
  const arrayType = a.arrayType ?? "Float64Array";
  if (arrayType !== "Float64Array") {
    throw new BadRequestException(
      `arrays[] '${a.mnemonic}': unsupported arrayType '${arrayType}' (only Float64Array is supported)`
    );
  }
  if (
    !Array.isArray(a.dimensions) ||
    a.dimensions.length === 0 ||
    a.dimensions.some(d => !Number.isInteger(d) || d < 1)
  ) {
    throw new BadRequestException(
      `arrays[] '${a.mnemonic}': invalid dimensions ${JSON.stringify(a.dimensions)} (each must be an integer >= 1)`
    );
  }
  let values: Float64Array;
  if (a.base64 != null) {
    values = decodeFloat64Base64(a.base64);
  } else if (a.data != null) {
    values = Float64Array.from(a.data, v => (v == null ? NaN : v));
  } else {
    throw new BadRequestException(
      `arrays[] '${a.mnemonic}': must provide 'data' (JSON numbers) or 'base64'`
    );
  }
  const expected = a.dimensions.reduce((p, d) => p * d, 1);
  if (values.length !== expected) {
    throw new BadRequestException(
      `arrays[] '${a.mnemonic}': ${values.length} value(s) != product(dimensions)=${expected}`
    );
  }
  return { mnemonic: a.mnemonic, values, dimensions: a.dimensions };
}

// ─── Controller ──────────────────────────────────────────────────────────────

export const witsmlBody: ApiBodyOptions = { type: WitsmlStoreDto };

export const witsmlDoc: ApiOperationOptions = {
  summary: "Store WITSML 2.1 objects (XML or JSON)",
  description:
    "**Well workflow step 2 (anchors).** Store WITSML 2.1 (or 1.4.1 container) objects as ETP data objects. " +
    "This is where a well starts in the dataspace: write the `Well` and the `Wellbore` (referencing its Well) here, " +
    "then hang trajectories, logs and markers off the Wellbore UUID. Provide the payload as `xml` or as a `json` array " +
    "of Energistics objects (each with `$type` and `Uuid`). If no transactionId is provided, the write is wrapped in a transaction (start → put → commit).\n\n" +
    "**Identity.** WITSML is the identity spine of the Well lane. Objects that mirror OSDU records should carry the record id as " +
    "`Aliases[{Authority:\"osdu\", Identifier:<record id>}]` and use `uuidV5(<record id>)` as `Uuid`; the Wellbore DDMS import routes " +
    "do exactly that, so a Well/Wellbore written here with the same convention is reused instead of duplicated. " +
    "The RESQML side (WellboreFeature/Interpretation, WellboreTrajectoryRepresentation) is not written here; " +
    "`PUT /dataspaces/{dataspaceId}/import/trajectory` derives it.\n\n" +
    "**Key features**:\n" +
    "- **XML or JSON input**: Send raw WITSML/EnergyML XML in `xml`, or an array of parsed objects in `json` (converted to XML server-side)\n" +
    "- **WITSML 1.4.1 support**: Detects plural container wrappers (`<wells>`, `<logs>`, etc.) and splits into individual WITSML 2.1 objects with deterministic UUID v5 from uid\n" +
    "- **Channel data extraction**: Automatically extracts `<logData><data>` rows (1.4.1) or ChannelSet data (2.1) as separate ETP data arrays\n" +
    "- **Trajectory support**: Extracts MD/Inclination/Azimuth from `<trajectoryStation>` elements as arrays (stations only; for the RESQML representation use the trajectory route)\n" +
    "- **PWLS curve validation** (opt-in): `pwlsValidation: warn|reject` (or `" + PWLS_VALIDATION_ENV + "`) checks every declared curve mnemonic + unit against the PWLS catalog and the loaded vendor catalogs before writing. " +
    "`warn` stores and returns `pwls.{unknownMnemonics, ambiguousMnemonics, warnings}`; `reject` answers **422** listing `unknownMnemonics` (nothing written). " +
    "Ambiguous mnemonics (several vendors disagree) and unit conflicts only warn; a `pwlsVendor` hint or the document's `<serviceCompany>` settles vendor collisions. Same rules as `POST /vocab/pwls/validate`.\n" +
    "- **Auto-transaction**: If no `transactionId` is provided, the write is wrapped in an internal transaction. If provided, the caller manages commit/rollback.",
  servers: swaggerServers
};

export default class WitsmlController {
  /**
   * Store WITSML 2.1 XML objects via ETP PutDataObjects.
   *
   * If transactionId is provided, uses the existing transactional session
   * (caller is responsible for commit/rollback - mirrors ObjectWrite pattern).
   * If transactionId is NOT provided, creates an internal transaction for
   * convenience (start → put → commit in a single request).
   */
  async putWitsmlObjects(
    body: WitsmlStoreDto,
    request: express.Request,
    transactionId?: string
  ) {
    const { dataspace, xml, json } = body;
    let c: ResqmlClient | undefined;

    try {
      let parsedObjects: ParsedWitsmlObject[];
      if (json && json.length > 0) {
        // JSON input: convert each Energistics/WITSML object to XML, then reuse
        // the same XML parsing + array-extraction pipeline.
        const builder = new XMLBuilder();
        parsedObjects = json.flatMap(obj => {
          const objXml = builder.JSONtoEnergistics(
            JSON.stringify(obj, bigIntToString)
          );
          if (!objXml) {
            throw new BadRequestException(
              `Invalid or unsupported object: missing/invalid $type${(obj as any)?.Uuid ? ` for ${(obj as any).Uuid}` : ""}`
            );
          }
          return parseWitsmlXml(objXml);
        });
      } else if (xml) {
        parsedObjects = parseWitsmlXml(xml);
      } else {
        throw new BadRequestException(
          "Provide either 'xml' or 'json' in the request body"
        );
      }
      if (parsedObjects.length === 0) {
        throw new BadRequestException("No valid WITSML objects found in input");
      }

      // PWLS curve guard: one choke-point for every declared curve, before any
      // session or transaction is opened (a reject costs nothing server-side).
      const pwlsMode = resolvePwlsValidationMode(body.pwlsValidation);
      let pwls: IngestGuardOutcome | undefined;
      if (pwlsMode !== "off") {
        const curves = parsedObjects.flatMap(o => extractCurveDescriptors(o.xml));
        const vendor =
          body.pwlsVendor ??
          parsedObjects.map(o => extractServiceCompany(o.xml)).find(v => v !== undefined);
        pwls = guardCurvesForIngest(curves, pwlsMode, {
          route: "import/witsml",
          dataspace,
          vendor
        });
      }

      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request),
        undefined,
        transactionId,
        extractUserInfo(request)
      );

      requireProtocol(c, Energistics.Etp.v12.Datatypes.Protocol.Store);
      if (!transactionId) {
        requireProtocol(
          c,
          Energistics.Etp.v12.Datatypes.Protocol.Transaction
        );
      }

      // Start a transaction for PutDataObjects + arrays (required by ETP server)
      const dataspaceUri = `eml:///dataspace('${dataspace}')`;
      const txId = transactionId
        ? undefined
        : await c.startTransaction(false, [dataspaceUri], "WITSML store");

      // Pre-compute arrays so we can inject external references into the XML
      const objectArrayMap = new Map<
        string,
        { arrays: ChannelArray[]; domainFamily: string; domainVersion: string }
      >();
      for (const obj of parsedObjects) {
        let channelArrays = extractChannelArrays(obj.xml);
        if (channelArrays.length === 0) {
          channelArrays = extractTrajectoryArrays(obj.xml);
        }
        if (channelArrays.length > 0) {
          const { domainFamily, domainVersion } = detectDomainInfo(obj.xml);
          objectArrayMap.set(obj.uuid, {
            arrays: channelArrays,
            domainFamily,
            domainVersion
          });
        }
      }

      // Merge caller-supplied binary arrays (metadata-only XML + pre-computed
      // arrays). These attach to their container object by UUID so the same
      // ref-injection + same-transaction array write below applies to them,
      // giving an efficient lossless path without inline <Data> in the XML.
      if (body.arrays && body.arrays.length > 0) {
        const defaultUuid =
          parsedObjects.length === 1 ? parsedObjects[0].uuid : undefined;
        for (const a of body.arrays) {
          const targetUuid = a.containerUuid ?? defaultUuid;
          if (!targetUuid) {
            throw new BadRequestException(
              `arrays[] '${a.mnemonic}': containerUuid is required when the payload stores ${parsedObjects.length} objects`
            );
          }
          const obj = parsedObjects.find(o => o.uuid === targetUuid);
          if (!obj) {
            throw new BadRequestException(
              `arrays[] '${a.mnemonic}': unknown containerUuid '${targetUuid}' (not among stored objects)`
            );
          }
          const ch = witsmlArrayDtoToChannelArray(a);
          let entry = objectArrayMap.get(targetUuid);
          if (!entry) {
            const { domainFamily, domainVersion } = detectDomainInfo(obj.xml);
            entry = { arrays: [], domainFamily, domainVersion };
            objectArrayMap.set(targetUuid, entry);
          }
          entry.arrays.push(ch);
        }
      }

      // Inject ExternalDataArrayPart references into XML for objects that have arrays
      // This prevents the "Orphan arrays" commit error from the ETP server.
      // Also strip inline <data> rows since the data is stored as external arrays.
      for (const obj of parsedObjects) {
        const entry = objectArrayMap.get(obj.uuid);
        if (entry && entry.arrays.length > 0) {
          if (obj.xml.length <= MAX_WITSML_REGEX_INPUT) {
            // Strip WITSML 1.4.1 <logData>...</logData> blocks
            obj.xml = obj.xml.replace(
              /<(?:[\w]+:)?logData\b[^>]*>[\s\S]*?<\/(?:[\w]+:)?logData>/gi,
              ""
            );
            // Strip WITSML 2.1 ChannelSet <Data><Data>rows</Data>...</Data> container
            // Match the outer <Data> that wraps multiple <Data> row elements
            obj.xml = obj.xml.replace(
              /<(?:[\w]+:)?Data>\s*(?:<(?:[\w]+:)?(?:MnemonicList|Data)>[\s\S]*?<\/(?:[\w]+:)?Data>\s*)+<\/(?:[\w]+:)?Data>/gi,
              ""
            );
          }
          obj.xml = injectExternalArrayRefs(obj.xml, obj.uuid, entry.arrays);
        }
      }

      const dataObjects: DataObject[] = parsedObjects.map(obj => {
        const { domainFamily, domainVersion } = detectDomainInfo(obj.xml);
        const uri = EtpUri.createObjectUri(
          dataspace,
          domainFamily,
          domainVersion,
          obj.objectType,
          obj.uuid
        ).uri;

        return {
          resource: {
            uri,
            name: obj.title,
            alternateUris: [],
            sourceCount: null,
            targetCount: null,
            lastChanged: BigInt(0),
            storeCreated: BigInt(0),
            storeLastWrite: BigInt(0),
            activeStatus:
              Energistics.Etp.v12.Datatypes.Object.ActiveStatusKind.Active,
            customData: new Map()
          },
          data: Buffer.from(obj.xml, "utf-8"),
          format: "xml",
          blobId: null
        };
      });

      logger.info(
        `Storing ${dataObjects.length} WITSML object(s) in ${dataspace}`
      );
      try {
        // Surface the store's own rejection (unknown dataspace, invalid UUID,
        // dangling reference, ...) instead of a generic 400.
        await c.putDataObjects(dataObjects, { throwOnError: true });
      } catch (putErr) {
        if (txId) {
          await c.rollbackTransaction(txId).catch(() => { });
        }
        throw putErr;
      }

      // ─── Store channel data arrays in the SAME transaction ──
      let arraysStored = 0;
      const channelJobs = [...objectArrayMap].flatMap(([uuid, entry]) => {
        const obj = parsedObjects.find(o => o.uuid === uuid)!;
        const containerUri = EtpUri.createObjectUri(
          dataspace,
          entry.domainFamily,
          entry.domainVersion,
          obj.objectType,
          obj.uuid
        ).uri;
        return entry.arrays.map(ch => ({ obj, ch, containerUri }));
      });
      // Bounded-concurrency fan-out (RDMS_CONCURRENCY_FETCH). Fail-fast: the
      // first array failure rolls back the transaction (mirroring the
      // putDataObjects failure path) so we never commit a partial channel set.
      try {
        await mapLimit(channelJobs, concurrency.fetch, async ({ obj, ch, containerUri }) => {
          const arrayId: IArrayId = {
            uri: containerUri,
            pathInResource: arrayPathFor("WITSML", obj.uuid, ch.mnemonic)
          };
          await c!.putDataArray(arrayId, ch.dimensions, ch.values);
          arraysStored++;
          logger.info(
            `  Stored array ${ch.mnemonic} (${ch.dimensions.join("×")}) for ${obj.objectType} ${obj.uuid}`
          );
        });
      } catch (arrErr) {
        if (txId) {
          await c.rollbackTransaction(txId).catch(() => { });
        }
        throw arrErr;
      }

      // Commit the transaction (objects + arrays together)
      if (txId) {
        await c.commitTransaction(txId);
      }

      if (arraysStored > 0) {
        logger.info(`Stored ${arraysStored} channel data array(s)`);
      }

      if (!transactionId) {
        await c.closeSession();
      }

      return {
        success: true,
        stored: parsedObjects.map(o => ({
          objectType: o.objectType,
          uuid: o.uuid,
          title: o.title
        })),
        arraysStored,
        ...(pwls
          ? {
              pwls: {
                mode: pwls.mode,
                vendor: pwls.vendor,
                unknownMnemonics: pwls.unknownMnemonics,
                ambiguousMnemonics: pwls.ambiguousMnemonics,
                warnings: pwls.warnings
              }
            }
          : {})
      };
    } catch (err) {
      if (!transactionId) {
        await c?.closeSession();
      }
      throw httpErrorFromEtpError(err);
    }
  }
}
