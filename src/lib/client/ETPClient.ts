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

import * as WebSocket from "websocket";
import {
  parse as parseUuid,
  stringify as stringifyUuid,
  v4 as uuidRandom
} from "uuid";
import { BinaryReader, BinaryWriter } from "../common/EtpAvro";

import { Energistics } from "../common/Etp12";
import {
  ErrorCode,
  EtpDataValue,
  EtpError,
  SessionNotResumableError
} from "../common/EtpTypes";
import { EtpUri } from "../common/EtpUri";
import { ETPCore, IConfiguration } from "../common/ETPCore";
import type {
  CoreOSDUCustomer,
  ResumeSessionResponse
} from "../protocols/CoreOSDUCustomer";

const Core = Energistics.Etp.v12.Protocol.Core;
const PROTOCOL = Energistics.Etp.v12.Datatypes.Protocol;

const copyUuid = (
  uuid: ArrayLike<number>
): Energistics.Etp.v12.Datatypes.Uuid =>
  Array.from(uuid) as Energistics.Etp.v12.Datatypes.Uuid;

export interface IClientConfig extends WebSocket.IConfig {
  url: string;
  dataPartitionId?: string;
  clientId?: string;
  encoding: "binary" | "json";
  authentication?: string;
  noHeaders: boolean;
}

/**
 * Base implementation of an ETP client
 *
 * @export
 * @class ETPClient
 * @extends {ETPCore}
 */
export class ETPClient extends ETPCore {
  public dataSpaceSupported: boolean;
  public dataSpaceOSDUSupported: boolean;
  public transactionSupported: boolean;
  /** CoreOSDU(2400) negotiated: a dropped session can be resumed with {@link resumeSession}. */
  public coreOSDUSupported: boolean;
  public enableMessageReceptionTracing: boolean;
  /** Identifies this client instance for the server; reused by ResumeSession. */
  public readonly clientInstanceId: Energistics.Etp.v12.Datatypes.Uuid =
    copyUuid(parseUuid(uuidRandom()));
  private host = "";
  private readonly serverProtocols: Energistics.Etp.v12.Datatypes.SupportedProtocol[] =
    [];
  private buffer: Buffer = Buffer.alloc(2048);
  // `OpenSession.sessionId` of the last opened session, kept while it may be resumed
  private resumableSessionId: Energistics.Etp.v12.Datatypes.Uuid | null = null;
  // Negotiated payload size of that session: connect() resets negotiatedSize, resume does not renegotiate
  private resumableNegotiatedSize?: number;

  /** Check whether the server negotiated a given protocol in the current session. */
  public isProtocolSupported(protocolId: number): boolean {
    return this.serverProtocols[protocolId] !== undefined;
  }

  constructor(config: IConfiguration) {
    super(config);
    this.dataSpaceSupported = false;
    this.dataSpaceOSDUSupported = false;
    this.transactionSupported = false;
    this.coreOSDUSupported = false;
    this.enableMessageReceptionTracing = false;
  }

  public connect(config: IClientConfig, socketClass: any = WebSocket): void {
    if (config.url != null) {
      this.host = config.url;
    }

    const encoding = config.encoding ? config.encoding : "binary";
    this.binary = encoding === "binary";
    this.negotiatedSize = config.maxReceivedMessageSize
      ? config.maxReceivedMessageSize
      : 0;

    const headers: { [key: string]: string } = config.clientId
      ? {
          "client-id": config.clientId,
          "etp-encoding": encoding
        }
      : {
          "etp-encoding": encoding
        };

    if (config.noHeaders) {
      this.host = `${this.host}?etp-encoding=${encoding}`;
      if (config.clientId) {
        this.host = `${this.host}&client-id=${config.clientId}`;
      }
      if (headers.Authorization) {
        this.host = `${this.host}&Authorization=${headers.Authorization}`;
      }
      if (config.dataPartitionId) {
        this.host = `${this.host}&data-partition-id=${config.dataPartitionId}`;
      }
    } else {
      if (config.authentication) {
        headers.Authorization = config.authentication;
      }
      if (config.dataPartitionId) {
        headers["data-partition-id"] = config.dataPartitionId;
      }
    }

    if (config.maxReceivedMessageSize) {
      config.maxReceivedFrameSize = config.maxReceivedMessageSize;
    }
    this.connection = new socketClass(
      this.host,
      "etp12.energistics.org", // protocol
      undefined, // origin
      headers, // http headers
      undefined,
      config // pass config through
    );
    if (this.connection) {
      this.connection.onopen = () => {
        if (this.connection && this.connection.readyState === 1) {
          this.emit("connect", this.connection);
        }
      };

      this.connection.onclose = this.onSocketClose.bind(this);

      this.connection.onmessage = this.onSocketMessage.bind(this);

      this.connection.onerror = (err: Error) => {
        if (err instanceof Error) {
          this.emit("log", `Connection Error: ${err.message}`);
        }
        this.emit("error", `Connection Error`);
      };
    }
  }

