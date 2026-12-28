# Release Notes: Reservoir DDMS Client — M28

Delta over M27 (`release/0.30`). Everything shipped in M27 (`RddmsClient` SDK,
OSDU manifest builder, WITSML store, EPC upload, RESQML validator, linked-data
layer, GraphQL) is inherited unchanged. The REST base path is
`/api/reservoir-ddms/v2` on OSDU deployments and `/Reservoir/v2` standalone;
examples below use `$API` for it.

## Highlights

| Capability | Entry point |
|---|---|
| Discovery and drill-down of a dataspace (ETP 13 / 6 / 21) | `POST /query/resources/find`, `POST /query/growing` |
| One graph, three query languages | `POST /graphql`, `POST /query/graph` (`cypher` / `sparql`) |
| Server-side array compute (stats, K-maps, aim points) | `POST /query/arrays`, GraphQL `stats` / `reduce` / `where` / `screen` |
| Object clone with its sources, store-to-store dataspace copy | `POST …/resources/{type}/{guid}/clone`, `POST /dataspaces/{id}/clone` with `Remote` |
| Standards-first well ingest | `PUT /dataspaces/{ds}/import/{witsml\|trajectory\|logs\|markers\|bingrid}` |
| Column-based tables (EML 2.3) | `PUT /dataspaces/{ds}/resources?format=column-table` |
| Dependency-closed EPC export | `GET /dataspaces/{id}/epc` |
| Manifest build: selective closure, build-and-ingest, async jobs | `POST /manifests/build` |
| PWS-aligned collaboration projects | `POST\|GET /dataspaces/{id}/collaboration` |
| PWLS per-vendor resolution and opt-in ingest validation | `GET /vocab/pwls`, `RDMS_PWLS_VALIDATION` |
| One job queue for every `async: true` route | `GET /jobs`, `GET\|DELETE /jobs/{id}` |
| Array-contract preflight on writes | `PUT …/resources?validate=strict` |
| Dataspace custom data update (DataspaceOSDU `PutDataspaceInfo`) | `PATCH /dataspaces/{id}/info` |
| Transactions survive a dropped WebSocket (CoreOSDU `ResumeSession`) | `RDMS_ETP_RESUME_TIMEOUT_MS` |

```mermaid
flowchart LR
  subgraph Read["Read (no transaction)"]
    F[POST /query/resources/find] --> G[POST /query/growing]
    F --> A[POST /query/arrays]
    F --> Q[POST /graphql · /query/graph]
    E[GET /dataspaces/id/epc]
  end
  subgraph Write["Write (auto or caller transaction)"]
    R[PUT /resources · /resources/arrays]
    I[PUT /import/witsml · trajectory · logs · markers · bingrid]
    C[POST …/clone]
  end
  subgraph OSDU
    M[POST /manifests/build] --> S[(Storage / PWS)]
    P[POST /collaboration] --> S
  end
  R --> M
  I --> M
```

## Breaking changes (post-M26 routes only)

Routes introduced after M26 (0.29) were not frozen; M28 folds them. M26 routes
are untouched. Old paths answer `404`.

