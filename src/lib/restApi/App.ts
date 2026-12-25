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

// This is needed until we upgrade eslint, currently nestjs generate false positive
import fs from "fs";

import { APP_FILTER, NestFactory } from "@nestjs/core";
import {
  MiddlewareConsumer,
  Module,
  NestModule,
  ValidationPipe
} from "@nestjs/common";

import { NestExpressApplication } from "@nestjs/platform-express";

import express from "express";
import { globSync } from "glob";
import helmet from "helmet";
import yaml from "js-yaml";
import compression from "compression";

import { bigIntToString } from "../mlTypes/XmlJsonUtil";

import * as clouds from "../providers";
import Logging from "../common/Logging";

import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";

import { restApiRoutePath, swaggerUIUrl } from "./ControllerUtils";
import {
  graphqlLegacyRoutePath,
  graphqlRoutePath,
  restApiBodyLimit
} from "../common/config";

import { normalizeDataspacePath } from "./dataspacePath";

import ExceptionCounterFilter from "../restApi/monitoring.module/ExceptionCounter.filter";
import GqlModule from "./graphql.module/graphql.module";

Logging.getLogger("EtpClient");

// requires all the files which conform to the given pattern and returns the list of defaults exports
function requireDefaults(pattern: string) {
  return globSync(pattern, { cwd: __dirname, absolute: true })
    .map(require)
    .map(imported => imported.default);
}

// requires all the controllers in the app
const controllers = requireDefaults("*.module/*.controller.+(js|ts)");

// requires all the controllers in the app
const providers = requireDefaults("*.module/*.provider.+(js|ts)");

// requires all the global middleware in the app
const middleware = requireDefaults("*.module/*.middleware.+(js|ts)");

@Module({
  imports: [GqlModule],
  controllers,
  providers: [
    ...providers,
    {
      provide: APP_FILTER,
      useClass: ExceptionCounterFilter
    }
  ]
})
class ApplicationModule implements NestModule {
  configure(consumer: MiddlewareConsumer): MiddlewareConsumer | void {
    consumer.apply(...middleware).forRoutes("/");
  }
}