  /**
   * Disconnect from the server
   * @memberof ETPClient
   * @returns {void}
   */
  public disconnect(): void {
    if (this.connection) {
      this.connection.close();
    }
  }

  public handleMessage(
    messageHeader: Energistics.Etp.v12.Datatypes.MessageHeader,
    messageBody:
      | Energistics.Etp.v12.Protocol.Core.OpenSession
      | Energistics.Etp.v12.Protocol.Core.CloseSession
      | Energistics.Etp.v12.Protocol.Core.AuthorizeResponse
      | Energistics.Etp.v12.Protocol.Core.Ping
      | Energistics.Etp.v12.Protocol.Core.Pong
      | Energistics.Etp.v12.Protocol.Core.ProtocolException
      | Energistics.Etp.v12.Protocol.Core.Acknowledge
  ): void {
    if (this.enableMessageReceptionTracing) {
      this.emit("messageHeader", messageHeader);
    }
    if (this.enableCertificationTracing) {
      this.emit("message", messageHeader, messageBody);
    }
    if (messageHeader.protocol === PROTOCOL.Core) {
      switch (messageHeader.messageType) {
        case Core.MsgOpenSession:
          this.onOpenSession(
            messageHeader,
            messageBody as Energistics.Etp.v12.Protocol.Core.OpenSession
          );
          break;
        case Core.MsgCloseSession:
          this.onCloseSession(
            messageHeader,
            messageBody as Energistics.Etp.v12.Protocol.Core.CloseSession
          );
          break;
        case Core.MsgAuthorizeResponse:
          this.onAuthorizeResponse(
            messageHeader,
            messageBody as Energistics.Etp.v12.Protocol.Core.AuthorizeResponse
          );
          break;
        case Core.MsgPing:
          this.onPing(
            messageHeader,
            messageBody as Energistics.Etp.v12.Protocol.Core.Ping
          );
          break;
        case Core.MsgPong:
          this.onPong(
            messageHeader,
            messageBody as Energistics.Etp.v12.Protocol.Core.Pong
          );
          break;
        default:
          super.handleMessage(messageHeader, messageBody);
      }
    } else {
      this.handlers[messageHeader.protocol].handleMessage(
        messageHeader,
        messageBody
      );
    }
  }

  public onOpenSession(
    messageHeader: Energistics.Etp.v12.Datatypes.MessageHeader,
    messageBody: Energistics.Etp.v12.Protocol.Core.OpenSession
  ): void {
    this.logTrace(
      `Opened Session ${stringifyUuid(
        new Uint8Array(messageBody.serverInstanceId)
      )} with ${this.host}`
    );
    this.sessionId = messageBody.serverInstanceId;
    const payloadSize = messageBody.endpointCapabilities.get(
      "MaxWebSocketMessagePayloadSize"
    );
    if (
      payloadSize &&
      payloadSize.item &&
      typeof payloadSize.item === "object"
    ) {
      const t = payloadSize.item as any;
      const val = t[t.__keyName];
      if (!this.negotiatedSize || this.negotiatedSize > val) {
        this.negotiatedSize = val;
      }
    }
    const timeout = messageBody.endpointCapabilities.get(
      "ResponseTimeoutPeriod"
    )?.item?._int;
    if (timeout) {
      this.responseTimeoutPeriod = timeout;
    }
    const multiPartTimeout = messageBody.endpointCapabilities.get(
      "MultipartMessageTimeoutPeriod"
    )?.item?._int;
    if (multiPartTimeout) {
      this.multipartMessageTimeoutPeriod = multiPartTimeout;
    }

    const messageQueueDepth =
      messageBody.endpointCapabilities.get("MessageQueueDepth")?.item?._long;
    if (messageQueueDepth) {
      this.messageQueueDepth = Number(messageQueueDepth);
    }

    // Array-compute capability advertisement. A compute-capable store advertises
    // `supportedArrayExtensions`; an un-updated M27 store omits it. Record the
    // explicit tri-state here (the key's presence is the signal; its value is an
    // advisory extension list) so array-compute routes can refuse to send
    // stats/reduce/where/where-multi/arith to a known non-compute server up front.
    const arrayExt = messageBody.endpointCapabilities.get(
      "supportedArrayExtensions"
    );
    this.serverSupportsArrayExtensions = arrayExt !== undefined;
    this.serverArrayExtensions =
      typeof arrayExt?.item?._string === "string"
        ? arrayExt.item._string
        : undefined;

    messageBody.supportedProtocols.forEach(
      (protocol: Energistics.Etp.v12.Datatypes.SupportedProtocol) => {
        const protocolId = protocol.protocol;

        if (
          protocolId ===
          Energistics.Etp.v12.Protocol.Dataspace.DeleteDataspaces._protocol
        ) {
          this.dataSpaceSupported = true;
        }

        if (
          protocolId ===
          Energistics.Etp.v12.Protocol.DataspaceOSDU.GetDataspaceInfo._protocol
        ) {
          this.dataSpaceOSDUSupported = true;
        }

        if (
          protocolId ===
          Energistics.Etp.v12.Protocol.Transaction.StartTransaction._protocol
        ) {
          this.transactionSupported = true;
        }

        if (protocolId === PROTOCOL.CoreOSDU) {
          this.coreOSDUSupported = true;
        }

        // Save it, so handlers can have access to any capabilities.
        this.serverProtocols[protocolId] = protocol;
        if (this.handlers[protocolId]) {
          this.handlers[protocolId].start();
        }
      }
    );
    this.resumableSessionId = this.coreOSDUSupported
      ? copyUuid(messageBody.sessionId)
      : null;
    this.resumableNegotiatedSize = this.negotiatedSize;
    this.emit("open");
  }

