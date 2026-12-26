// ============================================================================
// Copyright 2019-2022 Emerson Paradigm Holding LLC. All rights reserved.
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
import { Integer32 } from "../common/Etp12";

import {
  AuthorizationError,
  Energistics,
  IOptions,
  IResqmlDataObject,
  ResqmlClient,
  SessionNotResumableError,
  URI
} from "../client/ResqmlClient";

import { EtpUri } from "../common/EtpUri";
import { normalizeCollaborationHeader } from "../jsonTypes/CollaborationScope";

import { createHash } from "crypto";
import { decode } from "jsonwebtoken";

import express from "express";

import {
  SchemaObject,
  SchemasObject
} from "@nestjs/swagger/dist/interfaces/open-api-spec.interface";

import { ModelPropertiesAccessor } from "@nestjs/swagger/dist/services/model-properties-accessor";
import { SchemaObjectFactory } from "@nestjs/swagger/dist/services/schema-object-factory";
import { SwaggerTypesMapper } from "@nestjs/swagger/dist/services/swagger-types-mapper";

import {
  BadGatewayException,
  BadRequestException,
  CanActivate,
  ConflictException,
  ExecutionContext,
  ForbiddenException,
  GatewayTimeoutException,
  GoneException,
  HttpException,
  HttpStatus,
  InternalServerErrorException,
  NotFoundException,
  NotImplementedException,
  PipeTransform,
  PreconditionFailedException,
  Type,
  UnauthorizedException
} from "@nestjs/common";

import {
  etpServerUrl,
  restApiMainUrl,
  restApiPort,
  restApiRoutePath,
  restApiServerPath
} from "../common/config";
import { ResourceGraph } from "../common/ResponseHandlers";
import {
  ErrorCode,
  EtpError,
  EtpSessionTerminatedError
} from "../common/EtpTypes";

import { convertBigInts } from "../mlTypes/XmlJsonUtil";

import { ApiProperty, ApiQueryOptions } from "@nestjs/swagger";
import { IsNumber, IsUUID, Matches, MaxLength } from "class-validator";

import logging, { sanitizeErrorForLog } from "../common/Logging";
export { sanitizeErrorForLog } from "../common/Logging";
const logger = logging.getLogger("EtpClient");

export { restApiMainUrl, restApiPort, restApiRoutePath };

// restApiServerPath is restApiRoutePath without its trailing slash, so the
// composed URL never contains "//" when RDMS_REST_ROOT_PATH ends with "/".
export const swaggerUIUrl = `${restApiMainUrl}:${restApiPort}${restApiServerPath}`;

// No per-operation server override - the document declares no `servers` at
// all: every path key carries the absolute route (global prefix registered
// before SwaggerModule.createDocument in App.ts).
export const swaggerServers: any = undefined;

let userInfo: string;

/**
 * Derive a stable, non-reversible owner fingerprint for a caller from their
 * bearer token (or Basic header) and data partition. Used to bind a pooled
 * transaction to the identity that created it so a different caller cannot
 * reuse it by quoting only the transactionId (CWE-287).
 */
const computeOwnerKey = (
  jwt: string,
  dataPartitionId?: string,
  basicUserInfo?: string
): string => {
  let principal: string[];
  if (!jwt) {
    if (!basicUserInfo?.trim()) {
      throw new UnauthorizedException({
        description: "Transaction requires caller credentials"
      });
    }
    principal = ["basic", basicUserInfo.replace(/^Basic\s+/i, "")];
  } else if (!jwt.trim()) {
    throw new UnauthorizedException({
      description: "Transaction requires caller credentials"
    });
  } else if (jwt.split(".").length !== 3) {
    principal = ["opaque", jwt];
  } else {
    // Decoding is not authentication. Only compare this identity after the
    // backend accepts OpenSession with the incoming credential.
    const claims = decode(jwt);
    if (
      !claims ||
      typeof claims === "string" ||
      ["iss", "sub", "oid", "tid"].some(
        name =>
          claims[name] !== undefined &&
          (typeof claims[name] !== "string" || !claims[name].trim())
      ) ||
      !claims.iss ||
      (claims.oid !== undefined
        ? !claims.tid
        : !claims.sub)
    ) {
      throw new UnauthorizedException({
        description: "Transaction requires valid issuer and principal claims"
      });
    }
    principal =
      claims.oid !== undefined
        ? ["oid", claims.iss, claims.tid, claims.oid]
        : ["sub", claims.iss, claims.sub!];
  }
  const material = JSON.stringify([principal, dataPartitionId ?? ""]);
  return createHash("sha256").update(material).digest("hex");
};

const PING_INTERVAL_MS = 30000;

// ===========================================================================
// Transaction session resume (CoreOSDU ResumeSession)
//
// When the WebSocket of a transaction drops without Core.CloseSession, the
// store keeps the session - and its open write transaction - for its
// keep-alive duration. The gateway resumes it on a new WebSocket before
// tombstoning the transaction (HTTP 410), so a transient network failure no
// longer forces the caller to re-create the transaction.
//
//  * RDMS_ETP_RESUME_TIMEOUT_MS  time budget to resume, 0 disables (default 30000)
// ===========================================================================

const parseResumeBudget = (value: string | undefined): number => {
  const ms = parseInt(value ?? "", 10);
  return Number.isNaN(ms) ? 30000 : Math.max(0, ms);
};
const RESUME_BUDGET_MS = parseResumeBudget(
  process.env.RDMS_ETP_RESUME_TIMEOUT_MS
);
const RESUME_RETRY_DELAY_MS = 1000;

type TransactionEntry = {
  client: ResqmlClient;
  timeoutId: NodeJS.Timeout;
  pingIntervalId: NodeJS.Timeout;
  timeoutPeriod: number;
  dataspaceUri: string;
  ownerKey: string;
  /** Latest owner token, presented again when resuming the session. */
  jwt: string;
  finalizing?: boolean;
  /** Pending resume of a dropped session; resolves to its success. */
  resuming?: Promise<boolean>;
  onDisconnect: (
    connection?: unknown,
    closeCode?: number,
    closeReason?: string
  ) => void;
};

const etpClients = new Map<string, TransactionEntry>();

// Tombstones for transactions whose underlying WebSocket session was
// terminated. Lets subsequent API calls return a structured HTTP 410 Gone
// (with the close reason) instead of an opaque 404 "transaction does not
// exist". Tombstones expire after TERMINATED_TOMBSTONE_TTL_MS so the map
// does not grow without bound.
const TERMINATED_TOMBSTONE_TTL_MS = 10 * 60 * 1000;
const terminatedTransactions = new Map<
  string,
  {
    terminatedAt: Date;
    closeCode?: number;
    closeReason?: string;
    expiryTimeoutId: ReturnType<typeof setTimeout>;
  }
>();

const scheduleTombstoneExpiry = (transactionId: string) => {
  const id = setTimeout(
    () => terminatedTransactions.delete(transactionId),
    TERMINATED_TOMBSTONE_TTL_MS
  );
  id.unref?.();
  return id;
};

const markTransactionTerminated = (
  transactionId: string,
  closeCode?: number,
  closeReason?: string
): void => {
  // Merge semantics: if a tombstone already exists, fill in close metadata
  // when (and only when) it was previously undefined. This keeps the timer
  // single (no duplicate setTimeout per transaction) while still allowing a
  // later cleanup path that has richer info (e.g. ping-failure recorded
  // first, onDisconnect with code/reason arriving second) to enrich the
  // tombstone surfaced in the HTTP 410 body.
  const existing = terminatedTransactions.get(transactionId);
  if (existing) {
    let enriched = false;
    if (existing.closeCode === undefined && closeCode !== undefined) {
      existing.closeCode = closeCode;
      enriched = true;
    }
    if (existing.closeReason === undefined && closeReason !== undefined) {
      existing.closeReason = closeReason;
      enriched = true;
    }
    // Refresh the TTL when the tombstone is enriched so the new metadata
    // remains visible for a full TERMINATED_TOMBSTONE_TTL_MS window after
    // the most recent update (otherwise a near-expiry tombstone could be
    // deleted immediately after enrichment).
    if (enriched) {
      clearTimeout(existing.expiryTimeoutId);
      existing.expiryTimeoutId = scheduleTombstoneExpiry(transactionId);
    }
    return;
  }
  terminatedTransactions.set(transactionId, {
    terminatedAt: new Date(),
    closeCode,
    closeReason,
    expiryTimeoutId: scheduleTombstoneExpiry(transactionId)
  });
};

const throwIfTerminated = (transactionId: string): void => {
  const tomb = terminatedTransactions.get(transactionId);
  if (tomb) {
    // The cause is server-initiated only when the close frame carried a
    // reason (even an empty string is a valid server-supplied reason);
    // local cleanup paths (ping failure, connection loss without a close
    // frame) leave closeReason undefined.
    const cause =
      tomb.closeReason !== undefined
        ? "has been terminated by the server"
        : "is no longer connected";
    throw new EtpSessionTerminatedError(
      `The ETP session for transaction ${transactionId} ${cause}. Re-create the transaction and retry.`,
      {
        transactionId,
        closeCode: tomb.closeCode,
        closeReason: tomb.closeReason,
        terminatedAt: tomb.terminatedAt
      }
    );
  }
};

