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

import { BaseHandler } from "../common/BaseHandler";
import { ETPCore } from "../common/ETPCore";
import { ArrayResponseHandler } from "../common/ResponseHandlers";
import { Energistics } from "../common/Etp12";
import { URI } from "../client/ResqmlClient";

const storeOSDU = Energistics.Etp.v12.Protocol.StoreOSDU;
const Core = Energistics.Etp.v12.Protocol.Core;
const PROTOCOL = Energistics.Etp.v12.Datatypes.Protocol;

/**
 * Customer side of the open-etp-server `StoreOSDU` protocol (2404).
 *
 * `CopyDataObjectsByValue` clones a data object together with the objects
 * that reference it (its *sources*, down to `sourcesDepth`) inside the same
 * dataspace: every copied object gets a fresh UUID, references between the
 * copies are rewritten, and the arrays are duplicated. The response is the
 * list of URIs of the newly created objects.
 *
 * @export
 * @class StoreOSDUCustomer
 * @extends {BaseHandler}
 */
export class StoreOSDUCustomer extends BaseHandler {
  private readonly sessionManager: ETPCore;
  private readonly copyResults: ArrayResponseHandler<URI>;

  constructor(sessionManager: ETPCore) {
    super(sessionManager);
    this.sessionManager = sessionManager;
    this._role = "customer";
    this._protocol = PROTOCOL.StoreOSDU;
    this.copyResults = new ArrayResponseHandler<URI>(
      sessionManager.responseTimeoutPeriod
    );
  }

  public handleMessage(
    messageHeader: Energistics.Etp.v12.Datatypes.MessageHeader,
    messageBody:
      | Energistics.Etp.v12.Protocol.StoreOSDU.CopyDataObjectsByValueResponse
      | Energistics.Etp.v12.Protocol.Core.ProtocolException
  ): void {
    if (messageHeader.protocol !== PROTOCOL.StoreOSDU) {
      throw new Error(
        `Unsupported protocol {${messageHeader.protocol}} in StoreOSDUCustomer`
      );
    }
    switch (messageHeader.messageType) {
      case storeOSDU.MsgCopyDataObjectsByValueResponse: {
        this.logTrace(
          `Received StoreOSDU.CopyDataObjectsByValueResponse message for ${messageHeader.correlationId}.`
        );
        const body =
          messageBody as Energistics.Etp.v12.Protocol.StoreOSDU.CopyDataObjectsByValueResponse;
        this.copyResults.onResponse(messageHeader, body.copiedDataObjects);
        break;
      }
      case Core.MsgProtocolException: {
        this.logTrace(
          `Received StoreOSDU.ProtocolException message for ${messageHeader.correlationId}.`
        );
        if (
          !this.copyResults.onException(
            messageHeader,
            messageBody as Energistics.Etp.v12.Protocol.Core.ProtocolException
          )
        ) {
          super.handleMessage(messageHeader, messageBody);
        }
        break;
      }
      default: {
        super.handleMessage(messageHeader, messageBody);
      }
    }
  }

  /**
   * Clone a data object and its referencing sources inside its dataspace.
   *
   * @param {URI} uri Root data object to clone
   * @param {number} sourcesDepth How many levels of *sources* (objects that
   *   reference the root) are cloned with it; `0` clones the root only
   * @param {string[]} dataObjectTypes Optional type filter on the cloned
   *   sources (ETP qualified types, e.g. `resqml20.obj_WellboreFrameRepresentation`)
   * @returns {Promise<URI[]>} URIs of the newly created copies
   * @memberof StoreOSDUCustomer
   */
  public copyDataObjectsByValue(
    uri: URI,
    sourcesDepth: number,
    dataObjectTypes: string[] = []
  ): Promise<URI[]> {
    const header = this.sessionManager.createFinalMessageHeader(
      PROTOCOL.StoreOSDU,
      storeOSDU.MsgCopyDataObjectsByValue,
      BigInt(0)
    );
    const request: Energistics.Etp.v12.Protocol.StoreOSDU.CopyDataObjectsByValue =
      { uri, sourcesDepth, dataObjectTypes };
    this.logTrace(
      `Sending StoreOSDU.CopyDataObjectsByValue message ${header.messageId}.`
    );
    return this.copyResults.waitForRequest(
      this.sessionManager.send(header, request)
    );
  }
}
