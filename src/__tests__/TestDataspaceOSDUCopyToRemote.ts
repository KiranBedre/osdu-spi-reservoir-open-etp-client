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
import { ResqmlClient } from "../lib/client/ResqmlClient";
import { BinaryWriter } from "../lib/common/EtpAvro";
import { Energistics } from "../lib/common/Etp12";
import { ErrorCode, MessageFlags } from "../lib/common/EtpTypes";
import { ETPCore } from "../lib/common/ETPCore";
import { SchemaCache } from "../lib/common/Util";
import {
  DataspaceCopyStatus,
  DataspaceOSDUCustomer
} from "../lib/protocols/DataspaceOSDUCustomer";
import type { RemoteServer } from "../lib/protocols/DataspaceOSDUCustomer";

const PROTOCOL = Energistics.Etp.v12.Datatypes.Protocol;
const DataspaceOSDU = Energistics.Etp.v12.Protocol.DataspaceOSDU;
const Core = Energistics.Etp.v12.Protocol.Core;

// The RemoteServer fields are named source* but describe the target
const TARGET: RemoteServer = {
  sourceServer: "wss://etp-target:9002",
  sourceJwt: "eyJ.target.jwt",
  sourcePartition: "opendes",
  sourceDataspacePath: "demo/Copy"
};

/**
 * Unit tests for `DataspaceOSDU.CopyDataspaceToRemote` (2424/11-12): trigger
 * framing, multipart TableData accumulation and error mapping, following
 * open-etp-server `SpaceOSDUProto.cpp::CopyDataspaceToRemote_trigger`, without
 * a live store.
 */
