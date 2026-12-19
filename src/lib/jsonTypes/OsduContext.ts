import {
  Eml23,
  EtpUri,
  IResqmlDataObject,
  Resqml20,
  ResqmlClient,
  SimpleJson
} from "../client/ResqmlClient";

import {
  AccessControlList,
  LegalMetaData
} from "./Generated/work-product-component/GenericRepresentation.1.0.0";

import { CoordinateReferenceSystem } from "./Generated/reference-data/CoordinateReferenceSystem.1.1.0";
import { Data as ExistenceKindData } from "./Generated/reference-data/ExistenceKind.1.0.0";
import {
  AbstractSpatialLocation,
  GenericReferenceData
} from "./Generated/manifest/Manifest.1.0.0";

import { osduUrl } from "../common/config";
import { osduPersistableReference, osduProjectedCrsCode } from "../common/boundCrs";
import {
  getPropertyTypeIDFromResqmlAlias,
  PropertyTypesIds
} from "./PropertyTypes";

import { safeFetch } from "../common/SafeFetch";
import { OsduRecordScope, scopeOfRecordId } from "./CollaborationScope";

export type OSDUResourceType = {
  acl: AccessControlList;
  legal: LegalMetaData;
  kind: string;
  id?: string;
  version?: number;
  data?: any;
};

type Converter = (
  uri: string,
  xml: any,
  context: OSDUContext,
  client: ResqmlClient
) => Promise<OSDUResourceType | undefined>;

type OSDUEntry = {
  osduKind: (obj: IResqmlDataObject) => string;
  convert: Converter;
};

export class ResqmlOSDUMap {
  private static instance: ResqmlOSDUMap;
  private resqml2osdu: Map<string, OSDUEntry>;

  /**
   * The Singleton's constructor should always be private to prevent direct
   * construction calls with the `new` operator.
   */
  private constructor() {
    this.resqml2osdu = new Map();
  }

  /**
   * The static method that controls the access to the singleton instance.
   *
   * This implementation let you subclass the Singleton class while keeping
   * just one instance of each subclass around.
   */
  public static getInstance(): ResqmlOSDUMap {
    if (!ResqmlOSDUMap.instance) {
      ResqmlOSDUMap.instance = new ResqmlOSDUMap();
    }

    return ResqmlOSDUMap.instance;
  }

  add(
    resqmlType: string,
    osduKind: (obj: IResqmlDataObject) => string,
    convert: Converter
  ): void {
    this.resqml2osdu.set(resqmlType, {
      osduKind,
      convert
    });
  }

  public get(resqmlType: string): OSDUEntry | undefined {
    return this.resqml2osdu.get(resqmlType);
  }

  public getAll(): Map<string, OSDUEntry> {
    return this.resqml2osdu;
  }

  public buildReference(
    id: string,
    context: OSDUContext
  ): GenericReferenceData | undefined {
    return new ReferenceData(context, id);
  }
}

export interface IContact {
  EmailAddress?: string;
  PhoneNumber?: string;
  RoleTypeID?: string;
  DataGovernanceRoleTypeID?: string;
  WorkflowPersonaTypeID?: string;
  OrganisationID?: string;
  Name?: string;
}

export interface IAcceptableUsage {
  WorkflowUsage?: string;
  WorkflowPersona?: string;
}

export interface ITechnicalAssurance {
  AcceptableUsage?: IAcceptableUsage[];
  Comment?: string;
  EffectiveDate?: Date;
  Reviewers?: IContact[];
  TechnicalAssuranceTypeID: string;
  UnacceptableUsage?: IAcceptableUsage[];
}

const ResqmlOSDU = ResqmlOSDUMap.getInstance();

export interface DataspaceLegalACL {
  acl: AccessControlList;
  legal: LegalMetaData;
}

/**
 * Utility class for manipulating OSDU context
 *
 * @export
 * @class OSDUContext
 */