const cleanupTransaction = (
  transactionId: string,
  closeCode?: number,
  closeReason?: string
): void => {
  const t = etpClients.get(transactionId);
  if (t) {
    clearTimeout(t.timeoutId);
    clearInterval(t.pingIntervalId);
    etpClients.delete(transactionId);
    logger.warn(
      `Transaction ${transactionId} cleaned up due to connection loss`
    );
  }
  // Always tombstone, even when the client entry was already removed by an
  // earlier cleanup path. This lets a later disconnect event (carrying
  // closeCode/closeReason) merge its metadata into the existing tombstone
  // so the HTTP 410 body still surfaces it.
  markTransactionTerminated(transactionId, closeCode, closeReason);
};

const resumeDelay = (ms: number) =>
  new Promise<void>(resolve => {
    const id = setTimeout(resolve, ms);
    id.unref?.();
  });

/**
 * Try to resume the dropped session of a transaction within
 * RESUME_BUDGET_MS. Never rejects: resolves false when the store no longer
 * keeps the session, rejects the token, or the budget is exhausted.
 */
const resumeTransactionSession = async (
  transactionId: string,
  t: TransactionEntry
): Promise<boolean> => {
  const deadline = Date.now() + RESUME_BUDGET_MS;
  for (let attempt = 1; ; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return false;
    }
    try {
      await t.client.resumeSession({
        jwToken: t.jwt || undefined,
        timeoutMs: remaining
      });
      logger.info("WS_SESSION_RESUMED", { transactionId, attempt });
      return true;
    } catch (err) {
      logger.warn("WS_SESSION_RESUME_FAILED", {
        transactionId,
        attempt,
        err: sanitizeErrorForLog(err)
      });
      if (
        err instanceof SessionNotResumableError ||
        err instanceof AuthorizationError
      ) {
        return false;
      }
    }
    await resumeDelay(
      Math.max(0, Math.min(RESUME_RETRY_DELAY_MS, deadline - Date.now()))
    );
  }
};

const startTransactionResume = (
  transactionId: string,
  t: TransactionEntry,
  closeCode?: number,
  closeReason?: string
): void => {
  t.resuming = resumeTransactionSession(transactionId, t).then(
    async resumed => {
      t.resuming = undefined;
      if (resumed && etpClients.get(transactionId) === t) {
        return true;
      }
      if (etpClients.get(transactionId) === t) {
        cleanupTransaction(transactionId, closeCode, closeReason);
      }
      // Release the reconnected WebSocket (and, if resumed after the
      // transaction went away, the server session with its transaction).
      t.client.offDisconnect(t.onDisconnect);
      if (t.client.isConnected()) {
        await (resumed ? t.client.closeSession() : t.client.disconnect()).catch(
          () => {
            /* best effort */
          }
        );
      }
      return false;
    }
  );
};

/** Wait for a pending resume of the transaction session, if any. */
const awaitTransactionResume = async (t: TransactionEntry): Promise<void> => {
  if (t.resuming) {
    await t.resuming;
  }
};

/**
 * Drain all active transactions during graceful shutdown.
 * Attempts rollback on each; closes WebSocket sessions.
 */
export const drainTransactions = async (): Promise<void> => {
  const ids = [...etpClients.keys()];
  if (ids.length === 0) return;
  logger.info(`Draining ${ids.length} active transaction(s)...`);
  await Promise.allSettled(
    ids.map(async id => {
      try {
        await finalizeTransaction(id, "rollback");
      } catch (err) {
        logger.warn(`Failed to rollback transaction ${id} during shutdown`);
      }
    })
  );
  logger.info("All transactions drained");
};

// ===========================================================================
// ETP session pool (P4)
//
// Non-transaction REST / GraphQL calls previously opened a *fresh* ETP
// WebSocket (~1.2 s TLS + RequestSession) per request and closed it at the
// end, so a deep graph search issuing dozens of sequential ETP calls paid the
// cold-start cost dozens of times. This pool keeps authenticated sessions warm
// and hands them back out to later calls made with the *same* identity.
//
// Safety model:
//  * A pooled session is only ever reused for the *exact same* bearer token,
//    data-partition and client options, so it can never cross an authorization
//    or tenant boundary (the ETP session was authorized with that token).
//  * Sessions are leased *exclusively* - a client is removed from the idle set
//    while in use, so two concurrent HTTP requests never share one WebSocket
//    (ETP request/response correlation is per-connection and not re-entrant).
//  * Idle sessions are kept warm with a periodic ping (mirroring the
//    transaction keep-alive) and are discarded on ping failure, disconnect,
//    idle-TTL expiry, or max-lifetime expiry, so a stale session is never
//    handed out; on any doubt the pool falls back to a fresh session.
//
// Tuning (all optional env vars):
//  * RDMS_SESSION_POOL=false            disable pooling entirely (legacy path)
//  * RDMS_SESSION_POOL_MAX_IDLE         max idle sessions kept warm (default 16)
//  * RDMS_SESSION_POOL_IDLE_TTL_MS      idle eviction after ms  (default 60000)
//  * RDMS_SESSION_POOL_MAX_LIFETIME_MS  hard max session age    (default 300000)
// ===========================================================================

const POOL_ENABLED = (process.env.RDMS_SESSION_POOL ?? "true") !== "false";
const POOL_MAX_IDLE = Math.max(
  0,
  parseInt(process.env.RDMS_SESSION_POOL_MAX_IDLE ?? "16", 10) || 0
);
const POOL_IDLE_TTL_MS = Math.max(
  1000,
  parseInt(process.env.RDMS_SESSION_POOL_IDLE_TTL_MS ?? "60000", 10) || 60000
);
const POOL_MAX_LIFETIME_MS = Math.max(
  1000,
  parseInt(process.env.RDMS_SESSION_POOL_MAX_LIFETIME_MS ?? "300000", 10) ||
  300000
);

interface PooledSession {
  client: ResqmlClient;
  key: string;
  createdAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  pingTimer?: ReturnType<typeof setInterval>;
  onDisconnect: () => void;
  /** True while a keep-alive ping is in flight (must not be leased then). */
  pinging: boolean;
}

// Idle (available) sessions, keyed by identity. Leased sessions are not tracked
// here - they live only on the borrowing request's stack until released.
const idleSessions = new Map<string, PooledSession[]>();
let idleCount = 0;

/**
 * Identity key for pooling. Includes the *exact* bearer token so a warm
 * session is never reused across users; a refreshed token simply forms a new
 * key and the old session idles out.
 */
const poolKey = (
  jwt: string,
  dataPartitionId?: string,
  options?: IOptions,
  basicUserInfo?: string,
  targetUrl: string = etpServerUrl
): string =>
  `${targetUrl}\u0000${dataPartitionId ?? ""}\u0000${JSON.stringify(options ?? null)}\u0000${basicUserInfo ?? ""}\u0000${jwt}`;

/** Open a brand-new authenticated ETP session (shared by pool + no-pool path). */
const openNewClient = async (
  jwt: string,
  dataPartitionId?: string,
  options?: IOptions,
  basicUserInfo?: string,
  targetUrl: string = etpServerUrl
): Promise<ResqmlClient> => {
  const c = new ResqmlClient(options);
  await c
    .openSession(targetUrl, jwt, dataPartitionId, basicUserInfo ?? userInfo)
    .catch(err => {
      // EtpError comes from a ProtocolException sent back by the ETP server
      // (errorFromProtocolException) - its message is an application-level,
      // sanitized string (e.g. "Partition X not found", "User has no
      // permissions") that is safe and useful to surface. Pass it through.
      if (isEtpError(err)) {
        logger.error("[ETP] Failed to open session with ETP server", {
          errorCode: err.code,
          message: err.message
        });
        throw err;
      }
      // Non-EtpError = raw transport failure (WebSocket connect error, TLS
      // handshake, DNS, sync throw). Those Error objects can carry nested
      // config / url / auth / socket state, so log only sanitized primitive
      // fields and return a generic message to the client.
      logger.error("[ETP] Failed to open session with ETP server", {
        err: sanitizeErrorForLog(err)
      });
      throw new EtpError(
        "Failed to establish a session with the ETP server",
        ErrorCode.EINVALID_STATE
      );
    });
  return c;
};

const clearPooledTimers = (entry: PooledSession): void => {
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  if (entry.pingTimer) clearInterval(entry.pingTimer);
  entry.idleTimer = undefined;
  entry.pingTimer = undefined;
};

/** Remove an idle entry from the pool bookkeeping (does not close the socket). */
const removeIdle = (entry: PooledSession): boolean => {
  const list = idleSessions.get(entry.key);
  if (!list) return false;
  const i = list.indexOf(entry);
  if (i < 0) return false;
  list.splice(i, 1);
  idleCount--;
  if (list.length === 0) idleSessions.delete(entry.key);
  return true;
};

/** Physically close and forget a pooled session (best effort). */
const discardPooled = (entry: PooledSession): void => {
  clearPooledTimers(entry);
  entry.client.offDisconnect(entry.onDisconnect);
  entry.client.closeSession().catch(() => {
    /* best effort - socket may already be gone */
  });
};

const isExpired = (entry: PooledSession): boolean =>
  Date.now() - entry.createdAt >= POOL_MAX_LIFETIME_MS;

