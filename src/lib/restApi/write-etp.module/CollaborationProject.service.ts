// ============================================================================
// Copyright 2019-2026 Open ETP Client contributors. All rights reserved.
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
 * Collaboration project binding of a dataspace
 * (`POST|GET /dataspaces/{id}/collaboration`).
 *
 * The OSDU Project-and-Workflow service (PWS, `/api/pws/v1`) owns the
 * `master-data--CollaborationProject` record. A project distinguishes two
 * memberships, mirrored here:
 * - **trusted** — records that already exist in the system of record are
 *   *assigned* to the project by id (`POST /projects/{id}/resources`); they
 *   are never re-written or tagged.
 * - **wip** — records are *written* with `x-collaboration: id=<Namespace>,…`
 *   and live in the project namespace until published
 *   (`GET /projects/{id}/wip-resources`).
 *
 * The binding itself is persisted on the dataspace (`CustomData.
 * collaborationProject` = CP record id) and mirrored in the CP record
 * (`data.ExtensionProperties.DataspaceURI`). Without an explicit project a
 * deterministic project (uuid v5 of the dataspace name) is resolved or
 * created, so repeated calls are idempotent.
 */

import { decode, JwtPayload } from "jsonwebtoken";

import { Energistics, EtpUri, ResqmlClient } from "../../client/ResqmlClient";
import { EtpDataValue } from "../../common/EtpTypes";
import { osduUrl } from "../../common/config";
import { safeFetch } from "../../common/SafeFetch";
import Logging from "../../common/Logging";
import { OSDUContext } from "../../jsonTypes/OsduContext";
import { createManifest, getACLForDataspace } from "../../jsonTypes/Manifest";
import {
  CollaborationProjectManifest,
  deriveCollaborationId
} from "../../jsonTypes/CollaborationProject";
import {
  formatCollaborationHeader,
  isReferenceDataId
} from "../../jsonTypes/CollaborationScope";
import { createSession } from "../ControllerUtils";
import {
  CatalogIngestionResult,
  performCatalogIngestion
} from "./catalogIngestion";

const logger = Logging.getLogger("EtpClient");

export const PWS_BASE_PATH = "/api/pws/v1";
/** Dataspace CustomData key holding the bound CollaborationProject record id. */
export const COLLABORATION_CUSTOM_DATA_KEY = "collaborationProject";

export type CollaborationMembership = "trusted" | "wip";

export interface CollaborationAuth {
  bearer: string;
  partition: string;
}

export interface CollaborationBindRequest {
  /** Existing CP record id; omitted = deterministic project of the dataspace. */
  project?: string;
  /** Object URIs (default: every object of the dataspace). */
  uris?: string[];
  membership: CollaborationMembership;
}

export interface CollaborationProjectRecord {
  id: string;
  kind: string;
  version?: number;
  data: {
    Name?: string;
    Namespace?: string;
    LifecycleStatusID?: string;
    ExtensionProperties?: Record<string, unknown>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface CollaborationBinding {
  /** CP record id. */
  project: string;
  /** Collaboration uuid (CP `data.Namespace`). */
  collaborationId: string;
  /** Ready-to-send `x-collaboration` header value. */
  collaboration: string;
  /** True when this call created the project in PWS. */
  created: boolean;
  record: CollaborationProjectRecord;
}

export interface CollaborationBindResult extends CollaborationBinding {
  membership: CollaborationMembership;
  /** trusted: ids assigned to the project. */
  assigned?: string[];
  /** wip: outcome of the collaboration-scoped ingest. */
  ingestion?: CatalogIngestionResult;
}

export interface CollaborationView extends CollaborationBinding {
  resources: string[];
  wipResources: string[];
}

/** Upstream PWS/Storage failure, mapped to an HTTP status by the controller. */
export class PwsError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
  }
}

// ── PWS client ───────────────────────────────────────────────────────────────

/**
 * CP `data` fields PWS owns and rejects on `POST /projects` (live pws-core
 * 0.30: "LifecycleEvents should not be provided.", "Invalid LifecycleStatusID
 * value" — PWS stamps status `Created` and the first lifecycle event itself).
 * The shared CollaborationProject manifest (also ingested as-is through
 * Storage) keeps them; the PWS proposal is the manifest minus this list.
 */
const PWS_OWNED_DATA_FIELDS = ["LifecycleEvents", "LifecycleStatusID"] as const;

