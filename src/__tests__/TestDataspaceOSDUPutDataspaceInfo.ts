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
import { BinaryReader, BinaryWriter } from "../lib/common/EtpAvro";
import { Energistics } from "../lib/common/Etp12";
import { ErrorCode, EtpError, MessageFlags } from "../lib/common/EtpTypes";
import { ETPCore } from "../lib/common/ETPCore";
import { SchemaCache } from "../lib/common/Util";
import { DataspaceOSDUCustomer } from "../lib/protocols/DataspaceOSDUCustomer";
import type { Dataspace } from "../lib/protocols/DataspaceOSDUCustomer";

const PROTOCOL = Energistics.Etp.v12.Datatypes.Protocol;
const DataspaceOSDU = Energistics.Etp.v12.Protocol.DataspaceOSDU;
const Core = Energistics.Etp.v12.Protocol.Core;

type DataValue = Energistics.Etp.v12.Datatypes.DataValue;
type ErrorInfo = Energistics.Etp.v12.Datatypes.ErrorInfo;

const URI_A = "eml:///dataspace('demo/A')";
const URI_B = "eml:///dataspace('demo/B')";

const OK: ErrorInfo = { code: ErrorCode.IS_OK, message: "true" };

const dataspace = (
  uri: string,
  customData = new Map<string, DataValue>([
    ["owner", { item: { _string: "me" } } as unknown as DataValue]
  ])
): Dataspace => ({
  uri,
  path: "",
  storeCreated: BigInt(0),
  storeLastWrite: BigInt(0),
  customData
});

/**
 * Unit tests for `DataspaceOSDU.PutDataspaceInfo` (2424/13-14): message
 * framing, merge/override flag, partial success and error mapping, following
 * open-etp-server `SpaceOSDUProto.cpp::PutDataspaceInfo` and
 * `SpaceOSDUProtoTests.cpp` (PutDataspaceInfo_not_found/_merge/_override/
 * _binary_xdata), without a live store.
 */
describe("DataspaceOSDUCustomer.putDataspaceInfo", () => {
  const REQUEST_ID = BigInt(21);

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
    messageId: BigInt(22),
    messageFlags: flags
  });

  test("message ids match the open-etp-server avpr", () => {
    expect(DataspaceOSDU.MsgPutDataspaceInfo).toBe(13);
    expect(DataspaceOSDU.MsgPutDataspaceInfoResponse).toBe(14);
    expect(DataspaceOSDU.PutDataspaceInfo._protocol).toBe(2424);
    expect(DataspaceOSDU.PutDataspaceInfoResponse._messageTypeId).toBe(14);
  });

  test("sends the dataspaces keyed by encoded URI, merging by default", () => {
    const { session, send } = makeSession();
    const a = dataspace(URI_A);
    const b = dataspace(URI_B);
    void new DataspaceOSDUCustomer(session).putDataspaceInfo([a, b]);

    expect(send).toHaveBeenCalledTimes(1);
    const [header, body] = send.mock.calls[0];
    expect(header.protocol).toBe(PROTOCOL.DataspaceOSDU);
    expect(header.messageType).toBe(DataspaceOSDU.MsgPutDataspaceInfo);
    expect(body).toEqual({
      dataspaces: new Map([
        [encodeURI(URI_A), a],
        [encodeURI(URI_B), b]
      ]),
      override: false
    });
  });

  test("sends override=true as is", () => {
    const { session, send } = makeSession();
    void new DataspaceOSDUCustomer(session).putDataspaceInfo(
      [dataspace(URI_A)],
      true
    );
    expect(send.mock.calls[0][1].override).toBe(true);
  });

  test("full success resolves one OK entry per dataspace in input order", async () => {
    const { session } = makeSession();
    const customer = new DataspaceOSDUCustomer(session);
    const pending = customer.putDataspaceInfo([
      dataspace(URI_B),
      dataspace(URI_A)
    ]);

    customer.handleMessage(
      responseHeader(DataspaceOSDU.MsgPutDataspaceInfoResponse),
      {
        success: new Map([
          [encodeURI(URI_A), "true"],
          [encodeURI(URI_B), "true"]
        ])
      }
    );
    await expect(pending).resolves.toEqual([OK, OK]);
  });

  test("partial success keeps the exception error of the failed dataspace", async () => {
    const { session } = makeSession();
    const customer = new DataspaceOSDUCustomer(session);
    const pending = customer.putDataspaceInfo([
      dataspace(URI_A),
      dataspace(URI_B)
    ]);
    const notFound = {
      code: ErrorCode.ENOT_FOUND,
      message: "Dataspace demo/B not found"
    };

    // Like the store: non-final exception first, then the final response
    // that also lists the failed key as "false".
    customer.handleMessage(responseHeader(Core.MsgProtocolException, 0), {
      error: null,
      errors: new Map([[encodeURI(URI_B), notFound]])
    });
    customer.handleMessage(
      responseHeader(DataspaceOSDU.MsgPutDataspaceInfoResponse),
      {
        success: new Map([
          [encodeURI(URI_A), "true"],
          [encodeURI(URI_B), "false"]
        ])
      }
    );
    await expect(pending).resolves.toEqual([OK, notFound]);
  });

  test("all dataspaces failed (exception only) resolves the per-key errors", async () => {
    const { session } = makeSession();
    const customer = new DataspaceOSDUCustomer(session);
    const pending = customer.putDataspaceInfo([
      dataspace(URI_A),
      dataspace("not-a-uri")
    ]);
    const notFound = {
      code: ErrorCode.ENOT_FOUND,
      message: "Dataspace demo/A not found"
    };
    const invalid = {
      code: ErrorCode.EINVALID_URI,
      message: "Invalid URI: not-a-uri"
    };

    customer.handleMessage(responseHeader(Core.MsgProtocolException), {
      error: null,
      errors: new Map([
        [encodeURI(URI_A), notFound],
        ["not-a-uri", invalid]
      ])
    });
    await expect(pending).resolves.toEqual([notFound, invalid]);
  });

  test("a request-level exception (e.g. EREQUEST_DENIED) rejects", async () => {
    const { session } = makeSession();
    const customer = new DataspaceOSDUCustomer(session);
    const pending = customer.putDataspaceInfo([dataspace(URI_A)]);

    customer.handleMessage(responseHeader(Core.MsgProtocolException), {
      error: {
        code: ErrorCode.EREQUEST_DENIED,
        message: "Not authorized to PutDataspaceInfo"
      },
      errors: new Map()
    });
    await expect(pending).rejects.toMatchObject({
      code: ErrorCode.EREQUEST_DENIED
    });
  });

  test("custom data, including binary values, is encoded unchanged", () => {
    const { session, send } = makeSession();
    const blob = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xff]);
    const customData = new Map<string, DataValue>([
      ["text", { item: { _string: "value" } } as unknown as DataValue],
      ["count", { item: { _long: BigInt(42) } } as unknown as DataValue],
      ["blob", { item: { _bytes: blob } } as unknown as DataValue]
    ]);
    void new DataspaceOSDUCustomer(session).putDataspaceInfo(
      [dataspace(URI_A, customData)],
      true
    );

    const schemas = new SchemaCache();
    const schema = schemas.find(
      PROTOCOL.DataspaceOSDU,
      DataspaceOSDU.MsgPutDataspaceInfo
    );
    const writer = new BinaryWriter(schemas, Buffer.alloc(4096));
    writer.writeDatum(schema, send.mock.calls[0][1], true);
    // A standalone ArrayBuffer, as delivered by w3cwebsocket (BinaryReader
    // ignores a pooled Buffer's byteOffset when slicing bytes).
    const encoded = writer.getBuffer();
    const data = new ArrayBuffer(encoded.length);
    new Uint8Array(data).set(encoded);
    const decoded = new BinaryReader(schemas, Buffer.from(data)).readDatum(
      schema
    );

    expect(decoded.override).toBe(true);
    const sent = decoded.dataspaces.get(encodeURI(URI_A));
    expect(sent.uri).toBe(URI_A);
    expect(sent.customData.get("text").item._string).toBe("value");
    expect(sent.customData.get("count").item._long).toBe(BigInt(42));
    expect(Buffer.from(sent.customData.get("blob").item._bytes)).toEqual(blob);
  });
});