export default async function app(): Promise<NestExpressApplication> {
  if (process.env.CLOUD_PROVIDER) {
    clouds.Config.setCloudProvider(process.env.CLOUD_PROVIDER);
    await clouds.ConfigFactory.build(clouds.Config.CLOUD_PROVIDER).init();
  }

  const etpLogger = Logging.getLogger("EtpClient");
  etpLogger.info(
    `- Initializing ${clouds.Config.CLOUD_PROVIDER || "default"} configurations`
  );

  const nestApp =
    await NestFactory.create<NestExpressApplication>(ApplicationModule);

  // allows for validation to be used
  // Subclass that skips validation for GraphQL custom params (@Parent, @Context)
  class GqlSafeValidationPipe extends ValidationPipe {
    async transform(value: any, metadata: any) {
      if (metadata.type === 'custom') return value;
      return super.transform(value, metadata);
    }
  }
  nestApp.useGlobalPipes(
    new GqlSafeValidationPipe({
      transform: true,
      skipUndefinedProperties: true,
      transformerPackage: require("class-transformer"),
      validatorPackage: require("class-validator"),
      whitelist: true,
      forbidNonWhitelisted: true,
      disableErrorMessages: false,
      validateCustomDecorators: false,
      forbidUnknownValues: false,
      stopAtFirstError: false,
      dismissDefaultMessages: false,
      validationError: {
        target: false,
        value: false
      }
    })
  );

  etpLogger.info(`- Swagger running on ${swaggerUIUrl}`);

  // Mount every controller under the configured route prefix. Registered
  // BEFORE the OpenAPI document is generated so @nestjs/swagger emits the
  // absolute route in each path key ("/api/reservoir-ddms/v2/info") instead
  // of a prefix-relative one plus a `servers` entry. That is the convention
  // of the other OSDU DDMS specs (e.g. rafs-ddms: "/api/rafs-ddms/v2/info")
  // and what path-keyed consumers (gateway inventories, the CIMPL spec drift
  // check) expect. `specBase` is the same prefix without a trailing slash,
  // the form the generated path keys carry.
  nestApp.setGlobalPrefix(restApiRoutePath);
  const specBase = restApiRoutePath.replace(/\/+$/, "");
  // Route tables below are written prefix-relative (the prefix is deployment
  // config, not API design); these two helpers translate to/from the absolute
  // path keys of the generated document.
  const absolute = (relPath: string): string => `${specBase}${relPath}`;
  const relative = (absPath: string): string =>
    absPath.startsWith(specBase) ? absPath.slice(specBase.length) : absPath;

  // allows for NestJS's auto documentation feature to be used
  const config = new DocumentBuilder()
    .setTitle("Reservoir DMS")
    .setDescription(
      `REST API for OSDU Reservoir DMS (M28).`
    )
    .setVersion("1.3.0-M28")
    .setLicense(
      "Apache 2.0",
      "https://www.apache.org/licenses/LICENSE-2.0.html"
    )
    .addBearerAuth(
      { type: "http", scheme: "bearer" },
      "HTTPBearer"
    )
    // Tag text = short section header. The what/when detail lives in each
    // operation's `description`.
    .addTag("Health",
      "Service identity, liveness/readiness probes, capabilities/converter registries (`GET /info?include=`), Prometheus metrics and the development token endpoint (`/auth/token`). No authentication."
    )
    .addTag("Dataspaces",
      "Dataspace lifecycle: list, create, info, lock/unlock, validate, clone, delete. " +
      "The URL-encoded dataspace id is the `dataspaceId` path segment of every resource route."
    )
    .addTag("Resources",
      "Read-only, path-addressed access to objects, relationships and arrays of one dataspace, plus EPC export and OSDU load-manifest generation (`POST /manifests/build`)."
    )
    .addTag("Query",
      "Search, graph query languages (GraphQL, and openCypher/SPARQL via `POST /query/graph`), growing-object reads, server-side array compute (`POST /query/arrays`), the `/jobs` lifecycle of every `async: true` operation, " +
      "and the public semantic-web vocabulary (`GET /rdf/{artifact}`: JSON-LD context, graph ontology, RESQML→OSDU OWL alignment) that complements the per-object RDF projection (`GET …/resources/{type}/{guid}?$format=turtle`)."
    )
    .addTag("Write",
      "Transactions and generic writes: objects (`PUT /resources`, `?format=column-table` for column-based tables), arrays (`PUT /resources/arrays`, JSON or raw `application/octet-stream`), EPC+H5 upload, clone. " +
      "The Domain imports sit on top of these and auto-open a transaction when none is supplied. " +
      "Reservoir grids, properties and framework interpretations are written through these generic routes (RESQML JSON + arrays); " +
      "simulator-format conversion (GRDECL/EGRID/INIT) is a sender-side concern served by the SDK builders, not a gateway route."
    )
    .addTag("Domain",
      "Domain imports and vocabularies. `PUT /dataspaces/{id}/import/{kind}` with kind `witsml` (Well + Wellbore anchors or any WITSML/EnergyML object), " +
      "`trajectory` (survey, inline WITSML or copied from the Wellbore DDMS), `logs` (Wellbore DDMS curves as a ChannelSet), `markers` (tops on the trajectory), " +
      "`bingrid` (RESQML seismic survey lattice from an OSDU P6/98 SeismicBinGrid), `horizon` (SeismicHorizon picks as a role-tagged column table), " +
      "`crs` (find-or-create a LocalDepth3dCrs/LocalTime3dCrs by EPSG identity or OSDU CRS id; " +
      "`GET /dataspaces/{id}/info?include=crs` lists them), `points` / `polylines` / `surface` (Petrel, RMS/IRAP, GOCAD VSet/PLine/TSurf and plain XYZ text → PointSet / PolylineSet / TriangulatedSet, " +
      "CRS by uuid, identity or OSDU id, file header validated against it). WITSML 2.1 is the well identity spine; RESQML is derived from it with deterministic UUIDs. " +
      "`GET /wells` discovers wells across dataspaces; `…/log-structure/align` co-indexes curves. " +
      "`/vocab/{vocabulary}` (pwls, seismic) resolves and validates mnemonics / property kinds (stateless, no dataspace). Imports read the Wellbore DDMS and never write back to OSDU."
    )
    .addTag("Deprecated",
      "Superseded routes kept for one release for backwards compatibility. Each operation names its replacement; do not build on these."
    )
    .build();

  const document = SwaggerModule.createDocument(nestApp, config);

  // Paths are absolute, so there is no server to declare; DocumentBuilder
  // still emits `servers: []`, drop it rather than publish an empty list.
  if (!document.servers?.length) delete document.servers;

  // Group dataspace-lifecycle operations (list/create/info/lock/validate/
  // clone/delete) under their own "Dataspaces" tag so they form a section
  // ahead of Resources, instead of being split between Resources and Write.
  // Then order operations to follow the request lifecycle: manage dataspaces,
  // the no-transaction read lanes (drill down into resources: list -> object
  // -> references/arrays -> array content; manifest; query; linked data),
  // write, then the Domain section; Health (incl. the
  // dev token endpoint) leads, as in the M27 base. Same section design as
  // release/0.30. This drives both the generated JSON/YAML and (with
  // operationsSorter off) the Swagger UI order.
  if (document.paths) {
    const paths: any = document.paths;

    // 0) Document the Apollo-served GraphQL endpoint. `/graphql` is mounted by
    // the Apollo driver (not a NestJS controller), so it is absent from the
    // generated spec; inject a documentation-only POST so GraphQL sits in the
    // Query section alongside its graph-query sibling /query/graph.
    if (!paths[absolute("/graphql")]) {
      paths[absolute("/graphql")] = {
        post: {
          tags: ["Query"],
          summary: "Execute a GraphQL query over the RESQML/ETP graph",
          description:
            "Apollo GraphQL endpoint (code-first schema, SDL at `src/schema.gql`, " +
            "introspection + playground enabled in non-production). The typed, " +
            "field-selection sibling of `POST /query/graph` (openCypher traversal, SPARQL/RDF): " +
            "request objects, fields, arrays and nested `targets`/`sources` in one " +
            "round-trip. Standard GraphQL-over-HTTP POST body.",
          security: [{ HTTPBearer: [] }],
          parameters: [
            {
              name: "data-partition-id",
              in: "header",
              required: true,
              description: "Data partition id (ex. 'osdu')",
              schema: { type: "string", example: "osdu" }
            }
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["query"],
                  properties: {
                    query: {
                      type: "string",
                      description: "GraphQL document (query or mutation).",
                      example:
                        "query ($uri: String!) { resource(uri: $uri) { uri name type targets { uri type } } }"
                    },
                    variables: {
                      type: "object",
                      additionalProperties: true,
                      description: "Values for the query's `$`-variables.",
                      example: {
                        uri: "eml:///dataspace('demo/drogon')/resqml20.obj_IjkGridRepresentation(0c8a1e2f-3b7d-4e56-9a81-2f6c4b0d9e73)"
                      }
                    },
                    operationName: {
                      type: "string",
                      description: "Operation to run when the document defines several.",
                      nullable: true
                    }
                  }
                }
              }
            }
          },
          responses: {
            "200": {
              description:
                "Standard GraphQL response: `{ data, errors? }`. HTTP 200 even " +
                "when `errors` is present (GraphQL-over-HTTP semantics).",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      data: { type: "object", additionalProperties: true, nullable: true },
                      errors: { type: "array", items: { type: "object", additionalProperties: true } }
                    }
                  }
                }
              }
            }
          }
        }
      };
    }

    // 1) Re-tag the dataspace-lifecycle operations into the Dataspaces section.
    const dataspaceOps: Record<string, string[]> = {
      "/dataspaces": ["get", "post"],
      "/dataspaces/{dataspaceId}/info": ["get"],
      "/dataspaces/{dataspaceId}/lock": ["post", "delete"],
      "/dataspaces/{dataspaceId}/validate": ["post"],
      "/dataspaces/{dataspaceId}/clone": ["post"],
      "/dataspaces/{dataspaceId}/collaboration": ["get", "post"],
      "/dataspaces/{dataspaceId}": ["delete"]
    };
    for (const [p, methods] of Object.entries(dataspaceOps)) {
      const item = paths[absolute(p)];
      if (!item) continue;
      for (const m of methods) {
        if (item[m]) item[m].tags = ["Dataspaces"];
      }
    }

    // 1b) Normalise section membership. NestJS merges class-level and
    // method-level @ApiTags, so an operation could end up double-tagged and
    // Assign each operation exactly one of the canonical sections here
    // (Health, Dataspaces, Resources, Query, Write, Domain, Deprecated). A
    // string applies to every verb of the path; a per-verb map when the verbs
    // belong to different sections. This map is the single source of truth
    // and overrides whatever the decorators produced.
    const sectionByPath: Record<string, string | Record<string, string>> = {
      // Health: identity, probes, registries, metrics.
      "/info": "Health",
      "/health/info": "Health",
      "/health/liveness": "Health",
      "/health/readiness": "Health",
      "/metrics": "Health",
      "/auth/token": "Health",
      // Resources: manifest generation is a read of dataspace content.
      "/manifests/build": "Resources",
      // Query: search, growing/channel reads, graph query languages,
      // array compute + jobs.
      "/query/resources/find": "Query",
      "/query/growing": "Query",
      "/graphql": "Query",
      "/query/graph": "Query",
      "/query/arrays": "Query",
      // Jobs: one lifecycle for every `async: true` operation.
      "/jobs": "Query",
      "/jobs/{id}": "Query",
      "/rdf/{artifact}": "Query",   // static vocabulary (context, ontology, alignment)
      // EPC: export is a read, upload is a write.
      "/dataspaces/{dataspaceId}/epc": { get: "Resources", put: "Write" },
      // Write: transactions belong with the writes they guard.
      "/dataspaces/{dataspaceId}/transactions": "Write",
      "/dataspaces/{dataspaceId}/transactions/{transactionId}": "Write",
      // Domain: imports, well discovery, vocabularies, log-structure alignment.
      "/wells": "Domain",
      "/dataspaces/{dataspaceId}/import/{kind}": "Domain",
      "/dataspaces/{dataspaceId}/log-structure/align": "Domain",
      "/vocab/{vocabulary}": "Domain",
      "/vocab/{vocabulary}/validate": "Domain"
    };
    for (const [p, tag] of Object.entries(sectionByPath)) {
      const item = paths[absolute(p)];
      if (!item) continue;
      for (const [verb, op] of Object.entries(item)) {
        if (!op || typeof op !== "object") continue;
        const section = typeof tag === "string" ? tag : tag[verb];
        if (section) (op as { tags?: string[] }).tags = [section];
      }
    }

    // 1c) Every operation flagged `deprecated: true` by its controller moves
    // to the trailing Deprecated section, whatever its topic, so the live
    // sections only show routes a client should still call.
    for (const item of Object.values(paths)) {
      for (const op of Object.values(item as Record<string, unknown>)) {
        if (op && typeof op === "object" && (op as { deprecated?: boolean }).deprecated) {
          (op as { tags?: string[] }).tags = ["Deprecated"];
        }
      }
    }

    // 1d) Canonical verb order inside each path item: read before write,
    // delete last (GET, HEAD, POST, PUT, PATCH, DELETE). NestJS emits verbs in
    // controller declaration order, which put e.g. DELETE …/{guid} ahead of
    // GET …/{guid}.
    const verbOrder = ["get", "head", "post", "put", "patch", "delete", "options", "trace"];
    for (const [key, item] of Object.entries(paths)) {
      const entries = Object.entries(item as Record<string, unknown>);
      const rank = (k: string): number => {
        const i = verbOrder.indexOf(k);
        return i === -1 ? -1 : i; // non-verb keys (parameters, summary) stay first
      };
      entries.sort(([a], [b]) => rank(a) - rank(b));
      paths[key] = Object.fromEntries(entries);
    }

    // 2) Order the paths. One section per topic, in the order a user meets
    // them; inside a section the common calls come first and the niche /
    // deprecated ones sit at the bottom. Every route must be listed here:
    // anything missing falls to the end alphabetically.
    const workflowOrder = [
      // ── Health (identity → probes → registries → metrics) ──
      "/info",
      "/health/readiness",
      "/health/liveness",
      "/metrics",
      "/auth/token",
      // ── Dataspaces (lifecycle: create → inspect → lock → validate → clone → delete) ──
      "/dataspaces",                                                              // list & create
      "/dataspaces/{dataspaceId}/info",                                           // info
      "/dataspaces/{dataspaceId}/lock",                                           // lock / unlock
      "/dataspaces/{dataspaceId}/validate",                                       // validate content
      "/dataspaces/{dataspaceId}/clone",                                          // clone (new dataspace, or ?intoExisting)
      "/dataspaces/{dataspaceId}/collaboration",                                  // OSDU collaboration project (bind / inspect)
      "/dataspaces/{dataspaceId}",                                                // delete
      // ── Resources: drill-down (dataspace → type → object → references → arrays → array content) ──
      "/dataspaces/{dataspaceId}/resources/all",                                  // all resources
      "/dataspaces/{dataspaceId}/resources",                                      // types (+ put objects)
      "/dataspaces/{dataspaceId}/resources/{dataObjectType}",                     // by type
      "/dataspaces/{dataspaceId}/resources/{dataObjectType}/{guid}",              // one object (+ delete)
      "/dataspaces/{dataspaceId}/resources/{dataObjectType}/{guid}/targets",      // referenced-by
      "/dataspaces/{dataspaceId}/resources/{dataObjectType}/{guid}/sources",      // referencing
      "/dataspaces/{dataspaceId}/resources/{dataObjectType}/{guid}/arrays",       // arrays of an object
      "/dataspaces/{dataspaceId}/resources/{dataObjectType}/{guid}/arrays/{pathInResource}/metadata", // array metadata
      "/dataspaces/{dataspaceId}/resources/{dataObjectType}/{guid}/arrays/{pathInResource}",          // array content (sub-array)
      // ── Resources: export, projections, rarely used / deprecated (section bottom) ──
      "/dataspaces/{dataspaceId}/epc",                                            // export dataspace / uuid subset as EPC+H5
      "/dataspaces/multi-resources/get-content",                                  // batch get object content
      "/manifests/build",                                                         // build OSDU load manifest (poll on /jobs)
      // ── Query (find → growing/channel reads → graph languages → compute → jobs) ──
      "/query/resources/find",                                                    // DiscoveryQuery (13) / Discovery (3): find, content, edges
      "/query/growing",                                                           // GrowingObject (6) + ChannelSubscribe (21)
      "/graphql",                                                                 // typed record retrieval
      "/query/graph",                                                             // openCypher traversal / SPARQL
      "/query/arrays",                                                            // compute envelope (sync or async)
      "/jobs",                                                                  // list async jobs (?type=&status=)
      "/jobs/{id}",                                                             // poll / cancel
      "/rdf/{artifact}",                                                        // semantic-web vocabulary (context, ontology, alignment)
      // ── Write (transaction → objects → arrays → clone; EPC upload shares the Resources /epc path) ──
      "/dataspaces/{dataspaceId}/transactions",
      "/dataspaces/{dataspaceId}/transactions/{transactionId}",
      "/dataspaces/{dataspaceId}/resources/{dataObjectType}/{guid}/clone", // clone one object + its referencing sources
      "/dataspaces/{dataspaceId}/resources/arrays",
      // ── Domain (discover → import kinds → helpers → vocabularies) ──
      "/wells",                                              // discover wells across dataspaces
      "/dataspaces/{dataspaceId}/import/{kind}",             // witsml | trajectory | logs | markers | bingrid | horizon | crs | points | polylines | surface
      "/dataspaces/{dataspaceId}/log-structure/align",       // helper: co-index curves onto one index axis
      "/vocab/{vocabulary}",                                 // pwls / seismic: catalogue, resolve, load
      "/vocab/{vocabulary}/validate",
      // ── Deprecated (always last; each op names its replacement) ──
      "/health/info",                                                             // use /info
      "/dataspaces/{dataspaceId}/graph/all",                                      // use …/resources/all?edges=true
      "/dataspaces/{dataspaceId}/graph/{dataObjectType}/{guid}/targets",          // use …/{guid}/targets?edges=true
      "/dataspaces/{dataspaceId}/graph/{dataObjectType}/{guid}/sources"           // use …/{guid}/sources?edges=true
    ];
    const orderIndex = (p: string): number => {
      const i = workflowOrder.indexOf(relative(p));
      return i === -1 ? workflowOrder.length : i;
    };
    const sorted = Object.entries(paths).sort(
      ([a], [b]) => orderIndex(a) - orderIndex(b) || a.localeCompare(b)
    );
    document.paths = Object.fromEntries(sorted) as typeof document.paths;
  }

  // Generate the API spec files with 2-space indentation forced. All three are
  // derived from the same in-memory `document` so they never drift:
  //   - swagger.json   : historical filename kept for backwards compatibility
  //   - openapi.json   : canonical OpenAPI 3 JSON (byte-identical to swagger.json)
  //   - openapi.yaml   : YAML rendering of the same document
  // Do not generate the files in production.
  if (process.env.NODE_ENV !== "production") {
    const specJson = JSON.stringify(document, null, 2);
    fs.writeFileSync("./swagger.json", specJson);
    fs.writeFileSync("./openapi.json", specJson);
    fs.writeFileSync(
      "./openapi.yaml",
      yaml.dump(document, { noRefs: true })
    );
  }

  // default document URLs are siblings of the UI path ("<path>-json"/"-yaml"),
  // e.g. "/api/reservoir-ddms/v2-json". Prefix-scoped ingress (the cimpl Istio
  // VirtualService matches the segment-aware prefix "/api/reservoir-ddms/v2")
  // does NOT route that sibling segment, so the spec 404s at the gateway.
  // Nesting the documents under the prefix keeps the raw JSON/YAML reachable
  // through the ingress ("<path>/openapi.json" and "<path>/openapi.yaml").
  SwaggerModule.setup(restApiRoutePath, nestApp, document, {
    jsonDocumentUrl: `${specBase}/openapi.json`,
    yamlDocumentUrl: `${specBase}/openapi.yaml`,
    swaggerOptions: {
      apisSorter: "alpha",
      // Preserve the spec (workflow) order of operations within each tag
      // rather than sorting alphabetically, so the UI reads as a drill-down.
      modelsSorter: "alpha",
      tagsSorter: (a: any, b: any) => {
        const order = document.tags?.map((t: any) => t.name) ?? [];
        const ia = order.indexOf(a);
        const ib = order.indexOf(b);
        return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
      }
    }
  });

  // Some ingress layers (e.g. Istio/Envoy path normalization) decode the "%2F"
  // in a dataspace id (e.g. "demo/Volve" -> …/dataspaces/demo%2FVolve/…) back
  // to a literal "/" before the request reaches this pod, which splits the id
  // across path segments and breaks route matching (spurious 404s). Re-encode
  // it here so slash-containing dataspace ids route correctly on every platform.
  nestApp.use(
    (
      req: express.Request,
      _res: express.Response,
      next: express.NextFunction
    ) => {
      const normalized = normalizeDataspacePath(req.url);
      if (normalized !== req.url) {
        req.url = normalized;
      }
      return next();
    }
  );

  nestApp.use(express.json({ limit: restApiBodyLimit }));
  nestApp.use(express.urlencoded({ limit: restApiBodyLimit, extended: true }));
  // Apollo serves GraphQL under the REST base path (graphqlRoutePath, the path
  // the OpenAPI document publishes). Keep the bare "/graphql" answering for
  // standalone deployments and existing clients by rewriting it in place.
  nestApp.use(
    (
      req: express.Request,
      _res: express.Response,
      next: express.NextFunction
    ) => {
      if (
        graphqlRoutePath !== graphqlLegacyRoutePath &&
        (req.url === graphqlLegacyRoutePath ||
          req.url.startsWith(`${graphqlLegacyRoutePath}?`))
      ) {
        req.url = graphqlRoutePath + req.url.slice(graphqlLegacyRoutePath.length);
      }
      return next();
    }
  );
  // Raw body parser for binary array uploads (PUT .../arrays/:path with
  // `Content-Type: application/octet-stream`). Only octet-stream requests are
  // matched, so JSON/urlencoded routes are unaffected.
  nestApp.use(
    express.raw({ type: "application/octet-stream", limit: restApiBodyLimit })
  );
  // Compress responses (gzip/brotli via Accept-Encoding negotiation). This is a
  // pure bytes-on-wire win for the JSON routes - especially large numeric array
  // payloads, which compress very well. We explicitly skip
  // `application/octet-stream` (our raw binary array responses) so we don't burn
  // CPU gzipping already-compact, poorly-compressible float/int buffers and can
  // keep streaming them straight through. `Cache-Control: no-transform` is still
  // honoured by the default filter for every other type.
  nestApp.use(
    compression({
      filter: (req, res) => {
        const type = res.getHeader("Content-Type");
        if (
          typeof type === "string" &&
          type.includes("application/octet-stream")
        ) {
          return false;
        }
        return compression.filter(req, res);
      }
    })
  );
  nestApp.use(helmet());
  nestApp.use(helmet.hidePoweredBy());
  nestApp.use(helmet.noSniff());
  nestApp.use(helmet.contentSecurityPolicy());

  // Set REST allowed methods to add security
  const allowedMethods = ["POST", "GET", "DELETE", "PUT", "PATCH"];
  nestApp.use(
    (
      req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (!allowedMethods.includes(req.method)) {
        res.status(405).send("Method Not Allowed");
        return;
      }
      return next();
    }
  );

  const adapt = nestApp.getHttpAdapter().getInstance();
  adapt.get("/swagger-ui/index.html", function (req, res) {
    return res.redirect(302, restApiRoutePath);
  });

  /*****************************************************************/
  /// Swagger endpoints
  nestApp.set("json replacer", bigIntToString);
  return nestApp;
}
