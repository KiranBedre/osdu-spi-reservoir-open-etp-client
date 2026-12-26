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
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  InternalServerErrorException,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards
} from "@nestjs/common";

import {
  ApiBearerAuth,
  ApiBody,
  ApiHeader,
  ApiAcceptedResponse,
  ApiDefaultResponse,
  ApiForbiddenResponse,
  ApiGoneResponse,
  ApiInternalServerErrorResponse,
  ApiNoContentResponse,
  ApiNotAcceptableResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiQuery,
  ApiTags,
  ApiTooManyRequestsResponse
} from "@nestjs/swagger";

import {
  ArrayMaxSize,
  IsArray,
  Matches,
  MaxLength,
  IsOptional,
  IsObject,
  IsString,
  IsNotEmpty,
  IsBoolean,
  IsIn,
  IsInt,
  Min,
  ValidateNested
} from "class-validator";
import { Type } from "class-transformer";

import express from "express";

import {
  DataValue,
  Energistics,
  EtpUri,
  ResqmlClient
} from "../../client/ResqmlClient";

import Logging from "../../common/Logging";
const logger = Logging.getLogger("EtpClient");

import {
  FindInDataSpaceParams,
  HasDataPartitionGuard,
  HasBearerGuard,
  alphaSpaceSchema,
  createSession,
  dataspaceNamePattern,
  errorMessageSchema,
  extractDataPartitionId,
  extractToken,
  extractUserInfo,
  getSchemasForType,
  httpErrorFromEtpError,
  OptionalParseBoolPipe,
  patternString,
  requireProtocol,
  swaggerServers,
  partitionPattern,
  webSocketSessionTerminatedSchema
} from "../ControllerUtils";

import {
  DataspaceDto as DataspaceInfoDto,
  dataspacePathPattern,
  dataspaceUriPattern,
  toJSonDataspace
} from "../read-etp.module/Resource.controller";

import { EtpDataValue } from "../../common/EtpTypes";
import {
  bindCollaboration,
  describeCollaboration,
  PwsError
} from "./CollaborationProject.service";
import {
  computeJobQueue,
  ComputeJobView
} from "../compute-jobs.module/ComputeJobQueue";
import {
  copyDataspaceRemote,
  RemoteCopyDirection,
  RemoteCopyResult,
  resolveRemoteStore
} from "./RemoteDataspaceCopy";

/**
 * Store-to-store copy options of `POST /dataspaces/{id}/clone`. When present,
 * the path parameter names the dataspace on *this* store and `DataspaceId` the
 * dataspace on the remote store; `Direction` says which way the content flows.
 */