export class OSDUContext {
  public partition: string;
  public dataspaceACLs = new Map<string, DataspaceLegalACL>();
  public submitter: string;
  public tags?: { [key: string]: string };
  public references: Set<string> = new Set();
  public srnToUri: Map<string, string> = new Map();
  public uriToObject: Map<string, IResqmlDataObject> = new Map();
  /**
   * WellLog curve index built once per whole-dataspace build. Maps a
   * WellboreFrameRepresentation UUID -> the Continuous/Discrete/Categorical
   * Property objects whose SupportingRepresentation is that frame. The WellLog
   * converter uses this to assemble Curves[] from memory instead of issuing a
   * per-frame getResources(sources) + getResolvedObjects ETP round-trip.
   * Undefined = not built (targeted/single-object builds fall back to the
   * per-frame network path). Keyed by UUID to stay robust against URI
   * version/format differences.
   */
  public frameCurveProps?: Map<string, IResqmlDataObject[]>;
  public createMissingReferences?: boolean = true;
  // Schema-compatibility pass control (OFF by default; opt-in):
  //   undefined/false -> skip the pass (fast build; every record keeps its
  //                      original kind)
  //   true            -> run the pass (auto-skipped for very large datasets)
  public schemaCompat?: boolean;
  public useDataArrayForManifest: boolean = false;
  public bearer?: string;
  /**
   * Normalised `x-collaboration` value (`id=<uuid>,application=<name>`), set
   * only when the caller explicitly works inside an OSDU collaboration
   * project. Sent on `collaboration`-scoped requests only — see
   * {@link fetchOSDUResponse} and CollaborationScope.ts for the rule.
   */
  public collaboration?: string;
  /**
   * Record id of the `master-data--CollaborationProject` the build works in,
   * known only when the caller resolved the dataspace's project binding
   * (collaboration is on demand, never implied by the dataspace). When set,
   * Activity records state it as `ParentProjectID`; otherwise the field is
   * absent.
   */
  public collaborationProject?: string;

  /** `ParentProjectID` of an Activity record: the bound project, or absent. */
  public parentProjectReference(): string | undefined {
    return this.collaborationProject ? `${this.collaborationProject}:` : undefined;
  }
  public generateLineageActivity: boolean = true;

  public created: Map<string, OSDUResourceType> = new Map();

  /**
   * Per-build memoization of getOSDUResourceVersion. Keyed by the clean id
   * (no trailing ':'). Master-data converters and reconciliation can look up
   * the same id repeatedly; caching the in-flight Promise collapses those to a
   * single Storage round-trip per id.
   */
  private osduVersionCache = new Map<string, Promise<number | undefined>>();

  public cachedProjectedCRSs: Map<string, CoordinateReferenceSystem> =
    new Map();
  public cachedBoundCRSs: Map<string, CoordinateReferenceSystem> = new Map();

  public osduUrl: string = osduUrl;

  public rddmsId: string;

  public technicalAssurances?: ITechnicalAssurance[];

  constructor(
    partition: string,
    submitter: string,
    tags?: { [key: string]: string },
    createMissingReferences?: boolean,
    useDataArrayForManifest?: boolean,
    rddmsId = "rddms1"
  ) {
    this.partition = partition;
    this.tags = tags;
    this.submitter = submitter;
    if (createMissingReferences !== undefined) {
      this.createMissingReferences = createMissingReferences;
    }
    this.useDataArrayForManifest =
      useDataArrayForManifest !== undefined ? useDataArrayForManifest : false;
    this.rddmsId = rddmsId;
  }

