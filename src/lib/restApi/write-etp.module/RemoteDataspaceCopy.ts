// ============================================================================
// Copyright 2025 Equinor ASA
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
 * Store-to-store dataspace copy between this gateway's store and a named
 * remote open-etp-server (`RDMS_REMOTE_TARGETS`), on top of
 * `DataspaceOSDU.CopyDataspaceToRemote` (2424/11, push) and
 * `DataspaceOSDU.CopyDataspaceFromRemote` (2424/9, pull).
 *
 * The triggered store connects to the other store itself:
 *
 * | Direction | Message          | Triggered store | Connects to                     |
 * |-----------|------------------|-----------------|---------------------------------|
 * | `to`      | push             | local           | remote (`storeUrl`)             |
 * | `to`      | pull (fallback)  | remote          | this store (`RDMS_ETP_PEER_URL`) |
 * | `from`    | pull             | local           | remote (`storeUrl`)             |
 *
 * An export pushes, so only the local store must reach the remote one. It
 * falls back to the remote pulling from this store when the local store does
 * not negotiate 2424 or predates the push message (`EINVALID_MESSAGETYPE`),
 * or when the remote store cannot receive a push (`ENOTSUPPORTED`). Nothing
 * has been written to the target in those cases.
 *
 * The caller's bearer token is forwarded to both stores, so the same identity
 * must be entitled on each side; the gateway never holds remote credentials.
 */
import {
  BadRequestException,
  NotImplementedException,
  PreconditionFailedException
} from "@nestjs/common";

import {
  DataspaceCopyStatus,
  Energistics,
  EtpUri,
  ResqmlClient
} from "../../client/ResqmlClient";
import type { RemoteServer, TableData } from "../../client/ResqmlClient";
import { etpPeerUrl, etpServerUrl, remoteTargets } from "../../common/config";
import { ErrorCode } from "../../common/EtpTypes";
import type { RemoteStore } from "../../common/config";
import Logging from "../../common/Logging";
import {
  createSession,
  httpErrorFromEtpError,
  isEtpError,
  requireProtocol
} from "../ControllerUtils";

const logger = Logging.getLogger("EtpClient");

export type RemoteCopyDirection = "to" | "from";
export type RemoteCopyMode = "push" | "pull";

export interface RemoteCopyRequest {
  /** Dataspace on this store (path parameter of the route). */
  localDataspace: string;
  /** Dataspace on the remote store (`DataspaceId` of the body). */
  remoteDataspace: string;
  /** Name of the remote in `RDMS_REMOTE_TARGETS`. */
  store: string;
  direction: RemoteCopyDirection;
  /** Create the (empty) target dataspace when it does not exist yet. */
  createTarget: boolean;
  /** Store-side connect/stream timeout forwarded as `extraData.timeout_ms`. */
  timeoutMs?: number;
}

export interface RemoteCopyCaller {
  jwt: string;
  dataPartitionId?: string;
  userInfo?: string;
}

export interface RemoteCopyResult {
  status: "ok";
  direction: RemoteCopyDirection;
  remote: string;
  sourceDataspace: string;
  targetDataspace: string;
  /** `push`: the source store sent the data; `pull`: the target store fetched it. */
  mode: RemoteCopyMode;
  /** Tables streamed by the receiving store, in completion order. */
  tables: string[];
  /** Number of data objects in the target dataspace after the copy. */
  recordCount: number;
}

/** Resolve a remote name, 400 on unknown, 501 when none are configured. */
export const resolveRemoteStore = (name: string): RemoteStore => {
  if (remoteTargets.size === 0) {
    throw new NotImplementedException({
      description:
        "No remote stores configured on this gateway (RDMS_REMOTE_TARGETS)"
    });
  }
  const remote = remoteTargets.get(name);
  if (!remote) {
    throw new BadRequestException({
      description: `Unknown remote store '${name}'. Known: ${[
        ...remoteTargets.keys()
      ].join(", ")}`
    });
  }
  return remote;
};

const stripTrailingSlash = (url: string): string => url.replace(/\/+$/, "");

/**
 * One side of the copy: the ETP endpoint the gateway talks to, and how the
 * *other* store must address it.
 */
interface CopySide {
  label: string;
  dataspace: string;
  /** Gateway → store session URL (`undefined` = default local store). */
  sessionUrl?: string;
  /** Store → store URL, as seen from the opposite side. */
  peerUrl: string;
  partition?: string;
}

const sidesOf = (
  req: RemoteCopyRequest,
  remote: RemoteStore,
  caller: RemoteCopyCaller
): { source: CopySide; target: CopySide } => {
  const local: CopySide = {
    label: "local",
    dataspace: req.localDataspace,
    sessionUrl: undefined,
    peerUrl: stripTrailingSlash(etpPeerUrl),
    partition: caller.dataPartitionId
  };
  const remoteSide: CopySide = {
    label: remote.name,
    dataspace: req.remoteDataspace,
    sessionUrl: remote.url,
    peerUrl: stripTrailingSlash(remote.storeUrl),
    partition: remote.partition ?? caller.dataPartitionId
  };
  return req.direction === "to"
    ? { source: local, target: remoteSide }
    : { source: remoteSide, target: local };
};

/**
 * Ensure the target dataspace exists (optionally creating it) and is empty.
 * The store enforces emptiness too (EINVALID_STATE → 412) but checking here
 * gives a clear message before any remote connection is attempted.
 */
