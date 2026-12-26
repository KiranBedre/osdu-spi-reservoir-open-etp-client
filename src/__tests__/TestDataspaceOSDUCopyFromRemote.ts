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

import "jest";
import { Energistics } from "../lib/common/Etp12";
import { MessageFlags } from "../lib/common/EtpTypes";
import { ETPCore } from "../lib/common/ETPCore";
import {
  DataspaceCopyStatus,
  DataspaceOSDUCustomer
} from "../lib/protocols/DataspaceOSDUCustomer";
import type { RemoteServer } from "../lib/protocols/DataspaceOSDUCustomer";

const PROTOCOL = Energistics.Etp.v12.Datatypes.Protocol;
const DataspaceOSDU = Energistics.Etp.v12.Protocol.DataspaceOSDU;

/**
 * Unit tests for `DataspaceOSDU.CopyDataspaceFromRemote` (2424/9-10): message
 * framing, multipart TableData accumulation and error mapping, without a live
 * store. The other DataspaceOSDU messages are covered by the integration suite.
 */
describe("DataspaceOSDUCustomer.copyDataspaceFromRemote", () => {
  const REQUEST_ID = BigInt(11);
  const SOURCE: RemoteServer = {
    sourceServer: "ws://etp-m28-tip:9007",
    sourceJwt: "eyJ.test.jwt",
    sourcePartition: "opendes",
    sourceDataspacePath: "demo/Drogon"
  };

  const makeSession = (): { session: ETPCore; send: jest.Mock } => {
    const send = jest.fn().mockReturnValue(REQUEST_ID);
    const session = {
      responseTimeoutPeriod: 0,
      traceCalls: false,
      createFinalMessageHeader: jest.fn(
        (protocol: number, messageType: number) => ({
          protocol,
          messageType,
          correlationId: BigInt(0),
          messageId: REQUEST_ID,
          messageFlags: MessageFlags.FINALPART
        })
      ),
      send
    } as unknown as ETPCore;
    return { session, send };
  };

  const responseHeader = (
    messageType: number,
    flags: number = MessageFlags.FINALPART
  ): Energistics.Etp.v12.Datatypes.MessageHeader => ({
    protocol: PROTOCOL.DataspaceOSDU,
    messageType,
    correlationId: REQUEST_ID,
    messageId: BigInt(12),
    messageFlags: flags
  });

  const table = (
    tableName: string,
    copyStatus: DataspaceCopyStatus = DataspaceCopyStatus.Done
  ) => ({
    copyStatus,
    tableStatus: 0,
    tableName,
    tableData: Buffer.alloc(0)
  });

  test("message ids match the open-etp-server avpr", () => {
    expect(DataspaceOSDU.MsgCopyDataspaceFromRemote).toBe(9);
    expect(DataspaceOSDU.MsgCopyDataspaceFromRemoteResponse).toBe(10);
    expect(DataspaceOSDU.CopyDataspaceFromRemote._protocol).toBe(2424);
  });

  test("sends a trigger with the target path, source server and timeout", async () => {
    const { session, send } = makeSession();
    const customer = new DataspaceOSDUCustomer(session);

    const pending = customer.copyDataspaceFromRemote(
      "demo/Copy",
      SOURCE,
      60000
    );

    expect(send).toHaveBeenCalledTimes(1);
    const [header, body] = send.mock.calls[0];
    expect(header.protocol).toBe(PROTOCOL.DataspaceOSDU);
    expect(header.messageType).toBe(DataspaceOSDU.MsgCopyDataspaceFromRemote);
    expect(body).toEqual({
      action: "trigger",
      dataspacePath: "demo/Copy",
      sourceServer: SOURCE,
      extraData: new Map([["timeout_ms", "60000"]])
    });

    customer.handleMessage(
      responseHeader(DataspaceOSDU.MsgCopyDataspaceFromRemoteResponse),
      { tableData: [table("obj")] }
    );
    await expect(pending).resolves.toEqual([table("obj")]);
  });

  test("omits extraData.timeout_ms when no timeout is given", () => {
    const { session, send } = makeSession();
    new DataspaceOSDUCustomer(session).copyDataspaceFromRemote(
      "demo/Copy",
      SOURCE
    );
    expect(send.mock.calls[0][1].extraData).toEqual(new Map());
  });

  test("accumulates one TableData part per table until the final part", async () => {
    const { session } = makeSession();
    const customer = new DataspaceOSDUCustomer(session);
    const pending = customer.copyDataspaceFromRemote("demo/Copy", SOURCE);

    customer.handleMessage(
      responseHeader(DataspaceOSDU.MsgCopyDataspaceFromRemoteResponse, 0),
      { tableData: [table("schema", DataspaceCopyStatus.Ongoing)] }
    );
    customer.handleMessage(
      responseHeader(DataspaceOSDU.MsgCopyDataspaceFromRemoteResponse, 0),
      { tableData: [table("obj", DataspaceCopyStatus.Ongoing)] }
    );
    customer.handleMessage(
      responseHeader(DataspaceOSDU.MsgCopyDataspaceFromRemoteResponse),
      { tableData: [table("bin")] }
    );
    await expect(pending).resolves.toEqual([
      table("schema", DataspaceCopyStatus.Ongoing),
      table("obj", DataspaceCopyStatus.Ongoing),
      table("bin")
    ]);
  });

  test("rejects the pending copy on ProtocolException (non-empty target)", async () => {
    const { session } = makeSession();
    const customer = new DataspaceOSDUCustomer(session);
    const pending = customer.copyDataspaceFromRemote("demo/Copy", SOURCE);

    customer.handleMessage(
      responseHeader(Energistics.Etp.v12.Protocol.Core.MsgProtocolException),
      {
        error: { code: 20, message: "Target dataspace demo/Copy is not empty" },
        errors: new Map()
      }
    );
    await expect(pending).rejects.toMatchObject({
      message: expect.stringContaining("is not empty")
    });
  });

  test("does not confuse a copy exception with a pending getDataspaceInfo", async () => {
    const { session, send } = makeSession();
    const customer = new DataspaceOSDUCustomer(session);
    send.mockReturnValueOnce(BigInt(1)).mockReturnValueOnce(REQUEST_ID);
    const info = customer.getDataspaceInfo(["eml:///dataspace('a')"]);
    const copy = customer.copyDataspaceFromRemote("demo/Copy", SOURCE);

    customer.handleMessage(
      responseHeader(Energistics.Etp.v12.Protocol.Core.MsgProtocolException),
      { error: { code: 3, message: "unsupported message" }, errors: new Map() }
    );
    await expect(copy).rejects.toMatchObject({
      message: expect.stringContaining("unsupported message")
    });
    customer.handleMessage(
      {
        ...responseHeader(DataspaceOSDU.MsgGetDataspaceInfoResponse),
        correlationId: BigInt(1)
      },
      { dataspaces: new Map() }
    );
    await expect(info).resolves.toEqual([null]);
  });
});