const asPwsProposal = (
  record: CollaborationProjectRecord
): CollaborationProjectRecord => {
  const data = { ...record.data };
  for (const field of PWS_OWNED_DATA_FIELDS) {
    delete data[field];
  }
  return { ...record, data };
};

const isMissingTrustedCollection = (body: unknown): boolean =>
  typeof body === "object" &&
  body !== null &&
  /trusted collection id is not found/i.test(String((body as { message?: unknown }).message));

/** Thin typed client over the PWS REST surface (no collaboration header). */
export class PwsClient {
  constructor(private readonly auth: CollaborationAuth) {}

  private async call<T>(
    method: string,
    path: string,
    body?: unknown
  ): Promise<{ status: number; body?: T }> {
    const url = `${osduUrl}${PWS_BASE_PATH}${path}`;
    const init: RequestInit = {
      method,
      headers: {
        Authorization: `Bearer ${this.auth.bearer}`,
        "data-partition-id": this.auth.partition,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    };
    let res;
    try {
      res = await safeFetch(url, init);
    } catch (e) {
      throw new PwsError(
        424,
        `Project-and-Workflow service unreachable at ${osduUrl}${PWS_BASE_PATH}`,
        e instanceof Error ? e.message : String(e)
      );
    }
    const text = await res.text();
    let parsed: T | undefined;
    if (text) {
      try {
        parsed = JSON.parse(text) as T;
      } catch {
        parsed = text as unknown as T;
      }
    }
    if (res.status >= 500) {
      throw new PwsError(424, `PWS ${method} ${path} answered ${res.status}`, parsed);
    }
    return { status: res.status, body: parsed };
  }

  async getProject(id: string): Promise<CollaborationProjectRecord | undefined> {
    const r = await this.call<CollaborationProjectRecord>(
      "GET",
      `/projects/${encodeURIComponent(id)}`
    );
    if (r.status === 404) return undefined;
    if (r.status !== 200) {
      throw new PwsError(r.status, `PWS project lookup failed (${r.status})`, r.body);
    }
    return r.body;
  }

  async createProject(
    record: CollaborationProjectRecord
  ): Promise<CollaborationProjectRecord> {
    const r = await this.call<CollaborationProjectRecord>(
      "POST",
      "/projects",
      asPwsProposal(record)
    );
    if (r.status !== 201 && r.status !== 200) {
      throw new PwsError(r.status, `PWS project creation failed (${r.status})`, r.body);
    }
    // PWS answers the stored record; fall back to what we sent.
    return r.body && typeof r.body === "object" && "id" in r.body ? r.body : record;
  }

  async getResources(id: string): Promise<string[]> {
    const r = await this.call<string[]>("GET", `/projects/${encodeURIComponent(id)}/resources`);
    // pws-core 0.30 answers 400 "Trusted Collection ID is not found in the
    // project." until the first assignment creates the collection: that is
    // the live encoding of "no trusted members yet", not a caller error.
    if (r.status === 400 && isMissingTrustedCollection(r.body)) {
      return [];
    }
    if (r.status !== 200) {
      throw new PwsError(r.status, `PWS resources lookup failed (${r.status})`, r.body);
    }
    return Array.isArray(r.body) ? r.body : [];
  }

  async assignResources(id: string, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const r = await this.call("POST", `/projects/${encodeURIComponent(id)}/resources`, ids);
    if (r.status !== 201 && r.status !== 200) {
      throw new PwsError(r.status, `PWS resource assignment failed (${r.status})`, r.body);
    }
  }

  async getWipResources(id: string): Promise<string[]> {
    const r = await this.call<string[]>("GET", `/projects/${encodeURIComponent(id)}/wip-resources`);
    if (r.status !== 200) {
      throw new PwsError(r.status, `PWS wip-resources lookup failed (${r.status})`, r.body);
    }
    return Array.isArray(r.body) ? r.body : [];
  }
}

// ── binding ──────────────────────────────────────────────────────────────────

const cpRecordId = (partition: string, collaborationId: string): string =>
  `${partition}:master-data--CollaborationProject:${collaborationId}`;

const boundProjectOf = (
  dataspace: Energistics.Etp.v12.Datatypes.Object.Dataspace
): string | undefined => {
  const dv = dataspace.customData.get(COLLABORATION_CUSTOM_DATA_KEY);
  const v = dv?.item && (dv.item as { _string?: unknown })._string;
  return typeof v === "string" && v.length > 0 ? v : undefined;
};

const newContext = (auth: CollaborationAuth): OSDUContext => {
  const jwt = decode(auth.bearer) as JwtPayload | null;
  const context = new OSDUContext(
    auth.partition,
    jwt && typeof jwt === "object" ? jwt.unique_name : undefined,
    undefined,
    // Emit (rather than reject) missing references: the build only derives
    // record ids here, existence is checked explicitly per membership.
    true,
    false // includeArrayData
  );
  context.bearer = auth.bearer;
  context.generateLineageActivity = false;
  return context;
};

const bindingOf = (
  record: CollaborationProjectRecord,
  created: boolean
): CollaborationBinding => {
  const collaborationId = record.data?.Namespace ?? record.id.split(":").pop() ?? "";
  return {
    project: record.id,
    collaborationId,
    collaboration: formatCollaborationHeader(collaborationId),
    created,
    record
  };
};

const loadDataspace = async (
  client: ResqmlClient,
  dataspaceId: string
): Promise<Energistics.Etp.v12.Datatypes.Object.Dataspace> => {
  const uri = EtpUri.createDataSpaceUri(dataspaceId).uri;
  const ds = (await client.getDataspaceInfo([uri]))[0];
  if (!ds) {
    throw new PwsError(404, `Dataspace '${dataspaceId}' not found`);
  }
  return ds;
};

/**
 * Resolve the project of a dataspace: explicit `project` > binding stored on
 * the dataspace > deterministic project (created in PWS when missing).
 */
const resolveProject = async (
  pws: PwsClient,
  context: OSDUContext,
  dataspace: Energistics.Etp.v12.Datatypes.Object.Dataspace,
  explicit?: string
): Promise<CollaborationBinding> => {
  const dsName = new EtpUri(dataspace.uri).dataSpace;
  const requested = explicit ?? boundProjectOf(dataspace);
  if (requested) {
    const record = await pws.getProject(requested);
    if (!record) {
      throw new PwsError(
        explicit ? 404 : 412,
        explicit
          ? `CollaborationProject '${requested}' not found in PWS`
          : `Dataspace '${dsName}' is bound to '${requested}' which no longer exists in PWS`
      );
    }
    return bindingOf(record, false);
  }
  const collaborationId = deriveCollaborationId(dsName);
  const id = cpRecordId(context.partition, collaborationId);
  const existing = await pws.getProject(id);
  if (existing) {
    return bindingOf(existing, false);
  }
  context.dataspaceACLs.set(dataspace.uri, getACLForDataspace(dataspace));
  const proposal = CollaborationProjectManifest(
    dataspace,
    context,
    collaborationId
  ) as unknown as CollaborationProjectRecord;
  const record = await pws.createProject(proposal);
  logger.info(`Created CollaborationProject ${record.id} for dataspace '${dsName}'`);
  return bindingOf(record, true);
};

/**
 * Persist the binding on the dataspace (`CustomData.collaborationProject`).
 * Best effort: a store that does not accept PutDataspaces on an existing
 * dataspace leaves the binding discoverable through the deterministic
 * project / CP `ExtensionProperties.DataspaceURI` only.
 */
const persistBinding = async (
  client: ResqmlClient,
  dataspace: Energistics.Etp.v12.Datatypes.Object.Dataspace,
  project: string
): Promise<boolean> => {
  if (boundProjectOf(dataspace) === project) return true;
  const customData = new Map(dataspace.customData);
  customData.set(COLLABORATION_CUSTOM_DATA_KEY, EtpDataValue.fromUnknown(project));
  try {
    return await client.createDataspaces([
      {
        uri: dataspace.uri,
        path: dataspace.path,
        customData,
        storeLastWrite: BigInt(Date.now()),
        storeCreated: dataspace.storeCreated
      }
    ]);
  } catch (e) {
    logger.warn(
      `Could not persist collaboration binding on ${dataspace.uri}: ${e instanceof Error ? e.message : String(e)}`
    );
    return false;
  }
};

/**
 * OSDU record ids of `uris`: the records the build emits for them plus every
 * object they reference (`context.srnToUri`, i.e. the dependency closure the
 * manifest would otherwise resolve from the catalog). Reference data is
 * excluded. Independent of catalog state, unlike the emitted manifest alone,
 * which omits referenced objects that already exist.
 */
const recordIdsOf = async (
  client: ResqmlClient,
  context: OSDUContext,
  uris: string[]
): Promise<string[]> => {
  const manifest = await createManifest(client, uris, context, ["*"], 100000, "canonical", []);
  const records = [
    ...(manifest.Data?.Datasets ?? []),
    ...(manifest.Data?.WorkProductComponents ?? []),
    ...(manifest.Data?.WorkProduct ? [manifest.Data.WorkProduct] : []),
    ...(manifest.MasterData ?? [])
  ] as Array<{ id?: string }>;
  const ids = new Set<string>();
  const add = (id: unknown): void => {
    if (typeof id === "string" && id.length > 0 && !isReferenceDataId(id)) {
      ids.add(id.endsWith(":") ? id.slice(0, -1) : id);
    }
  };
  records.forEach(r => add(r.id));
  context.srnToUri.forEach((_uri, srn) => add(srn));
  return [...ids].sort();
};

const assertUrisInDataspace = (dataspaceId: string, uris: string[]): void => {
  const bad = uris.filter(u => {
    try {
      return new EtpUri(u).dataSpace !== dataspaceId;
    } catch {
      return true;
    }
  });
  if (bad.length > 0) {
    throw new PwsError(
      400,
      `URIs must belong to dataspace '${dataspaceId}': ${bad.slice(0, 5).join(", ")}`
    );
  }
};

/**
 * Bind a dataspace to a collaboration project and add the selected objects
 * as trusted (assigned) or WIP (ingested under the collaboration) members.
 */
export const bindCollaboration = async (
  dataspaceId: string,
  body: CollaborationBindRequest,
  auth: CollaborationAuth
): Promise<CollaborationBindResult> => {
  if (body.uris) assertUrisInDataspace(dataspaceId, body.uris);
  const pws = new PwsClient(auth);
  const context = newContext(auth);
  const client = await createSession(auth.bearer, auth.partition);
  try {
    const dataspace = await loadDataspace(client, dataspaceId);
    const binding = await resolveProject(pws, context, dataspace, body.project);
    await persistBinding(client, dataspace, binding.project);
    const uris = body.uris?.length ? body.uris : [dataspace.uri];

    if (body.membership === "trusted") {
      const ids = await recordIdsOf(client, context, uris);
      // Trusted members must already exist in the system of record (shared
      // scope); nothing is written.
      const found = await context.batchOsduRecordVersions(ids);
      const missing = ids.filter(i => !found.has(i));
      if (missing.length > 0) {
        throw new PwsError(
          412,
          `${missing.length} record(s) are not in the OSDU catalog; ingest them first or use membership "wip"`,
          { missing }
        );
      }
      await pws.assignResources(binding.project, ids);
      return { ...binding, membership: "trusted", assigned: ids };
    }

    await client.closeSession();
    const ingestion = await performCatalogIngestion(
      "records",
      dataspaceId,
      { ...auth, collaboration: binding.collaboration, collaborationProject: binding.project },
      false,
      body.uris?.length ? { uris: body.uris, typePatterns: ["*"], excludePatterns: [] } : undefined
    );
    if (ingestion.status === "failed") {
      throw new PwsError(424, `WIP ingest failed: ${ingestion.error ?? "unknown"}`, ingestion);
    }
    return { ...binding, membership: "wip", ingestion };
  } finally {
    await client.closeSession().catch(() => undefined);
  }
};

/** Project bound to the dataspace with its trusted and WIP members. */
export const describeCollaboration = async (
  dataspaceId: string,
  auth: CollaborationAuth
): Promise<CollaborationView> => {
  const pws = new PwsClient(auth);
  const client = await createSession(auth.bearer, auth.partition);
  try {
    const dataspace = await loadDataspace(client, dataspaceId);
    const dsName = new EtpUri(dataspace.uri).dataSpace;
    const id =
      boundProjectOf(dataspace) ??
      cpRecordId(auth.partition, deriveCollaborationId(dsName));
    const record = await pws.getProject(id);
    if (!record) {
      throw new PwsError(404, `Dataspace '${dsName}' is not bound to a collaboration project`);
    }
    const binding = bindingOf(record, false);
    const [resources, wipResources] = await Promise.all([
      pws.getResources(binding.project),
      pws.getWipResources(binding.project)
    ]);
    return { ...binding, resources, wipResources };
  } finally {
    await client.closeSession().catch(() => undefined);
  }
};