const prepareTarget = async (
  c: ResqmlClient,
  target: CopySide,
  createTarget: boolean
): Promise<void> => {
  const uri = EtpUri.createDataSpaceUri(target.dataspace).uri;
  const [existing] = await c
    .getDataspaceInfo([uri])
    .catch((): (unknown | null)[] => [null]);
  if (!existing) {
    if (!createTarget) {
      throw new PreconditionFailedException({
        description: `Target dataspace ${target.dataspace} does not exist on ${target.label} store (set Remote.CreateTarget=true to create it)`
      });
    }
    const created = await c.createDataspaces([
      {
        uri,
        path: target.dataspace,
        customData: new Map(),
        storeLastWrite: BigInt(Date.now()),
        storeCreated: BigInt(Date.now())
      }
    ]);
    if (!created) {
      throw httpErrorFromEtpError(
        new Error(`Unable to create target dataspace ${target.dataspace}`)
      );
    }
    return;
  }
  const resources = await c.getResources(
    uri,
    Energistics.Etp.v12.Datatypes.Object.ContextScopeKind.self
  );
  if (resources.length > 0) {
    throw new PreconditionFailedException({
      description: `Target dataspace ${target.dataspace} on ${target.label} store is not empty (${resources.length} objects)`
    });
  }
};

const failedTables = (tables: TableData[]): string[] =>
  tables
    .filter(t => t.copyStatus === DataspaceCopyStatus.Failed)
    .map(t => t.tableName);

/** Push errors raised before anything is written to the target. */
const PUSH_UNAVAILABLE = new Set<number>([
  ErrorCode.EINVALID_MESSAGETYPE,
  ErrorCode.ENOTSUPPORTED
]);

/**
 * Make the source store push its dataspace to the target store. Resolves
 * `undefined` when the push is unavailable (see {@link PUSH_UNAVAILABLE} and
 * a source store without 2424), so the caller can fall back to the pull.
 */
const pushToTarget = async (
  req: RemoteCopyRequest,
  caller: RemoteCopyCaller,
  source: CopySide,
  target: CopySide
): Promise<TableData[] | undefined> => {
  let s: ResqmlClient | undefined;
  try {
    s = await createSession(
      caller.jwt,
      source.partition,
      undefined,
      undefined,
      caller.userInfo,
      source.sessionUrl ?? etpServerUrl
    );
    if (
      !s.isProtocolSupported(Energistics.Etp.v12.Datatypes.Protocol.DataspaceOSDU)
    ) {
      logger.info("Remote dataspace copy: source store cannot push, pulling", {
        source: source.label
      });
      return undefined;
    }
    // RemoteServer.source* describe the target of a push
    const targetServer: RemoteServer = {
      sourceServer: target.peerUrl,
      sourceJwt: caller.jwt,
      sourcePartition: target.partition ?? "",
      sourceDataspacePath: target.dataspace
    };
    return await s.copyDataspaceToRemote(source.dataspace, targetServer, {
      timeoutMs: req.timeoutMs
    });
  } catch (err) {
    if (isEtpError(err) && PUSH_UNAVAILABLE.has(err.code)) {
      logger.info("Remote dataspace copy: push unavailable, pulling", {
        code: err.code,
        message: err.message
      });
      return undefined;
    }
    throw err;
  } finally {
    try {
      await s?.closeSession();
    } catch {
      // ignore close errors
    }
  }
};

/**
 * Run a store-to-store dataspace copy synchronously. Throws Nest HTTP
 * exceptions (400 unknown remote, 412 target missing/non-empty, 501 protocol
 * or message unsupported by the triggered store, 504 store-side timeout).
 */
export const copyDataspaceRemote = async (
  req: RemoteCopyRequest,
  caller: RemoteCopyCaller
): Promise<RemoteCopyResult> => {
  const remote = resolveRemoteStore(req.store);
  const { source, target } = sidesOf(req, remote, caller);
  const sourceServer: RemoteServer = {
    sourceServer: source.peerUrl,
    sourceJwt: caller.jwt,
    sourcePartition: source.partition ?? "",
    sourceDataspacePath: source.dataspace
  };
  let c: ResqmlClient | undefined;
  try {
    c = await createSession(
      caller.jwt,
      target.partition,
      undefined,
      undefined,
      caller.userInfo,
      target.sessionUrl ?? etpServerUrl
    );
    requireProtocol(c, Energistics.Etp.v12.Datatypes.Protocol.DataspaceOSDU);
    await prepareTarget(c, target, req.createTarget);
    logger.info("Remote dataspace copy", {
      direction: req.direction,
      remote: remote.name,
      source: `${source.label}:${source.dataspace}`,
      target: `${target.label}:${target.dataspace}`
    });
    let mode: RemoteCopyMode = "push";
    let tables =
      req.direction === "to"
        ? await pushToTarget(req, caller, source, target)
        : undefined;
    if (!tables) {
      mode = "pull";
      tables = await c.copyDataspaceFromRemote(
        target.dataspace,
        sourceServer,
        req.timeoutMs
      );
    }
    const failed = failedTables(tables);
    if (failed.length > 0) {
      throw httpErrorFromEtpError(
        new Error(
          `Remote copy of ${
            source.dataspace
          } failed for table(s): ${failed.join(", ")}`
        )
      );
    }
    const resources = await c.getResources(
      EtpUri.createDataSpaceUri(target.dataspace).uri,
      Energistics.Etp.v12.Datatypes.Object.ContextScopeKind.self
    );
    return {
      status: "ok",
      direction: req.direction,
      remote: remote.name,
      sourceDataspace: source.dataspace,
      targetDataspace: target.dataspace,
      mode,
      tables: tables.map(t => t.tableName),
      recordCount: resources.length
    };
  } catch (err) {
    logger.error("Error copying dataspace to/from remote store:", err);
    throw httpErrorFromEtpError(err);
  } finally {
    try {
      await c?.closeSession();
    } catch {
      // ignore close errors
    }
  }
};
