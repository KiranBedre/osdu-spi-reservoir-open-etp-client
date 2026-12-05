// ============================================================================
// Copyright 2019-2026 Open ETP Client contributors. All rights reserved.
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

/**
 * Column-based table write façade.
 *
 * A thin, domain-shaped REST lane over the shared RESQML object-graph builders
 * (`src/lib/builders`). Accepts a column-based table spec, builds a spec-correct
 * EML 2.3 `ColumnBasedTable` (KrPc / PVT / facies tables) with the *same*
 * builder the SDK uses, and writes the object + per-column external arrays
 * through the existing ETP session write path. ColumnBasedTable is an EML 2.3
 * object, so this lane targets the 2.2.0 line.
 */


import { ApiBodyOptions, ApiOperationOptions } from "@nestjs/swagger";

import express from "express";

import {
    FindInDataSpaceParams,
    swaggerServers
    } from "../ControllerUtils";
import { executeBuiltWrite } from "../BuiltObjectWriter";

import {
    ColumnBasedTableSpec,
    buildColumnBasedTable
} from "../../builders";


/**
 * Column-based table builder exposed over REST.
 *
 * @export
 * @class TableWriteAPI
 */
export const columnTableBody: ApiBodyOptions = {
    description:
        "Column-based table spec (KrPc / PVT / facies). ColumnBasedTable is an " +
        "EML 2.3 object - use RESQML 2.2.0. Each column references a " +
        "PropertyKind and stores its values in an external (HDF5) array.",
    schema: {
        type: "object",
        required: ["title", "hdfUuid", "columns"],
        properties: {
            title: { type: "string", description: "Citation title." },
            uuid: { type: "string", description: "ColumnBasedTable Uuid (generated when omitted)." },
            version: { type: "string", enum: ["2.2.0"], description: "RESQML version (default 2.2.0)." },
            hdfUuid: { type: "string", description: "EpcExternalPartReference the column arrays hang off. Written automatically when absent from the dataspace." },
            keyColumns: {
                type: "array",
                description: "Index / key columns (independent variables).",
                items: {
                    type: "object",
                    required: ["propertyKind", "values"],
                    properties: {
                        propertyKind: { type: "string", description: "PropertyKind the column carries (kind name / DOR title)." },
                        propertyKindUuid: { type: "string", description: "UUID of the PropertyKind object the column references." },
                        propertyKindSrn: { type: "string", description: "OSDU SRN of the PropertyKind (deterministic UUID when no uuid)." },
                        title: { type: "string", description: "Column title (defaults to the property-kind name)." },
                        uom: { type: "string", description: "UOM override; defaults to the PropertyKind UOM." },
                        valueCountPerRow: { type: "integer", description: "Values per row (fastest array dimension when > 1). Default 1." },
                        values: { type: "array", items: { type: "number" }, description: "Column values, row-major." }
                    }
                }
            },
            columns: {
                type: "array",
                description: "Data columns (dependent variables).",
                items: {
                    type: "object",
                    required: ["propertyKind", "values"],
                    properties: {
                        propertyKind: { type: "string", description: "PropertyKind the column carries (kind name / DOR title)." },
                        propertyKindUuid: { type: "string", description: "UUID of the PropertyKind object the column references." },
                        propertyKindSrn: { type: "string", description: "OSDU SRN of the PropertyKind (deterministic UUID when no uuid)." },
                        title: { type: "string", description: "Column title (defaults to the property-kind name)." },
                        uom: { type: "string", description: "UOM override; defaults to the PropertyKind UOM." },
                        valueCountPerRow: { type: "integer", description: "Values per row (fastest array dimension when > 1). Default 1." },
                        values: { type: "array", items: { type: "number" }, description: "Column values, row-major." }
                    }
                }
            },
            originator: { type: "string" }
        },
        example: {
            title: "Drogon KrPc - Volantis drainage",
            hdfUuid: "d3f1a5c8-9e42-4b70-8a16-5c2e7f0b9d31",
            version: "2.2.0",
            keyColumns: [
                { propertyKind: "water saturation", uom: "euc", values: [0.15, 0.30, 0.45, 0.60, 0.75, 0.90] }
            ],
            columns: [
                { propertyKind: "relative permeability to water", uom: "euc", values: [0.0, 0.02, 0.08, 0.20, 0.42, 0.80] },
                { propertyKind: "relative permeability to oil", uom: "euc", values: [0.90, 0.55, 0.28, 0.10, 0.02, 0.0] },
                { propertyKind: "capillary pressure", uom: "bar", values: [4.5, 1.8, 0.9, 0.4, 0.15, 0.05] }
            ],
            originator: "RDDMS Write API"
        }
    }
};

export const columnTableDoc: ApiOperationOptions = {
    summary: "Put a column-based table",
    description:
        "Build and write an EML 2.3 ColumnBasedTable from a column specification: each column names a " +
        "PropertyKind (and optional unit) and carries its values, which the gateway stores as external " +
        "arrays keyed on the table's own EpcExternalPartReference. The table XML, the proxy and all " +
        "arrays are written in one transaction. Returns the table UUID and the write summary.\n\n" +
        "Use it for tabular reservoir inputs that are not grid properties: relative permeability and " +
        "capillary pressure curves (SWOF/SGOF style), PVT tables, facies or region lookup tables. " +
        "Compared to `PUT /resources` + `PUT /resources/arrays` you do not need to author the " +
        "EML 2.3 XML, the array container rule or the column/array bindings; they are generated consistently.",
    servers: swaggerServers
};

export default class TableWriteAPI {
    /**
     * Create/replace a column-based table (EML 2.3 ColumnBasedTable). Each
     * column binds a PropertyKind to an external value array; key columns hold
     * the independent variables. Returns the table UUID and the write summary.
     */
    public async putColumnBasedTable(
        spec: ColumnBasedTableSpec,
        params: FindInDataSpaceParams,
        transactionId?: string,
        request?: express.Request
    ): Promise<Record<string, unknown>> {
        const built = buildColumnBasedTable(spec);
        const written = await executeBuiltWrite(request, params.dataspaceId, transactionId, [built], "table");
        return {
            uuid: built.object.Uuid,
            ...written
        };
    }

}