/**
 * Borrow a session for the given identity: reuse a warm, healthy one when
 * available, otherwise open a fresh session. The returned client's
 * closeSession() releases it back to the pool (see leaseWrapper) instead of
 * tearing down the WebSocket. When pooling is disabled it degrades to the
 * legacy behaviour (fresh session, real close).
 */
export const acquirePooledClient = async (
  jwt: string,
  dataPartitionId?: string,
  options?: IOptions,
  basicUserInfo?: string,
  targetUrl: string = etpServerUrl
): Promise<ResqmlClient> => {
  if (!POOL_ENABLED) {
    return openNewClient(jwt, dataPartitionId, options, basicUserInfo, targetUrl);
  }
  const key = poolKey(jwt, dataPartitionId, options, basicUserInfo, targetUrl);
  const list = idleSessions.get(key);
  // Reuse loop: pop candidates synchronously (atomic on the event loop) and
  // hand out the first healthy one; discard any that are dead / expired / busy.
  while (list && list.length > 0) {
    const entry = list.pop() as PooledSession;
    idleCount--;
    if (list.length === 0) idleSessions.delete(key);
    clearPooledTimers(entry);
    if (entry.pinging || isExpired(entry) || !entry.client.isConnected()) {
      entry.client.offDisconnect(entry.onDisconnect);
      entry.client.closeSession().catch(() => { });
      continue;
    }
    return leaseWrapper(entry);
  }
  // Cache miss - open a fresh session and wrap it so release re-pools it.
  const client = await openNewClient(jwt, dataPartitionId, options, basicUserInfo, targetUrl);
  const entry: PooledSession = {
    client,
    key,
    createdAt: Date.now(),
    onDisconnect: () => {
      /* replaced below once `entry` exists */
    },
    pinging: false
  };
  entry.onDisconnect = () => {
    // Socket dropped while idle -> evict and clean up its timers.
    if (removeIdle(entry)) clearPooledTimers(entry);
  };
  client.onDisconnect(entry.onDisconnect);
  return leaseWrapper(entry);
};

/** Return a leased session to the idle pool, or close it if unhealthy / full. */
const releasePooledClient = async (entry: PooledSession): Promise<void> => {
  if (
    !POOL_ENABLED ||
    idleCount >= POOL_MAX_IDLE ||
    isExpired(entry) ||
    !entry.client.isConnected()
  ) {
    discardPooled(entry);
    return;
  }
  entry.idleTimer = setTimeout(() => {
    if (removeIdle(entry)) discardPooled(entry);
  }, POOL_IDLE_TTL_MS);
  entry.idleTimer.unref?.();
  entry.pingTimer = setInterval(() => {
    if (entry.pinging) return;
    entry.pinging = true;
    entry.client
      .ping()
      .then(() => {
        entry.pinging = false;
      })
      .catch(() => {
        entry.pinging = false;
        if (removeIdle(entry)) discardPooled(entry);
      });
  }, PING_INTERVAL_MS);
  entry.pingTimer.unref?.();
  const bucket = idleSessions.get(entry.key);
  if (bucket) bucket.push(entry);
  else idleSessions.set(entry.key, [entry]);
  idleCount++;
};

/**
 * Wrap a pooled session so that closeSession() releases it back to the pool
 * (idempotently) instead of tearing down the WebSocket. Every other member is
 * forwarded to the real client unchanged, so callers need no modifications.
 */
