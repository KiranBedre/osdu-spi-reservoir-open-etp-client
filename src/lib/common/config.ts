// ============================================================================
// Copyright 2022 Emerson Paradigm Holding LLC. All rights reserved.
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

const unsetEnvVars: string[] = [];
[
  "RDMS_ETP_PROTOCOL",
  "RDMS_ETP_HOST",
  "RDMS_ETP_PORT",
  "RDMS_REST_ROOT_PATH",
  "RDMS_REST_PORT"
].forEach(envVarName => {
  if (!process.env[envVarName]) {
    unsetEnvVars.push(envVarName);
  }
});
if (unsetEnvVars.length > 0) {
  throw new Error(
    "The following environment variables must be set: " +
    unsetEnvVars.join(", ")
  );
}

export const etpServerProtocol = process.env.RDMS_ETP_SSL === "true"
  ? "wss"
  : (process.env.RDMS_ETP_PROTOCOL as string);
export const etpServerHost = process.env.RDMS_ETP_HOST as string;
export const etpServerPort = process.env.RDMS_ETP_PORT as string;
export const etpServerPath = (process.env.RDMS_ETP_PATH as string) || "";
export const etpServerUrl = `${etpServerProtocol}://${etpServerHost}:${etpServerPort}${etpServerPath}/`;

/**
 * Dedicated compute-server endpoint. An open-etp-server started with
 * RDMS_SERVER_ROLE=compute advertises/serves only the read-only DataArray
 * surface (Core + DataArray; writes are rejected), so it can be scaled
 * independently of the write/store tier. Read-only array-compute requests
 * (stats / reduce / where / where-multi) are routed here when
 * RDMS_ETP_COMPUTE_HOST and/or RDMS_ETP_COMPUTE_PORT are configured; otherwise
 * the compute URL collapses to the normal store URL so single-server
 * deployments are unaffected. The protocol/TLS/path are shared with the store
 * endpoint; only host and port can differ.
 */
export const etpComputeHost =
  (process.env.RDMS_ETP_COMPUTE_HOST as string) || etpServerHost;
export const etpComputePort =
  (process.env.RDMS_ETP_COMPUTE_PORT as string) || etpServerPort;
export const etpComputeUrl = `${etpServerProtocol}://${etpComputeHost}:${etpComputePort}${etpServerPath}/`;
/** True when a distinct compute endpoint is configured. */
export const computeRoutingEnabled = etpComputeUrl !== etpServerUrl;

/**
 * URL under which *other* open-etp-servers reach this gateway's store. Used as
 * `RemoteServer.sourceServer` when a remote store is asked to pull a dataspace
 * from here (`POST /dataspaces/{id}/clone` with `Remote.Direction = "to"`, only
 * when the native push is unavailable).
 * Defaults to the store URL the gateway itself uses; override with
 * `RDMS_ETP_PEER_URL` when the store is only reachable from peers through a
 * different host name (container network, ingress, ...).
 */
export const etpPeerUrl =
  (process.env.RDMS_ETP_PEER_URL as string) || etpServerUrl;

/** A named remote open-etp-server a dataspace can be copied to or from. */
export interface RemoteStore {
  /** Name of the entry in `RDMS_REMOTE_TARGETS`. */
  name: string;
  /** URL the gateway uses to open an ETP session on the remote store. */
  url: string;
  /** URL the *local* store uses to reach the remote store (defaults to `url`). */
  storeUrl: string;
  /** data-partition-id to use on the remote store (defaults to the caller's). */
  partition?: string;
}

const parseRemoteTargets = (raw: string | undefined): Map<string, RemoteStore> => {
  const targets = new Map<string, RemoteStore>();
  if (!raw || !raw.trim()) {
    return targets;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`RDMS_REMOTE_TARGETS is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("RDMS_REMOTE_TARGETS must be a JSON object {name: {url, storeUrl?, partition?}}");
  }
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    const entry = value as Partial<RemoteStore> | null;
    const url = entry && typeof entry.url === "string" ? entry.url.trim() : "";
    if (!/^wss?:\/\/\S+$/.test(url)) {
      throw new Error(`RDMS_REMOTE_TARGETS.${name}.url must be a ws:// or wss:// URL`);
    }
    const storeUrl =
      entry && typeof entry.storeUrl === "string" && entry.storeUrl.trim()
        ? entry.storeUrl.trim()
        : url;
    const partition =
      entry && typeof entry.partition === "string" && entry.partition.trim()
        ? entry.partition.trim()
        : undefined;
    targets.set(name, { name, url, storeUrl, partition });
  }
  return targets;
};

/**
 * Remote stores a dataspace may be cloned to / from, keyed by name. Configured
 * with `RDMS_REMOTE_TARGETS`, a JSON object such as
 * `{"backup":{"url":"wss://backup.example.com/etp","partition":"opendes"}}`.
 * Credentials are never configured here: the caller's own bearer token is
 * forwarded, so the same identity must be valid on both stores.
 */
