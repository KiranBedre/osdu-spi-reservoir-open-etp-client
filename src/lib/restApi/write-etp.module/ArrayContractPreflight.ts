/**
 * Array-contract preflight on the resource write lane.
 *
 * Joins the pure expectations from `validation/ArrayContracts` with what the
 * store already holds: for every external array a representation promises,
 * ask the store for the array metadata (same session, so arrays written
 * earlier in the transaction are visible) and compare. The result is a list of
 * `ValidationError`s in the `array_contract` category that the caller merges
 * into the validation report, so one `?validate=` switch covers XSD, DORs,
 * business rules and array shapes alike.
 *
 * Container resolution is delegated to `ResqmlClient.findDataArrays`, the same
 * walker the client uses for EPC export and dataspace copy, so the preflight
 * agrees with the rest of the client on which object owns which array.
 */

import { ResqmlClient } from "../../client/ResqmlClient";
import { IDataArray } from "../../common/EtpTypes";
import { Energistics } from "../../common/Etp12";
import { mapLimit, concurrency } from "../../common/Util";
import {
    ArrayExpectation,
    arrayExpectations,
    checkArrayContract,
    StoredArrayShape,
    typeLocalName
} from "../../validation/ArrayContracts";
import { ValidationError } from "../../validation/ResqmlValidator";
import logging from "../../common/Logging";

const logger = logging.getLogger("EtpClient");

type Scope = Record<string, unknown>;

/** One object as the write lane sees it: its store URI and its JSON encoding. */
export interface PreflightObject {
    uri: string;
    object: Scope;
}

/**
 * Check every array contract of the given objects against the store.
 *
 * Objects without a contract (see `ARRAY_CONTRACTS`) contribute nothing, so
 * the cost is one `GetDataArrayMetadata` per promised array, fanned out with
 * the fetch concurrency bound.
 */
export async function preflightArrayContracts(
    client: ResqmlClient,
    objects: readonly PreflightObject[]
): Promise<ValidationError[]> {
    const work: { expectation: ArrayExpectation; array?: IDataArray; uuid?: string; type?: string }[] = [];
    for (const { uri, object } of objects) {
        const expectations = arrayExpectations(object);
        if (expectations.length === 0) continue;
        const found = new Map<string, IDataArray>();
        client.findDataArrays(uri, object, found);
        const byPath = new Map<string, IDataArray>();
        for (const a of found.values()) byPath.set(a.uid.pathInResource, a);
        for (const expectation of expectations) {
            work.push({
                expectation,
                array: byPath.get(expectation.path),
                uuid: typeof object.Uuid === "string" ? object.Uuid : undefined,
                type: typeLocalName(object)
            });
        }
    }
    if (work.length === 0) return [];
    logger.info(`Array-contract preflight: ${work.length} promised array(s) across ${objects.length} object(s)`);

    const results = await mapLimit(work, concurrency.fetch, async item => {
        const stored = item.array ? await describe(client, item.array) : null;
        return checkArrayContract(item.expectation, stored, item.uuid, item.type);
    });
    return results.filter((e): e is ValidationError => e !== undefined);
}

/** Store metadata reduced to a contract-checkable shape; `null` when the array is absent. */
async function describe(client: ResqmlClient, array: IDataArray): Promise<StoredArrayShape | null> {
    try {
        const meta = await client.getDataArrayMetadata(array.uid.uri, array.uid.pathInResource);
        if (!meta?.dimensions) return null;
        return {
            dimensions: meta.dimensions.map(Number),
            logicalType:
                meta.logicalArrayType === undefined
                    ? undefined
                    : Energistics.Etp.v12.Datatypes.AnyLogicalArrayType[meta.logicalArrayType]
        };
    } catch (err) {
        // Not found surfaces as a protocol exception on some stores; either way
        // the contract outcome is the same: the array is not there yet.
        logger.debug(`Array metadata unavailable for ${array.uid.uri}${array.uid.pathInResource}: ${String(err)}`);
        return null;
    }
}
