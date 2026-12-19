// ============================================================================
// Copyright 2026 Microsoft. Inc. or its affiliates. All Rights Reserved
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

import "jest";

import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ExecutionContext,
  ForbiddenException,
  GatewayTimeoutException,
  GoneException,
  HttpException,
  HttpStatus,
  InternalServerErrorException,
  NotFoundException,
  NotImplementedException,
  PreconditionFailedException,
  UnauthorizedException
} from "@nestjs/common";

import { ErrorCode, EtpError } from "../lib/common/EtpTypes";

import {
  HasDataPartitionGuard,
  httpErrorFromEtpError,
  requireProtocol
} from "../lib/restApi/ControllerUtils";

const getResponse = (e: HttpException): Record<string, unknown> =>
  e.getResponse() as Record<string, unknown>;

const buildContext = (header: string | undefined): ExecutionContext =>
  ({
    switchToHttp: () => ({
      getRequest: () => ({
        header: (name: string) =>
          name.toLowerCase() === "data-partition-id" ? header : undefined
      })
    })
  }) as unknown as ExecutionContext;

describe("httpErrorFromEtpError", () => {
  describe("HttpException pass-through", () => {
    it.each<[string, HttpException]>([
      ["BadRequestException", new BadRequestException("client mistake")],
      [
        "InternalServerErrorException",
        new InternalServerErrorException("server fault")
      ],
      ["NotFoundException", new NotFoundException("missing")],
      ["UnauthorizedException", new UnauthorizedException("no auth")],
      ["ForbiddenException", new ForbiddenException("denied")]
    ])("returns the same %s instance untouched", (_, original) => {
      const result = httpErrorFromEtpError(original);
      expect(result).toBe(original);
      expect(result.getStatus()).toBe(original.getStatus());
      expect(result.message).toBe(original.message);
    });
  });

  describe("EtpError code mapping (regression)", () => {
    const cases: Array<{
      code: ErrorCode;
      type: new (...args: never[]) => HttpException;
      status: number;
    }> = [
        {
          code: ErrorCode.EAUTHORIZATION_REQUIRED,
          type: UnauthorizedException,
          status: HttpStatus.UNAUTHORIZED
        },
        {
          code: ErrorCode.EAUTHORIZATION_EXPIRED,
          type: UnauthorizedException,
          status: HttpStatus.UNAUTHORIZED
        },
        {
          code: ErrorCode.EAUTHORIZATION_EXPIRING,
          type: UnauthorizedException,
          status: HttpStatus.UNAUTHORIZED
        },
        {
          code: ErrorCode.EREQUEST_DENIED,
          type: ForbiddenException,
          status: HttpStatus.FORBIDDEN
        },
        {
          code: ErrorCode.ENOROLE,
          type: ForbiddenException,
          status: HttpStatus.FORBIDDEN
        },
        {
          code: ErrorCode.EUPDATEGROWINGOBJECT_DENIED,
          type: ForbiddenException,
          status: HttpStatus.FORBIDDEN
        },
        {
          code: ErrorCode.ENOT_FOUND,
          type: NotFoundException,
          status: HttpStatus.NOT_FOUND
        },
        {
          code: ErrorCode.EINVALID_URI,
          type: BadRequestException,
          status: HttpStatus.BAD_REQUEST
        },
        {
          code: ErrorCode.EINVALID_ARGUMENT,
          type: BadRequestException,
          status: HttpStatus.BAD_REQUEST
        },
        {
          code: ErrorCode.EMAXSIZE_EXCEEDED,
          type: BadRequestException,
          status: HttpStatus.BAD_REQUEST
        },
        {
          code: ErrorCode.EINVALID_OBJECT,
          type: BadRequestException,
          status: HttpStatus.BAD_REQUEST
        },
        {
          code: ErrorCode.EINVALID_MESSAGE,
          type: BadRequestException,
          status: HttpStatus.BAD_REQUEST
        },
        {
          code: ErrorCode.EINVALID_INDEXKIND,
          type: BadRequestException,
          status: HttpStatus.BAD_REQUEST
        },
        {
          code: ErrorCode.EINVALID_CHANNELID,
          type: BadRequestException,
          status: HttpStatus.BAD_REQUEST
        },
        {
          code: ErrorCode.ENOTGROWINGOBJECT,
          type: BadRequestException,
          status: HttpStatus.BAD_REQUEST
        },
        {
          code: ErrorCode.EREQUESTUUID_REJECTED,
          type: ConflictException,
          status: HttpStatus.CONFLICT
        },
        {
          code: ErrorCode.ENOCASCADE_DELETE,
          type: ConflictException,
          status: HttpStatus.CONFLICT
        },
        {
          code: ErrorCode.EPLURAL_OBJECT,
          type: ConflictException,
          status: HttpStatus.CONFLICT
        },
        {
          code: ErrorCode.ERETENTION_PERIOD_EXCEEDED,
          type: GoneException,
          status: HttpStatus.GONE
        },
        {
          code: ErrorCode.ELIMIT_EXCEEDED,
          type: HttpException,
          status: HttpStatus.TOO_MANY_REQUESTS
        },
        {
          code: ErrorCode.EBACKPRESSURE_LIMIT_EXCEEDED,
          type: HttpException,
          status: HttpStatus.TOO_MANY_REQUESTS
        },
        {
          code: ErrorCode.ETIMED_OUT,
          type: GatewayTimeoutException,
          status: HttpStatus.GATEWAY_TIMEOUT
        },
        {
          code: ErrorCode.EINVALID_STATE,
          type: PreconditionFailedException,
          status: HttpStatus.PRECONDITION_FAILED
        },
        {
          code: ErrorCode.EMAX_TRANSACTIONS_EXCEEDED,
          type: PreconditionFailedException,
          status: HttpStatus.PRECONDITION_FAILED
        },
        {
          code: ErrorCode.ENOSUPPORTEDPROTOCOLS,
          type: NotImplementedException,
          status: HttpStatus.NOT_IMPLEMENTED
        },
        {
          code: ErrorCode.ENOTSUPPORTED,
          type: NotImplementedException,
          status: HttpStatus.NOT_IMPLEMENTED
        },
        {
          code: ErrorCode.EUNSUPPORTED_PROTOCOL,
          type: NotImplementedException,
          status: HttpStatus.NOT_IMPLEMENTED
        },
        {
          code: ErrorCode.ECOMPRESSION_NOTSUPPORTED,
          type: NotImplementedException,
          status: HttpStatus.NOT_IMPLEMENTED
        },
        {
          code: ErrorCode.EDATAOBJECTTYPE_NOTSUPPORTED,
          type: NotImplementedException,
          status: HttpStatus.NOT_IMPLEMENTED
        }
      ];
    cases.forEach(({ code, type, status }) => {
      it(`maps EtpError(code=${code}) to ${type.name} (${status})`, () => {
        const result = httpErrorFromEtpError(new EtpError("oops", code));
        expect(result).toBeInstanceOf(type);
        expect(result.getStatus()).toBe(status);
        expect(getResponse(result).description).toBe("oops");
      });
    });
  });

  describe("Plain Error treated as server fault", () => {
    it.each([
      ["Legal tags not found in OSDU instance"],
      ["Unknown Error: Bad Request Exception"],
      ["dimensions not compatible with array dimensions"],
      ["Validation Failed: Missing $type"],
      ["Some upstream service was unreachable"]
    ])("returns 500 with original message %p preserved", message => {
      const result = httpErrorFromEtpError(new Error(message));
      expect(result).toBeInstanceOf(InternalServerErrorException);
      expect(result.getStatus()).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
      expect(getResponse(result).description).toBe(message);
    });

    it("falls back to a generic message when error.message is empty", () => {
      const result = httpErrorFromEtpError(new Error(""));
      expect(result).toBeInstanceOf(InternalServerErrorException);
      expect(getResponse(result).description).toBe("Internal server error");
    });
  });

  describe("EtpError with unmapped code", () => {
    it("returns 400 preserving the original EtpError message", () => {
      // pick a code that isn't in the mapping table
      const result = httpErrorFromEtpError(
        new EtpError("Some unexpected ETP failure", 9999 as ErrorCode)
      );
      expect(result).toBeInstanceOf(BadRequestException);
      expect(getResponse(result).description).toBe(
        "Some unexpected ETP failure"
      );
    });

    it("EMULTIPART_CANCELLED (18, a multipart response aborted mid-stream) is not mapped yet and falls back to 400", () => {
      const result = httpErrorFromEtpError(
        new EtpError("Multipart response cancelled", ErrorCode.EMULTIPART_CANCELLED)
      );
      expect(result).toBeInstanceOf(BadRequestException);
      expect(getResponse(result).description).toBe("Multipart response cancelled");
    });
  });

  // open-etp-server !617 turned raw FK violations / opaque "Unknown error"
  // rejections into a code plus a readable reason. The REST layer forwards the
  // reason verbatim as `description`; these are the exact shapes the store emits
  // (TestProtocolsIntegration asserts them live), pinned here so that a change
  // in the mapping table or in message post-processing is visible in `npm test`.
  describe("store diagnostics (open-etp-server !617) keep code and reason", () => {
    const ds = "test/bruno";
    const crs = `eml:///dataspace('${ds}')/resqml20.obj_LocalDepth3dCrs(3f0e3a5e-9b8c-4e1f-a4f0-2c1a0f5b7e01)`;
    const proxy = `eml:///dataspace('${ds}')/eml20.obj_EpcExternalPartReference(ef0e3a5e-9b8c-4e1f-a4f0-2c1a0f5b7e08)`;
    const referrer = "resqml20.obj_PointSetRepresentation(3f0e3a5e-9b8c-4e1f-a4f0-2c1a0f5b7e08)";

    it.each<[string, ErrorCode, string, number]>([
      [
        "Citation/Creation not a date-time",
        ErrorCode.EINVALID_OBJECT,
        "1 failures on 1 request: Invalid Citation/Creation 'yesterday' (expected an ISO 8601 date-time such as 2024-01-31T12:00:00Z)",
        HttpStatus.BAD_REQUEST
      ],
      [
        "unsupported namespace",
        ErrorCode.EINVALID_OBJECT,
        "1 failures on 1 request: Unsupported data object type: namespace 'http://example.org/unknown' schemaVersion '9.9' type 'Thing' (supported: eml20, eml23, resqml20, resqml22, witsml21, prodml22, prodml23)",
        HttpStatus.BAD_REQUEST
      ],
      [
        "invalid UUID on the root element",
        ErrorCode.EINVALID_OBJECT,
        "1 failures on 1 request: Invalid UUID 'not-a-uuid' on root element <resqml2:LocalDepth3dCrs>",
        HttpStatus.BAD_REQUEST
      ],
      [
        "body is not XML",
        ErrorCode.EINVALID_OBJECT,
        "1 failures on 1 request: Cannot parse XML: expected > at line 1 (offset 5) near ''",
        HttpStatus.BAD_REQUEST
      ],
      [
        "dangling references on an auto-commit put",
        ErrorCode.EINVALID_STATE,
        `1 failures on 1 request: 2 Missing reference(s) in space ${ds}: from obj_PointSetRepresentation(3f0e3a5e-9b8c-4e1f-a4f0-2c1a0f5b7e07) to obj_HorizonInterpretation(3f0e3a5e-9b8c-4e1f-a4f0-2c1a0f5b7e0a) using rsq:RepresentedInterpretation; from obj_PointSetRepresentation(3f0e3a5e-9b8c-4e1f-a4f0-2c1a0f5b7e07) to obj_LocalDepth3dCrs(3f0e3a5e-9b8c-4e1f-a4f0-2c1a0f5b7e09) using rsq:NodePatch/rsq:Geometry/rsq:LocalCrs`,
        HttpStatus.PRECONDITION_FAILED
      ],
      [
        "delete blocked by a live referrer",
        ErrorCode.EINVALID_STATE,
        `Cannot delete, still referenced in space ${ds}: ${crs} is referenced by ${referrer} (delete or update the referencing object(s) first, or do both in one transaction)`,
        HttpStatus.PRECONDITION_FAILED
      ],
      [
        "array container missing",
        ErrorCode.EINVALID_STATE,
        `Missing array container(s): ${proxy} (the owner object or EpcExternalPartReference of a data array must already exist in the dataspace, or be written in the same transaction as the array)`,
        HttpStatus.PRECONDITION_FAILED
      ],
      [
        "unlock refused while a clone shares the arrays",
        ErrorCode.EINVALID_ARGUMENT,
        `Cannot unlock space {${ds}}: it is the by-reference source of cloned dataspace(s) [test/bruno-clone]; delete those clones (or commit them so they no longer reference this dataspace) before unlocking`,
        HttpStatus.BAD_REQUEST
      ],
      [
        "P13 depth guard",
        ErrorCode.EINVALID_ARGUMENT,
        "Invalid depth: -1",
        HttpStatus.BAD_REQUEST
      ],
      [
        "P3/P13 type URI guard",
        ErrorCode.ENOTSUPPORTED,
        "Invalid URI: Neither Dataspace or Object",
        HttpStatus.NOT_IMPLEMENTED
      ],
      [
        "unknown dataspace",
        ErrorCode.ENOT_FOUND,
        "Space no/such-ds not found",
        HttpStatus.NOT_FOUND
      ]
    ])("%s", (_label, code, message, status) => {
      const result = httpErrorFromEtpError(new EtpError(message, code));
      expect(result.getStatus()).toBe(status);
      expect(getResponse(result).description).toBe(message);
    });
  });

  describe("Unknown error fallthrough - does not leak stack/object internals", () => {
    it("returns the error message but NOT the stack trace", () => {
      const err = new Error("upstream timeout while fetching foo");
      const result = httpErrorFromEtpError(err);
      expect(result).toBeInstanceOf(InternalServerErrorException);
      const description = String(getResponse(result).description ?? "");
      expect(description).toBe("upstream timeout while fetching foo");
      // Sanity: stack frames must not be embedded in the response body
      expect(description).not.toContain("at Object.");
      expect(description).not.toContain("node_modules");
    });

    it("returns generic 500 for plain object errors with no message", () => {
      const result = httpErrorFromEtpError({ foo: "bar" });
      expect(result).toBeInstanceOf(InternalServerErrorException);
      expect(getResponse(result).description).toBe("Internal server error");
    });

    it("returns generic 500 for null/undefined", () => {
      expect(httpErrorFromEtpError(null)).toBeInstanceOf(
        InternalServerErrorException
      );
      expect(httpErrorFromEtpError(undefined)).toBeInstanceOf(
        InternalServerErrorException
      );
    });

    it("preserves the message when a string is thrown", () => {
      const result = httpErrorFromEtpError("oops something went wrong");
      expect(result).toBeInstanceOf(InternalServerErrorException);
      expect(getResponse(result).description).toBe("oops something went wrong");
    });

    it("preserves the message when a number is thrown", () => {
      const result = httpErrorFromEtpError(42);
      expect(result).toBeInstanceOf(InternalServerErrorException);
      expect(getResponse(result).description).toBe("42");
    });
  });

  describe("Node.js system error mapping (transport / dependency failures)", () => {
    const makeSysErr = (code: string): Error & { code: string } => {
      const e = new Error(`connect ${code} 10.0.0.1:443`) as Error & {
        code: string;
      };
      e.code = code;
      return e;
    };

    it.each([
      "ECONNREFUSED",
      "ECONNRESET",
      "ENOTFOUND",
      "EAI_AGAIN",
      "EHOSTUNREACH",
      "ENETUNREACH"
    ])("maps Node syscall %s to 502 BadGateway", sysCode => {
      const result = httpErrorFromEtpError(makeSysErr(sysCode));
      expect(result).toBeInstanceOf(BadGatewayException);
      expect(result.getStatus()).toBe(HttpStatus.BAD_GATEWAY);
      expect(getResponse(result).description).toBe(
        "Upstream service is unreachable"
      );
    });

    it.each(["ETIMEDOUT", "ESOCKETTIMEDOUT"])(
      "maps Node syscall %s to 504 GatewayTimeout",
      sysCode => {
        const result = httpErrorFromEtpError(makeSysErr(sysCode));
        expect(result).toBeInstanceOf(GatewayTimeoutException);
        expect(result.getStatus()).toBe(HttpStatus.GATEWAY_TIMEOUT);
        expect(getResponse(result).description).toBe(
          "Upstream service timed out"
        );
      }
    );

    it("does not mistake an unrelated string `code` for a syscall", () => {
      const e = new Error("nope") as Error & { code: string };
      e.code = "SOMETHING_ELSE";
      const result = httpErrorFromEtpError(e);
      expect(result).toBeInstanceOf(InternalServerErrorException);
    });
  });
});