| Removed | Use instead |
|---|---|
| `GET …/arrays/{path}/{stats\|reduce\|where\|compute}`, `POST …/arrays/{where-multi\|arith}`, `POST …/compute/batch`, `POST /dataspaces/{ds}/arrays/compute` | `POST /query/arrays` (`op`, `dataspaceId`, optional `async`, `batches`) |
| `/query/objects/find`, `/query/graph/search`, `POST /witsml/query` | `POST /query/resources/find` (`includeContent`, `includeEdges`, `titleContains`, `uuids`, `skip`, `top`) |
| `/query/growing/{metadata\|range}`, `/query/channels/metadata` | `POST /query/growing` |
| `POST /cypher`, `POST /sparql` | `POST /query/graph` with `language` |
| `GET /compute/jobs*`, `GET /manifests/jobs/{id}` | `GET /jobs`, `GET\|DELETE /jobs/{id}` |
| `/rdf/context`, `/rdf/ontology`, `/rdf/alignment` | `GET /rdf/{artifact}` |
| `GET /pwls/*`, `POST /pwls/validate`, `POST /seismic/validate` | `GET /vocab/{pwls\|seismic}`, `PUT /vocab/pwls`, `POST /vocab/{v}/validate` |
| `PUT /witsml/store`, `PUT …/wells/{trajectory\|logs\|markers}`, `PUT …/seismic/bingrid`, `POST …/wells/*/import` | `PUT /dataspaces/{ds}/import/{kind}` |
| `PUT …/resources/tables/column-based` | `PUT …/resources?format=column-table` |
| `PUT /dataspaces/{id}/copy` | `POST /dataspaces/{id}/clone?intoExisting=true` |
| `POST /dataspaces/{id}/epc/upload` | `PUT /dataspaces/{id}/epc` |
| `GET /dataspaces/{id}/deleted` | `GET …/resources/all?deleted=true` |
| `GET …/resources/{type}/{guid}/rdf` | `GET …/resources/{type}/{guid}?$format=turtle\|jsonld\|ntriples\|csv\|graphml` |
| `GET /health/{capabilities\|converters}` | `GET /info?include=capabilities,converters` |
| `/ddms/v3/*` Wellbore-DDMS-shaped shim | `PUT /dataspaces/{ds}/import/{logs\|trajectory}` with body `id` |

Deprecated, still served with `Deprecation` + `Link: rel="successor-version"`
headers: `GET /health/info` (→ `GET /info`), `GET …/graph/all|…/targets|…/sources`
(→ `GET …/resources/all?edges=true`).

Swagger is regrouped into Health, Dataspaces, Resources, Query, Write, Domain
(Well, PWLS, Seismic) and a trailing Deprecated section. `POST /graphql` is
served under the REST base path (`$API/graphql`); the bare `/graphql` remains
an alias for standalone deployments.

## Discovery and drill-down

| Route | Protocol | Body |
|---|---|---|
| `POST /query/resources/find` | DiscoveryQuery 13 (Discovery 3 fallback) | `uri` (string or array), `scope: targets\|sources`, `depth`, `dataObjectTypes`, `modifiedSince`, `titleContains`, `uuids`, `skip`, `top`, `includeContent` (+`format: xml\|json`), `includeEdges`, `countObjects` |
| `POST /query/growing` | GrowingObject 6, ChannelSubscribe 21 | `uri`; `startIndex`/`endIndex` (+`includeOverlapping`) for parts; `includeChannels` for curve metadata |

Response of `find`: `{ total, resources[{ uri, dataObjectType, uuid, … , data? }], links? }`.
`growing` answers `501` when the store lacks protocol 6 (or 21).

```http
POST $API/query/resources/find
{ "uri": "eml:///dataspace('demo/Drogon')",
  "dataObjectTypes": ["witsml21.ChannelSet"], "titleContains": "GR", "top": 20 }

POST $API/query/growing
{ "uri": "eml:///dataspace('demo/Drogon')/witsml21.ChannelSet(…)", "includeChannels": true }

POST $API/query/growing
{ "uri": "…/witsml21.Trajectory(…)", "startIndex": 1000, "endIndex": 1500 }
```

SDK: `rddms.query.findResources(opts)`, `rddms.query.growing(opts)`.

## Graph queries

All three evaluate read-only against a pre-fetched in-memory graph (10-hop cap).

| Language | Route | Use |
|---|---|---|
| GraphQL | `POST $API/graphql` | retrieval by shape; `targets(depth, scope)`, `sources(depth)`, edge `role`, array compute fields |
| openCypher | `POST /query/graph` `{ language: "cypher" }` | connectivity: `MATCH … RETURN`, variable-length paths, `WHERE`, `ORDER BY`, `SKIP`, `LIMIT`, `$params` |
| SPARQL 1.1 | `POST /query/graph` `{ language: "sparql" }` | `SELECT` / `ASK` / `CONSTRUCT` / `DESCRIBE` over the triples `/rdf/*` emits; `format: json\|turtle\|jsonld` |

