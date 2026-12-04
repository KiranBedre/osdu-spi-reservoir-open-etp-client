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

import "jest";
import { Energistics } from "../lib/common/Etp12";
import { MessageFlags } from "../lib/common/EtpTypes";
import { ETPCore } from "../lib/common/ETPCore";
import { StoreOSDUCustomer } from "../lib/protocols/StoreOSDUCustomer";

const PROTOCOL = Energistics.Etp.v12.Datatypes.Protocol;
const StoreOSDU = Energistics.Etp.v12.Protocol.StoreOSDU;

/**
 * Unit tests for the StoreOSDU (2404) customer: message framing, response
 * correlation and error mapping, without a live store.
 */
describe("StoreOSDUCustomer", () => {
  const REQUEST_ID = BigInt(7);
  const ROOT =
    "eml:///dataspace('demo/Drogon')/resqml20.obj_WellboreTrajectoryRepresentation(295a3817-f2df-41d2-9544-ce95f3614dd0)";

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
    protocol: PROTOCOL.StoreOSDU,
    messageType,
    correlationId: REQUEST_ID,
    messageId: BigInt(8),
    messageFlags: flags
  });

  test("registers as customer of protocol 2404", () => {
    const customer = new StoreOSDUCustomer(makeSession().session);
    expect(customer.role).toBe("customer");
    expect(customer.protocol).toBe(2404);
    expect(PROTOCOL.StoreOSDU).toBe(2404);
  });

  test("sends CopyDataObjectsByValue with uri, depth and type filter", async () => {
    const { session, send } = makeSession();
    const customer = new StoreOSDUCustomer(session);
    const types = ["resqml20.obj_WellboreFrameRepresentation"];

    const pending = customer.copyDataObjectsByValue(ROOT, 2, types);

    expect(send).toHaveBeenCalledTimes(1);
    const [header, body] = send.mock.calls[0];
    expect(header.protocol).toBe(PROTOCOL.StoreOSDU);
    expect(header.messageType).toBe(StoreOSDU.MsgCopyDataObjectsByValue);
    expect(body).toEqual({ uri: ROOT, sourcesDepth: 2, dataObjectTypes: types });

    const copied = [ROOT.replace("295a3817", "ff13d7c6")];
    customer.handleMessage(
      responseHeader(StoreOSDU.MsgCopyDataObjectsByValueResponse),
      { copiedDataObjects: copied }
    );
    await expect(pending).resolves.toEqual(copied);
  });

  test("defaults the type filter to an empty list", () => {
    const { session, send } = makeSession();
    new StoreOSDUCustomer(session).copyDataObjectsByValue(ROOT, 0);
    expect(send.mock.calls[0][1]).toEqual({
      uri: ROOT,
      sourcesDepth: 0,
      dataObjectTypes: []
    });
  });

  test("accumulates multipart responses until the final part", async () => {
    const { session } = makeSession();
    const customer = new StoreOSDUCustomer(session);
    const pending = customer.copyDataObjectsByValue(ROOT, 1);

    customer.handleMessage(
      responseHeader(StoreOSDU.MsgCopyDataObjectsByValueResponse, 0),
      { copiedDataObjects: ["a"] }
    );
    customer.handleMessage(
      responseHeader(StoreOSDU.MsgCopyDataObjectsByValueResponse),
      { copiedDataObjects: ["b", "c"] }
    );
    await expect(pending).resolves.toEqual(["a", "b", "c"]);
  });

  test("rejects the pending request on ProtocolException", async () => {
    const { session } = makeSession();
    const customer = new StoreOSDUCustomer(session);
    const pending = customer.copyDataObjectsByValue(ROOT, 1);

    customer.handleMessage(
      responseHeader(Energistics.Etp.v12.Protocol.Core.MsgProtocolException),
      { error: { code: 9, message: "Empty URI list" }, errors: new Map() }
    );
    await expect(pending).rejects.toMatchObject({
      message: expect.stringContaining("Empty URI list")
    });
  });

  test("refuses messages from another protocol", () => {
    const customer = new StoreOSDUCustomer(makeSession().session);
    expect(() =>
      customer.handleMessage(
        { ...responseHeader(1), protocol: PROTOCOL.Store },
        { copiedDataObjects: [] }
      )
    ).toThrow(/Unsupported protocol/);
  });
});
