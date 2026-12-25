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
// Store-to-store copy orchestration (`copyDataspaceRemote`): Direction "to"
// pushes from the local store (CopyDataspaceToRemote) and falls back to the
// remote pulling (CopyDataspaceFromRemote) only when the push is unavailable;
// Direction "from" always pulls on the local store.

import "jest";
import { HttpException } from "@nestjs/common";

import { DataspaceCopyStatus } from "../lib/protocols/DataspaceOSDUCustomer";
import { ErrorCode, EtpError } from "../lib/common/EtpTypes";
import { createSession } from "../lib/restApi/ControllerUtils";
import {
  copyDataspaceRemote,
  RemoteCopyRequest
} from "../lib/restApi/write-etp.module/RemoteDataspaceCopy";

const LOCAL_URL = "ws://local-store/etp";
const PEER_URL = "ws://local-peer/etp";
const REMOTE_URL = "wss://backup-gateway/etp";
const REMOTE_STORE_URL = "wss://backup-internal/etp";

jest.mock("../lib/common/config", () => ({
  __esModule: true,
  ...jest.requireActual("../lib/common/config"),
  etpServerUrl: "ws://local-store/etp",
  etpPeerUrl: "ws://local-peer/etp/",
  remoteTargets: new Map([
    [
      "backup",
      {
        name: "backup",
        url: "wss://backup-gateway/etp",
        storeUrl: "wss://backup-internal/etp/",
        partition: "remote-p"
      }
    ]
  ])
}));

jest.mock("../lib/restApi/ControllerUtils", () => ({
  __esModule: true,
  ...jest.requireActual("../lib/restApi/ControllerUtils"),
  createSession: jest.fn()
}));

jest.mock("../lib/common/Logging", () => ({
  __esModule: true,
  ...jest.requireActual("../lib/common/Logging"),
  default: {
    getLogger: jest.fn().mockReturnValue({
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn()
    })
  }
}));

const DONE = [
  { tableName: "objects", copyStatus: DataspaceCopyStatus.Done },
  { tableName: "arrays", copyStatus: DataspaceCopyStatus.Done }
];

const fakeStore = (opts: { push?: boolean; resources?: number } = {}) => ({
  isProtocolSupported: jest.fn(
    (id: number) => id !== 2424 || opts.push !== false
  ),
  getDataspaceInfo: jest.fn().mockResolvedValue([{ path: "x" }]),
  createDataspaces: jest.fn().mockResolvedValue(true),
  getResources: jest
    .fn()
    .mockResolvedValueOnce([])
    .mockResolvedValue(new Array(opts.resources ?? 0).fill({})),
  copyDataspaceToRemote: jest.fn().mockResolvedValue(DONE),
  copyDataspaceFromRemote: jest.fn().mockResolvedValue(DONE),
  closeSession: jest.fn().mockResolvedValue(undefined)
});
type FakeStore = ReturnType<typeof fakeStore>;

const caller = { jwt: "token", dataPartitionId: "local-p", userInfo: "u" };
const request = (over: Partial<RemoteCopyRequest> = {}): RemoteCopyRequest => ({
  localDataspace: "demo/local",
  remoteDataspace: "demo/remote",
  store: "backup",
  direction: "to",
  createTarget: false,
  timeoutMs: 1234,
  ...over
});