Writes, `WITH`/`UNWIND`/`CALL`/`OPTIONAL MATCH` (Cypher) and `OPTIONAL`/`UNION`/
`MINUS`/`BIND`/`VALUES`/`GROUP BY`/`SERVICE` (SPARQL) answer `400`.

Edge `role` = the DOR field name on the source object when the store reports it
(`RepresentedInterpretation`, `InterpretedFeature`, `SupportingRepresentation`),
otherwise inferred from the RESQML tier chain.

```graphql
query {
  resource(uri: "eml:///dataspace('demo')/resqml20.obj_IjkGridRepresentation(…)") {
    targets(depth: 3) { uri dataObjectType }
    stats(pathInResource: "/RESQML/…/values", bins: 10, rangeLo: 0, rangeHi: 0.4) { count mean p50 histogram }
  }
  screen(dataspaceUri: "eml:///dataspace('demo')",
         filters: [{ titleContains: "poro", operator: "GT", threshold: 0.1 },
                   { titleContains: "SW",   operator: "LT", threshold: 0.5 }])
  { count components bodyCount bci bcj bck }
}
```

```http
POST $API/query/graph
{ "language": "cypher", "dataspaceUri": "eml:///dataspace('demo/Drogon')",
  "query": "MATCH p = (g {id: $gridId})-[*1..5]-(x) RETURN p", "parameters": { "gridId": "0c8a…" } }

POST $API/query/graph
{ "language": "sparql", "dataspaceUri": "eml:///dataspace('demo/Drogon')",
  "query": "SELECT ?name WHERE { ?p rddms:supportingRepresentation ?g . ?g a rddmst:resqml20.IjkGridRepresentation . ?p rdfs:label ?name }" }
```

Pre-declared SPARQL prefixes: `rdf`, `rdfs`, `xsd`, `dcterms`,
`rddms: <https://rddms.opengroup.org/ontology#>`, `rddmst: <https://rddms.opengroup.org/type#>`.
SDK: `rddms.cypher.run()`, `rddms.sparql.run()`.

## Server-side array compute

`POST /query/arrays` asks the store to reduce an array; only the summary crosses
the wire. `501` when the store lacks the extension (detect up front via the
`supportedArrayExtensions` capability in `GET /info?include=capabilities`).

| `op` | Parameters | Result |
|---|---|---|
| `stats` | `rangeLo`, `rangeHi`, `bins` | count, nullCount, min, max, mean, stddev (population), sum, `inRangeCount`, `histogram[]`, `p10/p50/p90` |
| `reduce` | `reducer: sum\|mean\|min\|max\|count\|net`, `k0`, `k1`, range, `cellDz` | `[nj, ni]` column map (`map`, `ni`, `nj`) |
| `where` | `rangeLo`, `rangeHi` | count, ijk bounding box, ijk centroid |
| `where-multi` | `predicates[{ target, rangeLo, rangeHi }]` (≤ 16, same shape) | intersection count, bbox, centroid, `components`, largest 6-connected body (`bodyCount`, `bci/bcj/bck`) |
| `arith` | expression over arrays | derived array |

Add `"async": true` for a `202` job. Guards: `400` bad range/op/K-zone,
`404` missing array, `412` shape mismatch in `where-multi`.

```http
POST $API/query/arrays
{ "dataspaceId": "demo/Drogon", "op": "stats",
  "target": { "dataObjectType": "resqml20.obj_ContinuousProperty", "guid": "…", "pathInResource": "/RESQML/…/values" },
  "rangeLo": 0.1, "rangeHi": 0.4, "bins": 20 }

POST $API/query/arrays
{ "dataspaceId": "demo/Drogon", "op": "reduce", "reducer": "net", "cellDz": 2.0,
  "target": { … }, "rangeLo": 0.1, "rangeHi": 1, "k0": 0, "k1": 12 }
```