  /**
   * create a reference data SRN (including the trailing :)
   *
   * @param {string} referenceType reference-data type
   * @param {(string | undefined)} value reference-data value
   * @return {(string | undefined)} reference-data SRN
   * @memberof OSDUContext
   */
  public addReferenceData(
    referenceType: string,
    value: string | undefined
  ): string | undefined {
    if (value === undefined) {
      return undefined;
    }
    // OSDU reference-data ids use ':' as a structural separator within the
    // value segment (e.g. CoordinateReferenceSystem "Projected:EPSG::32056").
    // encodeURIComponent escapes ':' to %3A, which produces an invalid record
    // id that downstream services (e.g. the Osdu_ingest DAG CRS validation)
    // reject. Preserve literal colons while still escaping other unsafe chars.
    const encodedValue = encodeURIComponent(value).replace(/%3A/g, ":");
    const ref = `${this.partition}:reference-data--${referenceType}:${encodedValue}:`;
    if (referenceType !== "PropertyType" || PropertyTypesIds.has(value)) {
      // Do not create reference for Standards Resqml PropertyTypes
      this.references.add(ref);
    }
    return ref;
  }

  /**
   * Find the catalog record of a projected CRS by EPSG code. With a
   * datum-transformation code the deterministic bound record
   * `BoundProjected:EPSG::<p>_EPSG::<ct>` is fetched instead.
   *
   * @param {number} epsgCode
   * @param {number} [transformationEpsg] CT EPSG code (bound CRS)
   * @return {(Promise<CoordinateReferenceSystem | undefined>)}
   * @memberof OSDUContext
   */
  public async findProjectedEPSGCrs(
    epsgCode: number,
    transformationEpsg?: number
  ): Promise<CoordinateReferenceSystem | undefined> {
    const id = `${this.partition}:reference-data--CoordinateReferenceSystem:${osduProjectedCrsCode(epsgCode, transformationEpsg)}`;
    const cache =
      transformationEpsg === undefined
        ? this.cachedProjectedCRSs
        : this.cachedBoundCRSs;
    const eCRS = cache.get(id);
    if (eCRS !== undefined) {
      return eCRS;
    }

    // The record id is fully deterministic from the EPSG code(s), so fetch it
    // directly from the authoritative Storage service instead of Elasticsearch.
    const crs = await this.fetchOSDU<CoordinateReferenceSystem>(
      `/api/storage/v2/records/${id}`
    );
    if (
      crs !== undefined &&
      crs.id !== undefined &&
      crs.data !== undefined &&
      (transformationEpsg !== undefined || crs.data.CodeAsNumber === epsgCode)
    ) {
      cache.set(id, crs);
      return crs;
    }
    return undefined;
  }

  /**
   * Find a bound CRS for a projected EPSG code. With a known CT the
   * deterministic `BoundProjected:EPSG::<p>_EPSG::<ct>` record is used;
   * otherwise the catalog is searched for any bound CRS whose source is the
   * projected CRS (first hit - the data did not state its transformation).
   *
   * @param {number} epsgCode
   * @param {number} [transformationEpsg] CT EPSG code (bound CRS)
   * @return {(Promise<CoordinateReferenceSystem | undefined>)}
   * @memberof OSDUContext
   */
  public async findBoundedEPSGCrs(
    epsgCode: number,
    transformationEpsg?: number
  ): Promise<CoordinateReferenceSystem | undefined> {
    if (transformationEpsg !== undefined) {
      return this.findProjectedEPSGCrs(epsgCode, transformationEpsg);
    }
    const id = `${this.partition}:reference-data--CoordinateReferenceSystem:Projected:EPSG::${epsgCode}`;
    const eCRS = this.cachedBoundCRSs.get(id);
    if (eCRS !== undefined) {
      return eCRS;
    }

    const query = `data.SourceCRS.SourceCRSID:"${id}"`;
    const body = {
      kind: `*:*:reference-data--CoordinateReferenceSystem:*`,
      query
    };
    const bodyString = JSON.stringify(body);
    const r = await this.fetchOSDU<{ results: OSDUResourceType[] }>(
      "/api/search/v2/query",
      {
        method: "POST",
        headers: {
          "Content-Type": `application/json`,
          "Content-Length": `${bodyString.length}`
        },
        body: bodyString
      }
    );
    if (r === undefined) {
      return undefined;
    }
    const crs =
      r.results.length > 0
        ? (r.results[0] as CoordinateReferenceSystem)
        : undefined;
    if (crs !== undefined) {
      this.cachedBoundCRSs.set(id, crs);
    }
    return crs;
  }

