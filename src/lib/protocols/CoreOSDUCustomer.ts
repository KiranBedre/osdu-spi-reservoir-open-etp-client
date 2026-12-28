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

import { BaseHandler } from "../common/BaseHandler";
import { ETPCore } from "../common/ETPCore";
import { Energistics, Integer64 } from "../common/Etp12";
import {
  ErrorCode,
  EtpError,
  SessionNotResumableError,
  errorFromProtocolException
} from "../common/EtpTypes";
import { Timer } from "../common/ResponseHandlers";

const CoreOSDU = Energistics.Etp.v12.Protocol.CoreOSDU;
const Core = Energistics.Etp.v12.Protocol.Core;
const PROTOCOL = Energistics.Etp.v12.Datatypes.Protocol;

export type ResumeSessionResponse =
  Energistics.Etp.v12.Protocol.CoreOSDU.ResumeSessionResponse;

interface IPendingResume {
  resolve: (value: ResumeSessionResponse) => void;
  reject: (reason: EtpError) => void;
  timer?: Timer;
}

/**
 * Map a ProtocolException answering a ResumeSession to a typed error.
 * open-etp-server answers `ENOT_FOUND` for an unknown or expired session.
 */
export const resumeErrorFromException = (
  ex: Energistics.Etp.v12.Protocol.Core.ProtocolException
): EtpError => {
  const err = errorFromProtocolException(ex);
  if (err.code === ErrorCode.ENOT_FOUND) {
    return new SessionNotResumableError(
      `Cannot resume ETP session: ${err.message}`
    );
  }
  return err;
};

/**
 * Client side of the open-etp-server CoreOSDU protocol (2400): resumes a
 * session whose WebSocket was lost without a `Core.CloseSession`.
 * `ResumeSession` is sent on a fresh WebSocket instead of `Core.RequestSession`;
 * the store moves the kept session (negotiated protocols, transaction,
 * dataspace cache) onto the new connection.
 *
 * @export
 * @class CoreOSDUCustomer
 * @extends {BaseHandler}
 */
export class CoreOSDUCustomer extends BaseHandler {
  private readonly sessionManager: ETPCore;
  private readonly pending = new Map<Integer64, IPendingResume>();

  constructor(sessionManager: ETPCore) {
    super(sessionManager);
    this.sessionManager = sessionManager;
    this._role = "customer";
    this._protocol = PROTOCOL.CoreOSDU;
  }

  public handleMessage(
    messageHeader: Energistics.Etp.v12.Datatypes.MessageHeader,
    messageBody:
      | Energistics.Etp.v12.Protocol.CoreOSDU.ResumeSessionResponse
      | Energistics.Etp.v12.Protocol.Core.ProtocolException
  ): void {
    if (messageHeader.protocol !== PROTOCOL.CoreOSDU) {
      throw new Error(
        `Unsupported protocol {${messageHeader.protocol}} in CoreOSDUCustomer`
      );
    }
    switch (messageHeader.messageType) {
      case CoreOSDU.MsgResumeSessionResponse: {
        this.logTrace(
          `Received CoreOSDU.ResumeSessionResponse message for ${messageHeader.correlationId}.`
        );
        const request = this.take(messageHeader.correlationId);
        request?.resolve(messageBody as ResumeSessionResponse);
        break;
      }
      case Core.MsgProtocolException: {
        this.logTrace(
          `Received CoreOSDU.ProtocolException message for ${messageHeader.correlationId}.`
        );
        const request = this.take(messageHeader.correlationId);
        const exception =
          messageBody as Energistics.Etp.v12.Protocol.Core.ProtocolException;
        if (request) {
          request.reject(resumeErrorFromException(exception));
        } else {
          this.log(
            `CoreOSDU exception without pending request: ${
              exception.error?.message ?? "unknown"
            }`
          );
        }
        break;
      }
      default:
        super.handleMessage(messageHeader, messageBody);
    }
  }

  /**
   * Send `CoreOSDU.ResumeSession` (2400/1) and wait for its response.
   *
   * @param {Energistics.Etp.v12.Datatypes.Uuid} sessionId `OpenSession.sessionId` of the session to resume
   * @param {Energistics.Etp.v12.Datatypes.Uuid} clientInstanceId Same id as the one used to open the session
   * @param {string} applicationName Client application name
   * @param {string} applicationVersion Client application version
   * @param {number} [timeoutMs=0] Rejects with `ETIMED_OUT` after this delay, 0 waits forever
   * @returns {Promise<ResumeSessionResponse>}
   * @memberof CoreOSDUCustomer
   */
  public resumeSession(
    sessionId: Energistics.Etp.v12.Datatypes.Uuid,
    clientInstanceId: Energistics.Etp.v12.Datatypes.Uuid,
    applicationName: string,
    applicationVersion: string,
    timeoutMs = 0
  ): Promise<ResumeSessionResponse> {
    const header = this.sessionManager.createFinalMessageHeader(
      PROTOCOL.CoreOSDU,
      CoreOSDU.MsgResumeSession,
      BigInt(0)
    );
    const message: Energistics.Etp.v12.Protocol.CoreOSDU.ResumeSession = {
      applicationName,
      applicationVersion,
      clientInstanceId,
      currentDateTime: BigInt(Date.now()) * BigInt(1000), // microseconds
      sessionId
    };
    this.logTrace(
      `Sending CoreOSDU.ResumeSession message ${header.messageId}.`
    );
    return new Promise<ResumeSessionResponse>((resolve, reject) => {
      const request: IPendingResume = { resolve, reject };
      this.pending.set(header.messageId, request);
      if (timeoutMs > 0) {
        request.timer = new Timer(() => {
          this.pending.delete(header.messageId);
          reject(
            new EtpError(
              `CoreOSDU.ResumeSession timed out after ${timeoutMs}ms`,
              ErrorCode.ETIMED_OUT
            )
          );
        }, timeoutMs);
      }
      try {
        this.sessionManager.send(header, message);
      } catch (err) {
        this.take(header.messageId);
        reject(err as EtpError);
      }
    });
  }

  /** Reject every pending resume, e.g. when the socket closes before the response. */
  public cancelPending(reason: EtpError): void {
    Array.from(this.pending.keys()).forEach(
      id => this.take(id)?.reject(reason)
    );
  }

  private take(requestId: Integer64): IPendingResume | undefined {
    const request = this.pending.get(requestId);
    if (request) {
      this.pending.delete(requestId);
      request.timer?.cancel(false);
    }
    return request;
  }
}