SDK: `ResqmlClient.getDataArray{Stats,Reduce,Where,WhereMulti}()`; the RESQML
`GenericProperty` statistics, the `WellLog` depth range and the ProdML
`ProductionValues` summary converters use the reducer first and fall back to a
client-side pass when it is absent.

Windowed reads: `GET …/arrays/{path}?starts=&counts=` returns an N-D subarray;
`Accept: application/octet-stream` or `?format=binary` returns raw bytes with
`x-array-dtype` / `x-array-dimensions` headers (M27 spelled them `X-Array-Type` /
`X-Array-Dimensions`).

## Jobs

Every route accepting `async: true` (`POST /query/arrays`, `POST /manifests/build`,
`POST /dataspaces/{id}/clone` with `Remote.Async`) answers `202` with the same job
view `{ id, type, status, progress, result }`.

```http
GET    $API/jobs?type=manifest-build&status=running
GET    $API/jobs/{id}            # 404 for unknown or evicted ids
DELETE $API/jobs/{id}
```

Limits: `RDMS_COMPUTE_JOB_CONCURRENCY`, `RDMS_COMPUTE_JOB_TTL_MS`, `RDMS_COMPUTE_JOB_MAX`.
SDK: `rddms.jobs.list()`, `.get()`, `.cancel()`.

## Clone and copy

**Object clone** — `POST /dataspaces/{id}/resources/{type}/{guid}/clone`
`{ sourcesDepth?: 0..10, dataObjectTypes?: [] }` copies the object and the
objects referencing it inside the same dataspace: new UUIDs, rewritten
references, duplicated arrays. `201` with the copy URIs; `400` unknown root;
`501` store without StoreOSDU 2404. Runs in the caller's `?transactionId=` or
one the gateway opens and commits.

**Store-to-store dataspace copy** — `POST /dataspaces/{id}/clone` with `Remote`:

```json
{ "DataspaceId": "demo/Drogon",
  "Remote": { "Store": "backup", "Direction": "to", "CreateTarget": true, "TimeoutMs": 600000, "Async": false } }
```

`Direction: "to"` (default) makes this store **push** to the remote
(DataspaceOSDU 2424 `CopyDataspaceToRemote`), falling back to the remote
**pulling** from this store (`CopyDataspaceFromRemote`) when this store lacks
2424 or message 11, or the remote cannot receive; `from` makes this store pull.
The answer's `mode` is `push` or `pull`. Target must exist and be empty (`412`)
unless `CreateTarget`. Configure remotes with
`RDMS_REMOTE_TARGETS='{"backup":{"url":"…","storeUrl":"…","partition":"…"}}'`
and `RDMS_ETP_PEER_URL` (how remotes reach this store when they pull). `501`
when the target store lacks 2424 or the pulling store predates message 9, `504`
on store-side timeout.

**Local clone** — `POST /dataspaces/{id}/clone?intoExisting=true` (body
`DataspaceId` = existing target).

SDK: `rddms.resources.clone()`, `rddms.dataspaces.clone()`. Client:
`ResqmlClient.copyDataspaceFromRemote()` / `copyDataspaceToRemote()`.

## Dataspace custom data (`PATCH /dataspaces/{id}/info`)

```http
PATCH $API/dataspaces/{id}/info[?override=true]
{ "CustomData": { "stage": "QC" } }
```

Updates the custom data of one dataspace in place (DataspaceOSDU 2424
`PutDataspaceInfo`): merged by default (a merge cannot remove a key);
`override=true` replaces the whole custom data (`{}` clears it). Answers the
updated info in the shape of `GET /dataspaces/{id}/info`. `400` when
`CustomData` is not a plain object, `404` unknown dataspace, `403` without write
access, `501` store without 2424. Objects are not touched. SDK:
`rddms.dataspaces.updateInfo(ds, customData, { override })`. Client:
`ResqmlClient.putDataspaceInfo(dataspaces, override?)` (one `ErrorInfo` per
dataspace, partial success allowed), `updateDataspaceCustomData(uri, customData,
override?)`.