  /** Whether the WebSocket is open, with or without an ETP session. */
  public isSocketOpen(): boolean {
    return this.connection?.readyState === 1;
  }

  /**
   * Whether a dropped session can be resumed: CoreOSDU was negotiated, the
   * session was not closed with Core.CloseSession and no session is active.
   * The store may still have expired it (keep-alive duration).
   */
  public canResumeSession(): boolean {
    return (
      this.coreOSDUSupported &&
      this.resumableSessionId !== null &&
      !this.isInSession()
    );
  }

  /**
   * Resume the dropped session on the current (freshly connected) WebSocket
   * with `CoreOSDU.ResumeSession`, sent instead of `Core.RequestSession`.
   * Negotiated protocols and capabilities of the original session are kept.
   * On success emits "resume" with the response.
   *
   * @param {string} applicationName Client application name
   * @param {string} applicationVersion Client application version
   * @param {number} [timeoutMs=0] Rejects with `ETIMED_OUT` after this delay, 0 waits forever
   * @returns {Promise<ResumeSessionResponse>}
   * @throws {SessionNotResumableError} if no resumable session or the store no longer keeps it
   * @memberof ETPClient
   */
  public async resumeSession(
    applicationName: string,
    applicationVersion: string,
    timeoutMs = 0
  ): Promise<ResumeSessionResponse> {
    const customer = this.handlers[PROTOCOL.CoreOSDU] as
      | CoreOSDUCustomer
      | undefined;
    const sessionId = this.resumableSessionId;
    if (!customer || !this.canResumeSession() || sessionId === null) {
      throw new SessionNotResumableError(
        "No resumable ETP session: CoreOSDU not negotiated, session closed or still active",
        ErrorCode.EINVALID_STATE
      );
    }
    try {
      const response = await customer.resumeSession(
        sessionId,
        this.clientInstanceId,
        applicationName,
        applicationVersion,
        timeoutMs
      );
      this.sessionId = copyUuid(response.sessionId);
      this.resumableSessionId = copyUuid(response.sessionId);
      this.negotiatedSize = this.resumableNegotiatedSize;
      this.logTrace(
        `Resumed Session ${stringifyUuid(
          new Uint8Array(response.sessionId)
        )} with ${this.host}`
      );
      this.emit("resume", response);
      return response;
    } catch (err) {
      if (err instanceof SessionNotResumableError) {
        this.resumableSessionId = null;
      }
      throw err;
    }
  }

  protected onSessionClosed(): void {
    this.resumableSessionId = null;
  }

  public onAuthorizeResponse(
    header: Energistics.Etp.v12.Datatypes.MessageHeader,
    message: Energistics.Etp.v12.Protocol.Core.AuthorizeResponse
  ): void {
    this.logTrace(
      `Received Authorize message for ${header.correlationId}: Authorization ${message.success}.`
    );
    this.emit("authorize", header, message);
  }

  public onSocketClose(event: WebSocket.ICloseEvent): void {
    this.sessionId = EtpUri.invalidGuid();
    (
      this.handlers[PROTOCOL.CoreOSDU] as CoreOSDUCustomer | undefined
    )?.cancelPending(
      new EtpError(
        `WebSocket closed before ResumeSession response: ${event.code} ${event.reason}`,
        ErrorCode.EINVALID_STATE
      )
    );
    this.connection &&
      this.logTrace(
        `Peer ${this.connection.url} disconnected: ${event.reason}.`
      );
    // Forward close code/reason to disconnect listeners so callers can
    // surface them in structured error responses (HTTP 410 body for the
    // REST layer). EventEmitter passes extra args through transparently;
    // listeners that ignore them keep working unchanged.
    this.emit("disconnect", this.connection, event.code, event.reason);
  }