describe("DataspaceOSDUCustomer.copyDataspaceToRemote", () => {
  const REQUEST_ID = BigInt(31);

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
    flags: number = MessageFlags.FINALPART,
    correlationId: bigint = REQUEST_ID
  ): Energistics.Etp.v12.Datatypes.MessageHeader => ({
    protocol: PROTOCOL.DataspaceOSDU,
    messageType,
    correlationId,
    messageId: BigInt(32),
    messageFlags: flags
  });

  // The store forwards the target acknowledgements without the data
  const table = (
    tableName: string,
    copyStatus: DataspaceCopyStatus = DataspaceCopyStatus.Ongoing
  ) => ({
    copyStatus,
    tableStatus: 0,
    tableName,
    tableData: Buffer.alloc(0)
  });

  const exception = (code: ErrorCode, message: string) => ({
    error: { code, message },
    errors: new Map()
  });

  test("message ids match the open-etp-server avpr", () => {
    expect(DataspaceOSDU.MsgCopyDataspaceToRemote).toBe(11);
    expect(DataspaceOSDU.MsgCopyDataspaceToRemoteResponse).toBe(12);
    expect(DataspaceOSDU.CopyDataspaceToRemote._protocol).toBe(2424);
    expect(DataspaceOSDU.CopyDataspaceToRemoteResponse._messageTypeId).toBe(12);
  });

  test("sends a trigger with the source path, target server and timeouts", () => {
    const { session, send } = makeSession();
    void new DataspaceOSDUCustomer(session).copyDataspaceToRemote(
      "demo/Drogon",
      TARGET,
      { timeoutMs: 60000.7, commitTimeoutMs: 900000 }
    );

    expect(send).toHaveBeenCalledTimes(1);
    const [header, body] = send.mock.calls[0];
    expect(header.protocol).toBe(PROTOCOL.DataspaceOSDU);
    expect(header.messageType).toBe(DataspaceOSDU.MsgCopyDataspaceToRemote);
    expect(body).toEqual({
      action: "trigger",
      dataspacePath: "demo/Drogon",
      targetServer: TARGET,
      extraData: new Map([
        ["timeout_ms", "60000"],
        ["commit_timeout_ms", "900000"]
      ]),
      tableData: []
    });

    // The trigger encodes against the avpr schema
    const schemas = new SchemaCache();
    const writer = new BinaryWriter(schemas, Buffer.alloc(4096));
    expect(() =>
      writer.writeDatum(
        schemas.find(
          PROTOCOL.DataspaceOSDU,
          DataspaceOSDU.MsgCopyDataspaceToRemote
        ),
        body,
        true
      )
    ).not.toThrow();
  });

  test("sends each timeout only when given", () => {
    const { session, send } = makeSession();
    const customer = new DataspaceOSDUCustomer(session);
    void customer.copyDataspaceToRemote("demo/Drogon", TARGET);
    void customer.copyDataspaceToRemote("demo/Drogon", TARGET, {
      commitTimeoutMs: 1000
    });
    expect(send.mock.calls[0][1].extraData).toEqual(new Map());
    expect(send.mock.calls[1][1].extraData).toEqual(
      new Map([["commit_timeout_ms", "1000"]])
    );
  });

  test("accumulates the TableData parts until the (empty) final part", async () => {
    const { session } = makeSession();
    const customer = new DataspaceOSDUCustomer(session);
    const pending = customer.copyDataspaceToRemote("demo/Drogon", TARGET);

    customer.handleMessage(
      responseHeader(DataspaceOSDU.MsgCopyDataspaceToRemoteResponse, 0),
      { tableData: [table("schema"), table("obj")] }
    );
    customer.handleMessage(
      responseHeader(DataspaceOSDU.MsgCopyDataspaceToRemoteResponse, 0),
      { tableData: [table("bin", DataspaceCopyStatus.Done)] }
    );
    // MultiPartReply.finalProcess() after the commit: no part left
    customer.handleMessage(
      responseHeader(DataspaceOSDU.MsgCopyDataspaceToRemoteResponse),
      { tableData: [] }
    );
    await expect(pending).resolves.toEqual([
      table("schema"),
      table("obj"),
      table("bin", DataspaceCopyStatus.Done)
    ]);
  });

  test("rejects with ENOTSUPPORTED when the target cannot receive", async () => {
    const { session } = makeSession();
    const customer = new DataspaceOSDUCustomer(session);
    const pending = customer.copyDataspaceToRemote("demo/Drogon", TARGET);

    customer.handleMessage(
      responseHeader(Core.MsgProtocolException),
      exception(
        ErrorCode.ENOTSUPPORTED,
        "The target server wss://etp-target:9002 cannot receive a dataspace: copy it from the target instead (CopyDataspaceFromRemote)"
      )
    );
    await expect(pending).rejects.toMatchObject({
      code: ErrorCode.ENOTSUPPORTED,
      message: expect.stringContaining("cannot receive a dataspace")
    });
  });

  test.each([
    [ErrorCode.ENOT_FOUND, "Space not found or invalid"],
    [ErrorCode.EREQUEST_DENIED, "Not authorized to copy to another server"]
  ])("rejects with the store error %i", async (code, message) => {
    const { session } = makeSession();
    const customer = new DataspaceOSDUCustomer(session);
    const pending = customer.copyDataspaceToRemote("demo/Drogon", TARGET);

    customer.handleMessage(
      responseHeader(Core.MsgProtocolException),
      exception(code, message)
    );
    await expect(pending).rejects.toMatchObject({ code, message });
  });

  test("rejects on a failure after some parts were streamed", async () => {
    const { session } = makeSession();
    const customer = new DataspaceOSDUCustomer(session);
    const pending = customer.copyDataspaceToRemote("demo/Drogon", TARGET);

    customer.handleMessage(
      responseHeader(DataspaceOSDU.MsgCopyDataspaceToRemoteResponse, 0),
      { tableData: [table("schema")] }
    );
    customer.handleMessage(
      responseHeader(Core.MsgProtocolException),
      exception(
        ErrorCode.EINVALID_STATE,
        "Cannot commit the target dataspace demo/Copy"
      )
    );
    await expect(pending).rejects.toMatchObject({
      code: ErrorCode.EINVALID_STATE
    });
  });

  test("an exception for the copy does not settle other pending requests", async () => {
    const { session, send } = makeSession();
    const customer = new DataspaceOSDUCustomer(session);
    send
      .mockReturnValueOnce(BigInt(1))
      .mockReturnValueOnce(BigInt(2))
      .mockReturnValueOnce(REQUEST_ID);
    const fromRemote = customer.copyDataspaceFromRemote("demo/Other", TARGET);
    const lock = customer.lockDataspaces(["eml:///dataspace('demo/Drogon')"]);
    const toRemote = customer.copyDataspaceToRemote("demo/Drogon", TARGET);

    customer.handleMessage(
      responseHeader(Core.MsgProtocolException),
      exception(ErrorCode.ENOT_FOUND, "Space not found or invalid")
    );
    await expect(toRemote).rejects.toMatchObject({
      code: ErrorCode.ENOT_FOUND
    });

    customer.handleMessage(
      responseHeader(
        DataspaceOSDU.MsgCopyDataspaceFromRemoteResponse,
        MessageFlags.FINALPART,
        BigInt(1)
      ),
      { tableData: [table("obj", DataspaceCopyStatus.Done)] }
    );
    customer.handleMessage(
      responseHeader(
        DataspaceOSDU.MsgLockDataspacesResponse,
        MessageFlags.FINALPART,
        BigInt(2)
      ),
      {
        success: new Map([
          [encodeURI("eml:///dataspace('demo/Drogon')"), "true"]
        ])
      }
    );
    await expect(fromRemote).resolves.toEqual([
      table("obj", DataspaceCopyStatus.Done)
    ]);
    await expect(lock).resolves.toEqual([
      { code: ErrorCode.IS_OK, message: "true" }
    ]);
  });
});

describe("ResqmlClient.copyDataspaceToRemote", () => {
  type Internals = {
    client: { dataSpaceOSDUSupported: boolean };
    dataspaceOSDU: { copyDataspaceToRemote: jest.Mock };
  };

  const setup = (supported: boolean) => {
    const rc = new ResqmlClient();
    const internals = rc as unknown as Internals;
    internals.client.dataSpaceOSDUSupported = supported;
    const copyDataspaceToRemote = jest.fn().mockResolvedValue([]);
    internals.dataspaceOSDU.copyDataspaceToRemote = copyDataspaceToRemote;
    return { rc, copyDataspaceToRemote };
  };

  test("rejects without sending when DataspaceOSDU is not negotiated", async () => {
    const { rc, copyDataspaceToRemote } = setup(false);
    await expect(
      rc.copyDataspaceToRemote("demo/Drogon", TARGET)
    ).rejects.toThrow("DataspaceOSDU (2424) not supported by server");
    expect(copyDataspaceToRemote).not.toHaveBeenCalled();
  });

  test("forwards the source path, target and options", async () => {
    const { rc, copyDataspaceToRemote } = setup(true);
    const options = { timeoutMs: 5000, commitTimeoutMs: 700000 };
    await expect(
      rc.copyDataspaceToRemote("demo/Drogon", TARGET, options)
    ).resolves.toEqual([]);
    expect(copyDataspaceToRemote).toHaveBeenCalledWith(
      "demo/Drogon",
      TARGET,
      options
    );
  });
});