## Transaction session resume (`CoreOSDU.ResumeSession`)

When the WebSocket of a REST transaction (`POST /transactions`) drops without
`Core.CloseSession`, the gateway resumes the store session (CoreOSDU 2400), so the
open transaction and its `transactionId` survive. Requests on the transaction,
commit and rollback included, wait for the pending resume; transient failures
are retried within `RDMS_ETP_RESUME_TIMEOUT_MS` (default 30000, `0` disables).
The transaction answers `410` as before when the store lacks 2400, no longer
keeps the session, rejects the token or the budget runs out. A drop during
commit or rollback is never resumed; a request already in flight still fails.
Client: `ResqmlClient.resumeSession({ jwToken?, timeoutMs? })`,
`canResumeSession()`, `SessionNotResumableError`. `RequestSession.clientInstanceId`
is now a random UUID per client and `isInSession()` really compares the session id.

## Writing objects and arrays

Grids, properties, horizons, faults and framework interpretations are written as
RESQML objects plus arrays; the SDK builders (`parseGrdecl`, `buildIjkGrid`,
`buildHdfProxy`, `buildGrid2d`, `buildPointSet`, `buildPolylineSet`,
`buildStratigraphicColumn`, `buildRockFluidModel`, `buildGridConnectionSet`,
`buildBlockedWellbore`, `buildRegionSet`, …) compose them client-side.

```ts
const proxy = builders.buildHdfProxy({ version: "2.0.1" });
const grid  = builders.buildIjkGrid({ title, hdfUuid: proxy.uuid, crsUuid, grid: builders.parseGrdecl(deck) });
await rddms.model.put(ds, { objects: [proxy.object], parts: [grid] });   // one batch: container + grid
```

| Route | Purpose |
|---|---|
| `PUT /dataspaces/{ds}/resources` | JSON/XML objects. `?validate=true\|strict` also runs the array-contract preflight (referenced arrays resolved and compared with stored metadata; missing = warning, count/type mismatch = error, `400` under `strict`). Store rejections map to `400`/`412` with the store message. |
| `PUT /dataspaces/{ds}/resources/arrays` | JSON batch: `Data` as numbers or base64, `Starts`/`Counts` for subarrays, `null` → NaN. |
| `PUT /dataspaces/{ds}/resources/{type}/{guid}/arrays/{path}` | One array as `application/octet-stream` with `?arrayType=&dimensions=` (+ `starts`/`counts`); empty body pre-allocates. |
| `PUT /dataspaces/{ds}/resources?format=column-table` | Column-based table → EML 2.3 `ColumnBasedTable` (one `PropertyKind`-bound column per curve, values as external arrays). |
| `PUT /dataspaces/{id}/epc` | EPC (+ HDF5) upload; `?autoIngest` builds and ingests the manifest. |

Arrays need their container object (`EpcExternalPartReference`) in the same or an
earlier transaction. The lock routes answer `409` when the dataspace is already in
the requested state. `RDMS_COMMIT_BATCH_SIZE=0` uploads an EPC in a single
transaction (required on stores that enforce the orphan-array rule, see below).

## Well and seismic ingest (`PUT /dataspaces/{ds}/import/{kind}`)

Writes auto-open and commit a transaction unless `?transactionId=` is given.

