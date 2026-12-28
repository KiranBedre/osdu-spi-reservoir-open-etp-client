// ============================================================================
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
import * as websocket from "websocket";
import { stringify as stringifyUuid } from "uuid";
import { AuthorizationError, ResqmlClient } from "../lib/client/ResqmlClient";
import { ETPClient } from "../lib/client/ETPClient";
import { Energistics } from "../lib/common/Etp12";
import {
  ErrorCode,
  EtpError,
  MessageFlags,
  SessionNotResumableError
} from "../lib/common/EtpTypes";
import { ETPCore } from "../lib/common/ETPCore";
import { BinaryWriter } from "../lib/common/EtpAvro";
import { SchemaCache } from "../lib/common/Util";
import { CoreOSDUCustomer } from "../lib/protocols/CoreOSDUCustomer";

/**
 * In-memory WebSocket replacing `websocket.w3cwebsocket`: records the
 * connection headers and lets the test open, feed and drop the socket.
 */
jest.mock("websocket", () => {
  class MockSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    static instances: MockSocket[] = [];
    readyState = 0;
    url: string;
    headers: Record<string, string>;
    onopen?: () => void;
    onclose?: (e: { code: number; reason: string }) => void;
    onmessage?: (e: { data: ArrayBuffer }) => void;
    onerror?: (e: Error) => void;
    constructor(
      url: string,
      _protocol: string,
      _origin: unknown,
      headers: Record<string, string>
    ) {
      this.url = url;
      this.headers = headers;
      MockSocket.instances.push(this);
      setImmediate(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(): void {
      // Outbound messages are captured by spying ETPClient.send
    }
    close(): void {
      this.drop(1000, "closed by client");
    }
    drop(code = 1006, reason = "network failure"): void {
      if (this.readyState !== 3) {
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
    }
  }
  return { w3cwebsocket: MockSocket };
});

type MockSocket = {
  readyState: number;
  url: string;
  headers: Record<string, string>;
  onmessage?: (e: { data: ArrayBuffer }) => void;
  drop: (code?: number, reason?: string) => void;
};
const sockets = (
  websocket as unknown as { w3cwebsocket: { instances: MockSocket[] } }
).w3cwebsocket.instances;

const PROTOCOL = Energistics.Etp.v12.Datatypes.Protocol;
const Core = Energistics.Etp.v12.Protocol.Core;
const CoreOSDU = Energistics.Etp.v12.Protocol.CoreOSDU;
type Header = Energistics.Etp.v12.Datatypes.MessageHeader;
type Uuid = Energistics.Etp.v12.Datatypes.Uuid;

const uuid = (last: number): Uuid =>
  [0x5e, 0x55, 1, 0, 0, 0, 0x40, 0, 0x80, 0, 0, 0, 0, 0, 0, last] as Uuid;
const SESSION_ID = uuid(1);
const SERVER_INSTANCE_ID = uuid(2);

const exception = (
  code: ErrorCode,
  message: string
): Energistics.Etp.v12.Protocol.Core.ProtocolException => ({
  error: { code, message },
  errors: new Map()
});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
};

describe("CoreOSDUCustomer", () => {
  const REQUEST_ID = BigInt(42);

  const makeCustomer = () => {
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
      send,
      log: jest.fn(),
      logTrace: jest.fn()
    } as unknown as ETPCore;
    return { customer: new CoreOSDUCustomer(session), send };
  };

  const responseHeader = (messageType: number): Header => ({
    protocol: PROTOCOL.CoreOSDU,
    messageType,
    correlationId: REQUEST_ID,
    messageId: BigInt(43),
    messageFlags: MessageFlags.FINALPART
  });

  it("uses the open-etp-server protocol and message ids", () => {
    expect(PROTOCOL.CoreOSDU).toBe(2400);
    expect(CoreOSDU.MsgResumeSession).toBe(1);
    expect(CoreOSDU.MsgResumeSessionResponse).toBe(2);
    const { customer } = makeCustomer();
    expect(customer.protocol).toBe(2400);
    expect(customer.role).toBe("customer");
  });

  it("frames ResumeSession and resolves with its response", async () => {
    const { customer, send } = makeCustomer();
    const clientInstanceId = uuid(9);
    const before = BigInt(Date.now()) * BigInt(1000);
    const pending = customer.resumeSession(
      SESSION_ID,
      clientInstanceId,
      "app",
      "1.0"
    );
    const [header, message] = send.mock.calls[0];
    expect(header.protocol).toBe(2400);
    expect(header.messageType).toBe(1);
    expect(message).toMatchObject({
      applicationName: "app",
      applicationVersion: "1.0",
      clientInstanceId,
      sessionId: SESSION_ID
    });
    expect(message.currentDateTime).toBeGreaterThanOrEqual(before);
    expect(message.currentDateTime).toBeLessThanOrEqual(
      BigInt(Date.now()) * BigInt(1000)
    );

    const response = {
      ...new CoreOSDU.ResumeSessionResponse(),
      sessionId: SESSION_ID
    };
    customer.handleMessage(
      responseHeader(CoreOSDU.MsgResumeSessionResponse),
      response
    );
    await expect(pending).resolves.toBe(response);
  });

  it("maps ENOT_FOUND (unknown or expired session) to SessionNotResumableError", async () => {
    const { customer } = makeCustomer();
    const pending = customer.resumeSession(SESSION_ID, uuid(9), "app", "1.0");
    customer.handleMessage(
      responseHeader(Core.MsgProtocolException),
      exception(ErrorCode.ENOT_FOUND, "Session not found or expired")
    );
    const err = await pending.catch(e => e);
    expect(err).toBeInstanceOf(SessionNotResumableError);
    expect(err.code).toBe(ErrorCode.ENOT_FOUND);
    expect(err.message).toContain("Session not found or expired");
  });

  it("keeps the other exception codes", async () => {
    const { customer } = makeCustomer();
    const pending = customer.resumeSession(SESSION_ID, uuid(9), "app", "1.0");
    customer.handleMessage(
      responseHeader(Core.MsgProtocolException),
      exception(ErrorCode.EAUTHORIZATION_REQUIRED, "Authorization required")
    );
    const err = await pending.catch(e => e);
    expect(err).toBeInstanceOf(EtpError);
    expect(err).not.toBeInstanceOf(SessionNotResumableError);
    expect(err.code).toBe(ErrorCode.EAUTHORIZATION_REQUIRED);
  });

  it("times out with ETIMED_OUT and ignores a late response", async () => {
    const { customer } = makeCustomer();
    const err = await customer
      .resumeSession(SESSION_ID, uuid(9), "app", "1.0", 10)
      .catch(e => e);
    expect(err).toBeInstanceOf(EtpError);
    expect(err.code).toBe(ErrorCode.ETIMED_OUT);
    expect(() =>
      customer.handleMessage(
        responseHeader(CoreOSDU.MsgResumeSessionResponse),
        new CoreOSDU.ResumeSessionResponse()
      )
    ).not.toThrow();
  });

  it("rejects pending requests on cancelPending and tolerates orphan exceptions", async () => {
    const { customer } = makeCustomer();
    const pending = customer.resumeSession(SESSION_ID, uuid(9), "app", "1.0");
    customer.cancelPending(
      new EtpError("socket closed", ErrorCode.EINVALID_STATE)
    );
    await expect(pending).rejects.toMatchObject({
      code: ErrorCode.EINVALID_STATE
    });
    expect(() =>
      customer.handleMessage(
        responseHeader(Core.MsgProtocolException),
        exception(ErrorCode.EINVALID_STATE, "late")
      )
    ).not.toThrow();
  });
});