describe("copyDataspaceRemote", () => {
  let local: FakeStore;
  let remote: FakeStore;

  const wire = (l: FakeStore, r: FakeStore) => {
    local = l;
    remote = r;
    jest
      .mocked(createSession)
      .mockImplementation(
        async (_jwt, _partition, _o, _t, _u, url) =>
          (url === REMOTE_URL ? remote : local) as never
      );
  };

  beforeEach(() => {
    jest.mocked(createSession).mockReset();
    wire(fakeStore(), fakeStore({ resources: 7 }));
  });

  it("pushes an export from the local store to the remote store URL", async () => {
    const result = await copyDataspaceRemote(request(), caller);

    expect(local.copyDataspaceToRemote).toHaveBeenCalledWith(
      "demo/local",
      {
        sourceServer: REMOTE_STORE_URL,
        sourceJwt: "token",
        sourcePartition: "remote-p",
        sourceDataspacePath: "demo/remote"
      },
      { timeoutMs: 1234 }
    );
    expect(remote.copyDataspaceFromRemote).not.toHaveBeenCalled();
    expect(createSession).toHaveBeenCalledWith(
      "token",
      "local-p",
      undefined,
      undefined,
      "u",
      LOCAL_URL
    );
    expect(result).toEqual({
      status: "ok",
      direction: "to",
      remote: "backup",
      sourceDataspace: "demo/local",
      targetDataspace: "demo/remote",
      mode: "push",
      tables: ["objects", "arrays"],
      recordCount: 7
    });
    expect(local.closeSession).toHaveBeenCalled();
    expect(remote.closeSession).toHaveBeenCalled();
  });

  it("pulls from the peer URL when the local store lacks DataspaceOSDU", async () => {
    wire(fakeStore({ push: false }), fakeStore({ resources: 7 }));

    const result = await copyDataspaceRemote(request(), caller);

    expect(local.copyDataspaceToRemote).not.toHaveBeenCalled();
    expect(remote.copyDataspaceFromRemote).toHaveBeenCalledWith(
      "demo/remote",
      {
        sourceServer: PEER_URL,
        sourceJwt: "token",
        sourcePartition: "local-p",
        sourceDataspacePath: "demo/local"
      },
      1234
    );
    expect(result.mode).toBe("pull");
  });

  it.each([
    ["ENOTSUPPORTED", ErrorCode.ENOTSUPPORTED],
    ["EINVALID_MESSAGETYPE", ErrorCode.EINVALID_MESSAGETYPE]
  ])("falls back to pull when the push answers %s", async (_name, code) => {
    local.copyDataspaceToRemote.mockRejectedValue(
      new EtpError("no push", code)
    );

    const result = await copyDataspaceRemote(request(), caller);

    expect(remote.copyDataspaceFromRemote).toHaveBeenCalledTimes(1);
    expect(result.mode).toBe("pull");
    expect(local.closeSession).toHaveBeenCalled();
  });

  it("maps other push errors without pulling", async () => {
    local.copyDataspaceToRemote.mockRejectedValue(
      new EtpError("target unreachable", ErrorCode.EINVALID_ARGUMENT)
    );

    const failure = await copyDataspaceRemote(request(), caller).catch(
      (e: unknown) => e
    );

    expect(failure).toBeInstanceOf(HttpException);
    expect((failure as HttpException).getStatus()).toBe(400);
    expect(remote.copyDataspaceFromRemote).not.toHaveBeenCalled();
    expect(local.closeSession).toHaveBeenCalled();
    expect(remote.closeSession).toHaveBeenCalled();
  });

  it("fails when the push reports a failed table", async () => {
    local.copyDataspaceToRemote.mockResolvedValue([
      DONE[0],
      { tableName: "arrays", copyStatus: DataspaceCopyStatus.Failed }
    ]);

    const failure = await copyDataspaceRemote(request(), caller).catch(
      (e: unknown) => e
    );

    expect(failure).toBeInstanceOf(HttpException);
    expect((failure as HttpException).getStatus()).toBe(500);
    expect(JSON.stringify((failure as HttpException).getResponse())).toMatch(
      /arrays/
    );
  });

  it("checks the target is empty before pushing", async () => {
    remote.getResources.mockReset().mockResolvedValue([{}]);

    const failure = await copyDataspaceRemote(request(), caller).catch(
      (e: unknown) => e
    );

    expect((failure as HttpException).getStatus()).toBe(412);
    expect(local.copyDataspaceToRemote).not.toHaveBeenCalled();
  });

  it("imports by pulling on the local store, never pushing", async () => {
    wire(fakeStore({ resources: 3 }), fakeStore());

    const result = await copyDataspaceRemote(
      request({ direction: "from" }),
      caller
    );

    expect(remote.copyDataspaceToRemote).not.toHaveBeenCalled();
    expect(local.copyDataspaceFromRemote).toHaveBeenCalledWith(
      "demo/local",
      {
        sourceServer: REMOTE_STORE_URL,
        sourceJwt: "token",
        sourcePartition: "remote-p",
        sourceDataspacePath: "demo/remote"
      },
      1234
    );
    expect(result).toMatchObject({
      direction: "from",
      mode: "pull",
      sourceDataspace: "demo/remote",
      targetDataspace: "demo/local",
      recordCount: 3
    });
  });
});