  /**
   * Convert points in the current coordinate system to WGS84 through the OSDU
   * CRS converter. When the data states its datum transformation the
   * `fromCRS` is the early-bound reference built from (p, ct) - no catalog
   * record is needed and every consumer lands on the same WGS84 point.
   * Without a CT the first bound CRS based on the projected CRS is used,
   * falling back to the projected CRS itself (the converter rejects it when
   * the transformation is unknown, which is the correct behaviour).
   *
   * @param {[number, number][]} points
   * @param {number} epsgCode of the current system
   * @param {number} [transformationEpsg] CT EPSG code (bound CRS)
   * @return {Promise<[number, number][]>}
   * @memberof OSDUContext
   */
  public async convertPointsWGS84(
    points: [number, number][],
    epsgCode: number,
    transformationEpsg?: number
  ): Promise<[number, number][]> {
    let fromCRS: string | undefined;
    if (transformationEpsg !== undefined) {
      fromCRS = osduPersistableReference(epsgCode, transformationEpsg);
    } else {
      let crs = await this.findBoundedEPSGCrs(epsgCode);
      if (crs?.data?.PersistableReference === undefined) {
        crs = await this.findProjectedEPSGCrs(epsgCode);
      }
      fromCRS = crs?.data?.PersistableReference;
      if (fromCRS === undefined) {
        return Promise.reject(`No suitable CRS found for EPSG:${epsgCode}`);
      }
    }

    const w84persistableReference =
      '{"wkt":"GEOGCS[\\"GCS_WGS_1984\\",DATUM[\\"D_WGS_1984\\",SPHEROID[\\"WGS_1984\\",6378137.0,298.257223563]],PRIMEM[\\"Greenwich\\",0.0],UNIT[\\"Degree\\",0.0174532925199433],AUTHORITY[\\"EPSG\\",4326]]","ver":"PE_10_3_1","name":"GCS_WGS_1984","authCode":{"auth":"EPSG","code":"4326"},"type":"LBC"}';

    const body = {
      fromCRS,
      toCRS: w84persistableReference,
      points: points.map(p => ({ x: p[0], y: p[1], z: 0 }))
    };
    const bodyString = JSON.stringify(body);
    const r = await this.fetchOSDU<{
      points: { x: number; y: number; z: number }[];
    }>("/api/crs/converter/v4/convert", {
      method: "POST",
      headers: {
        "Content-Type": `application/json`,
        "Content-Length": `${bodyString.length}`
      },
      body: bodyString
    });
    if (r === undefined) {
      return Promise.reject("Invalid conversion");
    }
    return r.points.map(p => [p.x, p.y]);
  }

  /**
   * Get the osdu alias
   *
   * @static
   * @param {IResqmlDataObject} dataObject
   * @return {string|undefined} alias if exists
   * @memberof OSDUContext
   */
  public static osduAlias(dataObject: IResqmlDataObject): string | undefined {
    const dataObjectType = dataObject.$type;
    if (dataObjectType === undefined) {
      return undefined;
    }
    if (
      dataObjectType.startsWith("eml20") ||
      dataObjectType.startsWith("resqml20")
    ) {
      const o = dataObject as SimpleJson<Resqml20.AbstractResqmlDataObject>;
      const al = o.Aliases?.find(a => a.Authority === "osdu");

      if (al && al.Identifier) {
        return al.Identifier;
      }
    } else {
      const o = dataObject as SimpleJson<Eml23.AbstractObject>;
      const al = o.Aliases?.find(a => a.Authority === "osdu");
      if (al && al.Identifier) {
        return al.Identifier;
      }
    }
    return undefined;
  }

  /**
   * Get the osdu id using the uuid and the alias information
   *
   * @static
   * @param {string} id
   * @param {string} dataObjectType
   * @param {IResqmlDataObject} dataObject
   * @return {string} id
   * @memberof OSDUContext
   */
  public static osduId(id: string, dataObject: IResqmlDataObject): string {
    const alias = this.osduAlias(dataObject);
    return alias ?? id;
  }

