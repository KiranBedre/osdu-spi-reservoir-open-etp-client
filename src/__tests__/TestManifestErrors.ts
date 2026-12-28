// Copyright (c) Microsoft Corporation.

import "jest";

import {
  Energistics,
  EtpUri,
  IResqmlDataObject,
  ResqmlClient
} from "../lib/client/ResqmlClient";
import {
  ErrorCode,
  EtpError,
  EtpSessionTerminatedError
} from "../lib/common/EtpTypes";
import Logging from "../lib/common/Logging";
import { createManifest } from "../lib/jsonTypes/Manifest";
import { OSDUContext, OSDUResourceType } from "../lib/jsonTypes/OsduContext";
import ResqmlOSDU from "../lib/jsonTypes/ResqmlOsdu";
import { httpErrorFromEtpError } from "../lib/restApi/ControllerUtils";

jest.mock("../lib/common/Logging", () => ({
  __esModule: true,
  ...jest.requireActual("../lib/common/Logging"),
  default: {
    getLogger: jest.fn().mockReturnValue({
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      warning: jest.fn(),
      error: jest.fn()
    })
  }
}));

describe("Manifest failure diagnostics", () => {
  const dataspaceUri = EtpUri.createDataSpaceUri("test/manifest").uri;
  const objectUri = EtpUri.createObjectUri(
    "test/manifest",
    "resqml",
    "20",
    "obj_ContinuousProperty",
    "1580ddfe-d740-4f5b-bf9c-7fbb9d191daa"
  ).uri;
  const object: IResqmlDataObject = {
    $type: "resqml20.obj_ContinuousProperty",
    SchemaVersion: "2.0",
    Uuid: "1580ddfe-d740-4f5b-bf9c-7fbb9d191daa",
    Citation: {
      Title: "Synthetic property",
      Originator: "Unit test",
      Creation: new Date("2026-01-01T00:00:00Z"),
      Format: "Unit test"
    }
  };
  const logger = Logging.getLogger("EtpClient");
  let context: OSDUContext;
  let client: ResqmlClient;
  let convert: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    context = new OSDUContext("test", "test", undefined, false);
    context.generateLineageActivity = false;
    client = new ResqmlClient();
    jest.spyOn(context, "fetchOSDU").mockResolvedValue(undefined);
    jest.spyOn(context, "pushOSDU").mockResolvedValue(undefined);
    jest.spyOn(context, "filterOSDUResources").mockResolvedValue([]);
    jest.spyOn(context, "filterOSDUReferenceData").mockResolvedValue([]);
    jest.spyOn(context, "getVersions").mockResolvedValue(new Map());
    jest.spyOn(context, "getOSDUResourceVersion").mockResolvedValue(undefined);
    const dataspace = new Energistics.Etp.v12.Datatypes.Object.Dataspace();
    dataspace.uri = dataspaceUri;
    dataspace.path = "test/manifest";
    jest.spyOn(client, "getDataspaceInfo").mockResolvedValue([dataspace]);
    jest.spyOn(client, "getDataspaceResources").mockResolvedValue([]);
    jest.spyOn(client, "getResolvedObjects").mockResolvedValue([object]);
    const converter = ResqmlOSDU.get(object.$type ?? "");
    if (converter === undefined) {
      throw new Error("ContinuousProperty converter is not registered");
    }
    convert = jest.spyOn(converter, "convert").mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("preserves fatal resolution details and cause without attached request state", async () => {
    const original = Object.assign(new TypeError("Malformed ETP object"), {
      request: { authorization: "synthetic-secret" }
    });
    jest.mocked(client.getDataspaceResources).mockRejectedValue(original);

    const failure = await createManifest(client, [dataspaceUri], context).catch(
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(Error);
    expect(failure).toHaveProperty("cause", original);
    expect(failure).toHaveProperty(
      "message",
      `Manifest creation failed while resolving dataspaces: ${original.message}`
    );
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith({
      message: "Manifest creation failed",
      stage: "resolving dataspaces",
      error: {
        name: "TypeError",
        message: original.message,
        code: undefined,
        stack: original.stack
      }
    });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(
      "synthetic-secret"
    );
    const response = httpErrorFromEtpError(failure);
    expect(response.getStatus()).toBe(500);
    expect(response.getResponse()).toEqual({
      description: `Manifest creation failed while resolving dataspaces: ${original.message}`
    });
    expect(JSON.stringify(response.getResponse())).not.toContain("stack");
    expect(convert).not.toHaveBeenCalled();
  });

  it.each([
    ["string rejection", "resolution rejected", "resolution rejected"],
    [
      "object rejection",
      { message: "bad object", request: "synthetic-secret" },
      "bad object"
    ],
    ["null rejection", null, "null"],
    ["missing message", {}, "Unknown error"]
  ])("handles fatal %s with context", async (_, rejection, detail) => {
    jest.mocked(client.getDataspaceResources).mockRejectedValue(rejection);

    await expect(
      createManifest(client, [dataspaceUri], context)
    ).rejects.toThrow(
      `Manifest creation failed while resolving dataspaces: ${detail}`
    );
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(
      "synthetic-secret"
    );
  });

  it.each([
    [new EtpError("Access denied", ErrorCode.EREQUEST_DENIED), 403],
    [new EtpError("Object missing", ErrorCode.ENOT_FOUND), 404],
    [new EtpSessionTerminatedError("Session terminated"), 410],
    [{ code: ErrorCode.ETIMED_OUT, message: "Dependency timed out" }, 504]
  ])(
    "retains the original typed failure and HTTP status %#",
    async (original, status) => {
      jest.mocked(client.getDataspaceResources).mockRejectedValue(original);

      const failure = await createManifest(
        client,
        [dataspaceUri],
        context
      ).catch((error: unknown) => error);

      expect(failure).toBe(original);
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(httpErrorFromEtpError(failure).getStatus()).toBe(status);
    }
  );

  it("keeps object-batch resolution best-effort with sanitized diagnostics", async () => {
    const original = Object.assign(new Error("Batch unavailable"), {
      request: { authorization: "synthetic-secret" }
    });
    jest.mocked(client.getResolvedObjects).mockRejectedValue(original);

    const manifest = await createManifest(client, [objectUri], context);

    expect(manifest.Data?.WorkProductComponents).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith({
      message: "Object resolution failed; skipping batch",
      stage: "resolving objects",
      objectUris: [objectUri],
      error: {
        name: "Error",
        message: original.message,
        code: undefined,
        stack: original.stack
      }
    });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(
      "synthetic-secret"
    );
  });

  it("keeps DMS registration best-effort while logging the original failure", async () => {
    const original = Object.assign(new Error("Register unavailable"), {
      request: { authorization: "synthetic-secret" }
    });
    jest.mocked(context.fetchOSDU).mockRejectedValueOnce(original);

    const manifest = await createManifest(client, [objectUri], context);

    expect(manifest.kind).toBe("osdu:wks:Manifest:1.0.0");
    expect(client.getResolvedObjects).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith({
      message: "DMS registration failed; continuing without registration",
      stage: "registering DMS",
      error: {
        name: "Error",
        message: original.message,
        code: undefined,
        stack: original.stack
      }
    });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(
      "synthetic-secret"
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("keeps conversion best-effort with an object URI and sanitized original stack", async () => {
    const original = Object.assign(
      new TypeError("DDMSDatasets is not iterable"),
      {
        request: { authorization: "synthetic-secret" }
      }
    );
    convert.mockRejectedValue(original);

    const manifest = await createManifest(client, [objectUri], context);

    expect(manifest.Data?.WorkProductComponents).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith({
      message: "Object conversion failed; no record produced",
      stage: "processing object",
      objectUri,
      error: {
        name: "TypeError",
        message: original.message,
        code: undefined,
        stack: original.stack
      }
    });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(
      "synthetic-secret"
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("rejects empty input with an actionable HTTP 400", async () => {
    const failure = await createManifest(client, [], context).catch(
      (error: unknown) => error
    );
    const response = httpErrorFromEtpError(failure);

    expect(response.getStatus()).toBe(400);
    expect(response.getResponse()).toEqual({ description: "No URI provided" });
    expect(context.fetchOSDU).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "keeps successful manifest contents and size validation with OSDU alias=%s",
    async hasAlias => {
      const resource: OSDUResourceType = {
        id: "test:work-product-component--GenericProperty:synthetic",
        kind: "osdu:wks:work-product-component--GenericProperty:1.2.0",
        acl: { owners: [], viewers: [] },
        legal: { legaltags: [], otherRelevantDataCountries: [] },
        data: { Name: "Synthetic property" }
      };
      if (hasAlias) {
        jest.mocked(client.getResolvedObjects).mockResolvedValue([
          {
            ...object,
            Aliases: [{ Authority: "osdu", Identifier: resource.id ?? "" }]
          }
        ]);
      }
      const converter = ResqmlOSDU.get(object.$type ?? "");
      if (converter === undefined) {
        throw new Error("ContinuousProperty converter is not registered");
      }
      jest.spyOn(converter, "osduKind").mockReturnValue(resource.kind);
      convert.mockResolvedValue(resource);

      const manifest = await createManifest(client, [objectUri], context);

      expect(manifest.kind).toBe("osdu:wks:Manifest:1.0.0");
      expect(manifest.Data?.WorkProductComponents).toEqual([resource]);
      expect(manifest.Data?.Datasets).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({
            DatasetProperties: { URI: dataspaceUri }
          })
        })
      ]);
      expect(logger.error).not.toHaveBeenCalled();

      const failure = await createManifest(
        client,
        [objectUri],
        context,
        undefined,
        0
      ).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(EtpError);
      expect(failure).toHaveProperty("code", ErrorCode.EMAXSIZE_EXCEEDED);
      expect(httpErrorFromEtpError(failure).getStatus()).toBe(400);
    }
  );
});
