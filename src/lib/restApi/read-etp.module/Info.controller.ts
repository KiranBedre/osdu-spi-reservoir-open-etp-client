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

import { Controller, Get, Query } from "@nestjs/common";

import {
  ApiDefaultResponse,
  ApiInternalServerErrorResponse,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags
} from "@nestjs/swagger";

import { errorMessageSchema, getSchemasForType, swaggerServers } from "../ControllerUtils";

import { ClientInfo, ClientInfoDto, etpServerCapabilities, registeredConverters, serviceInfo } from "./Health.controller";

/**
 * Service-root `/info` endpoint.
 *
 * The OSDU platform QA checks expect every DDMS to expose
 * `GET /api/<service>/<version>/info` (no token required) returning build
 * metadata. This is the canonical route; `/health/info` is its deprecated
 * alias and delegates to the same `serviceInfo()`.
 *
 * @export
 * @class InfoAPI
 */
@ApiTags("Health")
@ApiDefaultResponse(errorMessageSchema(`Unknown Error`, 500))
@Controller()
export default class InfoAPI {
  /**
   * Return service version and build metadata.
   *
   * @memberof InfoAPI
   */
  @Get("info")
  @ApiOkResponse({
    description: "Success",
    schema: getSchemasForType(ClientInfoDto)
  })
  @ApiInternalServerErrorResponse(errorMessageSchema("Unknown Error"))
  @ApiOperation({
    summary: "Get server version and build metadata.",
    description: `Returns package name, version, git commit hash, commit time, and build time from package.json and git. No authentication required. Use for deployment verification, client compatibility checks, and diagnostics.\n\n**include** (comma-separated) adds optional sections:\n- \`capabilities\` — the ETP backend's \`.well-known/etp-server-capabilities\` document (supported protocols / endpoint capabilities), so a client can skip routes that would answer 501 on an older store. 500 if the backend cannot be contacted.\n- \`converters\` — every EnergyML → OSDU type converter registered in this build (\`sourceType\`, \`targetKind\`); these back the \`$format=osdu\` projections, the manifest builder and the \`/wells/*\` import lanes.`,
    security: [],
    servers: swaggerServers
  })
  @ApiQuery({
    name: "include",
    required: false,
    description: "Optional sections to add: `capabilities`, `converters` (comma-separated).",
    schema: { type: "string", example: "capabilities,converters" }
  })
  public async Info(@Query("include") include?: string): Promise<ClientInfo & { capabilities?: unknown; converters?: unknown }> {
    const info: ClientInfo & { capabilities?: unknown; converters?: unknown } = await serviceInfo();
    const wanted = new Set((include ?? "").split(",").map(x => x.trim()).filter(Boolean));
    if (wanted.has("capabilities")) info.capabilities = await etpServerCapabilities();
    if (wanted.has("converters")) info.converters = registeredConverters();
    return info;
  }
}