export const remoteTargets: ReadonlyMap<string, RemoteStore> = parseRemoteTargets(
  process.env.RDMS_REMOTE_TARGETS
);

export const etpJwt = (process.env.RDMS_JWT_SECRET as string) || undefined;

/**
 * Item 24: SSL certificate verification control.
 * When RDMS_ETP_SSL_VERIFY is "false", self-signed certificates are accepted
 * for WSS connections. This eliminates the need for separate Docker images
 * for SSL vs non-SSL deployments.
 * Default: true (verify certificates).
 */
export const etpSslVerify =
  process.env.RDMS_ETP_SSL_VERIFY !== "false";

export const dataPartitionId =
  process.env.RDMS_DATA_PARTITION_MODE !== "single"
    ? (process.env.RDMS_TEST_DATA_PARTITION_ID as string)
    : undefined;

export const restApiProtocol = etpServerProtocol.startsWith("wss")
  ? "https"
  : "http";
export const restApiMainUrl =
  (process.env.RDMS_REST_MAIN_URL as string) ??
  `${restApiProtocol}://${etpServerHost}`;
export const restApiRoutePath = process.env.RDMS_REST_ROOT_PATH as string;
export const restApiServerPath =
  process.env.RDMS_REST_SERVER_PATH !== undefined
    ? process.env.RDMS_REST_SERVER_PATH
    : restApiRoutePath.endsWith("/")
      ? restApiRoutePath.substring(0, restApiRoutePath.length - 1)
      : restApiRoutePath;
export const restApiPort = parseInt(process.env.RDMS_REST_PORT as string);
// GraphQL (Apollo) is mounted by its own middleware, not a NestJS controller,
// so it does not inherit the global prefix: mount it explicitly under the same
// prefix (restApiRoutePath, what setGlobalPrefix receives) so it is reachable
// through the same ingress route as the REST API and matches the published
// OpenAPI path. RDMS_REST_SERVER_PATH only affects the advertised Swagger URL,
// so it is deliberately not used here. The bare "/graphql" (standalone
// deployments, pre-M28 clients) is kept as an alias in App.ts.
export const graphqlRoutePath = `${restApiRoutePath.replace(/\/+$/, "")}/graphql`;
export const graphqlLegacyRoutePath = "/graphql";
export const openApiPort =
  parseInt(process.env.OPEN_API_PORT as string) || restApiPort;

/**
 * Maximum accepted request body size for the REST API (Express body-parser
 * `limit`). Large corner-point grids and JSON-encoded arrays serialise to
 * hundreds of MB, so the default is generous; override with `RDMS_REST_BODY_LIMIT`
 * (any bytes/`kb`/`mb` string, e.g. "512mb").
 */
export const restApiBodyLimit =
  (process.env.RDMS_REST_BODY_LIMIT as string) || "256mb";

export const osduUrl = (process.env.RDMS_OSDU_URL as string) || restApiMainUrl;

/**
 * Path of the OSDU Wellbore DDMS API on the OSDU host (`osduUrl`), used by
 * `PUT /dataspaces/{id}/import/logs`. Override with `RDMS_WDMS_PATH`.
 */
export const wdmsPath =
  (process.env.RDMS_WDMS_PATH as string) || "/api/os-wellbore-ddms/ddms/v3";

/**
 * Default OSDU governance (ACL + legal) stamped onto a dataspace's ETP
 * CustomData **only when the gateway auto-creates a new dataspace** (e.g. via
 * `PUT /dataspaces/{id}/epc`). Existing dataspaces keep their own
 * governance untouched. Each is an optional comma-separated env var; when unset
 * the corresponding CustomData key is simply omitted.
 *
 * On OSDU-backed ETP servers a dataspace created without owners/legaltags is
 * rejected on subsequent writes ("Permission denied"), so supplying these lets
 * an upload to a brand-new dataspace succeed without a separate create call.
 */
const parseCsvEnv = (value?: string): string[] | undefined => {
  if (value === undefined) return undefined;
  const list = value.split(",").map(s => s.trim()).filter(s => s.length > 0);
  return list.length > 0 ? list : undefined;
};
export const defaultDataspaceOwners = parseCsvEnv(process.env.RDMS_DEFAULT_OWNERS);
export const defaultDataspaceViewers = parseCsvEnv(process.env.RDMS_DEFAULT_VIEWERS);
export const defaultDataspaceLegalTags = parseCsvEnv(process.env.RDMS_DEFAULT_LEGAL_TAGS);
export const defaultDataspaceDataCountries = parseCsvEnv(
  process.env.RDMS_DEFAULT_DATA_COUNTRIES
);

/**
 * ETP protocol names (Energistics.Etp.v12.Datatypes.Protocol keys) the store
 * under test must negotiate; kept next to RDMS_ETP_IMAGE in config.default.env
 * and consumed by the integration gate (TestProtocolsIntegration). Unset means
 * "no expectation" (the gate then only requires the core P3/P4/P9 set).
 */
export const etpRequiredProtocols = parseCsvEnv(process.env.RDMS_ETP_PROTOCOLS);