describe("HasDataPartitionGuard", () => {
  const originalMode = process.env.RDMS_DATA_PARTITION_MODE;
  afterEach(() => {
    if (originalMode === undefined) {
      delete process.env.RDMS_DATA_PARTITION_MODE;
    } else {
      process.env.RDMS_DATA_PARTITION_MODE = originalMode;
    }
  });

  it("throws BadRequestException (400) when header is missing", () => {
    process.env.RDMS_DATA_PARTITION_MODE = "multi";
    const guard = HasDataPartitionGuard();
    expect(() => guard.canActivate(buildContext(undefined))).toThrow(
      BadRequestException
    );
  });

  it("throws BadRequestException (400) when header has no valid characters", () => {
    process.env.RDMS_DATA_PARTITION_MODE = "multi";
    const guard = HasDataPartitionGuard();
    // Header containing no alphanumerics fails partitionRegexp entirely.
    expect(() => guard.canActivate(buildContext("!@#$%^"))).toThrow(
      BadRequestException
    );
  });

  it.each([
    ["../etc/passwd"],
    ["opendes/../foo"],
    ["dp1; DROP TABLE x"],
    ["space inside"],
    ["dp1\nheader-injection: x"]
  ])(
    "throws BadRequestException (400) when header contains invalid sub-tokens (%j)",
    (header: string) => {
      // Anchored partitionRegexp must reject any header that is not entirely
      // composed of alphanumeric / hyphen-separated tokens. A substring match
      // would let path traversal / header injection / SQLi-shaped values
      // through.
      process.env.RDMS_DATA_PARTITION_MODE = "multi";
      const guard = HasDataPartitionGuard();
      expect(() => guard.canActivate(buildContext(header))).toThrow(
        BadRequestException
      );
    }
  );

  it("returns true when valid header is provided", () => {
    process.env.RDMS_DATA_PARTITION_MODE = "multi";
    const guard = HasDataPartitionGuard();
    expect(guard.canActivate(buildContext("opendes"))).toBe(true);
  });

  it("returns true unconditionally in single-partition mode", () => {
    process.env.RDMS_DATA_PARTITION_MODE = "single";
    const guard = HasDataPartitionGuard();
    expect(guard.canActivate(buildContext(undefined))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// requireProtocol: routes that depend on an optional ETP protocol (Discovery-
// Query 13, GrowingObject 6, ChannelSubscribe 21, ...) must answer 501 Not
// Implemented naming the missing protocol when the store did not negotiate it,
// and be a no-op when it did.
// ---------------------------------------------------------------------------
describe("requireProtocol", () => {
  const clientWith = (supported: number[]) =>
    ({ isProtocolSupported: (id: number) => supported.includes(id) }) as any;

  it("is a no-op when the protocol was negotiated", () => {
    expect(() => requireProtocol(clientWith([4, 13]), 13)).not.toThrow();
  });

  it("throws 501 naming the protocol when it was not negotiated", () => {
    let caught: unknown;
    try {
      requireProtocol(clientWith([4]), 13);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(NotImplementedException);
    const e = caught as HttpException;
    expect(e.getStatus()).toBe(HttpStatus.NOT_IMPLEMENTED);
    expect(JSON.stringify(e.getResponse())).toMatch(/DiscoveryQuery \(13\)/);
  });

  it("falls back to a numeric label for protocols without a friendly name", () => {
    let caught: unknown;
    try {
      requireProtocol(clientWith([]), 42);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(NotImplementedException);
    expect(JSON.stringify((caught as HttpException).getResponse())).toMatch(/Protocol 42/);
  });
});