const leaseWrapper = (entry: PooledSession): ResqmlClient => {
  let released = false;
  return new Proxy(entry.client, {
    get(target, prop, receiver) {
      if (prop === "closeSession") {
        return async (): Promise<void> => {
          if (released) return;
          released = true;
          await releasePooledClient(entry);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as ResqmlClient;
};

/** Drain the idle session pool during graceful shutdown. */
export const drainSessionPool = async (): Promise<void> => {
  const entries: PooledSession[] = [];
  for (const bucket of idleSessions.values()) entries.push(...bucket);
  idleSessions.clear();
  idleCount = 0;
  if (entries.length === 0) return;
  logger.info(`Draining ${entries.length} pooled session(s)...`);
  await Promise.allSettled(
    entries.map(async entry => {
      clearPooledTimers(entry);
      entry.client.offDisconnect(entry.onDisconnect);
      try {
        if (entry.client.isConnected()) await entry.client.closeSession();
      } catch {
        /* best effort */
      }
    })
  );
  logger.info("Session pool drained");
};

/**
 * Pagination of an array
 * @export
 * @template T
 * @param {number|undefined} start first element
 * @param {number|undefined} count number of element
 * @param {T[]} arr
 * @returns
 */
export function sliceArray<T>(
  start: number | undefined,
  count: number | undefined,
  arr: T[]
): T[] {
  if (start) {
    return arr.slice(start, count ? start + count : undefined);
  }
  return count !== undefined ? arr.slice(0, count) : arr;
}

/**
 * `@IsNumber()` for numeric request-body fields whose rejection names the
 * rule. class-validator already refuses NaN/Infinity and non-numbers, but its
 * default text ("must be a number conforming to the specified constraints")
 * hides which constraint failed; API clients get `<field> must be a finite
 * number` instead, the same wording the handlers use for their own bound checks.
 */
export const IsFiniteNumber = (): PropertyDecorator =>
  IsNumber(
    { allowNaN: false, allowInfinity: false },
    { message: ({ property }) => `${property} must be a finite number` }
  );

/**
 * Convert from bigint to Date
 *
 * @param {bigint} b
 * @returns {Date}
 */
export const toDate = (b: bigint): Date => new Date(Number(b / BigInt(1000)));

/**
 * Convert from Values so String
 *
 * @param {Energistics.Etp.v12.Datatypes.Object.Resource} d
 * @returns {Record<string, any> | undefined}
 */
export const toJSonCustomData = (
  d: Map<string, Energistics.Etp.v12.Datatypes.DataValue> | undefined
): Record<string, any> | undefined => {
  if (!d) {
    return undefined;
  }
  const o: Record<string, any> = {};
  return Array.from(d.keys()).reduce((obj, key: string) => {
    const val = d.get(key);
    if (val?.item?.__keyName) {
      const v = val.item[val.item.__keyName];
      if (v !== undefined) {
        if (key === "created") {
          obj[key] = toDate(v as bigint);
        } else {
          if (val.item.__keyName === "_string") {
            try {
              obj[key] = JSON.parse(v as string);
            } catch (e) {
              obj[key] = v;
            }
          } else {
            obj[key] = convertBigInts(v);
          }
        }
      }
    }
    return obj;
  }, o);
};

// Anchored so substring matches like "data-partition-id: ../etc/passwd"
// (which contains the valid sub-token "etc") are rejected.
export const partitionPattern = /^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/;
export const partitionRegexp = RegExp(partitionPattern);

export type QueryInput = {
  // Pagination: Maximum number of item returned
  top?: number;
  // Pagination: Index of first item returned
  skip?: number;
  // OData orderBy request. example "Citation/Title"
  orderby?: string;
  // OData filter request
  // example SupportingRepresentation/_data/RepresentedInterpretation/_data/InterpretedFeature/_data/Citation/Title eq 'well_feature_NO_15/9-19_SR_EBECD2' and PropertyKind/Kind eq 'neutron API unit'
  filter?: string;
};

export interface ContextInput {
  /**
   * @example eml:\/\/dataspace\(\'demo/Volve\'\)
   * @description URI to start from can be either a dataspace or an object
   */
  uri: string;
  /**
   * @description Number of level to look for when traversing relationships
   */
  depth?: Integer32;
  /**
   * @example ["resqml20.obj_IjkGridRepresentation"]
   * @maxItems 10000
   * @description If defined, only specified types will be returned
   */
  dataObjectTypes?: string[];
  /**
   * @default Both
   * @description Specify the type of edge to traverse in the graph
   */
  navigableEdges: "Both" | "Primary" | "Secondary";
  /**
   * @example false
   * @description Specify if this relationship type should also be included
   */
  includeSecondaryTargets?: boolean;
  /**
   * @example false
   * @description Specify if this relationship type should also be included
   */
  includeSecondarySources?: boolean;
}

/** Split a request URL into its path and query-string parts. */
export const splitRequestUrl = (req?: express.Request): [string, string] => {
  const [path, qs = ""] = (req?.originalUrl ?? req?.url ?? "").split("?");
  return [path, qs];
};

/** Append `Link` header values without clobbering ones already set. */
export const appendLinkHeader = (
  response: express.Response,
  values: string[]
): void => {
  if (values.length === 0) return;
  const existing = response.getHeader("Link");
  const all = [...(existing ? String(existing).split(", ") : []), ...values];
  response.setHeader("Link", all.join(", "));
};

/**
 * Signal on the wire that a deprecated route served the request, so
 * programmatic clients learn the replacement without reading Swagger:
 * `Deprecation: @<unix-seconds>` (RFC 9745) and
 * `Link: <successor>; rel="successor-version"` (RFC 8288).
 *
 * Every deprecated route goes through this helper so all of them announce
 * themselves the same way; the caller only computes the successor URL.
 */
export const applyDeprecatedRouteHeaders = (
  response: express.Response | undefined,
  deprecatedAt: Date,
  successor: string
): void => {
  if (!response) return;
  response.setHeader(
    "Deprecation",
    `@${Math.floor(deprecatedAt.getTime() / 1000)}`
  );
  appendLinkHeader(response, [`<${successor}>; rel="successor-version"`]);
};

/**
 * Extract JWT token from request
 *
 * @param {express.Request} [request]
 * @returns {string}
 */
export const extractToken = (request?: express.Request): string => {
  const authHeader = request?.headers?.authorization;
  userInfo = "";
  if (!authHeader || /^Basic /i.test(authHeader)) {
    userInfo = authHeader ? authHeader : "";
    return "";
  }
  const token = authHeader.split(" ");
  if (token.length < 2) {
    return "";
  }
  // Require the Bearer scheme explicitly - do not accept an arbitrary
  // two-part header (CWE-287).
  if (token[0].toLowerCase() !== "bearer") {
    return "";
  }
  // Check token respects base64 format.
  if (!RegExp(/^[a-zA-Z0-9._-]+$/).exec(token[1])) {
    // Throw an HttpException so callers catching with httpErrorFromEtpError
    // (or NestJS' default filter) return 400 instead of an opaque 500.
    throw new BadRequestException({
      description: "Invalid 'Authorization' header: malformed bearer token"
    });
  }
  // Snyk is reporting this as an XSS issue, but as we ensure token as the right format it can be ignored.
  return token[1];
};

/**
 * Extract the raw Basic `Authorization` header for the current request without
 * relying on shared module-level state (CWE-488). Callers pass the result
 * explicitly to {@link createSession} / {@link createTransaction}.
 *
 * @param {express.Request} [request]
 * @returns {string}
 */
export const extractUserInfo = (request?: express.Request): string => {
  const authHeader = request?.headers?.authorization;
  if (authHeader && /^Basic /i.test(authHeader)) {
    return authHeader;
  }
  return "";
};

/**
 * Extract data-partition-id value from request
 *
 * @param {express.Request} [request]
 * @returns {string | undefined}
 */
export const extractDataPartitionId = (
  request?: express.Request
): string | undefined => {
  const header: string | undefined = request?.header("data-partition-id");
  if (!header || !partitionRegexp.exec(header)) {
    return undefined;
  }
  return header;
};

/**
 * Normalised `x-collaboration` header of a request (OSDU form
 * `id=<uuid>,application=<name>`), undefined when absent, 400 when malformed.
 */
export const extractCollaboration = (
  request?: express.Request
): string | undefined => {
  try {
    return normalizeCollaborationHeader(request?.header("x-collaboration"));
  } catch (e) {
    throw new BadRequestException({
      description: e instanceof Error ? e.message : String(e)
    });
  }
};

/** Swagger description of the optional `x-collaboration` header. */
export const collaborationHeaderApi = {
  name: "x-collaboration",
  required: false,
  description:
    "Optional OSDU collaboration context, `id=<uuid>,application=<name>` (a bare project uuid is accepted). Records emitted by the call are written as work-in-progress of that collaboration project; shared catalog reads (reference data, referenced master-data) are never tagged. Bind a project to the dataspace first with `POST /dataspaces/{dataspaceId}/collaboration`.",
  schema: { type: "string", maxLength: 512, example: "id=4f9c2c7a-1b4e-5c3d-9a2b-7e6f5d4c3b2a,application=rddms" }
};

/**
 * Convert from Regex object to string
 *
 * @param {RegExp} regex
 * @returns {string}
 */
export const patternString = (regex: RegExp): string => {
  return regex.toString().slice(1, -1);
};

export const alphaSpaceSchema: SchemaObject = {
  type: "string",
  pattern: "^[a-zA-Z0-9 ]*$",
  maxLength: 2048
};

/**
 * Return the information (message and schema ) required to declare an error
 *
 * @param {string} message
 * @returns {{ description: string; schema: SchemaObject }}
 */
export const errorMessageSchema = (
  message: string,
  code?: number
): { description: string; schema: SchemaObject } => {
  return {
    description: message,
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        statusCode: {
          type: "integer",
          format: "int32",
          minimum: code ?? 100,
          maximum: code ?? 511,
          example: code
        },
        message: alphaSpaceSchema,
        error: alphaSpaceSchema
      }
    }
  };
};

/**
 * Schema describing the structured HTTP 410 Gone response returned when the
 * underlying ETP WebSocket session has been terminated by the server. The
 * transaction is irrecoverable; clients must open a new transaction instead
 * of retrying against the same one.
 */
export const webSocketSessionTerminatedSchema = (): {
  description: string;
  schema: SchemaObject;
} => ({
  description:
    "The underlying ETP WebSocket session has been terminated by the " +
    "ETP server, or was lost and could not be resumed. The transaction is " +
    "no longer usable and must not be retried; clients should open a new " +
    "transaction.",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      code: {
        type: "string",
        example: "WEBSOCKET_SESSION_TERMINATED",
        description:
          "Stable machine-readable identifier for this error condition."
      },
      description: {
        type: "string",
        example:
          "ETP WebSocket session terminated (code 1011, reason: " +
          "Internal server error)."
      },
      transactionId: {
        type: "string",
        format: "uuid",
        description: "Transaction id that was terminated."
      },
      closeCode: {
        type: "integer",
        format: "int32",
        example: 1011,
        description: "WebSocket close code reported by the ETP server."
      },
      closeReason: {
        type: "string",
        description: "WebSocket close reason reported by the ETP server."
      },
      terminatedAt: {
        type: "string",
        format: "date-time",
        description: "ISO-8601 timestamp when the session was terminated."
      },
      retryable: {
        type: "boolean",
        example: false,
        description:
          "Always false. The transaction cannot be reused; open a new one."
      }
    }
  }
});

/**
 * Check bearer token presence on protected routes
 *
 * @param {(string | string[])} [type]
 * @returns
 */
export const HasBearerGuard: (type?: string | string[]) => CanActivate = (
  type?: string | string[]
) => {
  return {
    canActivate: (context: ExecutionContext) => {
      if (type !== "jwt") {
        return false;
      }
      const args = context.getArgs();
      const authHeader = args[0]?.headers?.authorization;
      if (!authHeader) {
        return false;
      }
      const token = authHeader.split(" ");
      if (token.length !== 2) {
        return false;
      }
      const scheme = token[0].toLowerCase();
      // Accept only recognised auth schemes with a non-empty credential,
      // instead of any two space-separated parts (CWE-287).
      if (scheme !== "bearer" && scheme !== "basic") {
        return false;
      }
      return token[1].length > 0;
    }
  };
};

/**
 * Check data-partition-id header presence for multi-partition mode
 *
 * @returns
 */
export const HasDataPartitionGuard: () => CanActivate = () => {
  return {
    canActivate: (context: ExecutionContext) => {
      if (process.env.RDMS_DATA_PARTITION_MODE === "single") {
        return true;
      }
      const request = context.switchToHttp().getRequest();
      const dataPartitionIdHeader = extractDataPartitionId(request);
      if (!dataPartitionIdHeader) {
        // Throw a BadRequestException (400) rather than returning false (403)
        // so the client receives a clear, actionable message.
        throw new BadRequestException({
          description:
            "Missing or invalid 'data-partition-id' header. Provide a valid partition identifier."
        });
      }
      return true;
    }
  };
};

/**
 * Pipe to check for boolean arguments when optional
 *
 * @export
 * @class OptionalParseBoolPipe
 * @implements {PipeTransform<number>}
 */
export class OptionalParseBoolPipe
  implements PipeTransform<string | boolean, Promise<boolean | undefined>> {
  transform(value: string | boolean | undefined): Promise<boolean | undefined> {
    if (value === undefined) {
      return Promise.resolve(undefined);
    }
    return Promise.resolve(
      typeof value === "string" ? value === "true" : value
    );
  }
}

/**
 * Pipe to check for integer arguments when optional
 *
 * @export
 * @class OptionalParseIntPipe
 * @implements {PipeTransform<number>}
 */
export class OptionalParseIntPipe
  implements PipeTransform<string | number, Promise<number | undefined>> {
  transform(value: number | string | undefined): Promise<number | undefined> {
    if (value === undefined) {
      return Promise.resolve(undefined);
    }
    if (typeof value === "string") {
      value = Number.parseInt(value);
    }
    return Promise.resolve(Number.isInteger(value) ? value : undefined);
  }
}

/**
 * Pipe to check for array of integer arguments when optional
 *
 * @export
 * @class OptionalParseIntArrayPipe
 * @implements {PipeTransform<string[]>}
 */
export class OptionalParseIntArrayPipe
  implements PipeTransform<string | string[]> {
  transform(
    value: string | string[] | undefined
  ): Promise<number[] | number | undefined> {
    if (Array.isArray(value)) {
      return Promise.resolve(value ? value.map(v => parseInt(v)) : undefined);
    }
    return Promise.resolve(value === undefined ? undefined : [parseInt(value)]);
  }
}

/**
 * Pipe to check for Date arguments when optional
 *
 * @export
 * @class OptionalParseIntPipe
 * @implements {PipeTransform<number>}
 */
export class OptionalParseDatePipe
  implements PipeTransform<Date | string, Promise<Date | undefined>> {
  transform(value: Date | string | undefined): Promise<Date | undefined> {
    if (value === undefined) {
      return Promise.resolve(undefined);
    }
    if (typeof value === "string") {
      value = new Date(value);
    }

    return Promise.resolve(
      value instanceof Date && !Number.isNaN(value.valueOf())
        ? value
        : undefined
    );
  }
}

export const dataspaceNamePattern = /^[^/]+(\/[^/]+)?$/;

/**
 * Optional `dataspace` query parameter: comma-separated dataspace ids that
 * scope a listing to those dataspaces only (resolved with
 * `DataspaceOSDU.GetDataspaceInfo`, so the store authorizes just the requested
 * dataspaces instead of every dataspace of the tenant).
 */
export const dataspaceIdsQueryParam: ApiQueryOptions = {
  name: "dataspace",
  required: false,
  description:
    "Comma-separated dataspace ids (e.g. `demo/drogon,demo/volve`). When present, only those dataspaces are looked up; unknown or unreadable ones are omitted.",
  example: "demo/drogon",
  schema: { type: "string", maxLength: 8192 }
};

/**
 * Parse the `dataspace` CSV query parameter into dataspace URIs.
 * @returns undefined when the parameter is absent (= list everything)
 * @throws BadRequestException on an id that does not match {@link dataspaceNamePattern}
 */
export const parseDataspaceIdsToUris = (
  csv?: string
): string[] | undefined => {
  if (csv === undefined || csv.trim() === "") {
    return undefined;
  }
  const ids = csv
    .split(",")
    .map(s => s.trim())
    .filter(s => s !== "");
  const bad = ids.filter(id => !dataspaceNamePattern.test(id));
  if (bad.length > 0) {
    throw new BadRequestException(
      `Invalid dataspace id(s): ${bad.join(", ")}`
    );
  }
  return ids.map(id => EtpUri.createDataSpaceUri(id).uri);
};

/*
 * Describe parameters to find resources in a dataspace
 *
 * @export
 * @class FindInDataSpaceParams
 */
export class FindInDataSpaceParams {
  @ApiProperty({
    name: "dataspaceId",
    description: "Name of dataspace",
    example: "demo/drogon",
    maxLength: 2048,
    pattern: patternString(dataspaceNamePattern)
  })
  @MaxLength(2048)
  @Matches(dataspaceNamePattern)
  dataspaceId!: string;
}

// Define the pattern for the data object type
export const dataObjectTypesPattern =
  /^((witsml|resqml|prodml|eml)[1-9]\d\.(obj_)?\w+,?)*$/;

// Define the pattern for capturing data object type components
export const dataObjectTypePattern =
  /^(?<domainFamily>resqml|eml|witsml|prodml)(?<domainVersion>\d+).(?<dataType>(obj_)?\w+)$/;
export const dataObjectTypeRegexp = RegExp(dataObjectTypePattern);

// Define the pattern for the UUID
export const uuidPattern =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Describe to parameters to look inside a given type
 *
 * @export
 * @class FindInTypeParams
 * @extends {FindInDataSpaceParams}
 */
export class FindInTypeParams extends FindInDataSpaceParams {
  @ApiProperty({
    name: "dataObjectType",
    description: "Energistics type of the object",
    example: "resqml20.obj_ContinuousProperty",
    maxLength: 2048,
    pattern: patternString(dataObjectTypePattern)
  })
  @Matches(dataObjectTypePattern)
  @MaxLength(256)
  dataObjectType!: string;
}

/**
 * Describe to parameters to look inside a given object
 *
 * @export
 * @class FindInObjectParams
 * @extends {FindInTypeParams}
 */
export class FindInObjectParams extends FindInTypeParams {
  @ApiProperty({
    name: "guid",
    description: "Unique Id of the object",
    example: "1615d8d2-2a2d-482c-885e-14225b89e90c",
    maxLength: 2048,
    pattern: patternString(uuidPattern)
  })
  @IsUUID()
  guid!: string;
}

/**
 * Describe parameter to identify transaction
 *
 * @export
 */
export const transactionIdQueryParam: ApiQueryOptions = {
  name: "transactionId",
  required: false,
  description:
    "Identify current transaction. Requires authenticated credentials for the creating principal and data partition.",
  example: "1615d8d2-2a2d-482c-885e-14225b89e90c",
  schema: {
    type: "string",
    maxLength: 2048,
    pattern: patternString(uuidPattern)
  }
};

const modelPropertiesAccessor = new ModelPropertiesAccessor();
const swaggerTypesMapper = new SwaggerTypesMapper();
const schemaObjectFactory = new SchemaObjectFactory(
  modelPropertiesAccessor,
  swaggerTypesMapper
);

/**
 * Get the schema for a given type
 *
 * @param {Type<unknown>} type
 * @param {boolean} [additionalProperties=false] Identify if additional properties are allowed
 * @returns {SchemaObject}
 */
export const getSchemasForType = (
  type: Type<unknown>,
  additionalProperties = false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): any => {
  const schemas: Record<string, SchemasObject> = {};
  schemaObjectFactory.exploreModelSchema(type, schemas);
  // Nested DTOs (@ValidateNested/@Type) are explored first, so pick the schema
  // of the requested type by name rather than the first one registered.
  const schema = schemas[type.name] ?? Object.values(schemas)[0];
  return additionalProperties
    ? schema
    : { ...schema, additionalProperties: false };
};

const protocolNames: Record<number, string> = {
  [Energistics.Etp.v12.Datatypes.Protocol.Store]: "Store (4)",
  [Energistics.Etp.v12.Datatypes.Protocol.DataArray]: "DataArray (9)",
  [Energistics.Etp.v12.Datatypes.Protocol.Transaction]: "Transaction (18)",
  [Energistics.Etp.v12.Datatypes.Protocol.DiscoveryQuery]: "DiscoveryQuery (13)",
  [Energistics.Etp.v12.Datatypes.Protocol.StoreQuery]: "StoreQuery (14)",
  [Energistics.Etp.v12.Datatypes.Protocol.GrowingObject]: "GrowingObject (6)",
  [Energistics.Etp.v12.Datatypes.Protocol.ChannelSubscribe]: "ChannelSubscribe (21)",
  [Energistics.Etp.v12.Datatypes.Protocol.StoreOSDU]: "StoreOSDU (2404)"
};

/**
 * Throw 501 if the ETP server did not negotiate the given protocol.
 */
export const requireProtocol = (client: ResqmlClient, protocolId: number): void => {
  if (!client.isProtocolSupported(protocolId)) {
    const name = protocolNames[protocolId] ?? `Protocol ${protocolId}`;
    throw new NotImplementedException(
      `ETP server does not support ${name}`
    );
  }
};

/*!
 * Create and open a session, and return the client
 *
 * @param {string} jwt JSON web token
 * @param {string} [dataPartitionId] optional data partition
 * @param {IOptions} [options] Options for creating the client
 * @param {string} [transactionId] optional transaction identifier
 */
export const createSession = async (
  jwt: string,
  dataPartitionId?: string,
  options?: IOptions,
  transactionId?: string,
  userInfoArg?: string,
  targetUrl?: string
) => {
  const callerUserInfo = userInfoArg ?? (transactionId ? "" : userInfo);
  if (transactionId) {
    const c1 = await authorizeTransaction(
      transactionId,
      jwt,
      dataPartitionId,
      callerUserInfo
    );
    // A dropped session is being resumed: wait for it, then the checks
    // below see either the resumed session or the 410 tombstone.
    await awaitTransactionResume(c1);
    if (activeTransaction(transactionId) !== c1) {
      throw new EtpError("Transaction is no longer active", ErrorCode.ENOT_FOUND);
    }
    if (!c1.client.isConnected()) {
      cleanupTransaction(transactionId);
      throw new EtpSessionTerminatedError(
        `Transaction ${transactionId} connection was lost`,
        { transactionId }
      );
    }
    if (jwt.trim()) {
      c1.jwt = jwt;
    }
    clearTimeout(c1.timeoutId);
    c1.timeoutId = setTimeout(() => {
      if (etpClients.has(transactionId)) {
        finalizeTransaction(transactionId, "rollback").catch(err =>
          logger.warn("Transaction timeout rollback failed", {
            err: sanitizeErrorForLog(err)
          })
        );
      }
    }, c1.timeoutPeriod * 1000);
    return c1.client;
  } else {
    // Non-transaction calls borrow an authenticated session from the pool.
    // The returned client's closeSession() releases it back to the pool (or
    // closes it when pooling is disabled / the session is unhealthy), so the
    // 44 existing "createSession(...) ... closeSession()" call sites need no
    // changes and transparently reuse warm sessions.
    //
    // `targetUrl` lets read-only callers (array stats/reduce/where/where-multi)
    // route to a dedicated compute endpoint; it is only honoured on this
    // non-transaction path, so any write transaction always binds to the store.
    return acquirePooledClient(
      jwt,
      dataPartitionId,
      options,
      callerUserInfo,
      targetUrl
    );
  }
};

export interface TransactionCaller {
  jwt: string;
  dataPartitionId?: string;
  userInfo?: string;
}

const activeTransaction = (transactionId: string) => {
  throwIfTerminated(transactionId);
  const transaction = etpClients.get(transactionId);
  if (!transaction) {
    throw new EtpError(
      `Transaction ${transactionId} does not exists`,
      ErrorCode.ENOT_FOUND
    );
  }
  if (transaction.finalizing) {
    throw new EtpError(
      "Transaction is being finalized",
      ErrorCode.EINVALID_STATE
    );
  }
  return transaction;
};

const authorizeTransaction = async (
  transactionId: string,
  jwt: string,
  dataPartitionId?: string,
  callerUserInfo = ""
) => {
  const original = activeTransaction(transactionId);
  if (!jwt.trim() && !callerUserInfo.trim()) {
    throw new UnauthorizedException({
      description: "Transaction requires caller credentials"
    });
  }
  // Authentication must reach the backend, never reuse a warm pooled session.
  const authenticationSession = await openNewClient(
    jwt,
    dataPartitionId,
    undefined,
    callerUserInfo
  );
  let callerKey: string;
  try {
    callerKey = computeOwnerKey(jwt, dataPartitionId, callerUserInfo);
  } finally {
    try {
      await authenticationSession.closeSession();
    } catch (err) {
      logger.warn("Transaction authentication session close failed", {
        err: sanitizeErrorForLog(err)
      });
      if (authenticationSession.isConnected()) {
        try {
          await authenticationSession.disconnect();
        } catch (disconnectError) {
          logger.warn("Transaction authentication session disconnect failed", {
            err: sanitizeErrorForLog(disconnectError)
          });
        }
      }
    }
  }
  if (original.ownerKey !== callerKey) {
    throw new ForbiddenException({
      description: `Transaction ${transactionId} does not belong to the caller`
    });
  }
  // Timeout, disconnect, or another request can finalize while authentication
  // is in flight. Never revive or operate on a stale pooled session.
  const current = activeTransaction(transactionId);
  if (current.client !== original.client) {
    throw new EtpError("Transaction is no longer active", ErrorCode.ENOT_FOUND);
  }
  return current;
};

/**
 * Create and open a session associated with a transaction, and return the client
 *
 * @param {string} jwt JSON web token
 * @param {string} dataspace Uri of dataspace where transaction will occur
 * @param {IOptions} [options]
 * @param {string} [dataPartitionId] optional data partition
 * @param {number} [timeoutPeriod] optional timeout period in seconds (default 300)
 * @param {number} [retries] optional number of retries to account for busy dataspace (default 6)
 * @return {Promise<string>} Transaction identifier (uuid as string)
 */
export const createTransaction = async (
  jwt: string,
  dataspace: string,
  options?: IOptions,
  dataPartitionId?: string,
  timeoutPeriod: number = 300,
  retries = 6,
  userInfoArg?: string
): Promise<string> => {
  const callerUserInfo = userInfoArg ?? "";
  const ownerKey = computeOwnerKey(jwt, dataPartitionId, callerUserInfo);
  const c = new ResqmlClient(options);
  return c
    .openSession(etpServerUrl, jwt, dataPartitionId, callerUserInfo)
    .then(async () => {
      // Fail fast with a clean 501 if the server never negotiated the
      // Transaction protocol, instead of a raw ProtocolException later.
      requireProtocol(c, Energistics.Etp.v12.Datatypes.Protocol.Transaction);
      // Validate the dataspace exists before starting a transaction (#78)
      const info = await c.getDataspaceInfo([dataspace]);
      if (!info || info.length === 0 || info[0] === null) {
        await c.closeSession();
        throw new EtpError(
          `Dataspace not found: ${dataspace}`,
          ErrorCode.ENOT_FOUND
        );
      }
      return c.startTransaction(
        false,
        [dataspace],
        `Creating transaction for dataspace ${dataspace}`,
        retries
      );
    })
    .then(id => {
      const idString = EtpUri.uuidByteArrayToString(id);

      const onDisconnect = (
        _connection?: unknown,
        closeCode?: number,
        closeReason?: string
      ) => {
        const t = etpClients.get(idString);
        if (t?.client === c && t.resuming) {
          // The WebSocket of a resume attempt dropped: the attempt fails
          // and the resume loop retries within its budget.
          return;
        }
        const resume =
          t?.client === c &&
          !t.finalizing &&
          RESUME_BUDGET_MS > 0 &&
          c.canResumeSession();
        logger.warn("WS_SESSION_TERMINATED", {
          transactionId: idString,
          terminatedAt: new Date().toISOString(),
          closeCode,
          closeReason,
          resuming: resume
        });
        if (resume) {
          startTransactionResume(idString, t, closeCode, closeReason);
        } else {
          cleanupTransaction(idString, closeCode, closeReason);
        }
      };

      c.onDisconnect(onDisconnect);

      const pingIntervalId = setInterval(() => {
        if (etpClients.get(idString)?.resuming) {
          return;
        }
        if (c.isConnected()) {
          c.ping().catch(() => {
            cleanupTransaction(idString);
          });
        } else {
          cleanupTransaction(idString);
        }
      }, PING_INTERVAL_MS);

      etpClients.set(idString, {
        client: c,
        timeoutId: setTimeout(() => {
          if (etpClients.has(idString)) {
            finalizeTransaction(idString, "rollback").catch(err =>
              logger.warn("Transaction timeout rollback failed", {
                err: sanitizeErrorForLog(err)
              })
            );
          }
        }, timeoutPeriod * 1000),
        pingIntervalId,
        timeoutPeriod,
        dataspaceUri: dataspace,
        ownerKey,
        jwt,
        onDisconnect
      });
      return idString;
    })
    .catch(err => {
      // EtpError carries a server-sent ProtocolException message - safe and
      // useful to surface (e.g. "Cannot start transaction, too many write
      // transactions", "Partition X not found"). Pass through unchanged.
      if (isEtpError(err)) {
        logger.error("[ETP] Failed to create transaction session", {
          errorCode: err.code,
          message: err.message
        });
        throw err;
      }
      // Non-EtpError = raw transport / sync throw - sanitize log and return
      // generic message to the client.
      logger.error("[ETP] Failed to create transaction session", {
        err: sanitizeErrorForLog(err)
      });
      throw new EtpError(
        "Failed to establish a session with the ETP server",
        ErrorCode.EINVALID_STATE
      );
    });
};

/**
 * Shared finalization logic for commitTransaction / rollbackTransaction.
 *
 * Both operations share the same lifecycle: validate the transaction is
 * still alive, clear timers, invoke the underlying ETP call (commit or
 * rollback), handle mid-flight WebSocket termination, and best-effort
 * close the session. Keeping this in one place avoids drift between the
 * two paths and guarantees the `etpClients` map entry is always removed
 * even if `closeSession()` throws.
 */
const finalizeTransaction = async (
  transactionId: string,
  op: "commit" | "rollback",
  caller?: TransactionCaller
): Promise<boolean> => {
  const t = caller
    ? await authorizeTransaction(
        transactionId,
        caller.jwt,
        caller.dataPartitionId,
        caller.userInfo
      )
    : activeTransaction(transactionId);
  await awaitTransactionResume(t);
  // Recheck after await: another finalizer may have resumed first.
  if (activeTransaction(transactionId) !== t) {
    throw new EtpError("Transaction is no longer active", ErrorCode.ENOT_FOUND);
  }
  t.finalizing = true;
  clearTimeout(t.timeoutId);
  clearInterval(t.pingIntervalId);
  if (!t.client.isConnected()) {
    // The disconnect listener may have already tombstoned this txn with
    // server-provided close metadata; reuse it so the 410 body carries
    // closeCode/closeReason instead of `undefined`.
    const existing = terminatedTransactions.get(transactionId);
    etpClients.delete(transactionId);
    markTransactionTerminated(
      transactionId,
      existing?.closeCode,
      existing?.closeReason
    );
    // Re-read after mark so terminatedAt reflects the tombstone we just
    // wrote when there was no prior tombstone.
    const tomb = existing ?? terminatedTransactions.get(transactionId);
    throw new EtpSessionTerminatedError(
      `Transaction ${transactionId} connection was lost`,
      {
        transactionId,
        closeCode: tomb?.closeCode,
        closeReason: tomb?.closeReason,
        terminatedAt: tomb?.terminatedAt
      }
    );
  }

  // Use a try/finally that guarantees `etpClients.delete(transactionId)`
  // runs regardless of whether the underlying op or closeSession() throws.
  // Without this, a throw from closeSession() would leave a permanent
  // dangling map entry (the timers above are already cleared, so nothing
  // else would ever clean it up).
  try {
    // Keep the disconnect listener attached for the duration of the call
    // so that if the WebSocket closes mid-flight (and ETPCore.sendData
    // throws EtpSessionTerminatedError), the listener can still tombstone
    // the transaction with closeCode/closeReason. Detach in `finally`.
    try {
      const uuidBytes = EtpUri.uuidStringToByteArray(transactionId);
      const opPromise =
        op === "commit"
          ? t.client.commitTransaction(uuidBytes)
          : t.client.rollbackTransaction(uuidBytes);
      await opPromise.catch(err => {
        if (err instanceof EtpSessionTerminatedError) {
          // Lower layers (e.g. ETPCore.sendData) construct the error
          // without a transactionId. Enrich it here so
          // httpErrorFromEtpError emits a complete 410 body. Don't
          // overwrite values already present.
          if (!err.transactionId) {
            err.transactionId = transactionId;
          }
          // The disconnect listener may have populated a tombstone with
          // close code/reason concurrently with the throw; merge those in.
          const tomb = terminatedTransactions.get(transactionId);
          if (err.closeCode === undefined && tomb?.closeCode !== undefined) {
            err.closeCode = tomb.closeCode;
          }
          if (
            err.closeReason === undefined &&
            tomb?.closeReason !== undefined
          ) {
            err.closeReason = tomb.closeReason;
          }
          markTransactionTerminated(
            transactionId,
            err.closeCode,
            err.closeReason
          );
          throw err;
        }
        throw new EtpError(err.message, err.code);
      });
    } finally {
      t.client.offDisconnect(t.onDisconnect);
      // Always release the underlying ETP session, on BOTH the success and
      // the error path. A failed CommitTransaction (e.g. a PostgreSQL FK
      // violation) rejects here *before* the success-path closeSession()
      // below would have run; the open-etp-server deliberately keeps that
      // failed transaction open (expecting a rollback/retry), so if we did
      // not close the session the WebSocket and the server-side write
      // transaction would be orphaned, leaving the dataspace locked
      // (`dataspace_being_written_`) until the gateway restarts - every
      // subsequent StartTransaction then fails with 412 "too many write
      // transaction URI(s)". Closing the session tears the server session
      // down, which rolls back the dangling transaction and releases the
      // lock. Guarded by isConnected() so a mid-flight socket close does not
      // send on a dead socket (which would mask a successful commit), and
      // best-effort so a closeSession() failure never hides the original op
      // error nor skips the map cleanup in the outer finally.
      if (t.client.isConnected()) {
        await t.client.closeSession().catch(() => {
          /* best effort - releasing the lock, not the caller's concern */
        });
      }
    }
  } finally {
    etpClients.delete(transactionId);
  }
  return true;
};

/**
 * Commit the transaction
 *
 * @param {string} transactionId Transaction identifier
 * @returns
 */
export const commitTransaction = (
  transactionId: string,
  jwt: string,
  dataPartitionId?: string,
  callerUserInfo?: string
): Promise<boolean> =>
  finalizeTransaction(transactionId, "commit", {
    jwt,
    dataPartitionId,
    userInfo: callerUserInfo
  });

/**
 * Rollback the transaction
 *
 * @param {string} transactionId Transaction identifier
 * @returns
 */
export const rollbackTransaction = (
  transactionId: string,
  jwt: string,
  dataPartitionId?: string,
  callerUserInfo?: string
): Promise<boolean> =>
  finalizeTransaction(transactionId, "rollback", {
    jwt,
    dataPartitionId,
    userInfo: callerUserInfo
  });

/**
 * Run `work` inside the caller's transaction (`transactionId` given), or
 * inside a fresh transaction on `dataspaceId` that is committed when `work`
 * resolves and rolled back when it rejects.
 *
 * Use this for every write route that must be durable in auto-commit mode:
 * open-etp-server runs a handler without a client transaction in a *local*
 * transaction whose outcome is not visible to the client, so an explicit
 * transaction is the only way to guarantee the write is committed.
 *
 * @param caller Bearer / partition / user-info of the HTTP caller
 * @param dataspaceId Dataspace path (not URI) the transaction is opened on
 * @param transactionId Caller-owned transaction, left open when given
 * @param work Callback receiving the transaction id to pass to `createSession`
 */
export async function withTransaction<T>(
  caller: TransactionCaller,
  dataspaceId: string,
  transactionId: string | undefined,
  work: (txId: string) => Promise<T>
): Promise<T> {
  const own = !transactionId;
  // createTransaction takes the dataspace URI (as POST /transactions does), not the path id.
  const dataspaceUri = EtpUri.createDataSpaceUri(dataspaceId).uri;
  const txId =
    transactionId ??
    (await createTransaction(
      caller.jwt,
      dataspaceUri,
      undefined,
      caller.dataPartitionId,
      300,
      6,
      caller.userInfo
    ).catch(err => {
      throw httpErrorFromEtpError(err);
    }));
  try {
    const result = await work(txId);
    if (own) {
      await commitTransaction(
        txId,
        caller.jwt,
        caller.dataPartitionId,
        caller.userInfo
      );
    }
    return result;
  } catch (err) {
    if (own) {
      await rollbackTransaction(
        txId,
        caller.jwt,
        caller.dataPartitionId,
        caller.userInfo
      ).catch(() => undefined);
    }
    throw err;
  }
}

/**
 * Validate that a transaction belongs to the given dataspace.
 * Throws 404 if the transaction doesn't exist, or 400 if the dataspaceId
 * doesn't match the transaction's actual dataspace.
 */
export const validateTransactionDataspace = (
  transactionId: string,
  dataspaceId: string
): void => {
  throwIfTerminated(transactionId);
  const t = etpClients.get(transactionId);
  if (t === undefined) {
    throw new EtpError(
      `Transaction ${transactionId} does not exists`,
      ErrorCode.ENOT_FOUND
    );
  }
  const expectedUri = EtpUri.createDataSpaceUri(dataspaceId).uri;
  if (t.dataspaceUri !== expectedUri) {
    throw new EtpError(
      `Transaction ${transactionId} does not belong to dataspace ${dataspaceId}`,
      ErrorCode.EINVALID_ARGUMENT
    );
  }
};

/**
 * Create the string part of etp uri based on REST query
 *
 * @param {QueryInput} query
 * @returns {string}
 */
const createQueryString = (query: QueryInput): string => {
  let queryString = "";
  if (query.filter) {
    queryString += `$filter=${query.filter}`;
  }

  if (query.orderby) {
    queryString += `${queryString ? "&" : ""}$orderby=${query.orderby}`;
  }
  if (query.top) {
    queryString += `${queryString ? "&" : ""}$top=${query.top}`;
  }
  if (query.skip) {
    queryString += `${queryString ? "&" : ""}$skip=${query.skip}`;
  }
  return queryString ? "?" + queryString : "";
};

/**
 * Compute context structure from request
 *
 * @param {ContextInput} context
 * @param {QueryInput} query
 * @returns {Energistics.Etp.v12.Datatypes.Object.ContextInfo}
 */
const getContext = (
  context: ContextInput,
  query: QueryInput
): Energistics.Etp.v12.Datatypes.Object.ContextInfo => {
  if (Object.keys(query).length > 0) {
    context.uri += createQueryString(query);
  }

  const navigable: Energistics.Etp.v12.Datatypes.Object.RelationshipKind =
    Energistics.Etp.v12.Datatypes.Object.RelationshipKind[
    context.navigableEdges || "Both"
    ];

  return {
    uri: context.uri,
    depth: context.depth ? +context.depth : 1,
    dataObjectTypes: context.dataObjectTypes ?? [],
    navigableEdges: navigable,
    includeSecondaryTargets: context.includeSecondaryTargets ?? false,
    includeSecondarySources: context.includeSecondarySources ?? false
  };
};

/**
 * Find all the resources from REST request
 *
 * @param {ResqmlClient} c
 * @param {ContextInput} contextInput
 * @param {QueryInput} query
 * @param {("self" | "sources" | "targets")} [queryScope="self"]
 * @param {boolean} [countObjects=false]
 * @param {DateRequest} [storeLastWriteFilter]
 * @param {Map<URI, IResqmlDataObject>} [objects]
 * @returns {Promise<Energistics.Etp.v12.Datatypes.Object.Resource[]>}
 */
export const findResources = async (
  c: ResqmlClient,
  contextInput: ContextInput,
  query: QueryInput,
  queryScope: "self" | "sources" | "targets" = "self",
  countObjects = false,
  storeLastWriteFilter?: Date,
  objects?: Map<URI, IResqmlDataObject>
): Promise<Energistics.Etp.v12.Datatypes.Object.Resource[]> => {
  const context = getContext(contextInput, query);

  const scope: Energistics.Etp.v12.Datatypes.Object.ContextScopeKind =
    Energistics.Etp.v12.Datatypes.Object.ContextScopeKind[queryScope];

  return c.getResources(
    context,
    scope,
    context.dataObjectTypes,
    countObjects,
    storeLastWriteFilter
      ? BigInt(storeLastWriteFilter.getTime()) * BigInt(1000)
      : null,
    null,
    objects
  );
};

/**
 * Find all the resources from REST request and the link between these resources
 *
 * @param {ResqmlClient} c Resqml client already connected to the server
 * @param {ContextInput} contextInput Context of the request (uri, depth, dataObjectTypes, navigableEdges, includeSecondaryTargets, includeSecondarySources)
 * @param {QueryInput} query Query of the request (filter, orderby, top, skip)
 * @param {("self" | "sources" | "targets")} [queryScope="self"] Scope of the request
 * @param {boolean} [countObjects=false] Indicates that the server is requested to provide the source and target count
 * @param {DateRequest} [storeLastWriteFilter] Filter on the last write date
 * @param {Map<URI, IResqmlDataObject>} [objects] Map of the objects already loaded, used to avoid loading the same object twice
 * @returns {Promise<ResourceGraph>} Resource graph containing the resources and the links between them
 * @throws {Error} If the request failed
 * @throws {Error} If the token is invalid
 */
export const graphResources = async (
  c: ResqmlClient,
  contextInput: ContextInput,
  query: QueryInput,
  queryScope: "self" | "sources" | "targets" = "self",
  countObjects = false,
  storeLastWriteFilter?: Date,
  objects?: Map<URI, IResqmlDataObject>
): Promise<ResourceGraph> => {
  const context = getContext(contextInput, query);

  const scope: Energistics.Etp.v12.Datatypes.Object.ContextScopeKind =
    Energistics.Etp.v12.Datatypes.Object.ContextScopeKind[queryScope];

  return c.getGraph(
    context,
    scope,
    countObjects,
    context.dataObjectTypes,
    storeLastWriteFilter
      ? BigInt(storeLastWriteFilter.getTime()) * BigInt(1000)
      : null,
    null,
    objects
  );
};

/**
 * Check if an error is an ETPError
 *
 * @param err object to test against as error
 * @returns
 */
export function isEtpError(err: unknown): err is EtpError {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    typeof (err as EtpError).code === "number"
  );
}

