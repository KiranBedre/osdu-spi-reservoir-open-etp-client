// ============================================================================
// Copyright 2026 Microsoft. Inc. or its affiliates. All Rights Reserved.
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

// A transaction whose WebSocket drops is resumed with CoreOSDU.ResumeSession
// before being tombstoned (HTTP 410).

import "jest";
import {
  AuthorizationError,
  Energistics,
  ResqmlClient,
  SessionNotResumableError
} from "../lib/client/ResqmlClient";
import { EtpUri } from "../lib/common/EtpUri";
import {
  ErrorCode,
  EtpError,
  EtpSessionTerminatedError
} from "../lib/common/EtpTypes";
import {
  commitTransaction,
  createSession,
  createTransaction,
  drainSessionPool,
  drainTransactions,
  httpErrorFromEtpError
} from "../lib/restApi/ControllerUtils";

const dataspace = "eml:///dataspace('private')";
const partition = "test-partition";
const makeToken = (claims: Record<string, unknown> = {}): string =>
  `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString(
    "base64url"
  )}.${Buffer.from(
    JSON.stringify({
      iss: "https://issuer.example/tenant",
      tid: "tenant",
      oid: "owner",
      exp: 2000000000,
      ...claims
    })
  ).toString("base64url")}.synthetic-signature`;
const ownerToken = makeToken();
const renewedToken = makeToken({ exp: 2000003600 });

type DisconnectListener = (
  connection?: unknown,
  closeCode?: number,
  closeReason?: string
) => void;

const expectStatus = async (
  operation: Promise<unknown>,
  status: number
): Promise<void> => {
  try {
    await operation;
  } catch (error) {
    expect(httpErrorFromEtpError(error).getStatus()).toBe(status);
    return;
  }
  throw new Error(`Expected HTTP ${status}`);
};

let sequence = 0;
let dropped: Set<ResqmlClient>;
let listeners: Map<ResqmlClient, DisconnectListener[]>;
let resumable: boolean;