| `kind` | Input | Output |
|---|---|---|
| `witsml` | WITSML 2.1 object (XML/JSON); optional `arrays[{ mnemonic, dimensions, data \| base64, arrayType?, containerUuid? }]` | Object stored; inline sample data above 64 KiB (or `?override=true`) externalised to ETP arrays, N-D shapes preserved |
| `trajectory` | WITSML 2.1 `Trajectory`, or body `{ id }` = Wellbore DDMS trajectory record | `WellboreTrajectoryRepresentation` + `MdDatum` + `WellboreInterpretation`/`Feature`; minimum-curvature geometry when stations lack positions |
| `logs` | `{ id, version?, wellboreUuid?, wellUuid?, originator? }` = Wellbore DDMS `WellLog` | WITSML 2.1 `ChannelSet` with channel arrays, `Well`/`Wellbore` anchors with deterministic UUIDs and the OSDU id as `osdu` alias |
| `markers` | marker frame spec (MD picks, interpretation by uuid / SRN / title) | `WellboreMarkerFrameRepresentation` + one `WellboreMarker` per pick |
| `bingrid` | OSDU P6/98 `SeismicBinGrid` (`?version=`) | `SeismicLatticeFeature` + `GenericFeatureInterpretation` + `Grid2dRepresentation` (metadata only) |

```bash
curl -X PUT "$API/dataspaces/demo%2Ffield/import/logs" -H "Authorization: Bearer $TOK" -H "data-partition-id: osdu" \
     -H 'content-type: application/json' -d '{"id":"osdu:work-product-component--WellLog:…"}'
curl -X PUT "$API/dataspaces/demo%2Ffield/import/markers" … -d @markers.json
```

`RDMS_WDMS_PATH` (default `/api/os-wellbore-ddms/ddms/v3`) is resolved against
`RDMS_OSDU_URL`; the caller's bearer and partition are forwarded. Missing record
`404`, record without curves/bulk `400`.

LAS/CSV/DLIS conversion (`lasToWitsmlChannelSetXml`) emits one schema-complete
`ChannelSet` with inline `Channel`s and the mandatory `Index`.

## PWLS vocabulary

`GET /vocab/pwls` lists the catalog (`status` counts included);
`GET /vocab/pwls?mnemonic=GR&vendor=&uom=&include=hierarchy` resolves one
mnemonic; `PUT /vocab/pwls` loads a vendor catalog (additive, per `Company Name`;
Schlumberger bundled, Halliburton/Baker Hughes column spellings accepted);
`POST /vocab/pwls/validate` checks a curve list.

Resolution: one vendor or all vendors agree → `matchedVia: vendor`; vendors
disagree → `vendor` hint, then a dimensionally compatible `uom` hint, otherwise
`matchedVia: ambiguous` with `candidates[]`. Intuitive aliases (`INC`, `AZM`,
`EAST`, `NORTH`, `DOD`) resolve as a fallback.

Ingest guard on `import/witsml`: `RDMS_PWLS_VALIDATION=off|warn|reject`
(default `off`; body override `pwlsValidation`, vendor from `pwlsVendor` or
`serviceCompany`). `warn` logs, `reject` answers `422` for unknown mnemonics;
ambiguity never rejects. Verdict echoed as `pwls: { mode, vendor, unknownMnemonics, ambiguousMnemonics, warnings }`.

## EPC export

`GET /dataspaces/{id}/epc?uuids=a,b&includeReferences=true` writes a
self-contained `.epc` (OPC zip with embedded HDF5, `_rels` written) covering the
dependency closure of the seeds, or the whole dataspace when `uuids` is omitted.
`404` for an unknown dataspace. SDK: `rddms.epc.download()`.

## Manifest build (`POST /manifests/build`)

| Option | Effect |
|---|---|
| `uris` | dataspace URI(s) or specific objects |
| `followReferences` | expand selected objects to their transitive closure, emitted as first-class records |
| `excludePatterns` | type wildcards (`*Activity`) or kind aliases: `wells`, `wellbores`, `logs`, `markers`, `trajectories`, `properties`, `activities`, `grids`, `seismic`, `interpretations`, `representations`, `features` |
| `typePatterns`, `propertyFilter` | inclusion filters (CRS always kept) |
| `ingest: "records" \| "workflow"` | build and ingest in one call: direct Storage `PUT` or Workflow `Osdu_ingest`; `catalogIngestion` in the response |
| `async: true` | `202` job; `result.manifest`, `result.diagnostics` |