  /** `partition:group--Entity:id[:version]` — the shape of a full OSDU record id. */
  private static readonly RECORD_ID_PATTERN = /^[^:]+:[a-z-]+--[A-Za-z0-9]+:[^:]+(:\d*)?$/;

  /**
   * Record id named by an OSDU relationship reference. References (`WellboreID`,
   * `WellID`, …) are written `id:` (any version) or `id:<version>` (pinned);
   * the record identity is the `id` in both forms, so everything keyed on a
   * master-data record (deterministic uuids, `osdu` aliases, Storage reads)
   * goes through this normalisation. A bare `id` is returned unchanged.
   */
  public static recordIdOfReference(reference: string): string {
    return reference.replace(/:\d*$/, "");
  }

  /**
   * Build the OSDU record id of a data object.
   *
   * Identity rule (I1/I2): an `osdu` alias *is* the record — when it holds a
   * full record id (`partition:group--Entity:id`) it is returned verbatim, so
   * an aliased WITSML/RESQML object maps onto the existing master-data record
   * instead of minting `partition:group--Entity:partition:group--Entity:id`.
   * A bare alias (or no alias → the uuid) is prefixed with the given group
   * and entity (`group--Entity`).
   *
   * @param partition data partition the record lives in
   * @param groupEntity `master-data--Well`, `work-product-component--WellLog`, …
   * @param uuid the object's uuid, used when there is no alias
   * @param dataObject the object whose `Aliases` are consulted
   */
  public static osduRecordId(
    partition: string,
    groupEntity: string,
    uuid: string,
    dataObject: IResqmlDataObject
  ): string {
    const id = this.osduId(uuid, dataObject);
    return this.RECORD_ID_PATTERN.test(id) ? id : `${partition}:${groupEntity}:${id}`;
  }

  /**
   * Convert an ETP URI to an OSDU SRN
   *
   * @param {string} uri
   * @param {IResqmlDataObject} obj
   * @return {(string | undefined)}
   * @memberof OSDUContext
   */
  public uriToSrn(uri: string, obj: IResqmlDataObject): string | undefined {
    if (uri === undefined) {
      return undefined;
    }
    const etp = new EtpUri(uri);
    const r: OSDUEntry | undefined = ResqmlOSDU.get(etp.dataObjectType);
    if (r === undefined) {
      return undefined;
    }
    const groupEntity = r.osduKind(obj).split(":")[2];
    const srn = OSDUContext.osduRecordId(this.partition, groupEntity, etp.uuid, obj);
    this.srnToUri.set(srn, uri);
    return srn;
  }

  /**
   * Build the dataset Id from an URI
   *
   * @param {string} uri
   * @return {string}
   * @memberof OSDUContext
   */
  public datasetId(uri: EtpUri): string {
    return encodeURIComponent(uri.dataSpace.replace("/", "-")).replace(
      "%",
      "_"
    );
  }

  /**
   * Create dataset SRN
   *
   * @param {string} objectUri
   * @return {(string[] | undefined)}
   * @memberof WorkProductComponent
   */
  public datasets(objectUri: string): string[] | undefined {
    // TODO the current manifest ingestion does not ingest WPC id datasets info is present, so temporary removing it
    const d = [
      `${this.partition}:dataset--ETPDataspace:${this.datasetId(
        new EtpUri(objectUri)
      )}:`
    ];

    return d.length > 0 ? d : undefined;
  }

  /**
   * Filter out all resources already in OSDU catalog.
   * Uses the authoritative Storage batch fetch endpoint (source of truth,
   * no Search index lag) for O(N/batch) HTTP calls instead of O(N).
   *
   * @param {string[]} srn
   * @return {Promise<string[]>}
   * @memberof OSDUContext
   */
  public async filterOSDUResources(srn: string[]): Promise<string[]> {
    if (srn.length === 0) return [];
    // Authoritative existence check against the Storage service (source of
    // truth). Unlike Search, Storage has no index lag, so records written
    // moments earlier in the same build are reliably seen and not re-created.
    const found = await this.batchOsduRecordVersions(srn);
    return srn.filter(s => !found.has(s.endsWith(":") ? s.slice(0, -1) : s));
  }