/** Simulate the loss of the WebSocket (no Core.CloseSession). */
const drop = (client: ResqmlClient, closeCode = 1006, closeReason?: string) => {
  dropped.add(client);
  for (const listener of listeners.get(client) ?? []) {
    listener(undefined, closeCode, closeReason);
  }
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe("transaction session resume", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    dropped = new Set();
    listeners = new Map();
    resumable = true;
    jest.spyOn(ResqmlClient.prototype, "openSession").mockResolvedValue();
    jest
      .spyOn(ResqmlClient.prototype, "isProtocolSupported")
      .mockReturnValue(true);
    jest
      .spyOn(ResqmlClient.prototype, "getDataspaceInfo")
      .mockResolvedValue([
        new Energistics.Etp.v12.Datatypes.Object.Dataspace()
      ]);
    jest
      .spyOn(ResqmlClient.prototype, "startTransaction")
      .mockImplementation(async () =>
        EtpUri.uuidStringToByteArray(
          `00000000-0000-4000-9000-${String(++sequence).padStart(12, "0")}`
        )
      );
    jest
      .spyOn(ResqmlClient.prototype, "isConnected")
      .mockImplementation(function (this: ResqmlClient) {
        return !dropped.has(this);
      });
    jest
      .spyOn(ResqmlClient.prototype, "canResumeSession")
      .mockImplementation(function (this: ResqmlClient) {
        return resumable && dropped.has(this);
      });
    jest
      .spyOn(ResqmlClient.prototype, "resumeSession")
      .mockImplementation(async function (this: ResqmlClient) {
        dropped.delete(this);
        return {} as never;
      });
    jest
      .spyOn(ResqmlClient.prototype, "onDisconnect")
      .mockImplementation(function (
        this: ResqmlClient,
        listener: DisconnectListener
      ) {
        listeners.set(this, [...(listeners.get(this) ?? []), listener]);
      });
    jest
      .spyOn(ResqmlClient.prototype, "offDisconnect")
      .mockImplementation(function (
        this: ResqmlClient,
        listener: DisconnectListener
      ) {
        listeners.set(
          this,
          (listeners.get(this) ?? []).filter(l => l !== listener)
        );
      });
    jest.spyOn(ResqmlClient.prototype, "ping").mockResolvedValue(null);
    jest
      .spyOn(ResqmlClient.prototype, "commitTransaction")
      .mockResolvedValue(true);
    jest
      .spyOn(ResqmlClient.prototype, "rollbackTransaction")
      .mockResolvedValue(true);
    jest.spyOn(ResqmlClient.prototype, "closeSession").mockResolvedValue();
    jest.spyOn(ResqmlClient.prototype, "disconnect").mockResolvedValue();
  });

  afterEach(async () => {
    await drainTransactions();
    await drainSessionPool();
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** Open a transaction and return its id and dedicated client. */
  const open = async () => {
    const id = await createTransaction(
      ownerToken,
      dataspace,
      undefined,
      partition
    );
    const client = jest.mocked(ResqmlClient.prototype.openSession).mock
      .contexts[0] as ResqmlClient;
    return { id, client };
  };
  const reuse = (id: string, token = ownerToken) =>
    createSession(token, partition, undefined, id);

  it("resumes the dropped session and keeps the transaction usable", async () => {
    const { id, client } = await open();

    drop(client);

    await expect(reuse(id)).resolves.toBe(client);
    expect(ResqmlClient.prototype.resumeSession).toHaveBeenCalledTimes(1);
    expect(
      jest.mocked(ResqmlClient.prototype.resumeSession).mock.contexts[0]
    ).toBe(client);
    expect(ResqmlClient.prototype.resumeSession).toHaveBeenCalledWith(
      expect.objectContaining({ jwToken: ownerToken })
    );
    await expect(commitTransaction(id, ownerToken, partition)).resolves.toBe(
      true
    );
    expect(ResqmlClient.prototype.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it("makes a concurrent request wait for the pending resume", async () => {
    const { id, client } = await open();
    const pending = deferred<never>();
    jest
      .mocked(ResqmlClient.prototype.resumeSession)
      .mockImplementationOnce(function (this: ResqmlClient) {
        return pending.promise.then(value => {
          dropped.delete(this);
          return value;
        });
      });

    drop(client);
    let settled = false;
    const request = reuse(id).finally(() => {
      settled = true;
    });
    // The ping must not tombstone the transaction while resuming.
    await jest.advanceTimersByTimeAsync(30000);
    expect(settled).toBe(false);
    expect(ResqmlClient.prototype.ping).not.toHaveBeenCalled();

    pending.resolve({} as never);
    await expect(request).resolves.toBe(client);
  });

  it("answers 410 when the store no longer keeps the session", async () => {
    const { id, client } = await open();
    jest
      .mocked(ResqmlClient.prototype.resumeSession)
      .mockRejectedValueOnce(
        new SessionNotResumableError(
          "Session not found or expired",
          ErrorCode.ENOT_FOUND
        )
      );

    drop(client, 1006, "network");

    try {
      await reuse(id);
      throw new Error("Expected HTTP 410");
    } catch (err) {
      expect(err).toBeInstanceOf(EtpSessionTerminatedError);
      expect(httpErrorFromEtpError(err).getStatus()).toBe(410);
      expect((err as EtpSessionTerminatedError).closeCode).toBe(1006);
      expect((err as EtpSessionTerminatedError).closeReason).toBe("network");
    }
    expect(ResqmlClient.prototype.resumeSession).toHaveBeenCalledTimes(1);
    expect(listeners.get(client)).toEqual([]);
  });

  it("does not retry when the token is rejected", async () => {
    const { id, client } = await open();
    jest
      .mocked(ResqmlClient.prototype.resumeSession)
      .mockRejectedValueOnce(new AuthorizationError("expired"));

    drop(client);

    await expectStatus(reuse(id), 410);
    expect(ResqmlClient.prototype.resumeSession).toHaveBeenCalledTimes(1);
  });

  it("retries transient failures within the budget", async () => {
    const { id, client } = await open();
    jest
      .mocked(ResqmlClient.prototype.resumeSession)
      .mockRejectedValueOnce(
        new EtpError("reconnection timed out", ErrorCode.ETIMED_OUT)
      );

    drop(client);
    const request = reuse(id);
    await jest.advanceTimersByTimeAsync(1000);

    await expect(request).resolves.toBe(client);
    expect(ResqmlClient.prototype.resumeSession).toHaveBeenCalledTimes(2);
  });

  it("gives up with 410 once the budget is exhausted", async () => {
    const { id, client } = await open();
    // The WebSocket reconnects but ResumeSession times out: it stays open
    // without a session and must be released when giving up.
    jest
      .mocked(ResqmlClient.prototype.resumeSession)
      .mockImplementation(async function (this: ResqmlClient) {
        dropped.delete(this);
        throw new EtpError("unreachable", ErrorCode.ETIMED_OUT);
      });

    drop(client);
    const request = expectStatus(reuse(id), 410);
    await jest.advanceTimersByTimeAsync(31000);

    await request;
    expect(
      jest.mocked(ResqmlClient.prototype.resumeSession).mock.calls.length
    ).toBeGreaterThan(1);
    expect(ResqmlClient.prototype.disconnect).toHaveBeenCalled();
  });

  it("answers 410 at once when the session cannot be resumed", async () => {
    const { id, client } = await open();
    resumable = false;

    drop(client);

    await expectStatus(reuse(id), 410);
    expect(ResqmlClient.prototype.resumeSession).not.toHaveBeenCalled();
  });

  it("does not resume a session dropped while finalizing", async () => {
    const { id, client } = await open();
    jest
      .mocked(ResqmlClient.prototype.commitTransaction)
      .mockImplementationOnce(async () => {
        drop(client);
        throw new EtpSessionTerminatedError("socket closed");
      });

    await expectStatus(commitTransaction(id, ownerToken, partition), 410);
    expect(ResqmlClient.prototype.resumeSession).not.toHaveBeenCalled();
  });

  it("resumes with the latest owner token", async () => {
    const { id, client } = await open();
    await expect(reuse(id, renewedToken)).resolves.toBe(client);

    drop(client);

    await expect(reuse(id, renewedToken)).resolves.toBe(client);
    expect(ResqmlClient.prototype.resumeSession).toHaveBeenCalledWith(
      expect.objectContaining({ jwToken: renewedToken })
    );
  });

  it("resumes again after a second drop", async () => {
    const { id, client } = await open();

    drop(client);
    await expect(reuse(id)).resolves.toBe(client);
    drop(client);
    await expect(reuse(id)).resolves.toBe(client);

    expect(ResqmlClient.prototype.resumeSession).toHaveBeenCalledTimes(2);
  });
});
