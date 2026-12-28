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

import {
  Controller,
  Get,
  InternalServerErrorException,
  Req,
  Res
} from "@nestjs/common";
import type express from "express";

import {
  ApiDefaultResponse,
  ApiInternalServerErrorResponse,
  ApiNotAcceptableResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiTags,
  ApiTooManyRequestsResponse
} from "@nestjs/swagger";

import {
  applyDeprecatedRouteHeaders,
  errorMessageSchema,
  getSchemasForType,
  patternString,
  splitRequestUrl,
  swaggerServers
} from "../ControllerUtils";

import {
  etpServerHost,
  etpServerPath,
  etpServerPort,
  etpServerProtocol
} from "../../common/config";

import { getRegisteredTypes, getTargetKind } from "../../jsonTypes/registerConverter";

import http from "http";
import https from "https";

import fs from "fs";
import * as child_process from "child_process";

export interface ClientInfo {
  groupId: string;
  artifactId: string;
  version: string;
  commitId: string;
  commitTime: string;
  buildTime?: string;
}

/**
 * Collect service build identity (package + git) for `GET /info` (and its
 * deprecated alias `/health/info`). Build identity is injected at container-build time
 * via env vars using the SAME names as open-etp-server (GIT_COMMIT_HASH /
 * GIT_COMMIT_TIMESTAMP / BUILD_TIME) so client and server report their build
 * the same way. GitLab-native vars (CI_COMMIT_SHA / CI_COMMIT_TIMESTAMP) are
 * accepted as a fallback, and a runtime `git` lookup covers local dev checkouts.
 */
export function collectClientInfo(): ClientInfo {
  const groupId = "org.opengroup.osdu";

  // get info from package.json
  const packageJson = JSON.parse(fs.readFileSync("./package.json", "utf8"));
  const version = packageJson.version;
  const artifactId = packageJson.name;

  let commitId =
    process.env.GIT_COMMIT_HASH || process.env.CI_COMMIT_SHA || "unknown";
  let commitTime =
    process.env.GIT_COMMIT_TIMESTAMP ||
    process.env.CI_COMMIT_TIMESTAMP ||
    "unknown";
  const buildTime = process.env.BUILD_TIME || "unknown";

  if (commitId === "unknown" || commitTime === "unknown") {
    // get commit info from Git (local dev fallback)
    try {
      if (commitId === "unknown") {
        commitId = child_process
          .execSync("git rev-parse HEAD")
          .toString()
          .trim();
      }
      if (commitTime === "unknown") {
        commitTime = child_process
          .execSync("git log -1 --format=%ci")
          .toString()
          .trim();
      }
    } catch (e) {
      //Nothing
    }
  }

  return {
    groupId,
    artifactId,
    version,
    commitId,
    commitTime,
    buildTime
  };
}

/**
 * The one handler body behind `GET /info` and its deprecated alias
 * `GET /health/info`: both routes return exactly this.
 */
export const serviceInfo = (): Promise<ClientInfo> =>
  new Promise<ClientInfo>(resolve => {
    try {
      resolve(collectClientInfo());
    } catch (e) {
      throw new InternalServerErrorException({
        description: "Unknown Server Error"
      });
    }
  });

/**
 * Date `GET /health/info` was deprecated in favour of the service-root
 * `GET /info` (4475aeae), the path OSDU platform checks expect on every DDMS.
 */

/** Registered EnergyML → OSDU type converters (`GET /info?include=converters`). */
export const registeredConverters = (): { count: number; types: { sourceType: string; targetKind: string }[] } => {
  const types: string[] = getRegisteredTypes();
  return {
    count: types.length,
    types: types.map(t => ({
      sourceType: t,
      targetKind: getTargetKind(t) ?? "unknown"
    }))
  };
};

/**
 * The ETP backend's `.well-known/etp-server-capabilities` document
 * (`GET /info?include=capabilities`): supported protocols / endpoint
 * capabilities, so a caller can discover what the connected server can do
 * without opening a session. Older servers negotiate fewer protocols; routes
 * needing an unsupported one return 501.
 */
export const etpServerCapabilities = (): Promise<unknown> => {
  return new Promise((resolve, reject) => {
    try {
      const prot = etpServerProtocol === "wss" ? https : http;
      const url = `${etpServerProtocol === "wss" ? "https" : "http"
        }://${etpServerHost}:${etpServerPort}${etpServerPath}/.well-known/etp-server-capabilities?GetVersion=etp12.energistics.org`;
      const req = prot
        .get(url, response => {
          const chunks: Buffer[] = [];
          response.on("data", (c: Buffer) => chunks.push(c));
          response.on("end", () => {
            if (
              response.statusCode !== 200 &&
              response.statusCode !== 301
            ) {
              reject(
                new InternalServerErrorException({
                  description: "Server not available"
                })
              );
              return;
            }
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch (e) {
              reject(
                new InternalServerErrorException({
                  description: "Invalid capabilities response from ETP backend"
                })
              );
            }
          });
        })
        .on("error", () => {
          // Must reject, not throw: this callback runs on a later event-loop
          // tick outside the Promise executor's try/catch.
          reject(
            new InternalServerErrorException({
              description: "Server not available"
            })
          );
        });
      req.end();
    } catch (e) {
      throw new InternalServerErrorException({
        description: "Unknown Server Error"
      });
    }
  });
};

const HEALTH_INFO_DEPRECATED_AT = new Date("2026-10-22T00:00:00Z");

