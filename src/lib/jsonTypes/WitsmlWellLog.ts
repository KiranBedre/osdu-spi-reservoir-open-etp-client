import * as witsml21 from "../mlTypes/xmlns/www.energistics.org/energyml/witsmlv21/witsmlv2";
import { ResqmlClient } from "../client/ResqmlClient";
import type { SimpleJson } from "../mlTypes/XmlJsonUtil";

import { OSDUContext } from "./OsduContext";
import { ResqmlWorkProductComponent, ResqmlResource } from "./WorkProductComponent";
import { getPropertyFromMnemonic, isKnownPwlsProperty } from "./PwlsCurveCatalog";

import { Data, WellLog, Curves } from "./Generated/work-product-component/WellLog.1.3.0";

/** A `witsml21.Log` (ChannelSet[] children) or a stand-alone `witsml21.ChannelSet`. */
export type WitsmlLogLike = SimpleJson<witsml21.Log> | SimpleJson<witsml21.ChannelSet>;

/**
 * Extract OSDU WellLog WPC information from a WITSML Log or ChannelSet. Both
 * map to one WellLog record: a Log contributes the curves of all its
 * ChannelSets, a stand-alone ChannelSet (the shape the WDMS import writes)
 * contributes its own Channels. An `osdu` alias on the object is the record
 * id (round trip of an imported WellLog back to its catalog record).
 *
 * @export
 * @class WitsmlWellLogOSDU
 * @extends {ResqmlWorkProductComponent<SimpleJson<witsml21.Log>>}
 * @implements {WellLog}
 */
export class WitsmlWellLogOSDU
  extends ResqmlWorkProductComponent<WitsmlLogLike>
  implements WellLog {
  public data: Data = {};

  constructor(xml: WitsmlLogLike, context: OSDUContext) {
    super(xml, context, "WellLog.1.3.0");
  }

  public async initData(
    ReservoirDMSUrl: string,
    xml: WitsmlLogLike,
    client: ResqmlClient
  ): Promise<WitsmlWellLogOSDU> {
    const context = this.__context;
    if (context === undefined) {
      return this;
    }

    let wellboreSrn: string | undefined;
    if (xml.Wellbore) {
      wellboreSrn = await ResqmlResource.dorToSrn(
        ReservoirDMSUrl,
        xml.Wellbore,
        client,
        context
      );
    }

    this.data = {
      ...(await this.AbstractCommonResources(context)),
      ...(await this.AbstractWPCGroupType(ReservoirDMSUrl, context)),
      ...(await this.AbstractWorkProductComponent(xml, context)),

      WellboreID: wellboreSrn,

      // Extract curves from ChannelSets with PWLS mnemonic resolution
      Curves: WitsmlWellLogOSDU.buildCurves(xml, context),

      ExtensionProperties: undefined
    };

    this.assignExtraMetaData(xml.ExtensionNameValue);

    delete this.__context;
    return this;
  }

  /**
   * Build WellLog Curves[] from the WITSML ChannelSet/Channel structure of a
   * Log (its ChannelSets) or of a single ChannelSet (itself).
   * Resolves curve mnemonics to PWLS v4 standard property names where possible.
   */
  private static buildCurves(
    xml: WitsmlLogLike,
    context: OSDUContext
  ): Curves[] | undefined {
    const curves: Curves[] = [];

    const channelSets = Array.isArray((xml as any).ChannelSet)
      ? (xml as any).ChannelSet
      : Array.isArray((xml as any).Channel) ? [xml] : undefined;
    if (!Array.isArray(channelSets)) return undefined;

    for (const cs of channelSets) {
      const channels = cs.Channel;
      if (!Array.isArray(channels)) continue;

      for (const ch of channels) {
        const mnemonic: string = ch.Mnemonic ?? ch.Citation?.Title ?? "";
        if (!mnemonic) continue;

        const curve: Curves = {
          CurveID: ch.Uuid ?? mnemonic,
          Mnemonic: mnemonic,
          CurveDescription: ch.Citation?.Description ?? ch.Citation?.Title,
          CurveUnit: ch.Uom ?? undefined,
          LogCurveMainFamilyID: undefined
        };

        // Resolve property kind - prefer ChannelPropertyKind.Title, then PWLS mnemonic lookup
        const pkTitle: string | undefined =
          ch.ChannelPropertyKind?.Title ?? ch.ChannelPropertyKind?.Uuid;

        if (pkTitle && isKnownPwlsProperty(pkTitle)) {
          curve.LogCurveMainFamilyID = context.addReferenceData(
            "LogCurveMainFamily",
            pkTitle
          );
        } else {
          // Try PWLS mnemonic resolution (vendor catalog must be loaded for full coverage)
          const resolved = getPropertyFromMnemonic(mnemonic);
          if (resolved) {
            curve.LogCurveMainFamilyID = context.addReferenceData(
              "LogCurveMainFamily",
              resolved
            );
          } else if (pkTitle) {
            // Fallback: use raw property kind title
            curve.LogCurveMainFamilyID = context.addReferenceData(
              "LogCurveMainFamily",
              pkTitle
            );
          }
        }

        curves.push(curve);
      }
    }

    return curves.length > 0 ? curves : undefined;
  }
}

export const WitsmlWellLogManifest = async (
  uri: string,
  xml: WitsmlLogLike,
  context: OSDUContext,
  client: ResqmlClient
): Promise<WitsmlWellLogOSDU> =>
  new WitsmlWellLogOSDU(xml, context).initData(uri, xml, client);