  /**
   * Authoritatively resolve which ids already exist in the OSDU Storage
   * service, along with their current version, using the Storage batch fetch
   * endpoint (POST /api/storage/v2/query/records). This reads the source of
   * truth directly (no Search/ES index lag), so records written moments
   * earlier are reliably seen.
   *
   * Ids may be passed with or without a trailing ':'. The returned Map is
   * keyed by the clean id (no trailing ':').
   *
   * @param {string[]} ids
   * @return {Promise<Map<string, number>>}
   * @memberof OSDUContext
   */
  public async batchOsduRecordVersions(
    ids: string[]
  ): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    if (ids.length === 0) return result;
    const clean = ids.map(i => (i.endsWith(":") ? i.slice(0, -1) : i));
    // Reference data is always resolved from the shared catalog; the records
    // the build emits itself may be WIP of the collaboration project, so
    // their existence is checked under that scope.
    const byScope = new Map<OsduRecordScope, string[]>();
    for (const id of clean) {
      const scope = scopeOfRecordId(id);
      byScope.set(scope, [...(byScope.get(scope) ?? []), id]);
    }
    await Promise.all(
      [...byScope.entries()].flatMap(([scope, scoped]) =>
        this.divideIntoChunks(scoped, 20).map(async chunk => {
          const found = await this.pushOSDU<
            { records: string[] },
            { records: { id: string; version: number }[] }
          >(`/api/storage/v2/query/records`, { records: chunk }, scope);
          found?.records?.forEach(r => {
            if (r?.id !== undefined) {
              result.set(r.id, r.version);
            }
          });
        })
      )
    );
    return result;
  }

  /**
   * Get the version of a resource currently in OSDU catalog
   *
   * @param {string} srn
   * @return {(Promise<number | undefined>)}
   * @memberof OSDUContext
   */
  public async getOSDUResourceVersion(
    srn: string
  ): Promise<number | undefined> {
    const key = srn.endsWith(":") ? srn.slice(0, -1) : srn;
    const cached = this.osduVersionCache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const pending = this.getOSDUResourceVersionUncached(srn);
    this.osduVersionCache.set(key, pending);
    return pending;
  }

  /**
   * Master-data minting rule (WellboreDdmsReplacement §9 I1 / UC-W3): the
   * catalog owns master data. An object WITHOUT an `osdu` alias is RDDMS-born
   * and its record id is minted from the uuid; once the catalog holds that
   * record the converter must decline so a rebuild never re-mints or
   * overwrites it. An ALIASED object *is* a catalog record: it is never
   * declined here so the manifest reconciliation can merge `DDMSDatasets`
   * into the stored record (or skip it when already linked).
   *
   * @return true when `id` was minted by RDDMS and already exists in Storage
   */
  public async isMintedRecordCatalogued(
    dataObject: IResqmlDataObject,
    id: string | undefined
  ): Promise<boolean> {
    if (!id || !this.bearer || OSDUContext.osduAlias(dataObject) !== undefined) {
      return false;
    }
    return (await this.getOSDUResourceVersion(id)) !== undefined;
  }

  private async getOSDUResourceVersionUncached(
    srn: string
  ): Promise<number | undefined> {
    try {
      const d = srn.split(":");
      if (d.length < 3) {
        return Promise.reject(new Error("Invalid srn " + srn));
      }
      const r: { recordId: string; versions: number[] } | undefined =
        await this.fetchOSDU<{ recordId: string; versions: number[] }>(
          `/api/storage/v2/records/versions/${d[0]}:${d[1]}:${d[2]}`
        );
      if (r === undefined) {
        return undefined;
      }
      let version: number | undefined = undefined;
      r.versions.forEach((v: number) => {
        version = version === undefined ? v : Math.max(v, version);
      });
      return version;
    } catch (e) {
      return undefined;
    }
  }

  /**
   * Divide array in to array of given size
   *
   * @template T
   * @param {T[]} arr starting array
   * @param {number} size maximum size for new arrays
   * @return {T[][]}
   * @memberof OSDUContext
   */
  public divideIntoChunks<T>(arr: T[], size: number): T[][] {
    const res = [];
    let ind = 0;
    while (ind < arr.length) {
      res.push(arr.slice(ind, (ind += size)));
    }
    return res;
  }

  /**
   * Filter out all reference data already in OSDU catalog
   *
   * @param {string[]} srn
   * @return {Promise<string[]>}
   * @memberof OSDUContext
   */
  public async filterOSDUReferenceData(srn: string[]): Promise<string[]> {
    srn = srn
      .map(s => {
        const token = s.split(":");
        if (token.length > 2 && token[1] === "reference-data--PropertyType") {
          const uid = getPropertyTypeIDFromResqmlAlias(token[2]);
          if (uid !== undefined) {
            return `${token[0]}:reference-data--PropertyType:${uid}:`;
          }
        }
        return s;
      })
      .filter(s => this.created.get(s.slice(0, -1)) === undefined);
    if (srn.length === 0) return [];
    // Authoritative existence check against the Storage service (source of
    // truth). Unlike Search, Storage has no index lag, so reference-data
    // written moments earlier is reliably seen and not falsely reported as
    // "missing" (which, in strict mode, would raise a bogus "Missing
    // reference(s)" failure).
    const found = await this.batchOsduRecordVersions(srn);
    return srn.filter(s => !found.has(s.endsWith(":") ? s.slice(0, -1) : s));
  }

  /**
   * Get the current version of each id already present in OSDU.
   *
   * Uses the authoritative Storage batch fetch endpoint
   * (POST /api/storage/v2/query/records) rather than Elasticsearch Search.
   * This reads the source of truth directly (no Search/ES index lag, so a
   * record written moments earlier in the same build is reliably seen) and
   * collapses the previous ~N/20 slow Search queries into faster concurrent
   * Storage batch fetches. The returned Map is keyed by the clean id (no
   * trailing ':'); ids may be passed with or without one.
   *
   * @param {string[]} ids
   * @return {Promise<Map<string, number>>}
   * @memberof OSDUContext
   */
  public async getVersions(ids: string[]): Promise<Map<string, number>> {
    return this.batchOsduRecordVersions(ids);
  }

  /**
   * Fetch data in OSDU environment
   *
   * @private
   * @template T
   * @param {string} path
   * @param {RequestInit} [init] additional information
   * @return {(Promise<T | undefined>)}
   * @memberof OSDUContext
   */
  public async fetchOSDU<T>(
    path: string,
    init?: RequestInit,
    scope: OsduRecordScope = "shared"
  ): Promise<T | undefined> {
    const r = await this.fetchOSDUResponse<T>(path, init, scope);
    return r.status >= 200 && r.status < 300 ? r.body : undefined;
  }

  /**
   * Request headers for an OSDU call. The `x-collaboration` header is added
   * for `collaboration`-scoped requests only (records this build emits);
   * `shared` requests (reference data, referenced master-data, registries)
   * always address the system of record.
   */
  public osduHeaders(scope: OsduRecordScope = "shared"): Record<string, string> {
    return {
      Authorization: `Bearer ${this.bearer}`,
      "data-partition-id": this.partition,
      ...(scope === "collaboration" && this.collaboration
        ? { "x-collaboration": this.collaboration }
        : {})
    };
  }

  /**
   * Fetch data in OSDU environment, keeping the HTTP outcome: `status` is the
   * upstream status code (0 when the request itself failed) and `body` the
   * parsed JSON of a 2xx answer. Lets callers tell "not found" from an
   * unreachable or failing service; {@link fetchOSDU} is the lenient wrapper.
   *
   * @template T
   * @param {string} path
   * @param {RequestInit} [init] additional information
   * @param {OsduRecordScope} [scope] `shared` (default) or `collaboration`
   * @return {Promise<{ status: number; body?: T }>}
   * @memberof OSDUContext
   */
  public async fetchOSDUResponse<T>(
    path: string,
    init?: RequestInit,
    scope: OsduRecordScope = "shared"
  ): Promise<{ status: number; body?: T }> {
    const headers: HeadersInit = this.osduHeaders(scope);
    if (init === undefined) {
      init = { headers };
    } else {
      if (init.headers === undefined) {
        init.headers = headers;
      } else if (typeof init.headers === "object") {
        init.headers = { ...init.headers, ...headers };
      }
    }
    const url = this.osduUrl + path;
    // SSRF guard (CWE-918): safeFetch rejects non-http(s) schemes / malformed
    // URLs and, when RDMS_OUTBOUND_ALLOWED_HOSTS is set, non-allowlisted hosts.
    return safeFetch(url, init)
      .then(async r => {
        if (r.status < 200 || r.status >= 300) {
          return { status: r.status };
        }
        return { status: r.status, body: (await r.json()) as T };
      })
      .catch(() => {
        return { status: 0 };
      });
  }

  /**
   * Post data in OSDU environment
   *
   * @template T
   * @template R
   * @param {string} url to post at
   * @param {T} body payload
   * @param {OsduRecordScope} [scope] `shared` (default) or `collaboration`
   * @return {Promise<boolean>}
   * @memberof OSDUContext
   */
  public async pushOSDU<T, R>(
    url: string,
    body: T,
    scope: OsduRecordScope = "shared"
  ): Promise<R | undefined> {
    try {
      const bodyString = JSON.stringify(body);
      return await this.fetchOSDU<R>(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": `application/json`,
            "Content-Length": `${bodyString.length}`
          },
          body: bodyString
        },
        scope
      );
    } catch (e) {
      return undefined;
    }
  }
}