describe("ResqmlClient.putDataspaceInfo / updateDataspaceCustomData", () => {
  type Internals = {
    client: { dataSpaceOSDUSupported: boolean };
    dataspaceOSDU: { putDataspaceInfo: jest.Mock };
  };

  const setup = (supported: boolean, result: ErrorInfo[] = [OK]) => {
    const rc = new ResqmlClient();
    const internals = rc as unknown as Internals;
    internals.client.dataSpaceOSDUSupported = supported;
    const putDataspaceInfo = jest.fn().mockResolvedValue(result);
    internals.dataspaceOSDU.putDataspaceInfo = putDataspaceInfo;
    return { rc, putDataspaceInfo };
  };

  test("rejects without sending when DataspaceOSDU is not negotiated", async () => {
    const { rc, putDataspaceInfo } = setup(false);
    await expect(rc.putDataspaceInfo([dataspace(URI_A)])).rejects.toThrow(
      "DataspaceOSDU (2424) not supported by server"
    );
    await expect(
      rc.updateDataspaceCustomData(URI_A, new Map())
    ).rejects.toThrow("DataspaceOSDU (2424) not supported by server");
    expect(putDataspaceInfo).not.toHaveBeenCalled();
  });

  test("forwards the dataspaces and the override flag", async () => {
    const { rc, putDataspaceInfo } = setup(true, [OK]);
    const a = dataspace(URI_A);
    await expect(rc.putDataspaceInfo([a], true)).resolves.toEqual([OK]);
    expect(putDataspaceInfo).toHaveBeenCalledWith([a], true);
  });

  test("updateDataspaceCustomData merges one dataspace by default", async () => {
    const { rc, putDataspaceInfo } = setup(true);
    const customData = new Map<string, DataValue>([
      ["owner", { item: { _string: "me" } } as unknown as DataValue]
    ]);
    await expect(rc.updateDataspaceCustomData(URI_A, customData)).resolves.toBe(
      true
    );
    expect(putDataspaceInfo).toHaveBeenCalledWith(
      [expect.objectContaining({ uri: URI_A, customData })],
      false
    );
  });

  test("updateDataspaceCustomData throws the store error code", async () => {
    const { rc } = setup(true, [
      { code: ErrorCode.ENOT_FOUND, message: "Dataspace demo/A not found" }
    ]);
    const update = rc.updateDataspaceCustomData(URI_A, new Map(), true);
    await expect(update).rejects.toBeInstanceOf(EtpError);
    await expect(update).rejects.toMatchObject({
      code: ErrorCode.ENOT_FOUND
    });
  });
});
