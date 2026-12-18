// ============================================================================
// Copyright 2024-2026 Equinor ASA. All rights reserved.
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
 * `POST /query/graph` - one route for the two graph query languages
 * (openCypher property-graph traversal, SPARQL over the RDF projection).
 * The language is selected by the body's `language` field.
 */

import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  Post,
  Query,
  Req,
  UseGuards
} from "@nestjs/common";
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiDefaultResponse,
  ApiExtraModels,
  ApiForbiddenResponse,
  ApiGoneResponse,
  ApiHeader,
  ApiInternalServerErrorResponse,
  ApiNotAcceptableResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiQuery,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
  getSchemaPath
} from "@nestjs/swagger";
import { IsIn, IsOptional } from "class-validator";
import type express from "express";

import {
  HasBearerGuard,
  HasDataPartitionGuard,
  errorMessageSchema,
  partitionPattern,
  patternString,
  webSocketSessionTerminatedSchema
} from "../ControllerUtils";
import CypherController, { CypherQueryDto, cypherDoc, cypherOk } from "../cypher.module/Cypher.handler";
import SparqlController, { SparqlQueryDto, sparqlDoc, sparqlOk } from "../sparql.module/Sparql.handler";
import type { SparqlRdfFormat } from "../sparql.module/SparqlEngine";

export const GRAPH_LANGUAGES = ["cypher", "sparql"] as const;
export type GraphLanguage = (typeof GRAPH_LANGUAGES)[number];

export class CypherGraphQueryDto extends CypherQueryDto {
  @ApiProperty({ enum: ["cypher"], example: "cypher" })
  @IsIn(["cypher"])
  language!: "cypher";
}

export class SparqlGraphQueryDto extends SparqlQueryDto {
  @ApiProperty({ enum: ["sparql"], example: "sparql" })
  @IsIn(["sparql"])
  language!: "sparql";
}

/** Union body: `language` picks the dialect; the remaining fields are the dialect's own. */
export class GraphQueryDto extends CypherQueryDto {
  @ApiProperty({ enum: GRAPH_LANGUAGES, example: "cypher" })
  @IsIn([...GRAPH_LANGUAGES])
  language!: GraphLanguage;

  @ApiProperty({ required: false, enum: ["json", "turtle", "jsonld"], description: "sparql only" })
  @IsOptional()
  @IsIn(["json", "turtle", "jsonld"])
  format?: SparqlRdfFormat;
}

const cypher = new CypherController();
const sparql = new SparqlController();

@Controller("query")
@ApiTags("Query")
@ApiBearerAuth("HTTPBearer")
@UseGuards(HasBearerGuard("jwt"))
@ApiHeader({
  name: "data-partition-id",
  description: "Data partition id (ex. 'osdu')",
  required: true,
  schema: { type: "string", example: "osdu", pattern: patternString(partitionPattern) }
})
@UseGuards(HasDataPartitionGuard())
@ApiExtraModels(CypherGraphQueryDto, SparqlGraphQueryDto)
@ApiUnauthorizedResponse(errorMessageSchema("Unauthorized", 401))
@ApiForbiddenResponse(errorMessageSchema("Forbidden", 403))
@ApiNotAcceptableResponse(errorMessageSchema("Not acceptable response", 406))
@ApiTooManyRequestsResponse(errorMessageSchema("Too many requests", 429))
@ApiGoneResponse(webSocketSessionTerminatedSchema())
@ApiInternalServerErrorResponse(errorMessageSchema("Unknown Error", 500))
@ApiDefaultResponse(errorMessageSchema("Unknown Error", 500))
export default class GraphQueryController {
  @Post("graph")
  @HttpCode(200)
  @ApiOperation({
    summary: "Run a graph query over a dataspace (openCypher or SPARQL, read-only)",
    description:
      "Evaluate a graph query against the RESQML/ETP graph of one dataspace. `language` selects the dialect: " +
      "**cypher** for property-graph traversal (connectivity, lineage, variable-length paths), **sparql** for " +
      "standards-based RDF queries over the same triples the `/rdf` serializations emit. The dataspace subgraph is " +
      "fetched once via ETP Discovery and evaluated in-memory. `/graphql` remains the typed record-retrieval endpoint.\n\n" +
      `### cypher — ${cypherDoc.summary}\n${cypherDoc.description ?? ""}\n\n` +
      `### sparql — ${sparqlDoc.summary}\n${sparqlDoc.description ?? ""}`
  })
  @ApiQuery({
    name: "format",
    required: false,
    enum: ["json", "turtle", "jsonld"],
    description: "sparql: serialization for CONSTRUCT/DESCRIBE results (overridden by the body `format`)."
  })
  @ApiBody({
    schema: {
      oneOf: [{ $ref: getSchemaPath(CypherGraphQueryDto) }, { $ref: getSchemaPath(SparqlGraphQueryDto) }],
      discriminator: { propertyName: "language" }
    },
    examples: {
      cypher: {
        value: {
          language: "cypher",
          dataspaceUri: "eml:///dataspace('demo/drogon')",
          query: "MATCH (g:IjkGridRepresentation)-[*1..3]-(x) RETURN g, x LIMIT 50"
        }
      },
      sparql: {
        value: {
          language: "sparql",
          dataspaceUri: "eml:///dataspace('demo/drogon')",
          query: "SELECT ?grid ?name WHERE { ?grid a rddmst:resqml20.IjkGridRepresentation ; rdfs:label ?name } LIMIT 50"
        }
      }
    }
  })
  @ApiOkResponse({
    description: `cypher: ${cypherOk.description}\n\nsparql: ${sparqlOk.description}`,
    schema: {
      oneOf: [
        (cypherOk as { schema?: Record<string, unknown> }).schema ?? {},
        (sparqlOk as { schema?: Record<string, unknown> }).schema ?? {}
      ]
    }
  })
  @ApiBadRequestResponse(errorMessageSchema("Syntax error or unsupported construct", 400))
  public async run(
    @Body() body: GraphQueryDto,
    @Query("format") formatParam?: SparqlRdfFormat,
    @Req() request?: express.Request
  ): Promise<unknown> {
    // The global pipe skips undefined properties, so an absent `language`
    // would otherwise fall through to one dialect by accident.
    if (!GRAPH_LANGUAGES.includes(body.language)) {
      throw new BadRequestException({
        description: `language must be one of: ${GRAPH_LANGUAGES.join(", ")}`
      });
    }
    if (body.language === "sparql") {
      return sparql.runSparql(body as unknown as SparqlQueryDto, formatParam, request);
    }
    return cypher.runCypher(body, request);
  }
}
