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
// `PATCH /dataspaces/{id}/info`: dataspace custom data update on top of
// DataspaceOSDU.PutDataspaceInfo (merge by default, ?override=true replaces).

import "jest";
import express from "express";
import { HttpException } from "@nestjs/common";

import supertest from "supertest";

import { restApiServerPath } from "../lib/common/config";
import { ErrorCode, EtpError } from "../lib/common/EtpTypes";
import restApp from "../lib/restApi/App";
import { createSession } from "../lib/restApi/ControllerUtils";
import DataspaceMutationsAPI from "../lib/restApi/write-etp.module/DataspaceWrite.controller";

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
      warning: jest.fn(),
      error: jest.fn()
    })
  }
}));

const URI = "eml:///dataspace('demo/drogon')";

const request = {
  headers: { authorization: "Bearer token" },
  header: (name: string) =>
    name === "data-partition-id" ? "opendes" : undefined
} as unknown as express.Request;

const fakeStore = (dataspaceOSDU = true) => ({
  isProtocolSupported: jest.fn((id: number) => id !== 2424 || dataspaceOSDU),
  updateDataspaceCustomData: jest.fn().mockResolvedValue(true),
  getDataspaceInfo: jest.fn().mockResolvedValue([
    {
      uri: URI,
      path: "demo/drogon",
      storeCreated: BigInt(0),
      storeLastWrite: BigInt(0),
      customData: new Map([
        ["owners", { item: { _string: "o@x", __keyName: "_string" } }],
        ["stage", { item: { _string: "QC", __keyName: "_string" } }]
      ])
    }
  ]),
  closeSession: jest.fn().mockResolvedValue(undefined)
});
type FakeStore = ReturnType<typeof fakeStore>;

describe("PATCH /dataspaces/{id}/info", () => {
  const api = new DataspaceMutationsAPI();
  let store: FakeStore;

  const use = (s: FakeStore) => {
    store = s;
    jest.mocked(createSession).mockResolvedValue(s as never);
  };
  const statusOf = async (p: Promise<unknown>): Promise<number> => {
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    return (err as HttpException).getStatus();
  };

  beforeEach(() => {
    jest.mocked(createSession).mockReset();
    use(fakeStore());
  });

  it("merges the entries and answers the updated info", async () => {
    const info = await api.UpdateDataspaceInfo(
      { dataspaceId: "demo/drogon" },
      { CustomData: { stage: "QC", tags: ["a", "b"] } },
      false,
      request
    );

    expect(createSession).toHaveBeenCalledWith("token", "opendes");
    const [uri, entries, override] =
      store.updateDataspaceCustomData.mock.calls[0];
    expect(uri).toBe(URI);
    expect(override).toBe(false);
    expect([...entries.keys()]).toEqual(["stage", "tags"]);
    expect(entries.get("stage").item._string).toBe("QC");
    expect(entries.get("tags").item.__keyName).toBe("_ArrayOfString");
    expect(store.getDataspaceInfo).toHaveBeenCalledWith([URI]);
    expect(info).toMatchObject({
      uri: URI,
      path: "demo/drogon",
      customData: { owners: "o@x", stage: "QC" }
    });
    expect(store.closeSession).toHaveBeenCalledTimes(1);
  });

  it("forwards ?override=true", async () => {
    await api.UpdateDataspaceInfo(
      { dataspaceId: "demo/drogon" },
      { CustomData: {} },
      true,
      request
    );

    const [, entries, override] = store.updateDataspaceCustomData.mock.calls[0];
    expect(entries.size).toBe(0);
    expect(override).toBe(true);
  });

  it.each([[null], [[1, 2]], ["text"], [undefined]])(
    "rejects CustomData %p with 400 before opening a session",
    async customData => {
      const status = await statusOf(
        api.UpdateDataspaceInfo(
          { dataspaceId: "demo/drogon" },
          { CustomData: customData as never },
          false,
          request
        )
      );

      expect(status).toBe(400);
      expect(createSession).not.toHaveBeenCalled();
    }
  );

  it("answers 501 without DataspaceOSDU", async () => {
    use(fakeStore(false));

    const status = await statusOf(
      api.UpdateDataspaceInfo(
        { dataspaceId: "demo/drogon" },
        { CustomData: { a: "b" } },
        false,
        request
      )
    );

    expect(status).toBe(501);
    expect(store.updateDataspaceCustomData).not.toHaveBeenCalled();
    expect(store.closeSession).toHaveBeenCalled();
  });

  it.each([
    [ErrorCode.ENOT_FOUND, 404],
    [ErrorCode.EREQUEST_DENIED, 403],
    [ErrorCode.EINVALID_STATE, 412]
  ])("maps store error %i to HTTP %i", async (code, http) => {
    store.updateDataspaceCustomData.mockRejectedValue(
      new EtpError("store says no", code)
    );

    const status = await statusOf(
      api.UpdateDataspaceInfo(
        { dataspaceId: "demo/drogon" },
        { CustomData: { a: "b" } },
        false,
        request
      )
    );

    expect(status).toBe(http);
    expect(store.getDataspaceInfo).not.toHaveBeenCalled();
    expect(store.closeSession).toHaveBeenCalled();
  });

  it("answers 404 when the dataspace vanished before the read-back", async () => {
    store.getDataspaceInfo.mockResolvedValue([null]);

    const status = await statusOf(
      api.UpdateDataspaceInfo(
        { dataspaceId: "demo/drogon" },
        { CustomData: { a: "b" } },
        false,
        request
      )
    );

    expect(status).toBe(404);
  });
});

describe("PATCH /dataspaces/{id}/info over HTTP", () => {
  let app: Awaited<ReturnType<typeof restApp>>;
  let server: Parameters<typeof supertest>[0];
  let token = "";

  beforeAll(async () => {
    app = await restApp();
    server = (await app.init()).getHttpServer();
    token = (
      await supertest(server).get(`${restApiServerPath}/auth/token`).expect(200)
    ).body.token;
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    jest.mocked(createSession).mockReset();
    jest.mocked(createSession).mockResolvedValue(fakeStore() as never);
  });

  it("passes the REST method allowlist and reaches the route", async () => {
    const res = await supertest(server)
      .patch(
        `${restApiServerPath}/dataspaces/${encodeURIComponent(
          "demo/drogon"
        )}/info`
      )
      .set("Authorization", `Bearer ${token}`)
      .set("data-partition-id", "opendes")
      .send({ CustomData: { stage: "QC" } });

    expect(res.status).toBe(200);
    expect(res.body.path).toBe("demo/drogon");
  });

  it("still rejects methods outside the allowlist", async () => {
    await supertest(server)
      .options(`${restApiServerPath}/dataspaces`)
      .expect(405);
  });
});