```jsonc
{ "uris": ["eml:///dataspace('demo/Drogon')/resqml20.obj_TriangulatedSetRepresentation(a3f3…)"],
  "followReferences": true, "excludePatterns": ["wells", "logs"], "ingest": "records" }
```

Converters added: ProdML 2.3 `ProductVolume`, `AssetProductionVolumes` →
`ProductionValues:1.1.1`; `ProductionWellTests`, `WellProductionParameters`,
`Report`, `ReportingEntity` → `GenericRepresentation:1.2.0`. `GenericProperty`
records carry `RealizationIndices` from scalar and inline integer arrays.
`LocalModelCompoundCrs` fills the geodetic identity. A local CRS that states its
datum transformation (the `osdu/crs/boundCtEpsg` ExtraMetadata the `kind=crs`
import writes) is catalogued as the bound CRS: `BoundProjected:EPSG::<p>_EPSG::<ct>`
with an early-bound persistable reference, and the WGS 84 footprint is computed
with that transformation instead of the first bound CRS the catalog returns.
Activity records state `ParentProjectID` when the dataspace is bound to a
collaboration project.

## Collaboration projects (PWS)

The implicit per-dataspace `CollaborationProject` record and the `x-collaboration`
header on every OSDU call are gone. `x-collaboration` (`id=<uuid>,application=<app>`,
bare uuid accepted) is a pass-through on `POST /manifests/build`,
`PUT /dataspaces/{id}/epc?autoIngest` and the ingest routes, sent only on
collaboration-scoped Storage calls, never on reference-data lookups.

```http
POST $API/dataspaces/demo%2FDrogon/collaboration
{ "membership": "wip",     "uris": ["eml:///dataspace('demo/Drogon')"] }   # ingest under the project namespace
POST $API/dataspaces/demo%2FDrogon/collaboration
{ "membership": "trusted", "uris": ["…"] }                                   # assign existing records (412 lists missing ids)
GET  $API/dataspaces/demo%2FDrogon/collaboration                             # project, resources, wipResources
```

The project is `project` from the body, else the binding stored in the dataspace
`CustomData.collaborationProject`, else a uuid-v5 project of the dataspace name
created in PWS with the dataspace ACL/legal tags. Requires `RDMS_OSDU_URL` with
`/api/pws/v1`; `424` when PWS is unreachable.

## Service info and tooling

- `GET /info?include=capabilities,converters` — service info, ETP capability
  document, registered EnergyML→OSDU converters.
- `npm run openAPI` writes `swagger.json`, `openapi.json` and `openapi.yaml` from
  one Nest document; `npm run build` runs it.
- `npm run test:integration` covers the CoreOSDU resume, `PutDataspaceInfo`
  (protocol and `PATCH …/info`) and, opt-in with `RDMS_TEST_PUSH_TARGET_URL`
  (a **second** store: a store cannot push to itself), `CopyDataspaceToRemote`.
- Write errors carry the store code and message (`400` invalid object/URI, `404`
  unknown dataspace, `409` lock conflict, `412` missing reference / orphan array).

## Known limitations

- EPC + HDF5 upload on a store enforcing the orphan-array rule: arrays are
  committed with their container batch, not their owner's; use
  `RDMS_COMMIT_BATCH_SIZE=0` (single transaction) until #247 is fixed.
- Protocol 21 `SubscribeChannels` is `ENOTSUPPORTED` server-side;
  `POST /query/growing` with `includeChannels` is discovery only. Protocol 7
  (GrowingObjectNotification) is not implemented.
- Against a server without DiscoveryQuery 13 / GrowingObject 6 /
  ChannelSubscribe 21 / StoreOSDU 2404 / DataspaceOSDU 2424 / array extensions,
  the corresponding routes answer `501`; the rest of the client is compatible
  with an M27 server.
- An existing dataspace on `POST /dataspaces` is reported by the store as
  `EINVALID_ARGUMENT` and answered `400` (not `409`).
