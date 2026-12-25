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
// Remote store registry (RDMS_REMOTE_TARGETS / RDMS_ETP_PEER_URL) used by
// `POST /dataspaces/{id}/clone` with a `Remote` body. Pins the env -> registry
// derivation in common/config and the DTO validation of the route.

import "jest";
import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";

import { DataspaceDto } from "../lib/restApi/write-etp.module/DataspaceWrite.controller";

const BASE_ENV: Record<string, string> = {
  RDMS_ETP_PROTOCOL: "ws",
  RDMS_ETP_HOST: "store-host",
  RDMS_ETP_PORT: "9004",
  RDMS_REST_ROOT_PATH: "/api/reservoir-ddms/v2",
  RDMS_REST_PORT: "8003"
};
const REMOTE_ENV = ["RDMS_REMOTE_TARGETS", "RDMS_ETP_PEER_URL"];

type Config = typeof import("../lib/common/config");

const loadConfig = (overrides: Record<string, string>): Config => {
  let cfg: Config | undefined;
  jest.isolateModules(() => {
    for (const [k, v] of Object.entries({ ...BASE_ENV, ...overrides })) {
      process.env[k] = v;
    }
    cfg = require("../lib/common/config") as Config;
  });
  return cfg as Config;
};

describe("remote store registry config", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of [...Object.keys(BASE_ENV), ...REMOTE_ENV]) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of [...Object.keys(BASE_ENV), ...REMOTE_ENV]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test("no remotes and peer URL = store URL by default", () => {
    const cfg = loadConfig({});
    expect(cfg.remoteTargets.size).toBe(0);
    expect(cfg.etpPeerUrl).toBe(cfg.etpServerUrl);
  });

  test("parses named remotes with storeUrl and partition defaults", () => {
    const cfg = loadConfig({
      RDMS_REMOTE_TARGETS: JSON.stringify({
        backup: { url: "wss://backup.example.com/etp", partition: "osdu" },
        lab: { url: "ws://localhost:9008", storeUrl: "ws://etp-lab:9008" }
      }),
      RDMS_ETP_PEER_URL: "ws://etp-main:9004"
    });
    expect([...cfg.remoteTargets.keys()]).toEqual(["backup", "lab"]);
    expect(cfg.remoteTargets.get("backup")).toEqual({
      name: "backup",
      url: "wss://backup.example.com/etp",
      storeUrl: "wss://backup.example.com/etp",
      partition: "osdu"
    });
    expect(cfg.remoteTargets.get("lab")).toEqual({
      name: "lab",
      url: "ws://localhost:9008",
      storeUrl: "ws://etp-lab:9008",
      partition: undefined
    });
    expect(cfg.etpPeerUrl).toBe("ws://etp-main:9004");
  });

  test.each([
    ["not json", "not-json"],
    ["an array", "[]"],
    ["a non-websocket url", JSON.stringify({ x: { url: "https://x" } })],
    ["a missing url", JSON.stringify({ x: { partition: "p" } })]
  ])("rejects %s at startup", (_label, raw) => {
    expect(() => loadConfig({ RDMS_REMOTE_TARGETS: raw })).toThrow(
      /RDMS_REMOTE_TARGETS/
    );
  });
});

describe("DataspaceDto.Remote validation", () => {
  const validate = (body: unknown) =>
    validateSync(plainToInstance(DataspaceDto, body)).flatMap(e =>
      e.children?.length
        ? e.children.map(c => Object.values(c.constraints ?? {}).join(";"))
        : [Object.values(e.constraints ?? {}).join(";")]
    );

  test("accepts a minimal export request", () => {
    expect(
      validate({ DataspaceId: "demo/Drogon", Remote: { Store: "backup" } })
    ).toEqual([]);
  });

  test("accepts every option", () => {
    expect(
      validate({
        DataspaceId: "demo/Drogon",
        Remote: {
          Store: "backup",
          Direction: "from",
          CreateTarget: true,
          TimeoutMs: 60000,
          Async: true
        }
      })
    ).toEqual([]);
  });

  test.each([
    ["missing Store", {}],
    ["bad Store characters", { Store: "a b/c" }],
    ["bad Direction", { Store: "backup", Direction: "sideways" }],
    ["non-boolean CreateTarget", { Store: "backup", CreateTarget: "yes" }],
    ["non-integer TimeoutMs", { Store: "backup", TimeoutMs: 1.5 }],
    ["TimeoutMs below 1", { Store: "backup", TimeoutMs: 0 }]
  ])("rejects %s", (_label, remote) => {
    expect(
      validate({ DataspaceId: "demo/Drogon", Remote: remote }).length
    ).toBeGreaterThan(0);
  });
});