/**
 * Store an OSDU reference data information
 *
 * @export
 * @class ReferenceData
 */
export class ReferenceData {
  public acl: AccessControlList;
  createTime: Date;
  createUser: string;
  id: string;
  kind: string;
  legal: LegalMetaData;
  tags?: { [key: string]: string };
  version: number;
  data: ExistenceKindData & {
    ParentPropertyTypeID?: string;
    UnitQuantityID?: string;
  };

  constructor(context: OSDUContext, id: string) {
    //${context.namespace}:reference-data--${osduType}:${value}:

    let Code: string | undefined;
    let kind = "";
    const idSplit = id.split(":");
    if (idSplit.length >= 3) {
      Code = idSplit[2];
      kind = `osdu:wks:${idSplit[1]}:1.0.0`;
    }

    this.acl = { owners: [], viewers: [] };
    this.legal = {
      legaltags: [],
      otherRelevantDataCountries: []
    };
    const dataspaces = context.dataspaceACLs.keys();
    // Get the acl/legal from the first dataspace if available
    for (const ds of dataspaces) {
      const aclLegal = context.dataspaceACLs.get(ds);
      if (aclLegal !== undefined) {
        this.acl = aclLegal.acl;
        this.legal = aclLegal.legal;
        break;
      }
    }

    this.tags = context.tags;
    this.createTime = new Date(Date.now());
    this.createUser = context.submitter;
    this.kind = kind;
    this.id = id;
    this.version = 1;
    this.data = {
      ExistenceKind: context.addReferenceData("ExistenceKind", "Actual"),
      Code,
      Name: `${idSplit[1].slice(16)}-${Code}`,
      CommitDate: this.createTime
    };
    if (idSplit[1] === "reference-data--PropertyType") {
      // Workaround if Energistics PropertyType are not available
      this.data.ParentPropertyTypeID = context.addReferenceData(
        "PropertyType",
        getPropertyTypeIDFromResqmlAlias("quantity")
      );
      // none UnitQuantity
      this.data.UnitQuantityID = context.addReferenceData(
        "UnitQuantity",
        "none"
      );
    }
  }
}