/**
 * End-to-end client behavior against a scripted store, following
 * open-etp-server `Etp12ServerTests.cpp::test_session_survivability`.
 */
describe("ResqmlClient.resumeSession", () => {
  const URL = "ws://etp-store:9002";
  const schemas = new SchemaCache();
  let serverMessageId = BigInt(1);

  type Sent = { header: Header; message: unknown };
  type Internals = { client: ETPClient };

  const lastSocket = (): MockSocket => sockets[sockets.length - 1];

  /** Encode like the store and feed the client through the socket. */
  const deliver = (header: Partial<Header>, body: unknown): void => {
    serverMessageId += BigInt(2);
    const fullHeader: Header = {
      correlationId: BigInt(0),
      messageFlags: MessageFlags.FINALPART,
      messageId: serverMessageId,
      messageType: 0,
      protocol: 0,
      ...header
    };
    // Like the store: ProtocolException (1000) is valid on any protocol
    const writer = new BinaryWriter(schemas, Buffer.alloc(4096));
    writer.writeDatum(
      Energistics.Etp.v12.Datatypes.MessageHeader._schema.fullName,
      fullHeader,
      true
    );
    writer.writeDatum(
      schemas.find(fullHeader.protocol, fullHeader.messageType),
      body,
      true
    );
    // A standalone ArrayBuffer, as delivered by w3cwebsocket
    const encoded = writer.getBuffer();
    const data = new ArrayBuffer(encoded.length);
    new Uint8Array(data).set(encoded);
    lastSocket().onmessage?.({ data });
  };

  const openSessionBody = (withCoreOSDU: boolean) => {
    const protocols = [PROTOCOL.Store, PROTOCOL.DataspaceOSDU];
    if (withCoreOSDU) {
      protocols.push(PROTOCOL.CoreOSDU);
    }
    return {
      ...new Core.OpenSession(),
      applicationName: "open-etp-server",
      applicationVersion: "1.0",
      serverInstanceId: SERVER_INSTANCE_ID,
      sessionId: SESSION_ID,
      supportedFormats: ["xml"],
      endpointCapabilities: new Map(),
      supportedProtocols: protocols.map(protocol => ({
        protocol,
        protocolVersion: { major: 1, minor: 2, revision: 0, patch: 0 },
        role: "store",
        protocolCapabilities: new Map()
      }))
    };
  };

  const setup = async (withCoreOSDU = true) => {
    const rc = new ResqmlClient();
    const client = (rc as unknown as Internals).client;
    const sent: Sent[] = [];
    const realSend = client.send.bind(client);
    jest.spyOn(client, "send").mockImplementation((header, message) => {
      sent.push({ header, message });
      return realSend(header, message);
    });
    const opening = rc.openSession(URL, "token-1", "opendes");
    await flush();
    deliver(
      { protocol: PROTOCOL.Core, messageType: Core.MsgOpenSession },
      openSessionBody(withCoreOSDU)
    );
    await opening;
    return { rc, client, sent };
  };

  const lastSent = (sent: Sent[]): Sent => sent[sent.length - 1];

  /** Start resumeSession, wait for its ResumeSession request and answer it. */
  const answerResume = async (
    sent: Sent[],
    respond: (request: Sent) => void
  ): Promise<void> => {
    await flush();
    const request = lastSent(sent);
    expect(request.header.protocol).toBe(PROTOCOL.CoreOSDU);
    respond(request);
  };

  const resumeResponse = (request: Sent) =>
    deliver(
      {
        protocol: PROTOCOL.CoreOSDU,
        messageType: CoreOSDU.MsgResumeSessionResponse,
        correlationId: request.header.messageId
      },
      {
        ...new CoreOSDU.ResumeSessionResponse(),
        applicationName: "open-etp-server",
        applicationVersion: "1.0",
        sessionId: SESSION_ID,
        currentDateTime: BigInt(Date.now()) * BigInt(1000)
      }
    );

  const resumeException =
    (code: ErrorCode, message: string) => (request: Sent) =>
      deliver(
        {
          protocol: PROTOCOL.CoreOSDU,
          messageType: Core.MsgProtocolException,
          correlationId: request.header.messageId
        },
        exception(code, message)
      );

  beforeEach(() => {
    sockets.length = 0;
  });

  it("requests CoreOSDU and a random, stable clientInstanceId", async () => {
    const { rc, client, sent } = await setup();
    const request = sent[0];
    expect(request.header.messageType).toBe(Core.MsgRequestSession);
    const message =
      request.message as Energistics.Etp.v12.Protocol.Core.RequestSession;
    expect(message.requestedProtocols).toContainEqual(
      expect.objectContaining({ protocol: PROTOCOL.CoreOSDU, role: "store" })
    );
    expect(message.clientInstanceId).toEqual(client.clientInstanceId);
    expect(stringifyUuid(new Uint8Array(client.clientInstanceId))).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4/
    );
    expect(new ETPClient({ name: "other" }).clientInstanceId).not.toEqual(
      client.clientInstanceId
    );
    expect(rc.isInSession()).toBe(true);
    expect(rc.canResumeSession()).toBe(false);
  });

  it("rejects without connecting when there is nothing to resume", async () => {
    const rc = new ResqmlClient();
    expect(rc.canResumeSession()).toBe(false);
    await expect(rc.resumeSession()).rejects.toBeInstanceOf(
      SessionNotResumableError
    );
    expect(sockets).toHaveLength(0);
  });

  it("rejects without connecting when the store did not negotiate CoreOSDU", async () => {
    const { rc } = await setup(false);
    lastSocket().drop();
    expect(rc.isInSession()).toBe(false);
    expect(rc.canResumeSession()).toBe(false);
    await expect(rc.resumeSession()).rejects.toMatchObject({
      name: "SessionNotResumableError",
      code: ErrorCode.EINVALID_STATE
    });
    expect(sockets).toHaveLength(1);
  });

  it("cannot resume after a clean CloseSession, sent or received", async () => {
    const sentClose = await setup();
    const closing = sentClose.rc.closeSession();
    expect(lastSent(sentClose.sent).header.messageType).toBe(
      Core.MsgCloseSession
    );
    lastSocket().drop(1000, "closed by server");
    await closing;
    expect(sentClose.rc.canResumeSession()).toBe(false);

    const receivedClose = await setup();
    deliver(
      { protocol: PROTOCOL.Core, messageType: Core.MsgCloseSession },
      { reason: "server shutdown", sessionId: SESSION_ID }
    );
    expect(receivedClose.rc.canResumeSession()).toBe(false);
    await expect(receivedClose.rc.resumeSession()).rejects.toBeInstanceOf(
      SessionNotResumableError
    );
  });

  it("resumes a dropped session on a new socket with a new token", async () => {
    const { rc, client, sent } = await setup();
    const negotiatedSize = client.negotiatedSize;
    lastSocket().drop();
    expect(rc.isInSession()).toBe(false);
    expect(rc.canResumeSession()).toBe(true);

    const resumed = jest.fn();
    client.on("resume", resumed);
    const before = BigInt(Date.now()) * BigInt(1000);
    const resuming = rc.resumeSession({ jwToken: "token-2" });
    await answerResume(sent, resumeResponse);
    const response = await resuming;

    expect(sockets).toHaveLength(2);
    expect(lastSocket().url).toBe(URL);
    expect(lastSocket().headers.Authorization).toBe("Bearer token-2");
    expect(lastSocket().headers["data-partition-id"]).toBe("opendes");

    const request = sent.find(s => s.header.protocol === PROTOCOL.CoreOSDU)!;
    const message =
      request.message as Energistics.Etp.v12.Protocol.CoreOSDU.ResumeSession;
    expect(request.header.messageType).toBe(CoreOSDU.MsgResumeSession);
    expect(message.sessionId).toEqual(SESSION_ID);
    expect(message.sessionId).not.toEqual(SERVER_INSTANCE_ID);
    expect(message.clientInstanceId).toEqual(client.clientInstanceId);
    expect(message.currentDateTime).toBeGreaterThanOrEqual(before);
    expect(
      sent.filter(
        s =>
          s.header.messageType === Core.MsgRequestSession &&
          s.header.protocol === PROTOCOL.Core
      )
    ).toHaveLength(1);

    expect(Array.from(response.sessionId)).toEqual(SESSION_ID);
    expect(resumed).toHaveBeenCalledWith(response);
    expect(rc.isInSession()).toBe(true);
    expect(rc.isConnected()).toBe(true);
    expect(client.negotiatedSize).toBe(negotiatedSize);
    expect(rc.isProtocolSupported(PROTOCOL.DataspaceOSDU)).toBe(true);
  });

  it("survives several drop / resume cycles with increasing message ids", async () => {
    const { rc, sent } = await setup();
    for (let i = 0; i < 3; i++) {
      lastSocket().drop();
      const resuming = rc.resumeSession();
      await answerResume(sent, resumeResponse);
      await resuming;
      expect(rc.isInSession()).toBe(true);
      expect(lastSocket().headers.Authorization).toBe("Bearer token-1");
    }
    expect(sockets).toHaveLength(4);
    const ids = sent.map(s => s.header.messageId);
    ids.forEach((id, i) => {
      expect(id % BigInt(2)).toBe(BigInt(0));
      if (i > 0) {
        expect(id).toBeGreaterThan(ids[i - 1]);
      }
    });
  });

  it("forgets the session when the store answers ENOT_FOUND (expired)", async () => {
    const { rc, sent } = await setup();
    lastSocket().drop();
    const resuming = rc.resumeSession();
    await answerResume(
      sent,
      resumeException(ErrorCode.ENOT_FOUND, "Session not found or expired")
    );
    const err = await resuming.catch(e => e);
    expect(err).toBeInstanceOf(SessionNotResumableError);
    expect(err.code).toBe(ErrorCode.ENOT_FOUND);
    expect(rc.isInSession()).toBe(false);
    expect(rc.canResumeSession()).toBe(false);
    expect(lastSocket().readyState).toBe(1); // left open for requestSession()
  });

  it("maps a rejected authorization to AuthorizationError and allows a retry", async () => {
    const { rc, sent } = await setup();
    lastSocket().drop();
    const resuming = rc.resumeSession();
    await answerResume(
      sent,
      resumeException(
        ErrorCode.EAUTHORIZATION_REQUIRED,
        "Authorization required"
      )
    );
    const err = await resuming.catch(e => e);
    expect(err).toBeInstanceOf(AuthorizationError);
    expect(err.code).toBe(ErrorCode.EAUTHORIZATION_REQUIRED);
    expect(rc.canResumeSession()).toBe(true);
  });

  it("times out when the store does not answer", async () => {
    const { rc } = await setup();
    lastSocket().drop();
    const err = await rc.resumeSession({ timeoutMs: 50 }).catch(e => e);
    expect(err).toBeInstanceOf(EtpError);
    expect(err.code).toBe(ErrorCode.ETIMED_OUT);
    expect(rc.canResumeSession()).toBe(true);
  });

  it("rejects when the new socket drops before the response", async () => {
    const { rc, sent } = await setup();
    lastSocket().drop();
    const resuming = rc.resumeSession();
    await answerResume(sent, () => lastSocket().drop(1011, "server error"));
    await expect(resuming).rejects.toMatchObject({
      code: ErrorCode.EINVALID_STATE
    });
    expect(rc.canResumeSession()).toBe(true);
  });

  it("routes an unsolicited CoreOSDU exception without crashing", async () => {
    const { rc, client } = await setup();
    const log = jest.fn();
    client.on("log", log);
    expect(() =>
      deliver(
        { protocol: PROTOCOL.CoreOSDU, messageType: Core.MsgProtocolException },
        exception(ErrorCode.EINVALID_STATE, "unexpected")
      )
    ).not.toThrow();
    expect(log).not.toHaveBeenCalledWith(
      expect.stringMatching(/^Error message from server/)
    );
    expect(rc.isInSession()).toBe(true);
  });
});