export class RemoteCopyDto {
  @ApiProperty({
    name: "Store",
    description:
      "Name of the remote open-etp-server, as configured in the gateway's RDMS_REMOTE_TARGETS",
    type: "string",
    example: "backup",
    maxLength: 256,
    pattern: "^[A-Za-z0-9_.-]+$"
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  @Matches(/^[A-Za-z0-9_.-]+$/)
  Store!: string;

  @ApiProperty({
    name: "Direction",
    description:
      "`to`: export the local dataspace {dataspaceId} into DataspaceId on the remote store. `from`: import the remote DataspaceId into the local {dataspaceId}.",
    enum: ["to", "from"],
    default: "to",
    required: false
  })
  @IsOptional()
  @IsIn(["to", "from"])
  Direction?: RemoteCopyDirection;

  @ApiProperty({
    name: "CreateTarget",
    description:
      "Create the target dataspace when it does not exist yet. Defaults to false (a missing target answers 412).",
    type: "boolean",
    default: false,
    required: false
  })
  @IsOptional()
  @IsBoolean()
  CreateTarget?: boolean;

  @ApiProperty({
    name: "TimeoutMs",
    description:
      "Store-side timeout (ms) for connecting to and streaming from the source store. Defaults to the store's own default (10000).",
    type: "integer",
    minimum: 1,
    example: 60000,
    required: false
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  TimeoutMs?: number;

  @ApiProperty({
    name: "Async",
    description:
      "Run the copy as a background job: the route answers 202 with a job descriptor to poll on GET /jobs/{id}. Defaults to false.",
    type: "boolean",
    default: false,
    required: false
  })
  @IsOptional()
  @IsBoolean()
  Async?: boolean;
}

export class CollaborationBindDto {
  @ApiProperty({
    name: "project",
    description:
      "Id of an existing `master-data--CollaborationProject` record (PWS). Omitted: the project bound to the dataspace, or a deterministic project derived from the dataspace name is resolved / created.",
    type: "string",
    example: "osdu:master-data--CollaborationProject:4f9c2c7a-5a1e-5f3c-9d2a-6e4b1c2d3e4f",
    required: false,
    maxLength: 1024
  })
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  @Matches(/^[\w\-.]+:master-data--CollaborationProject:[\w\-.]+$/)
  project?: string;

  @ApiProperty({
    name: "uris",
    description:
      "ETP object URIs of the dataspace to add to the project (default: every object of the dataspace).",
    type: "array",
    items: { type: "string", maxLength: 2048 },
    required: false,
    maxItems: 10000
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10000)
  @IsString({ each: true })
  @MaxLength(2048, { each: true })
  uris?: string[];

  @ApiProperty({
    name: "membership",
    description:
      "`trusted`: the objects must already be in the OSDU catalog; their records are *assigned* to the project (`POST /api/pws/v1/projects/{id}/resources`), nothing is written. `wip`: the objects are ingested into Storage under the project namespace (`x-collaboration: id=<Namespace>,application=rddms`) and show up as WIP resources until published through PWS.",
    type: "string",
    enum: ["trusted", "wip"],
    example: "wip"
  })
  @IsIn(["trusted", "wip"])
  membership!: "trusted" | "wip";
}

export class DataspaceDto {
  @ApiProperty({
    name: "DataspaceId",
    description: "Name of dataspace",
    type: "string",
    example: "demo/drogon",
    maxLength: 2048,
    pattern: patternString(dataspaceNamePattern)
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  @Matches(dataspaceNamePattern)
  DataspaceId!: string;

  @ApiProperty({
    name: "Path",
    description: "Path of dataspace",
    type: "string",
    example: "demo/drogon",
    maxLength: 2048,
    required: false,
    pattern: patternString(dataspacePathPattern)
  })
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  @Matches(dataspaceNamePattern)
  Path?: string;

  @ApiProperty({
    name: "CustomData",
    description: "Additional data",
    example: { project: "Drogon", discipline: "Reservoir" },
    type: "object",
    required: false,
    additionalProperties: alphaSpaceSchema
  } as any)
  @IsOptional()
  @IsObject()
  CustomData?: any;

  @ApiProperty({
    name: "Remote",
    description:
      "Only for POST /dataspaces/{id}/clone: copy between this store and a remote open-etp-server instead of cloning locally",
    type: () => RemoteCopyDto,
    required: false
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => RemoteCopyDto)
  Remote?: RemoteCopyDto;
}

/** Body of `PATCH /dataspaces/{id}/info`. */
export class DataspaceCustomDataDto {
  @ApiProperty({
    name: "CustomData",
    description:
      "Custom data entries to set. Merged into the existing custom data, or replacing it entirely with ?override=true",
    example: { owners: ["data.default.owners@osdu.example.com"], stage: "QC" },
    type: "object",
    additionalProperties: alphaSpaceSchema
  } as any)
  @IsObject()
  CustomData!: Record<string, unknown>;
}

const partitionId = process.env.DATA_PARTITION_ID ?? "data-partition-id";

/**
 * Creation and deletion of dataspaces
 *
 * @export
 * @class DataspaceMutationsAPI
 */
@ApiBearerAuth("HTTPBearer")
@UseGuards(HasBearerGuard("jwt"))
@ApiHeader({
  name: "data-partition-id",
  description: "Data partition id (ex. 'osdu')",
  schema: {
    type: "string",
    example: partitionId,
    maxLength: 1048,
    pattern: patternString(partitionPattern)
  }
})
@UseGuards(HasDataPartitionGuard())
@ApiTags("Write")
@ApiForbiddenResponse(errorMessageSchema("Forbidden", 403))
@ApiNotFoundResponse(errorMessageSchema("Not found", 404))
@ApiNotAcceptableResponse(errorMessageSchema("Not acceptable response", 406))
@ApiTooManyRequestsResponse(errorMessageSchema("Too many request", 429))
@ApiGoneResponse(webSocketSessionTerminatedSchema())
@ApiInternalServerErrorResponse(errorMessageSchema(`Unknown Error`, 500))
@ApiDefaultResponse(errorMessageSchema(`Unknown Error`, 500))
@Controller("dataspaces")
export default class DataspaceMutationsAPI {
  /**
   * Create a new dataspace
   *
   * @memberof DataspaceMutationsAPI
   */
  @Post("")
  @HttpCode(200)
  @ApiOperation({
    summary: "Create new dataspaces",
    description: `Create one or more new dataspaces. Use path-style names (e.g., \`projectA/Scenario1\`) for organization.\n\n**CustomData**: Attach OSDU-relevant metadata (viewers, owners, legal tags) as key-value pairs. These are stored as ETP resource custom data and used during manifest generation.`,
    servers: swaggerServers
  })
  @ApiBody({
    description: "JSON array of Dataspace description",
    schema: {
      type: "array",
      maxItems: 10000,
      items: getSchemasForType(DataspaceDto)
    },
    examples: {
      "new scenario description": {
        value: [
          {
            DataspaceId: "projectA/Scenario1",
            Path: "projectA/Scenario1",
            CustomData: {
              viewers: ["data.default.viewers@osdu.example.com"],
              owners: ["data.default.owners@osdu.example.com"],
              legaltags: ["osdu-ReservoirDDMS-Legal-Tag"],
              otherRelevantDataCountries: ["US", "UK"],
              key: "value"
            }
          }
        ]
      }
    }
  })
  @ApiOkResponse({
    description: "Success",
    schema: {
      type: "array",
      maxItems: 1000,
      items: {
        type: "string",
        maxLength: 2048,
        pattern: patternString(dataspaceUriPattern)
      }
    }
  })
  public async PostDataspace(
    @Body() requestBody: DataspaceDto[],
    @Req() request?: express.Request
  ): Promise<string[]> {
    if (!Array.isArray(requestBody)) {
      throw new BadRequestException({
        description: "Invalid request body: expected an array of dataspaces"
      });
    }
    if (
      requestBody.some(
        item => typeof item !== "object" || item === null || Array.isArray(item)
      )
    ) {
      throw new BadRequestException({
        description: "Each element must be a valid dataspace object"
      });
    }
    if (
      requestBody.some(d => !d.DataspaceId || typeof d.DataspaceId !== "string")
    ) {
      throw new BadRequestException({
        description: "Each element must have a non-empty DataspaceId string"
      });
    }
    if (
      requestBody.some(
        d =>
          d.CustomData !== undefined &&
          (typeof d.CustomData !== "object" ||
            d.CustomData === null ||
            Array.isArray(d.CustomData))
      )
    ) {
      throw new BadRequestException({
        description: "Each element's CustomData must be a plain object"
      });
    }
    let c: ResqmlClient | undefined = undefined;
    try {
      const dataspaces: Energistics.Etp.v12.Datatypes.Object.Dataspace[] =
        requestBody.map(d => {
          const uri = EtpUri.createDataSpaceUri(d.DataspaceId).uri;
          const customData = new Map<string, DataValue>();
          if (d.CustomData) {
            for (const e in d.CustomData) {
              customData.set(e, EtpDataValue.fromUnknown(d.CustomData[e]));
            }
          }
          return {
            uri,
            path: d.Path ?? d.DataspaceId,
            customData,
            storeLastWrite: BigInt(Date.now()),
            storeCreated: BigInt(Date.now())
          };
        });
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request)
      );
      const projects = await c.createDataspaces(dataspaces);
      if (!projects) {
        throw new InternalServerErrorException("Unable to create Dataspaces");
      }
      await c.closeSession();
      logger.info("Dataspace(s) created successfully:", {
        dataspaces: dataspaces.map(d => d.uri)
      });
      return dataspaces.map(d => d.uri);
    } catch (err) {
      await c?.closeSession();
      logger.error("Error creating dataspaces:", err);
      throw httpErrorFromEtpError(err);
    }
  }

  /**
   * Duplicate a dataspace
   *
   * @memberof DataspaceMutationsAPI
   */
  @Post(":dataspaceId/clone")
  @HttpCode(200)
  @ApiOperation({
    summary: "Clone (duplicate) a dataspace, copy its content into an existing one, or copy it to/from a remote store",
    description: `Create a copy of an existing dataspace with all its objects and arrays. Useful for creating scenario branches or snapshots.\n\n**Prerequisites**:\n- The source dataspace is locked for the clone. Because the copy shares array data by reference, the store keeps the source locked for as long as the clone exists; unlock it (\`DELETE /dataspaces/{id}/lock\`) once the clone has been deleted.\n- The target dataspace (DataspaceId) must not already exist, unless \`intoExisting=true\`.\n\n**Object identity**: By default the clone is a server-side deep copy that **reuses the source object UUIDs**. The two dataspaces are independent stores, so editing the clone never affects the source - but the copied objects keep the *same identity* as the originals. That is fine for isolated sandbox/scenario work, but the shared UUIDs collide if the clone is later merged back or re-ingested into OSDU (the manifest builder derives each OSDU record id from the object UUID).\n\n**?reidentify** (default \`false\`): when set to \`true\`, after the copy every object in the clone is rewritten with brand new UUIDs, remapping the object's own identity, all of its Data Object References (DORs) and its array paths, and re-associating the arrays. Use \`reidentify=true\` when you need an independently publishable / re-ingestable copy. Leave it \`false\` (the default) for a fast snapshot that stays linked in identity to the source.\n\n**?intoExisting** (default \`false\`): when \`true\` the target dataspace \`DataspaceId\` must already exist and the source content is **imported into it** (objects keep their UUIDs, arrays are copied by reference, \`Path\`/\`CustomData\` of the body are ignored). The answer is then an object with the record count of the target instead of the bare target URI. \`reidentify\` is not supported together with \`intoExisting\`. Because the content is imported by reference, the server keeps the **source locked** for as long as the target exists; unlock it (\`DELETE /dataspaces/{id}/lock\`) after the target has been deleted.\n\n**Remote** (store-to-store copy): when the body carries a \`Remote\` object the dataspace is copied between this store and the named remote open-etp-server (\`Remote.Store\`, one of the gateway's \`RDMS_REMOTE_TARGETS\`) with the store's \`DataspaceOSDU\` protocol. \`{dataspaceId}\` is the dataspace on *this* store and \`DataspaceId\` the dataspace on the remote store; \`Remote.Direction\` \`to\` (default) exports, \`from\` imports. An export is pushed by this store (\`CopyDataspaceToRemote\`), falling back to the remote store pulling from this one (\`CopyDataspaceFromRemote\`, via \`RDMS_ETP_PEER_URL\`) when either store cannot push; an import is always pulled by this store. The answer's \`mode\` tells which one ran. The stores connect to each other directly and stream the objects and arrays as a full copy (new storage, no shared arrays, no lock left behind, UUIDs preserved). The target dataspace must be **empty**; it is created when \`Remote.CreateTarget=true\`, otherwise a missing target answers 412. The caller's bearer token is forwarded to both stores, so the same identity must be entitled on each. \`reidentify\`/\`intoExisting\` and \`Path\`/\`CustomData\` do not apply. With \`Remote.Async=true\` the route answers **202** with a compute job (poll \`GET /jobs/{id}\`). A store that does not implement the message answers 501.\n\n**Note**: This is a server-side deep copy via ETP - no object or array data is transferred through the REST layer (re-identification streams array bytes through the gateway).`,
    servers: swaggerServers
  })
  @ApiBody({
    description: "New Dataspace description",
    schema: getSchemasForType(DataspaceDto),
    examples: {
      "New Scenario description": {
        value: {
          DataspaceId: "projectA/Scenario2",
          Path: "projectA/Scenario2",
          CustomData: {
            viewers: ["data.default.viewers@osdu.example.com"],
            owners: ["data.default.owners@osdu.example.com"],
            legaltags: ["osdu-ReservoirDDMS-Legal-Tag"],
            otherRelevantDataCountries: ["US", "UK"],
            key: "value"
          }
        }
      },
      "Export to a remote store": {
        value: {
          DataspaceId: "projectA/Scenario1",
          Remote: { Store: "backup", Direction: "to", CreateTarget: true }
        }
      },
      "Import from a remote store (background job)": {
        value: {
          DataspaceId: "projectA/Scenario1",
          Remote: {
            Store: "backup",
            Direction: "from",
            CreateTarget: true,
            TimeoutMs: 600000,
            Async: true
          }
        }
      }
    }
  })
  @ApiOkResponse({
    description:
      "Success: the new dataspace URI (string), with intoExisting=true a summary object, or with Remote a remote-copy summary",
    schema: {
      oneOf: [
        {
          type: "string",
          maxLength: 2048,
          pattern: patternString(dataspaceUriPattern)
        },
        {
          type: "object",
          properties: {
            status: { type: "string", example: "ok" },
            sourceDataspace: { type: "string", example: "demo/drogon" },
            targetDataspace: { type: "string", example: "sandbox/drogon-copy" },
            recordCount: {
              type: "integer",
              description: "Number of data objects in the target dataspace after the copy",
              example: 346
            }
          }
        },
        {
          type: "object",
          properties: {
            status: { type: "string", example: "ok" },
            direction: { type: "string", enum: ["to", "from"] },
            remote: { type: "string", example: "backup" },
            sourceDataspace: { type: "string", example: "demo/drogon" },
            targetDataspace: { type: "string", example: "demo/drogon" },
            mode: {
              type: "string",
              enum: ["push", "pull"],
              description:
                "push: the source store sent the data (CopyDataspaceToRemote); pull: the target store fetched it (CopyDataspaceFromRemote)"
            },
            tables: {
              type: "array",
              maxItems: 1000,
              items: { type: "string", maxLength: 256 },
              description: "Store tables streamed by the receiving store"
            },
            recordCount: {
              type: "integer",
              description: "Number of data objects in the target dataspace after the copy",
              example: 346
            }
          }
        }
      ]
    }
  })
  @ApiAcceptedResponse({
    description:
      "Remote.Async=true: the copy runs as a background job; poll GET /jobs/{id}",
    schema: {
      type: "object",
      properties: {
        id: { type: "string", format: "uuid" },
        type: { type: "string", example: "dataspace-remote-copy" },
        status: { type: "string", example: "queued" }
      }
    }
  })
  @ApiQuery({
    name: "intoExisting",
    required: false,
    type: Boolean,
    description:
      "When true, import the source content into the already existing dataspace named by DataspaceId instead of creating it. Defaults to false."
  })
  @ApiQuery({
    name: "reidentify",
    required: false,
    type: Boolean,
    description:
      "When true, mint new UUIDs for every object in the clone and remap all references/arrays so the copy is an independent, re-ingestable dataset. Defaults to false (the clone reuses the source object UUIDs)."
  })
  public async CloneDataspace(
    @Param() params: FindInDataSpaceParams,
    @Body() requestBody: DataspaceDto,
    @Query("reidentify", OptionalParseBoolPipe) reidentify = false,
    @Query("intoExisting", OptionalParseBoolPipe) intoExisting = false,
    @Req() request?: express.Request,
    @Res({ passthrough: true }) response?: express.Response
  ): Promise<
    | string
    | {
        status: string;
        sourceDataspace: string;
        targetDataspace: string;
        recordCount: number;
      }
    | RemoteCopyResult
    | ComputeJobView
  > {
    if (
      typeof requestBody !== "object" ||
      requestBody === null ||
      Array.isArray(requestBody)
    ) {
      throw new BadRequestException({
        description: "Request body must be a dataspace object"
      });
    }
    if (
      !requestBody.DataspaceId ||
      typeof requestBody.DataspaceId !== "string"
    ) {
      throw new BadRequestException({
        description: "DataspaceId is required"
      });
    }
    if (
      requestBody.CustomData !== undefined &&
      (typeof requestBody.CustomData !== "object" ||
        requestBody.CustomData === null ||
        Array.isArray(requestBody.CustomData))
    ) {
      throw new BadRequestException({
        description: "CustomData must be a plain object"
      });
    }
    if (requestBody.Remote) {
      if (reidentify || intoExisting) {
        throw new BadRequestException({
          description:
            "reidentify and intoExisting are not supported together with Remote"
        });
      }
      return this.copyRemote(
        params.dataspaceId,
        requestBody.DataspaceId,
        requestBody.Remote,
        request,
        response
      );
    }
    if (intoExisting) {
      if (reidentify) {
        throw new BadRequestException({
          description: "reidentify is not supported together with intoExisting"
        });
      }
      if (requestBody.DataspaceId === params.dataspaceId) {
        throw new BadRequestException({
          description: "DataspaceId must differ from the source dataspace"
        });
      }
      return this.copyInto(params.dataspaceId, requestBody.DataspaceId, request);
    }
    let c: ResqmlClient | undefined = undefined;
    try {
      const customData = new Map<string, DataValue>();
      if (requestBody.CustomData) {
        for (const e in requestBody.CustomData) {
          customData.set(
            e,
            EtpDataValue.fromUnknown(requestBody.CustomData[e])
          );
        }
      }
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request)
      );
      const uri = EtpUri.createDataSpaceUri(params.dataspaceId).uri;

      // Lock the source dataspace before cloning (ETP requires it read-only)
      await c.lockDataspaces([uri]);
      try {
        const dataspaces = await c.cloneDataspace(
          requestBody.DataspaceId,
          requestBody.Path ?? requestBody.DataspaceId,
          uri,
          customData,
          reidentify
        );
        if (!dataspaces) {
          throw new NotFoundException({
            description: `Source dataspace ${params.dataspaceId} not found or not clonable`
          });
        }
        return EtpUri.createDataSpaceUri(requestBody.DataspaceId).uri;
      } finally {
        // Always unlock the source dataspace, even if clone fails
        try {
          await c.unlockDataspaces([uri]);
        } catch (unlockErr) {
          logger.error("Failed to unlock source dataspace after clone:", unlockErr);
        }
        try {
          await c.closeSession();
        } catch {
          // ignore close errors
        }
        c = undefined;
      }
    } catch (err) {
      try {
        await c?.closeSession();
      } catch (closeError) {
        logger.error("Could not successfully close connection.");
      }
      logger.error("Error cloning dataspace:", err);
      throw httpErrorFromEtpError(err);
    }
  }

  /**
   * Copy a dataspace between this store and a named remote store (clone with
   * a `Remote` body). Synchronous by default; `Remote.Async` queues a compute
   * job and answers 202.
   */
  private copyRemote(
    localDataspace: string,
    remoteDataspace: string,
    remote: RemoteCopyDto,
    request?: express.Request,
    response?: express.Response
  ): Promise<RemoteCopyResult | ComputeJobView> {
    // Fail fast on an unknown/unconfigured remote before queuing anything.
    resolveRemoteStore(remote.Store);
    const req = {
      localDataspace,
      remoteDataspace,
      store: remote.Store,
      direction: remote.Direction ?? "to",
      createTarget: remote.CreateTarget ?? false,
      timeoutMs: remote.TimeoutMs
    } as const;
    const caller = {
      jwt: extractToken(request),
      dataPartitionId: extractDataPartitionId(request),
      userInfo: extractUserInfo(request)
    };
    if (remote.Async) {
      const job = computeJobQueue.submit({
        type: "dataspace-remote-copy",
        total: 1,
        run: async (_signal, onProgress) => {
          const result = await copyDataspaceRemote(req, caller);
          onProgress(1);
          return result;
        }
      });
      response?.status(202);
      return Promise.resolve(job);
    }
    return copyDataspaceRemote(req, caller);
  }

  /**
   * Import the content of `sourceDataspace` into the existing `targetDataspace`
   * (clone with intoExisting=true). Objects keep their UUIDs; arrays are copied
   * by reference. The source is locked for the duration of the copy.
   */
  private async copyInto(
    sourceDataspace: string,
    targetDataspace: string,
    request?: express.Request
  ): Promise<{
    status: string;
    sourceDataspace: string;
    targetDataspace: string;
    recordCount: number;
  }> {
    let c: ResqmlClient | undefined = undefined;
    try {
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request)
      );
      const sourceUri = EtpUri.createDataSpaceUri(sourceDataspace).uri;
      const targetUri = EtpUri.createDataSpaceUri(targetDataspace).uri;

      // ETP requires the source to be read-only while its content is copied.
      await c.lockDataspaces([sourceUri]);
      try {
        const copied = await c.copyDataspacesContent(targetUri, [sourceUri]);
        if (!copied) {
          throw new NotFoundException({
            description: `Could not copy ${sourceDataspace} into ${targetDataspace}: source or target dataspace not found, or server lacks DataspaceOSDU copy support`
          });
        }
      } finally {
        try {
          await c.unlockDataspaces([sourceUri]);
        } catch (unlockErr) {
          logger.error("Failed to unlock source dataspace after copy:", unlockErr);
        }
      }
      const resources = await c.getResources(
        targetUri,
        Energistics.Etp.v12.Datatypes.Object.ContextScopeKind.self
      );
      return {
        status: "ok",
        sourceDataspace,
        targetDataspace,
        recordCount: resources.length
      };
    } catch (err) {
      logger.error("Error copying dataspace content:", err);
      throw httpErrorFromEtpError(err);
    } finally {
      try {
        await c?.closeSession();
      } catch {
        // ignore close errors
      }
    }
  }

  /**
   * Update the custom data of a dataspace
   *
   * @memberof DataspaceMutationsAPI
   */
  @Patch(":dataspaceId/info")
  @HttpCode(200)
  @ApiOperation({
    summary: "Update the custom data of a dataspace",
    description: `Set custom data entries (ACL viewers/owners, legal tags, any key/value) on an existing dataspace in one store call (\`DataspaceOSDU.PutDataspaceInfo\`), and answer the updated dataspace info (same shape as \`GET /dataspaces/{id}/info\`).\n\n**Merge** (default): the entries of \`CustomData\` are added, or replace the existing value of the same key; the other keys are kept. A key cannot be removed by a merge.\n\n**?override=true**: \`CustomData\` replaces the whole custom data; keys not listed are removed (an empty object clears it).\n\nThe objects of the dataspace are not touched. 404 when the dataspace does not exist, 403 without write access to it, 501 when the store does not support \`DataspaceOSDU\`.`,
    servers: swaggerServers
  })
  @ApiQuery({
    name: "override",
    required: false,
    type: Boolean,
    description:
      "Replace the whole custom data instead of merging into it. Defaults to false."
  })
  @ApiBody({
    description: "Custom data entries to set",
    schema: getSchemasForType(DataspaceCustomDataDto),
    examples: {
      "merge governance metadata": {
        value: {
          CustomData: {
            viewers: ["data.default.viewers@osdu.example.com"],
            owners: ["data.default.owners@osdu.example.com"],
            legaltags: ["osdu-ReservoirDDMS-Legal-Tag"]
          }
        }
      }
    }
  })
  @ApiOkResponse({
    description: "Updated dataspace info",
    type: DataspaceInfoDto
  })
  public async UpdateDataspaceInfo(
    @Param() params: FindInDataSpaceParams,
    @Body() requestBody: DataspaceCustomDataDto,
    @Query("override", OptionalParseBoolPipe) override = false,
    @Req() request?: express.Request
  ): Promise<DataspaceInfoDto> {
    const customData = requestBody?.CustomData;
    if (
      typeof customData !== "object" ||
      customData === null ||
      Array.isArray(customData)
    ) {
      throw new BadRequestException({
        description: "CustomData must be a plain object"
      });
    }
    let c: ResqmlClient | undefined = undefined;
    try {
      const uri = EtpUri.createDataSpaceUri(params.dataspaceId).uri;
      const entries = new Map<string, DataValue>();
      for (const [k, v] of Object.entries(customData)) {
        entries.set(k, EtpDataValue.fromUnknown(v));
      }
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request)
      );
      requireProtocol(c, Energistics.Etp.v12.Datatypes.Protocol.DataspaceOSDU);
      await c.updateDataspaceCustomData(uri, entries, override);
      const [info] = await c.getDataspaceInfo([uri]);
      await c.closeSession();
      c = undefined;
      if (!info) {
        throw new NotFoundException({
          description: `Dataspace ${params.dataspaceId} not found`
        });
      }
      logger.info("Dataspace custom data updated:", {
        uri,
        override,
        keys: [...entries.keys()]
      });
      return toJSonDataspace(info);
    } catch (err) {
      await c?.closeSession();
      logger.error("Error updating dataspace custom data:", err);
      throw httpErrorFromEtpError(err);
    }
  }