  public onSocketMessage(msg: WebSocket.IMessageEvent): void {
    let header: Energistics.Etp.v12.Datatypes.MessageHeader | null = null;
    let message = null;
    this.stats.messagesReceived++;
    if (typeof msg.data === "object") {
      this.stats.bytesReceived += msg.data.byteLength;
      const reader = new BinaryReader(this.schemaCache, Buffer.from(msg.data));
      if (reader) {
        header = reader.readDatum(
          "Energistics.Etp.v12.Datatypes.MessageHeader"
        );
        message = header
          ? reader.readDatum(
              this.schemaCache.find(header.protocol, header.messageType)
            )
          : null;
      }
    } else {
      this.stats.bytesReceived += msg.data.length;
      const data = JSON.parse(msg.data);
      header = data[0];
      message = data[1];
    }
    try {
      header && this.handleMessage(header, message);
    } catch (err: any) {
      this.log(`Error message from server: ${err.message}`);
    }
  }

  public requestSession(
    applicationName: string,
    applicationVersion: string,
    endpointCapabilities?: Map<string, Energistics.Etp.v12.Datatypes.DataValue>
  ): void {
    const requestedProtocols: Energistics.Etp.v12.Datatypes.SupportedProtocol[] =
      [];
    this.handlers.forEach(handler => {
      if (handler.role === "customer") {
        requestedProtocols.push({
          protocol: handler.protocol,
          protocolCapabilities: handler.capabilities,
          protocolVersion: handler.version,
          role: "store"
        });
      }
    });
    const header: Energistics.Etp.v12.Datatypes.MessageHeader =
      this.createFinalMessageHeader(
        PROTOCOL.Core,
        Core.MsgRequestSession,
        BigInt(0)
      );
    const dataObjectCapabilities = new Map<
      string,
      Energistics.Etp.v12.Datatypes.DataValue
    >();
    dataObjectCapabilities.set("SupportsGet", EtpDataValue.boolean(true));
    dataObjectCapabilities.set("SupportsPut", EtpDataValue.boolean(true));
    dataObjectCapabilities.set("SupportsDelete", EtpDataValue.boolean(true));
    const message: Energistics.Etp.v12.Protocol.Core.RequestSession = {
      applicationName,
      applicationVersion,
      clientInstanceId: this.clientInstanceId,
      currentDateTime: BigInt(new Date().getTime()) * BigInt(1000), //Time in microseconds
      earliestRetainedChangeTime: BigInt(new Date().getTime()) * BigInt(1000),
      endpointCapabilities: new Map<
        string,
        Energistics.Etp.v12.Datatypes.DataValue
      >(),
      requestedProtocols,
      serverAuthorizationRequired: false,
      supportedCompression: [],
      supportedDataObjects: [
        { qualifiedType: "witsml21.*", dataObjectCapabilities },
        { qualifiedType: "resqml20.*", dataObjectCapabilities },
        { qualifiedType: "resqml22.*", dataObjectCapabilities },
        { qualifiedType: "eml20.*", dataObjectCapabilities },
        { qualifiedType: "eml23.*", dataObjectCapabilities }
      ],
      supportedFormats: ["xml"]
    };
    if (this.negotiatedSize) {
      message.endpointCapabilities.set(
        "MaxWebSocketMessagePayloadSize",
        EtpDataValue.long(BigInt(this.negotiatedSize))
      );
      this.buffer = Buffer.alloc(this.negotiatedSize);
    }
    if (endpointCapabilities) {
      endpointCapabilities.forEach((value, key) => {
        message.endpointCapabilities.set(key, value);
      });
    }
    this.send(header, message);
  }

  public requestAuthorize(authentication?: string): void {
    const header: Energistics.Etp.v12.Datatypes.MessageHeader =
      this.createFinalMessageHeader(
        PROTOCOL.Core,
        Core.MsgAuthorize,
        BigInt(0)
      );

    const authorization = authentication ? `${authentication}` : "";
    const message: Energistics.Etp.v12.Protocol.Core.Authorize = {
      authorization,
      supplementalAuthorization: new Map<string, string>()
    };
    this.send(header, message);
  }

  public computeData(
    header: Energistics.Etp.v12.Datatypes.MessageHeader,
    message: unknown
  ): ArrayBuffer {
    const encoder = new BinaryWriter(this.schemaCache, this.buffer);
    encoder.writeDatum(
      Energistics.Etp.v12.Datatypes.MessageHeader._schema.fullName,
      header,
      true
    );
    if (message) {
      const schemaName = this.schemaCache.schemaName(
        header.protocol,
        header.messageType
      );
      encoder.writeDatum(schemaName, message, true);
    }
    return encoder.getBuffer();
  }
}