export class ClientInfoDto {
  @ApiProperty({
    name: "groupId",
    example: "org.opengroup.osdu",
    maxLength: 2048,
    pattern: patternString(/^[0-9a-zA-Z.]+$/)
  })
  groupId!: string;
  @ApiProperty({
    name: "artifactId",
    example: "@osdu/open-etp-client",
    maxLength: 2048,
    pattern: patternString(/^[0-9a-zA-Z@\-/]+$/)
  })
  artifactId!: string;
  @ApiProperty({
    name: "version",
    example: "1.3.0",
    maxLength: 2048,
    pattern: patternString(/^[0-9.]+$/)
  })
  version!: string;
  @ApiProperty({
    name: "commitId",
    example: "26e4115",
    maxLength: 2048,
    pattern: patternString(/^[0-9a-fA-F]+$/)
  })
  commitId!: string;
  @ApiProperty({
    name: "commitTime",
    example: "2026-09-22T08:40:14+02:00",
    maxLength: 2048,
    pattern: patternString(/^[0-9a-zA-Z +\-:]+$/)
  })
  commitTime!: string;
  @ApiProperty({
    name: "buildTime",
    example: "2026-09-22T06:49:22Z",
    maxLength: 2048,
    pattern: patternString(/^[0-9a-zA-Z +\-:]+$/)
  })
  buildTime!: string;
}

/**
 * Class for checking service health
 *
 * @export
 * @class HealthAPI
 */
@ApiTags("Health")
@ApiNotFoundResponse(errorMessageSchema("Not found", 404))
@ApiNotAcceptableResponse(errorMessageSchema("Not acceptable response", 406))
@ApiTooManyRequestsResponse(errorMessageSchema("Too many request", 429))
@ApiDefaultResponse(errorMessageSchema(`Unknown Error`, 500))
@Controller("health")
export default class HealthAPI {
  /**
   * Checking service readiness and access to underlying data repository
   *
   * @memberof HealthAPI
   */
  @Get("readiness")
  @ApiOkResponse({ description: "Success", type: Boolean })
  @ApiInternalServerErrorResponse(errorMessageSchema("Unknown Error"))
  @ApiOperation({
    summary: "Check readiness (ETP backend connectivity).",
    description: `Returns true if the underlying ETP WebSocket server is reachable and accepting connections. Returns 500 if the ETP server cannot be contacted.\n\n**Use case**: Kubernetes readiness probe - the pod is removed from service endpoints while the ETP backend is unreachable.`,
    security: [],
    servers: swaggerServers
  })
  public IsReady(): Promise<boolean> {
    return new Promise((resolve, reject) => {
      try {
        const prot = etpServerProtocol === "wss" ? https : http;
        const url = `${etpServerProtocol === "wss" ? "https" : "http"
          }://${etpServerHost}:${etpServerPort}${etpServerPath}/.well-known/etp-server-capabilities?GetVersion=etp12.energistics.org`;
        const req = prot
          .get(url, response => {
            // Drain the unused body so the socket is released back to the pool.
            response.resume();
            if (response.statusCode === 200 || response.statusCode === 301) {
              resolve(true);
            } else {
              // Must reject, not throw: this callback runs on a later event-loop
              // tick outside the Promise executor's try/catch and outside Nest's
              // request context, so a throw here would crash the process.
              reject(
                new InternalServerErrorException({
                  description: "Server not available"
                })
              );
            }
          })
          .on("error", () => {
            reject(
              new InternalServerErrorException({
                description: "Server not available"
              })
            );
          });
        req.end();
      } catch (e) {
        throw new InternalServerErrorException({
          description: "Unknown Server Error"
        });
      }
    });
  }

  /**
   * Checking service liveness
   *
   * @memberof HealthAPI
   */
  @Get("liveness")
  @ApiOkResponse({ description: "Success", type: Boolean })
  @ApiInternalServerErrorResponse(errorMessageSchema("Unknown Error"))
  @ApiOperation({
    summary: "Check liveness of the REST process.",
    description: `Returns true immediately - confirms the NestJS process is alive. Does not verify ETP backend connectivity (use \`/health/readiness\` for that).\n\n**Use case**: Kubernetes liveness probe - the pod is restarted if this endpoint stops responding.`,
    security: [],
    servers: swaggerServers
  })
  public IsLive(): Promise<boolean> {
    return new Promise(resolve => {
      try {
        resolve(true);
      } catch (e) {
        throw new InternalServerErrorException({
          description: "Unknown Server Error"
        });
      }
    });
  }

  /**
   * Deprecated alias of `GET /info`: same payload, plus `Deprecation` and
   * `Link rel="successor-version"` headers pointing at the successor.
   *
   * @memberof HealthAPI
   */
  @Get("info")
  @ApiOkResponse({
    description: "Success",
    schema: getSchemasForType(ClientInfoDto)
  })
  @ApiNotFoundResponse(errorMessageSchema("Not found", 404))
  @ApiInternalServerErrorResponse(errorMessageSchema("Unknown Error"))
  @ApiOperation({
    deprecated: true,
    summary: "Deprecated → use GET /info (server version and build metadata)",
    description: `**Deprecated since M28.** Use [\`GET /info\`](#/Health/InfoAPI_Info) at the service root instead; it returns the same payload and is the path OSDU platform checks expect on every DDMS. Kept for M26 (0.29) clients and removed in the release after M28. Responses carry a \`Deprecation\` header and a \`Link: <…/info>; rel="successor-version"\` header pointing at the successor.`,
    security: [],
    servers: swaggerServers
  })
  public Info(
    @Req() request?: express.Request,
    @Res({ passthrough: true }) response?: express.Response
  ): Promise<ClientInfo> {
    const [path] = splitRequestUrl(request);
    applyDeprecatedRouteHeaders(
      response,
      HEALTH_INFO_DEPRECATED_AT,
      path.replace(/\/health\/info$/, "/info")
    );
    return serviceInfo();
  }
}