  /**
   * Delete dataspace
   *
   * @memberof MutationsAPI
   */
  @Delete(":dataspaceId")
  @ApiNoContentResponse()
  @HttpCode(204)
  @ApiOperation({
    summary: "Delete a dataspace",
    description: `Delete a dataspace and all its contents. Returns 403 if the dataspace is locked - unlock it first.`,
    servers: swaggerServers
  })
  public async DeleteDataspace(
    @Param() params: FindInDataSpaceParams,
    @Req() request?: express.Request
  ): Promise<void> {
    let c: ResqmlClient | undefined = undefined;
    try {
      const uri = EtpUri.createDataSpaceUri(params.dataspaceId).uri;
      c = await createSession(
        extractToken(request),
        extractDataPartitionId(request)
      );
      await c.deleteDataspaces([uri]);
      await c.closeSession();
      logger.info("Dataspace deleted successfully:", { uri });
    } catch (err) {
      await c?.closeSession();
      logger.error("Error deleting dataspace:", err);
      throw httpErrorFromEtpError(err);
    }
  }

  /**
   * Bind a dataspace to an OSDU collaboration project and add objects to it.
   */
  @Post(":dataspaceId/collaboration")
  @HttpCode(200)
  @ApiOperation({
    summary:
      "Bind a dataspace to an OSDU collaboration project and add objects as trusted or WIP members",
    description: `Resolve (or create) the \`master-data--CollaborationProject\` of this dataspace in the OSDU Project-and-Workflow service (PWS, \`/api/pws/v1\`) and add the selected objects to it.\n\n**Project resolution** - \`project\` (existing CP record id) > the project already bound to the dataspace (\`CustomData.collaborationProject\`) > a deterministic project derived from the dataspace name, created in PWS when missing (ACL/legal from the dataspace CustomData, \`Namespace\` = collaboration uuid). The binding is stored on the dataspace, so repeated calls are idempotent.\n\n**membership=trusted** - the records derived from \`uris\` (the objects and their reference closure, reference data excluded) must already exist in the OSDU catalog (checked in the shared scope); they are *assigned* to the project. Missing records answer 412 with the missing ids - ingest them first (\`POST /dataspaces/{id}/osdu\`) or use \`wip\`.\n\n**membership=wip** - the objects are ingested into Storage **under the project namespace** (\`x-collaboration: id=<Namespace>,application=rddms\`) and become WIP resources of the project until published with PWS (\`POST /projects/{id}/wip-resources/publishing\`). Reference data is always resolved from the shared catalog.\n\nNo other route adds a collaboration header implicitly; pass \`x-collaboration\` yourself on \`POST /manifest\` / EPC upload to target a project directly. Requires \`RDMS_OSDU_URL\`; a PWS that is unreachable or fails answers 424.`,
    servers: swaggerServers
  })
  @ApiBody({
    description: "Project, objects and membership",
    schema: getSchemasForType(CollaborationBindDto),
    examples: {
      "WIP: whole dataspace into its own project": {
        value: { membership: "wip" }
      },
      "Trusted: assign two catalogued objects to an existing project": {
        value: {
          project:
            "osdu:master-data--CollaborationProject:4f9c2c7a-5a1e-5f3c-9d2a-6e4b1c2d3e4f",
          uris: [
            "eml:///dataspace('demo/drogon')/resqml20.obj_IjkGridRepresentation(1f3a…)",
            "eml:///dataspace('demo/drogon')/resqml20.obj_ContinuousProperty(2b4c…)"
          ],
          membership: "trusted"
        }
      }
    }
  })
  @ApiOkResponse({
    description:
      "Binding: CP record id, collaboration uuid, the `x-collaboration` header value, whether the project was created, and the assigned ids (trusted) or ingest result (wip)",
    schema: {
      type: "object",
      properties: {
        project: { type: "string" },
        collaborationId: { type: "string", format: "uuid" },
        collaboration: { type: "string" },
        created: { type: "boolean" },
        membership: { type: "string", enum: ["trusted", "wip"] },
        assigned: { type: "array", items: { type: "string" } },
        ingestion: { type: "object" },
        record: { type: "object" }
      }
    }
  })
  public async BindCollaboration(
    @Param() params: FindInDataSpaceParams,
    @Body() body: CollaborationBindDto,
    @Req() request?: express.Request
  ) {
    try {
      return await bindCollaboration(params.dataspaceId, body, {
        bearer: extractToken(request),
        partition: extractDataPartitionId(request) ?? "osdu"
      });
    } catch (err) {
      throw collaborationHttpError(err);
    }
  }

