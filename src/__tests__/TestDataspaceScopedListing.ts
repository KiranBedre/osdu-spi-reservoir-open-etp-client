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

/**
 * `ResqmlClient.getDataspaces` scoped form (`{ uris }`), issue #276.
 *
 * On OSDU-backed stores the full `Dataspace.GetDataspaces` authorizes every
 * dataspace of the tenant one by one; the scoped form must go through
 * `DataspaceOSDU.GetDataspaceInfo` (only the requested dataspaces are checked)
 * and never fall back to the full listing when that protocol is available.
 */
import "jest";
import { BadRequestException } from "@nestjs/common";
import { Dataspace, ResqmlClient } from "../lib/client/ResqmlClient";
import { ErrorCode, EtpError } from "../lib/common/EtpTypes";
import { parseDataspaceIdsToUris } from "../lib/restApi/ControllerUtils";

const mk = (path: string, lastWrite = 10): Dataspace => ({
  uri: `eml:///dataspace('${path}')`,
  path,
  storeCreated: BigInt(1),
  storeLastWrite: BigInt(lastWrite),
  customData: new Map()
});

type Internals = {
  client: { dataSpaceSupported: boolean; dataSpaceOSDUSupported: boolean };
  dataspace: { getDataspaces: jest.Mock };
  dataspaceOSDU: { getDataspaceInfo: jest.Mock };
};

const makeClient = (opts: {
  dataspace?: boolean;
  dataspaceOSDU?: boolean;
  all?: Dataspace[];
  info?: (uris: string[]) => Promise<(Dataspace | null)[]>;
}) => {
  const c = new ResqmlClient();
  const i = c as unknown as Internals;
  jest.spyOn(c, "isInSession").mockReturnValue(true);
  i.client.dataSpaceSupported = opts.dataspace ?? true;
  i.client.dataSpaceOSDUSupported = opts.dataspaceOSDU ?? true;
  const getAll = jest.fn().mockResolvedValue(opts.all ?? []);
  const getInfo = jest.fn(
    opts.info ?? (async (uris: string[]) => uris.map(() => null))
  );
  i.dataspace = { getDataspaces: getAll };
  i.dataspaceOSDU = { getDataspaceInfo: getInfo };
  return { c, getAll, getInfo };
};

describe("ResqmlClient.getDataspaces scoped by uris", () => {
  const a = mk("demo/a", 10);
  const b = mk("demo/b", 20);

  it("keeps the legacy forms (no arg / bigint) on the full listing", async () => {
    const { c, getAll, getInfo } = makeClient({ all: [a, b] });
    expect(await c.getDataspaces()).toEqual([a, b]);
    expect(getAll).toHaveBeenLastCalledWith(undefined);
    await c.getDataspaces(BigInt(5));
    expect(getAll).toHaveBeenLastCalledWith(BigInt(5));
    expect(getInfo).not.toHaveBeenCalled();
  });

  it("uses GetDataspaceInfo for the requested uris only (never the full list)", async () => {
    const { c, getAll, getInfo } = makeClient({
      info: async uris => uris.map(u => (u === a.uri ? a : null))
    });
    const res = await c.getDataspaces({ uris: [a.uri, b.uri, a.uri] });
    expect(res).toEqual([a]);
    expect(getInfo).toHaveBeenCalledTimes(1);
    expect(getInfo).toHaveBeenCalledWith([a.uri, b.uri]); // deduplicated
    expect(getAll).not.toHaveBeenCalled();
  });

  it("returns [] (not an error) when none of the requested dataspaces is visible", async () => {
    for (const code of [
      ErrorCode.ENOT_FOUND,
      ErrorCode.EAUTHORIZATION_REQUIRED,
      ErrorCode.EREQUEST_DENIED
    ]) {
      const { c } = makeClient({
        info: async () => {
          throw new EtpError("nope", code);
        }
      });
      expect(await c.getDataspaces({ uris: [a.uri] })).toEqual([]);
    }
  });

  it("propagates other store errors", async () => {
    const { c } = makeClient({
      info: async () => {
        throw new EtpError("boom", ErrorCode.EINVALID_STATE);
      }
    });
    await expect(c.getDataspaces({ uris: [a.uri] })).rejects.toThrow("boom");
  });

  it("applies storeLastWriteFilter client-side on the scoped result", async () => {
    const { c } = makeClient({ info: async () => [a, b] });
    expect(
      await c.getDataspaces({ uris: [a.uri, b.uri], storeLastWriteFilter: BigInt(15) })
    ).toEqual([b]);
  });

  it("empty uris list short-circuits without any round trip", async () => {
    const { c, getAll, getInfo } = makeClient({});
    expect(await c.getDataspaces({ uris: [] })).toEqual([]);
    expect(getAll).not.toHaveBeenCalled();
    expect(getInfo).not.toHaveBeenCalled();
  });

  it("falls back to full list + client filter without DataspaceOSDU", async () => {
    const { c, getAll, getInfo } = makeClient({
      dataspaceOSDU: false,
      all: [a, b]
    });
    expect(await c.getDataspaces({ uris: [b.uri] })).toEqual([b]);
    expect(getAll).toHaveBeenCalledTimes(1);
    expect(getInfo).not.toHaveBeenCalled();
  });

  it("getDataspaceInfo fallback is positional (null for missing)", async () => {
    const { c } = makeClient({ dataspaceOSDU: false, all: [a, b] });
    expect(await c.getDataspaceInfo([b.uri, "eml:///dataspace('x')"])).toEqual([
      b,
      null
    ]);
  });

  it("findOrCreateDataspace checks only the target dataspace", async () => {
    const { c, getAll, getInfo } = makeClient({ info: async () => [a] });
    const create = jest.spyOn(c, "createDataspaces").mockResolvedValue(true);
    expect(await c.findOrCreateDataspace("demo/a", "demo/a")).toBe(true);
    expect(getInfo).toHaveBeenCalledWith([a.uri]);
    expect(getAll).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("findOrCreateDataspace creates when the scoped lookup is empty", async () => {
    const { c } = makeClient({
      info: async () => {
        throw new EtpError("missing", ErrorCode.ENOT_FOUND);
      }
    });
    const create = jest.spyOn(c, "createDataspaces").mockResolvedValue(true);
    expect(await c.findOrCreateDataspace("demo/new", "demo/new")).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0][0].uri).toBe("eml:///dataspace('demo/new')");
  });
});

describe("parseDataspaceIdsToUris (REST `dataspace` CSV param)", () => {
  it("absent / blank means no scoping", () => {
    expect(parseDataspaceIdsToUris(undefined)).toBeUndefined();
    expect(parseDataspaceIdsToUris("  ")).toBeUndefined();
  });
  it("maps ids to dataspace uris, trimming and dropping empties", () => {
    expect(parseDataspaceIdsToUris(" demo/a , demo/b,,")).toEqual([
      "eml:///dataspace('demo/a')",
      "eml:///dataspace('demo/b')"
    ]);
  });
  it("rejects ids outside the dataspace name pattern", () => {
    expect(() => parseDataspaceIdsToUris("a/b/c")).toThrow(BadRequestException);
    expect(() => parseDataspaceIdsToUris("ok,/bad")).toThrow(/\/bad/);
  });
});