/**
 * Create a HttpException from an ETPError
 *
 * @param {unknown} error EtpError
 * @param {string} [context] Optional operation label (e.g. "MultiObject get-content")
 *   used as a breadcrumb in the server-side log line so triage can identify the
 *   originating endpoint without duplicating logs at every callsite.
 * @returns {HttpException}
 */
export const httpErrorFromEtpError = (
  error: unknown,
  context?: string
): HttpException => {
  // Preserve any HttpException raised inside the controller body (e.g.
  // BadRequestException("starts and counts dimensions not compatible"),
  // InternalServerErrorException("Cannot fetch array")) so its status code
  // and message reach the client untouched.
  if (error instanceof HttpException) {
    return error;
  }

  // ETP WebSocket session terminated mid-request (or already-tombstoned
  // transaction). Surface as HTTP 410 Gone with a structured body so callers
  // know the transaction is dead and must be re-created. This replaces the
  // previous opaque 500 cascade ("cannot call send() while not connected")
  // that occurred when subsequent writes / rollback retries reused a closed
  // ETP socket.
  if (error instanceof EtpSessionTerminatedError) {
    logger.error(
      context
        ? `[ETP] Session terminated (${context}):`
        : "[ETP] Session terminated:",
      {
        transactionId: error.transactionId,
        closeCode: error.closeCode,
        closeReason: error.closeReason,
        terminatedAt: error.terminatedAt?.toISOString()
      }
    );
    return new GoneException({
      code: "WEBSOCKET_SESSION_TERMINATED",
      description: error.message,
      transactionId: error.transactionId,
      closeCode: error.closeCode,
      closeReason: error.closeReason,
      terminatedAt: error.terminatedAt?.toISOString(),
      retryable: false
    });
  }

  // JS allows `throw "string"` / `throw 42`, so handle non-object throws
  // explicitly before the object-with-message narrow.
  let rawMessage = "";
  if (typeof error === "string") {
    rawMessage = error;
  } else if (typeof error === "number" || typeof error === "boolean") {
    rawMessage = String(error);
  } else if (error && typeof error === "object" && "message" in error) {
    rawMessage = String((error as { message: unknown }).message ?? "");
  }

  // ETP ProtocolException objects decoded off the wire may expose the numeric
  // code under `errorCode` rather than `code` (e.g. the "Permission denied"
  // governance rejection: `{ errorCode: 27, message: "Permission denied" }`).
  // Without this normalisation such errors miss `isEtpError` and collapse into
  // an opaque HTTP 500, instead of the correct 401/403/... from the table
  // below. Copy `errorCode` onto `code` so it maps like any other EtpError.
  if (
    !isEtpError(error) &&
    error &&
    typeof error === "object" &&
    "errorCode" in error &&
    typeof (error as { errorCode?: unknown }).errorCode === "number"
  ) {
    (error as { code?: number }).code = (error as { errorCode: number }).errorCode;
  }

  if (isEtpError(error)) {
    logger.error(
      context
        ? `[ETP] Error while making request (${context}):`
        : "[ETP] Error while making request:",
      {
        errorCode: error.code,
        message: error.message
      }
    );
    if (
      error.code == ErrorCode.EAUTHORIZATION_REQUIRED ||
      error.code == ErrorCode.EAUTHORIZATION_EXPIRED ||
      error.code == ErrorCode.EAUTHORIZATION_EXPIRING
    ) {
      return new UnauthorizedException({ description: error.message });
    } else if (
      error.code == ErrorCode.EREQUEST_DENIED ||
      error.code == ErrorCode.ENOROLE ||
      error.code == ErrorCode.EUPDATEGROWINGOBJECT_DENIED
    ) {
      return new ForbiddenException({ description: error.message });
    } else if (error.code == ErrorCode.ENOT_FOUND) {
      return new NotFoundException({ description: error.message });
    } else if (
      error.code == ErrorCode.EINVALID_URI ||
      error.code == ErrorCode.EINVALID_ARGUMENT ||
      error.code == ErrorCode.EMAXSIZE_EXCEEDED ||
      error.code == ErrorCode.EINVALID_OBJECT ||
      error.code == ErrorCode.EINVALID_MESSAGE ||
      error.code == ErrorCode.EINVALID_INDEXKIND ||
      error.code == ErrorCode.EINVALID_CHANNELID ||
      error.code == ErrorCode.ENOTGROWINGOBJECT
    ) {
      return new BadRequestException({ description: error.message });
    } else if (
      error.code == ErrorCode.EREQUESTUUID_REJECTED ||
      error.code == ErrorCode.ENOCASCADE_DELETE ||
      error.code == ErrorCode.EPLURAL_OBJECT
    ) {
      return new ConflictException({ description: error.message });
    } else if (error.code == ErrorCode.ERETENTION_PERIOD_EXCEEDED) {
      return new GoneException({ description: error.message });
    } else if (
      error.code == ErrorCode.ELIMIT_EXCEEDED ||
      error.code == ErrorCode.EBACKPRESSURE_LIMIT_EXCEEDED
    ) {
      return new HttpException(
        { description: error.message },
        HttpStatus.TOO_MANY_REQUESTS
      );
    } else if (error.code == ErrorCode.ETIMED_OUT) {
      return new GatewayTimeoutException({ description: error.message });
    } else if (
      error.code == ErrorCode.EINVALID_STATE ||
      error.code == ErrorCode.EMAX_TRANSACTIONS_EXCEEDED
    ) {
      return new PreconditionFailedException({ description: error.message });
    } else if (
      error.code == ErrorCode.ENOSUPPORTEDPROTOCOLS ||
      error.code == ErrorCode.EINVALID_MESSAGETYPE ||
      error.code == ErrorCode.ENOTSUPPORTED ||
      error.code == ErrorCode.ENOSUPPORTEDFORMATS ||
      error.code == ErrorCode.ENOSUPPORTEDDATAOBJECTTYPES ||
      error.code == ErrorCode.EUNSUPPORTED_PROTOCOL ||
      error.code == ErrorCode.ECOMPRESSION_NOTSUPPORTED ||
      error.code == ErrorCode.EDATAOBJECTTYPE_NOTSUPPORTED
    ) {
      return new NotImplementedException({ description: error.message });
    }
    // EtpError with an unmapped code: still return a 400 with the original
    // message so the client gets actionable feedback.
    return new BadRequestException({
      description: error.message || "Cannot process this request"
    });
  }

  // Node.js system errors (ECONNREFUSED, ETIMEDOUT, etc.) raised by axios /
  // ws / http when a dependent service is unreachable or slow. These are not
  // server bugs - they indicate an upstream/transport problem, so map them to
  // 502 / 504 instead of 500 so monitoring distinguishes "my service broke"
  // from "a dependency broke".
  if (error && typeof error === "object" && "code" in error) {
    const sysCode = (error as { code?: unknown }).code;
    if (typeof sysCode === "string") {
      if (
        sysCode === "ECONNREFUSED" ||
        sysCode === "ECONNRESET" ||
        sysCode === "ENOTFOUND" ||
        sysCode === "EAI_AGAIN" ||
        sysCode === "EHOSTUNREACH" ||
        sysCode === "ENETUNREACH"
      ) {
        logger.error(
          context
            ? `Upstream unreachable while making request (${context}):`
            : "Upstream unreachable while making request:",
          { err: sanitizeErrorForLog(error) }
        );
        return new BadGatewayException({
          description: "Upstream service is unreachable"
        });
      }
      if (sysCode === "ETIMEDOUT" || sysCode === "ESOCKETTIMEDOUT") {
        logger.error(
          context
            ? `Upstream timeout while making request (${context}):`
            : "Upstream timeout while making request:",
          { err: sanitizeErrorForLog(error) }
        );
        return new GatewayTimeoutException({
          description: "Upstream service timed out"
        });
      }
    }
  }
  // Non-EtpError, non-HttpException: this is a genuine server fault
  // (TypeError, RangeError, library bug, etc.) - return 500, not 400.
  // Log the full error (including stack) server-side for triage; only
  // surface the message to the client. Callers upstream (createSession,
  // extractToken, etc.) are responsible for not stuffing secrets into
  // Error.message - they wrap raw errors before re-throwing.
  logger.error(
    context
      ? `Unhandled error while making request (${context}):`
      : "Unhandled error while making request:",
    {
      error:
        error instanceof Error
          ? { name: error.name, message: error.message, stack: error.stack }
          : error
    }
  );
  return new InternalServerErrorException({
    description: rawMessage || "Internal server error"
  });
};