  /**
   * Collaboration project bound to a dataspace with its members.
   */
  @Get(":dataspaceId/collaboration")
  @ApiOperation({
    summary:
      "Collaboration project bound to a dataspace with its trusted and WIP members",
    description: `Return the \`master-data--CollaborationProject\` bound to the dataspace (explicit binding or deterministic project), its trusted members (\`GET /api/pws/v1/projects/{id}/resources\`) and its WIP members (\`…/wip-resources\`). 404 when the dataspace has not been bound with \`POST /dataspaces/{id}/collaboration\`.`,
    servers: swaggerServers
  })
  @ApiOkResponse({
    schema: {
      type: "object",
      properties: {
        project: { type: "string" },
        collaborationId: { type: "string", format: "uuid" },
        collaboration: { type: "string" },
        resources: { type: "array", items: { type: "string" } },
        wipResources: { type: "array", items: { type: "string" } },
        record: { type: "object" }
      }
    }
  })
  @ApiNotFoundResponse(errorMessageSchema("Not bound", 404))
  public async GetCollaboration(
    @Param() params: FindInDataSpaceParams,
    @Req() request?: express.Request
  ) {
    try {
      return await describeCollaboration(params.dataspaceId, {
        bearer: extractToken(request),
        partition: extractDataPartitionId(request) ?? "osdu"
      });
    } catch (err) {
      throw collaborationHttpError(err);
    }
  }
}

const collaborationHttpError = (err: unknown): HttpException => {
  if (err instanceof PwsError) {
    logger.warn(`Collaboration route: ${err.message}`);
    return new HttpException(
      { statusCode: err.status, message: err.message, details: err.details },
      err.status
    );
  }
  if (err instanceof HttpException) return err;
  logger.error("Collaboration route error:", err);
  return httpErrorFromEtpError(err);
};
