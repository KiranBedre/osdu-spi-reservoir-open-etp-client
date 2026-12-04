# Release Notes: Reservoir DDMS Client - M28

Delta over **M27 (= `main`)**. This milestone adds ETP **DiscoveryQuery (13)**,
**GrowingObject (6)** and **ChannelSubscribe (21)** query support on top of the M27 REST gateway.

Everything already shipped in M27 - the `RddmsClient` SDK, OSDU manifest builder,
WITSML store/query, EPC upload, the in-process RESQML validator, the
semantic/linked-data layer and GraphQL - is inherited **unchanged**. See the M27
release notes on `main` for that baseline. Only the deltas below are new in M28.

---
## What's new in M28 — for users

**In one line:** M28 lets you *ask questions of* RDDMS data and *load domain
interpretations* into it without hand-writing ETP or RESQML.

### Why we did it

M27 gave you a solid REST gateway for putting objects in and getting them out,
but two things were still hard:

- **Finding and drilling into data.** You could fetch an object if you already
  knew its URI, but there was no way to *discover* what was in a dataspace, walk
  its relationships, or read just a slice of a growing log/curve.
- **Loading well data.** Getting a trajectory, well log or marker set into
  RDDMS meant assembling version-correct RESQML object graphs by hand, even
  though the data already exists as WITSML 2.1 or Wellbore DDMS records.

### What's now facilitated

- **Discovery & drill-down** — enumerate resources by context, follow their
  relationships, read channel/curve metadata, and pull just the index range you
  need from a growing object.
- **Standards-first ingest** — send a WITSML 2.1 `Trajectory`, a Wellbore DDMS
  record id (logs, trajectories) or an OSDU P6/98 bin-grid definition and let
  the client derive the spec-correct RESQML and write the arrays for you.
- **Round-trip to OSDU** — objects project cleanly to OSDU records
  (`GenericProperty`, `WellLog`) and back, with fidelity stamped honestly so you
  always know what survived the trip.
- **Fewer round-trips** — server-computed array statistics, dependency-closed EPC
  export, and one-command spec regeneration cut manual steps out of common flows.

> **Depends on the server.** Some of these capabilities (notably the discovery /
> drill-down `/query/*` routes) rely on matching support in the RDDMS server.
> Any server-side change is subject to separate review and approval, so the
> server-dependent client routes ship **behind that gate** — they're present in
> the client and exercised via the SDK/Bruno, but remain hidden from the public
> Swagger/OpenAPI until the server surface is finalised.

### How to use it

Most new capabilities are reachable three ways, pick whichever fits:

1. **SDK** — `rddms.query.*` for discovery/drill-down and the pure builders
   (`rddms.build.*`, `rddms.seismic.bingrid`) for client-side RESQML composition.
2. **REST** — the new `/query/*`, `/dataspaces/{ds}/import/{kind}` and
   `/vocab/{vocabulary}` routes.
3. **Bruno** — ready-to-run requests under `bruno/Query/`, `bruno/Wells/` and
   `bruno/Seismic/` for copy-paste exploration.

A typical discovery flow is
`POST /query/resources/find` → `POST /query/growing` (metadata, `includeChannels` for curves) → `POST /query/growing` with `startIndex`/`endIndex`.
A typical ingest flow is: `PUT /dataspaces/{ds}/import/trajectory` with a WITSML
2.1 `Trajectory` (or the same `PUT` with body `id` = Wellbore DDMS record
id) — the client stores the WITSML object and derives the RESQML trajectory.

> The sections below are the **technical / developer** reference for everything
> summarised above: exact routes, handlers, SDK methods and builder internals.

---
## New ETP protocol handlers

| Protocol         | ID  | Handler                     | Purpose                                            |
| ---------------- | --- | --------------------------- | -------------------------------------------------- |
| DiscoveryQuery   | 13  | `DiscoveryQueryCustomer`    | Context/scope resource enumeration                 |
| GrowingObject    | 6   | `GrowingObjectCustomer`     | Parts metadata + range reads for growing objects   |
| ChannelSubscribe | 21  | `ChannelSubscribeCustomer`  | Channel (curve) metadata discovery                 |
| StoreOSDU        | 2404 | `StoreOSDUCustomer`        | `CopyDataObjectsByValue`: in-dataspace copy of an object with its sources (open-etp-server extension) |
| DataspaceOSDU    | 2424 | `DataspaceOSDUCustomer`    | `CopyDataspaceFromRemote` (9/10): store-to-store dataspace copy, the receiving store pulls from the source store (open-etp-server extension) |

Located in `src/lib/protocols/`. Each route negotiates its protocol via
`requireProtocol()` and opens/closes a dedicated ETP session per request.

## Object clone (`StoreOSDU.CopyDataObjectsByValue`)

`POST /dataspaces/{id}/resources/{type}/{guid}/clone` with body
`{ sourcesDepth?: 0..10, dataObjectTypes?: string[] }` copies the object and
the objects that reference it (its *sources*, down to `sourcesDepth`) inside
the same dataspace. Every copy gets a new UUID, references among the copies
are rewritten and the arrays are duplicated, so the result is an independent
subtree (e.g. a trajectory with its frames and activities). Answers `201` with
the URIs of the copies; `501` when the store did not negotiate protocol 2404;
`400` when the root does not exist.

The copy always runs in an ETP transaction: the caller's `?transactionId=`, or
one the gateway opens and commits itself (`withTransaction()` in
`ControllerUtils`, also used by the WDMS import routes). SDK:
`rddms.resources.clone(ds, type, guid, { sourcesDepth, dataObjectTypes, transactionId })`.
Bruno: `Drogon/D81`, `D82`.

## Store-to-store dataspace copy (`DataspaceOSDU.CopyDataspaceFromRemote`)

`POST /dataspaces/{id}/clone` accepts an optional `Remote` object in the body
to copy a dataspace between this store and a named remote open-etp-server
instead of cloning locally:

```json
{ "DataspaceId": "demo/Drogon",
  "Remote": { "Store": "backup", "Direction": "to", "CreateTarget": true,
              "TimeoutMs": 600000, "Async": false } }
```

`{id}` is the dataspace on *this* store, `DataspaceId` the dataspace on the
remote. `Direction` `to` (default) exports, `from` imports. The ETP message is
pull-only, so the gateway triggers the *receiving* store (remote for `to`,
local for `from`) with the sending store as `RemoteServer`; that store opens
its own ETP session to the sender and streams the tables as a full copy
(objects, arrays, relations; UUIDs preserved, nothing shared, no lock left
behind). The target must exist and be empty (`412`, or `CreateTarget=true`);
`reidentify`/`intoExisting`/`Path`/`CustomData` are rejected (`400`). The
caller's bearer token is forwarded to both stores. Answers
`{status, direction, remote, sourceDataspace, targetDataspace, tables,
recordCount}`; with `Async=true` a `202` job (`GET /jobs/{id}`).
`501` when the triggered store does not negotiate 2424 or predates message 9,
`504` on a store-side timeout.

Configuration (`config.default.env`): `RDMS_REMOTE_TARGETS`, a JSON object of
named remotes `{name: {url, storeUrl?, partition?}}` (`url` = gateway -> remote,
`storeUrl` = local store -> remote, default `url`), and `RDMS_ETP_PEER_URL`, the
URL under which remote stores reach the local store (default: the gateway's
store URL). Unknown names answer `400`, no remotes configured `501`.
Implementation: `RemoteDataspaceCopy.ts` (write-etp.module),
`ResqmlClient.copyDataspaceFromRemote()`, `DataspaceOSDUCustomer`. SDK:
`rddms.dataspaces.clone(ds, { targetDataspaceId }, { remote: { store, direction,
createTarget, timeoutMs, async } })`. Bruno: `Drogon/D83` (real export when the
env sets `remoteStore`, otherwise the `501` contract), `D84`. Unit tests:
`TestDataspaceOSDUCopyFromRemote`, `TestRemoteDataspaceCopy`.

## New REST routes (query drill-down)

| Method | Path                    | Protocol                              | Purpose |
| ------ | ----------------------- | ------------------------------------- | ------- |
| POST   | `/query/resources/find` | DiscoveryQuery 13 (Discovery 3 fallback) | Find resources by context + scope; `scope=targets\|sources`, `depth`, `dataObjectTypes`, `modifiedSince`. Options: `includeContent` (+ `format=xml\|json`) returns the object bodies, `includeEdges` (uri may be an array) returns `links` for graph search, `countObjects` adds relationship counts. Always `200`; the P13-only extras are omitted when the server lacks P13. |
| POST   | `/query/growing`        | GrowingObject 6 / ChannelSubscribe 21 | Growing-object drill-down. Body with only `uri` returns parts `metadata`; with `startIndex`/`endIndex` (+ `includeOverlapping`) returns `parts` in that index range; `includeChannels: true` adds channel/curve `channels` (names, UOM, data kinds, index descriptions). `501` when the server lacks P6 (or P21 for channels). |

Typical drill-down flow:
`POST /query/resources/find` → `POST /query/growing` (metadata, `includeChannels` for curves) → `POST /query/growing` with `startIndex`/`endIndex`.

## API consolidation (post-M26 routes)

Routes introduced after the M26 (0.29) release are not frozen, so M28 folds the
ones that only differed by a parameter into a single route with options, and
drops post-M26 routes that a sibling route already covers. Routes that shipped
in M26 are untouched, except `GET /health/info`, which is kept but marked
deprecated in favour of `GET /info` and removed in the release after M28.

| Area | Before (M27 / early M28) | Now |
| ---- | ------------------------ | --- |
| Array compute | `GET …/arrays/{path}/reduce`, `POST …/arrays/where-multi`, `POST …/arrays/arith`, `POST …/compute/batch` | `POST /query/arrays` with `op` = `stats\|reduce\|where\|where-multi\|arith`, optional `async: true` (202 + job) and `batches`. Jobs: see the *Jobs* row (`GET /jobs`, `GET\|DELETE /jobs/{id}`). |
| Array compute (GET shortcut) | `GET …/arrays/{path}/stats`, `GET …/arrays/{path}/where`, `GET …/arrays/{path}/compute?op=stats\|where` | Removed. One compute entry point only: `POST /query/arrays` with `{ op: "stats" \| "where", target: { dataObjectType, guid, pathInResource }, rangeLo?, rangeHi?, bins? }`. The GET form was a strict subset of the POST envelope and never shipped in M27. |
| Query | `/query/objects/find`, `/query/graph/search` | `POST /query/resources/find` with `includeContent` / `includeEdges`. |
| Growing | `/query/growing/metadata`, `/query/growing/range`, `/query/channels/metadata` | `POST /query/growing` (see table above). |
| PWLS | `GET /pwls/hierarchy` | `GET /vocab/pwls?mnemonic=&include=hierarchy` (adds `hierarchy[]`, `depth`). |
| PWLS status | `GET /pwls/status` (added after M26) | Removed; `GET /vocab/pwls` (JSON) returns the same counts in its `status` field next to the property list. SDK `pwls.status()` dropped, `pwls.catalog()` is typed (`PwlsCatalog`). |
| Discovery vs content | `POST /query/resources/find?includeContent`, `POST /dataspaces/multi-resources/get-content`, `POST /witsml/query` (added after M26) | Two routes with documented boundaries: `find` = discovery by URI/type/depth with optional bodies and edges; `get-content` = batch fetch when the URIs are already known (no discovery pass, plus `$referencedContent` / `$arrayValues` / `$arrayMetadata`). `POST /witsml/query` is **removed**: it was `find` restricted to one dataspace with its own filter vocabulary. Its filters moved onto `find` — `titleContains`, `uuids[]`, `skip`, `top` next to the existing `dataObjectTypes` and `modifiedSince` — and every returned resource now carries `dataObjectType` and `uuid`; the envelope gains `total` (match count before paging) and `links` are restricted to the returned page. Migration: `dataspace` → `uri: eml:///dataspace('…')`, `relatedTo` → `uri: <object uri>` + `scope`, `objectType(s)` → `dataObjectTypes`, `format=json` → `includeContent: true, format: "json"`, `content`/`xml` → `data`, `count`/`X-Total-Count` → `total`. |
| Linked data | `/rdf/context`, `/rdf/ontology`, `/rdf/alignment` | `GET /rdf/{artifact}` (`?format=`). |
| Seismic | `/seismic/velocity`, `/seismic/checkshots`, `/seismic/bingrid`, `/seismic/horizons/gridded`, `/seismic/horizons/control-points`, `/seismic/faults/sticks`, `/seismic/faults/control-points` | Only `PUT /dataspaces/{ds}/import/bingrid` (`?version=`) remains; the array-carrying kinds are removed (see "Seismic routes"). `POST /vocab/seismic/validate` stays separate. |
| Reservoir | `PUT /grids?format=grdecl`, `GET /grids/{uuid}/export?format=`, `GET\|POST /dataspaces/grid-property-mappings`, `PUT /reservoir/{zones\|fluid-model}`, `PUT /grids/connection-set`, `PUT /grids/blocked-wellbore`, `PUT /reservoir/regions`, `PUT /grids/{gridUuid}/stratigraphic-units`, `PUT /grids/{gridUuid}/fluid-phase-units` | All removed; no Reservoir section remains. Grids, properties and framework interpretations are RESQML objects + arrays and go through `PUT /resources` + `PUT /resources/arrays` (or EPC/H5 upload). The routes were either simulator-format converters (GRDECL/EGRID/INIT) that belong to the sender, or thin wrappers over the SDK builders with invented bodies. Use the SDK builders (`parseGrdecl`, `buildIjkGrid`, `buildStratigraphicColumn`, `buildRockFluidModel`, `buildGridConnectionSet`, `buildBlockedWellbore`, `buildRegionSet`, `buildIntervalStratigraphicUnits`, `buildCellFluidPhaseUnits`) and write the result generically; Postman (`09 Reservoir`) and Bruno (`Grids`) replay the former test data that way. See "Reservoir grids — generic routes only". |
| Sections | 17 Swagger tags (Dataspaces, Manifest, Resources, Query, GraphQL, Cypher, SPARQL, Compute, Transactions, Write, Well, PWLS, Seismic, Reservoir, Health, Authentication, Metrics) | 7 sections in request-lifecycle order (+ a trailing **Deprecated** section), none with a single route: **Health** (+ Metrics, Authentication), **Dataspaces**, then the no-transaction read lanes **Resources** (+ Manifest), **Query** (+ GraphQL, Cypher, SPARQL, Compute, `/jobs`, Linked Data `GET /rdf/{artifact}`), then **Write** (+ Transactions), **Well** (+ PWLS, log-structure), **Seismic**, **Reservoir**. Same design as release/0.30. Tag headers are short; the detail lives on each operation. |
| Jobs | Two job registries with different vocabularies: compute jobs on `GET /compute/jobs`, `GET\|DELETE /compute/jobs/{id}` (`queued\|running\|succeeded\|failed\|canceled`, result in `result`) and manifest builds on a private `GET /manifests/jobs/{jobId}` (`running\|completed\|failed`, `manifest`/`diagnostics` at top level, 30 min TTL, cap 50); the `Remote.Async` dataspace copy already used the compute queue. | **One queue, one surface**: `GET /jobs?type=&status=`, `GET /jobs/{id}`, `DELETE /jobs/{id}` (listed under **Query** next to the compute route). Every route that accepts `async: true` (`POST /query/arrays`, `POST /manifests/build`, `POST /dataspaces/{id}/clone` with `Remote.Async`) answers 202 with the same job view (`id`, `type`, `status`, `progress`, `result`); `type` is the compute `op`, `manifest-build` or `dataspace-remote-copy` (`?type=compute` selects all compute ops). Manifest builds now obey the shared queue limits (`RDMS_COMPUTE_JOB_CONCURRENCY`/`_TTL_MS`/`_MAX`) and deliver `result.manifest` + `result.diagnostics`. `/compute/jobs*` and `/manifests/jobs/{jobId}` were added after M26 and are **removed** (404), not aliased. The 202 of `/manifests/build` keeps `jobId`/`statusUrl` next to the job view. SDK: `jobs.list({type,status})`, `jobs.get(id)`, `jobs.cancel(id)`; the `compute.jobs/job/cancel` wrappers are gone. |
| Fewer routes (M28 fold) | `POST /cypher`, `POST /sparql`; `POST /dataspaces/{ds}/arrays/compute`; `PUT …/resources/tables/column-based`; `PUT …/resources/{type}/{guid}/arrays/{path}` (binary); `PUT /witsml/store`, `PUT …/wells/trajectory`, `PUT …/wells/logs`, `PUT …/wells/markers`, `PUT …/seismic/bingrid`; `GET /pwls/resolve`, `GET\|POST /pwls/catalog`, `POST /pwls/validate`, `POST /seismic/validate` — all post-M26. | `POST /query/graph` (body `language: cypher\|sparql`); `POST /query/arrays` (body `dataspaceId`); `PUT …/resources?format=column-table`; `PUT …/resources/arrays` with `Content-Type: application/octet-stream` + `?dataObjectType=&guid=&pathInResource=&arrayType=&dimensions=`; `PUT /dataspaces/{ds}/import/{kind}` with `kind` = `witsml\|trajectory\|logs\|markers\|bingrid`; `GET /vocab/{vocabulary}` (`pwls` catalog / `?mnemonic=` resolve, `seismic` kinds), `PUT /vocab/pwls` (load catalog), `POST /vocab/{vocabulary}/validate`. Swagger drops the Well and Seismic sections (now **Domain**); SDK, Bruno and Postman follow. Old paths answer 404. |
| Fewer routes (post-M26 only) | `GET /dataspaces/{id}/deleted`; `GET …/resources/{type}/{guid}/rdf`; `POST /dataspaces/{id}/epc/upload`; `GET /health/capabilities`, `GET /health/converters`; `POST …/wells/trajectory/import`, `POST …/wells/logs/import` — each a second route for an option of an existing one. | Folded into the route they extended; the old paths answer 404 (none of them existed at M26, so no alias/deprecation window): `GET …/resources/all?deleted=true` (same `DeletedResource[]` body); `GET …/resources/{type}/{guid}?$format=turtle\|jsonld\|ntriples\|csv\|graphml&depth=` (or `Accept`) returns the graph projection; `PUT /dataspaces/{id}/epc` is the upload (its `GET` was already the export); `GET /info?include=capabilities,converters` adds the ETP capability document / converter registry to the service info; `PUT …/wells/trajectory` takes either the inline WITSML trajectory or body `id` (Wellbore DDMS record, same `version`/`wellboreUuid`/`wellUuid` options); `PUT …/wells/logs` is the Wellbore DDMS WellLog copy. M26 (v0.29.x) routes are untouched. SDK: `dataspaces.deleted()`, `dataspaces.rdf()`, `epc.upload()`, `health.converters()`/`health.capabilities()` repointed. |
| Dataspaces | `PUT /dataspaces/{id}/copy` | `POST /dataspaces/{id}/clone?intoExisting=true` (body `DataspaceId` = existing target). |
| Health | `GET /health/info` | Deprecated (still served); use `GET /info`. Responses carry `Deprecation: @<unix-seconds>` and `Link: <…/info>; rel="successor-version"` so programmatic clients learn the successor on the wire, as the `/graph/…` routes do; both routes share one implementation and the SDK's `health.info()` calls `/info`. `GET /info?include=converters` (formerly `GET /health/converters`) documents what it lists: the registered EnergyML to OSDU type converters that back the `$format=osdu` projections and the `/wells/*` import lanes. |
| Graph (deprecated, M26 routes) | `GET …/graph/all`, `…/graph/{type}/{guid}/targets`, `…/graph/{type}/{guid}/sources` flagged deprecated in Swagger only; responses carried no hint of the replacement | Still served unchanged. Swagger summary names the successor (`Deprecated → use GET …/resources/all?edges=true`, …) and every response adds `Deprecation: @<unix-seconds>` (RFC 9745) plus `Link: <same request on /resources/… with edges=true>; rel="successor-version"` (RFC 8288), so clients can follow the header to the canonical route. |
| Write | `PUT /dataspaces/{ds}/resources` answered HTTP 200 with body `false` when the store rejected the batch (dangling reference, malformed UUID, unknown dataspace), leaving the caller to guess | The ETP error is mapped like every other write: 400 for invalid URI/object, 412 for store state rejections, with the store message in `description`. A successful put still answers `true`. |
| Write (array contract) | `PUT /dataspaces/{ds}/resources?validate=true\|strict` checked the XML/JSON object only; a representation whose external arrays were missing or had the wrong shape committed silently and failed at read time | The same `validate` switch now also runs an **array-contract preflight**: every `(Hdf5\|External)Array` the object references is resolved to its container (`findDataArrays`) and compared with the stored `GetDataArrayMetadata` using a per-type rule table (`src/lib/validation/ArrayContracts.ts`: Grid2d `[Slowest, Fastest]`, PointSet/Polyline `[Count(,3)]`, PolylineSet `NodeCountPerPolyline` sum, trajectory `[KnotCount(,3)]`, frames `[NodeCount]`). Results land in the report under category `array_contract`: array absent = warning ("write it with `PUT /resources/arrays` before the transaction commits"), element count or numeric family mismatch = error (400 under `strict`), same count but different shape = warning. Without `validate` the write path is unchanged. |

## SDK additions (`sdk/RddmsClient.ts`)

`rddms.query` wraps the two consolidated routes above:

- `query.findResources({ uri, scope?, depth?, dataObjectTypes?, modifiedSince?, titleContains?, uuids?, skip?, top?, includeContent?, format?, includeEdges? })` → `{ total, resources[], links? }`; each resource carries `dataObjectType` and `uuid`.
- `query.growing({ uri, startIndex?, endIndex?, includeChannels? })`

`witsml.query()` and `pwls.status()` are dropped with their routes (see the consolidation table); `pwls.catalog()` is typed (`PwlsCatalog`, status counts in `status`).

## Graph query surface — three query verbs over one RESQML graph

M28 completes a **graph query trio** so you can ask the *same* dataspace graph
three complementary ways. They are grouped as adjacent Swagger tags right after
the **Query** section:

| Tag       | Route       | Model     | Best for                                             |
| --------- | ----------- | --------- | ---------------------------------------------------- |
| GraphQL   | `POST /graphql` | records   | **Retrieval** — fetch objects/fields by shape        |
| Cypher    | `POST /query/graph` (cypher)  | traversal | **Connectivity** — "what is connected to what?"      |
| SPARQL    | `POST /query/graph` (sparql)  | RDF/triples | **Linked data** — query the published RDF directly |

All three are **read-only** and evaluate against a **pre-fetched** in-memory
graph (no extra ETP round-trips during evaluation); the traversal verbs share
the `MAX_GRAPH_HOPS = 10` cap. GraphQL is Apollo-served (not a NestJS
controller), so it is injected into the OpenAPI document for documentation
parity. The three subsections below document each verb.

### `POST /graphql` — semantic edge roles, traversal & array compute

The code-first Apollo GraphQL surface gains enhancements that bring its graph
semantics in line with the REST graph endpoint (`/query/resources/find` with `scope`/`depth`/`includeEdges`). All are additive and
read-only. _(open-etp-client #172, MR !435.)_

#### Semantic edge roles — `GqlEdge.role`

Every edge returned by `graphSearch` now carries a nullable **`role`** — the
semantic relationship kind of the link, with the **source holding the DOR**
(direction is `source → target`):

- **Native path.** When the ETP server reports a DOR `path` for the edge (the
  XML field name of the `DataObjectReference` on the source object, surfaced via
  ETP relationship `customData`), that field name **is** the role and is
  returned verbatim — e.g. `RepresentedInterpretation`, `InterpretedFeature`,
  `SupportingRepresentation`. Leading slashes, XPath indices (`[2]`) and
  namespace prefixes (`ns:`) are stripped to the leaf token.
- **Inferred fallback.** When no `path` is reported, the role is inferred from
  the RESQML tiers of the source/target object types
  (`feature → interpretation → representation → property`): interpretation→feature
  ⇒ `InterpretedFeature`, representation→interpretation ⇒ `RepresentedInterpretation`,
  representation/property→representation ⇒ `SupportingRepresentation`, else
  `RelatedRepresentation`; unclassifiable edges leave `role` null.

This lets downstream consumers (e.g. the ORES `geologicalGraph` query) read the
native relationship semantics instead of re-deriving them locally — they
auto-upgrade from inferred to server-reported roles once the server populates
the DOR `path` (tracked on open-etp-server #228 / MR !583).

```graphql
query {
  graphSearch(uris: ["eml:///dataspace('demo')/resqml20.obj_IjkGridRepresentation(…)"], depth: 2) {
    edges { sourceUri targetUri role }   # role: "RepresentedInterpretation", …
  }
}
```

#### Traversal args on `targets` / `sources`

The lazy `targets` and `sources` field resolvers now accept:

- **`depth: Int = 1`** — walks **transitive** targets/sources. `depth = 1` keeps
  the cached depth-1 graph fast path; `depth > 1` fetches a depth-N server graph
  and performs a **breadth-first, cycle-guarded** walk. Depth is clamped to
  `[1, 10]` (`MAX_TRAVERSAL_DEPTH`) so a pathological request cannot run away.
- **`scope: String = "related"`** — `related` (default) returns the reachable
  resources excluding the origin; `withSelf` prepends the origin resource.

BFS is deduplicated (diamond fan-in collapses) and guaranteed terminating on
cyclic graphs (the origin is pre-visited and never re-emitted).

```graphql
query {
  resource(uri: "eml:///dataspace('demo')/resqml20.obj_IjkGridRepresentation(…)") {
    uri
    targets(depth: 3, scope: "related") { uri dataObjectType }
    sources(depth: 2) { uri }
  }
}
```

#### Array compute on the graph surface — `stats` / `reduce` / `where` fields, `screenCells` / `screen` queries

The GraphQL surface now also exposes the **server-computed array primitives**
(the `STATS` / `REDUCE` / `WHERE` / `WHEREN` extensions documented under
[Array statistics](#array-statistics-server-computed-reductions) and
[Array reduce & where](#array-reduce--where-targeting-maps--aim-points)), so a
single GraphQL request can discover objects **and** screen their arrays without
a second REST round-trip or any array bytes leaving the store. All fields are
additive, read-only, and resolve through the same per-request ETP session /
DataLoaders. Every result type is **nullable** — a `null` answer is the same
"store lacks the extension, fall back to a client-side reduction" signal used by
the ETP/REST surfaces.

On **`GqlResource`** (lazy field resolvers — only run when selected):

- **`stats(pathInResource, rangeLo?, rangeHi?, bins?)` → `GqlArrayStats`** —
  count / null-count / min / max / mean / stddev / sum, plus `inRangeCount` when
  a range is given and `histogram` + `p10`/`p50`/`p90` when `bins` is added.
- **`reduce(pathInResource, op, k0?, k1?, rangeLo?, rangeHi?, cellDz?)` →
  `GqlArrayReduce`** — collapses a 3-D property `[Nk, Nj, Ni]` down the K axis
  into a 2-D `[nj, ni]` column map (`op` = `sum`/`mean`/`min`/`max`/`count`/`net`;
  `count`/`net` require a range; `k0`/`k1` limit the K-zone; `cellDz` sets
  net-thickness per cell).
- **`where(pathInResource, rangeLo, rangeHi)` → `GqlArrayWhere`** — count, ijk
  bounding box and ijk centroid (aim point) of the cells whose value is in
  `[rangeLo, rangeHi]`.

Two **root queries** for multi-criteria targeting:

- **`screenCells(predicates: [GqlWherePredicate!]!)` → `GqlArrayWhere`** — ANDs
  several explicit `{ uri, pathInResource, lo, hi }` predicates over the shared
  grid (WHEREN) and returns the passing count, its ijk centroid, the number of
  connected `components`, and the **largest connected body** (`bodyCount`,
  `bci`/`bcj`/`bck` = the drillable aim point).
- **`screen(dataspaceUri, filters: [GqlScreenFilter!]!, propertyType?)` →
  `GqlArrayWhere`** — a title-matched convenience that mirrors the ORES
  Strawberry `screen` shape. Each `GqlScreenFilter { titleContains, operator,
  threshold }` is resolved to a property object by title within the dataspace,
  its array is located, the `operator`/`threshold` is mapped to an inclusive
  `[lo, hi]` range (`GT`/`GTE` → `lo`, `LT`/`LTE` → `hi`, `EQ` → both), and all
  predicates are ANDed server-side. `propertyType` defaults to
  `resqml20.obj_ContinuousProperty`. This lets a client express a net-pay /
  saturation screen without first knowing object URIs or array paths.

```graphql
query {
  # title-matched screen (no URIs/paths needed) — net-pay aim point
  screen(
    dataspaceUri: "eml:///dataspace('demo')"
    filters: [
      { titleContains: "poro", operator: "GT", threshold: 0.10 }
      { titleContains: "SW",   operator: "LT", threshold: 0.50 }
    ]
  ) { valid count components bodyCount bci bcj bck }
}
```

This is the GraphQL half of the same server-side array compute surfaced over ETP
(`DataArrayCustomer`), the SDK (`ResqmlClient.getDataArray{Stats,Reduce,Where,
WhereMulti}`) and REST (`POST /query/arrays`); pick whichever surface fits the caller.

### `POST /query/graph` (cypher) — read-only openCypher traversal

Nodes are RESQML resources; relationships are `DataObjectReference` edges whose
**role** is inferred from the RESQML tier chain. Labels match the data-object
type by substring (`Grid`, `Interpretation`) or fully-qualified
(`resqml20.obj_IjkGridRepresentation`).

- **Supported:** `MATCH … [WHERE …] RETURN … [ORDER BY] [SKIP n] [LIMIT n]`,
  directed/undirected and variable-length `*min..max` paths, `AND/OR/NOT`,
  string predicates, `DISTINCT`, `AS` aliases, `$params`.
- **Rejected (HTTP 400):** writes (`CREATE/MERGE/SET/DELETE`), `WITH`,
  `UNWIND`, `CALL`, `OPTIONAL MATCH`.

**Request body** — `{ dataspaceUri, query, parameters? }`. **Result** —
`{ columns, data[], stats }`; node variables expand to
`{ uri, id, name, type, sourceCount, targetCount }`, path variables to
`{ length, nodes[] }`, and `var.prop` projections to scalars.

```http
POST /query/graph
{
  "dataspaceUri": "eml:///dataspace('demo/drogon')",
  "query": "MATCH p = (g {id: $gridId})-[*1..5]-(x) RETURN p",
  "parameters": { "gridId": "0c8a1e2f-3b7d-4e56-9a81-2f6c4b0d9e73" }
}
```

### `POST /query/graph` (sparql) — read-only SPARQL 1.1 over the published RDF

SPARQL is the **query verb over the RDF noun**: it evaluates against exactly the
triples the `/rdf/*` endpoints emit, via a shared `graphToTriples` projector, so
a SPARQL query sees the same linked data the service already serves.

**Vocabulary** (identical to the `/rdf/*` emission):

| Triple                              | Meaning                                              |
| ----------------------------------- | ---------------------------------------------------- |
| subject                             | the ETP URI of the object                            |
| `rdf:type` → `rddmst:<family><ver>.<Type>` | RESQML class, e.g. `rddmst:resqml20.IjkGridRepresentation` (falls back to `rddms:Resource`) |
| `rdfs:label`                        | object name                                          |
| `rddms:uuid`, `rddms:dataspace`, `rddms:objectVersion`, `rddms:activeStatus` | identity / state |
| `rddms:sourceCount` / `rddms:targetCount` (`xsd:integer`) | relationship degree             |
| `dcterms:created` / `dcterms:modified` (`xsd:dateTime`) | store timestamps                   |
| `rddms:references`                  | generic DOR edge (every reference)                   |
| `rddms:<role>` e.g. `rddms:representedInterpretation` | role-specific edge from the DOR path |

Prefixes `rdf` / `rdfs` / `xsd` / `dcterms` / `rddms` / `rddmst` are
pre-declared; add your own with `PREFIX`. Namespaces:
`rddms: <https://rddms.opengroup.org/ontology#>`,
`rddmst: <https://rddms.opengroup.org/type#>`.

**Supported subset**

- **Query forms:** `SELECT`, `ASK`, `CONSTRUCT`, `DESCRIBE`.
- **Patterns:** basic graph patterns with `;` / `,` predicate-object lists and
  `a` (→ `rdf:type`); fixed-predicate **property paths** `pred*` / `pred+`
  (capped at `MAX_GRAPH_HOPS = 10`).
- **FILTER:** comparisons (`=`, `!=`, `<`, `<=`, `>`, `>=`), boolean
  `&&` / `||` / `!`, and functions `regex` (with `i` flag), `contains`,
  `strstarts`, `strends`, `bound`, `isiri`, `isliteral`.
- **Modifiers:** `DISTINCT`, `ORDER BY` (parsed), `LIMIT`, `OFFSET`.
- **Rejected (HTTP 400, with character position):** updates
  (`INSERT/DELETE/LOAD/CLEAR/CREATE/DROP/…`), `OPTIONAL`, `UNION`, `MINUS`,
  `BIND`, `VALUES`, `GROUP BY` / `HAVING`, `SERVICE`, named `GRAPH`.

**Request body** — `{ dataspaceUri, query, format? }`, where `format` is
`"json"` (default), `"turtle"` or `"jsonld"`. `format` may also be passed as a
`?format=` query param (body wins).

**Results**

- `SELECT` → W3C SPARQL 1.1 JSON:
  `{ form:"SELECT", head:{vars}, results:{bindings:[{var:{type,value,datatype?,"xml:lang"?}}]}, stats }`.
- `ASK` → `{ form:"ASK", boolean, stats }`.
- `CONSTRUCT` / `DESCRIBE` → `{ form, triples:[{subject,predicate,object}], rdf?, stats }`;
  `rdf` is a serialized string only when `format` is `turtle` / `jsonld`
  (reusing the shared RDF document writer).
- `stats` → `{ triplesScanned, solutions, form }`.

```http
POST /query/graph
{
  "dataspaceUri": "eml:///dataspace('demo/drogon')",
  "query": "SELECT ?name WHERE { ?p rddms:supportingRepresentation ?g . ?g a rddmst:resqml20.IjkGridRepresentation . ?p rdfs:label ?name }",
  "format": "json"
}
```

Common shapes:

```sparql
# ASK — does any property support an Ijk grid?
ASK { ?p rddms:supportingRepresentation ?g . ?g a rddmst:resqml20.IjkGridRepresentation }

# Variable-length reachability (the neighbourhood of a grid)
SELECT ?x WHERE { <eml:///…/IjkGridRepresentation(…)> rddms:references+ ?x }

# CONSTRUCT a lineage subgraph as Turtle (format:"turtle")
CONSTRUCT { ?g rddms:references ?x }
WHERE { ?g a rddmst:resqml20.IjkGridRepresentation ; rddms:references+ ?x }

# DESCRIBE every triple about one object
DESCRIBE <eml:///…/ContinuousProperty(…)>
```

**Implementation** (`src/lib/restApi/sparql.module/`):

- `SparqlParser.ts` — tokeniser + recursive-descent parser producing a small AST
  (`SparqlQuery` with `form`, `vars`, `patterns`, `filters`, paths, modifiers);
  throws `SparqlSyntaxError` (carrying a `position`) for malformed or
  unsupported input.
- `SparqlEngine.ts` — projects the fetched `ResourceGraph` through
  `graphToTriples`, indexes by subject and by predicate (for property-path BFS),
  then runs a nested-loop BGP join with FILTER evaluation. Exposes
  `MAX_SOLUTIONS = 10000` and `MAX_SPARQL_HOPS = MAX_GRAPH_HOPS`.
- `Sparql.controller.ts` — `@Controller("sparql")` / `@ApiTags("SPARQL")`;
  parses first (400 on syntax error), fetches the dataspace graph
  (`depth:0`, `RelationshipKind.Both`, targets-or-self), then runs the engine.
  Shares the Cypher controller's bearer / data-partition guards.
- `RdfSerialization.ts` — now exports a structured `Triple` model and the
  `graphToTriples` projector shared by `/rdf/*`, `/cypher`-adjacent tooling and
  `/sparql`, so there is a single source of RDF truth.

**SDK** — `rddms.sparql.run(dataspace, query, format?)` returns a discriminated
`SparqlResult` (`SparqlSelectResult | SparqlAskResult | SparqlGraphResult`); see
the SDK README `#### rddms.sparql` section. **Tests** — `src/__tests__/TestSparql.ts`
(35 cases: parser grammar/rejections/error-position, engine
SELECT/ASK/CONSTRUCT/DESCRIBE, FILTER, property paths, DISTINCT/LIMIT/OFFSET,
stats and RESQML regression queries).

## EPC download (dependency-closed export)

New REST route — the inverse of the M27 EPC uploader:

| Method | Path                          | Purpose                                                                 |
| ------ | ----------------------------- | ----------------------------------------------------------------------- |
| GET    | `/dataspaces/{dataspaceId}/epc` | Export a self-contained `.epc` (OPC zip with an embedded HDF5 file). |

Query params:

- `uuids` — comma-separated object UUIDs to seed the export; when omitted the
  whole dataspace is exported.
- `includeReferences` (default `true`) — follow every DOR reference and include
  all referenced children (CRS, HDF proxy / `EpcExternalPartReference`,
  interpretations, features, …).

The gather step walks the store graph's targets to a full dependency closure,
pulls the bulk HDF5 arrays each object points at, and writes OPC `_rels/*.rels`
so the package is standards-valid. The result round-trips losslessly back
through the uploader (`validate=strict` → 0 errors) and opens cleanly in
fesapi / resqpy. Boolean masks (e.g. `cellGeometryIsDefined`) are preserved as
HDF5 `int8`.

New SDK method (`sdk/RddmsClient.ts`):

- `epc.download(ds, { uuids?, includeReferences? })` → `ArrayBuffer`

`epc.upload` remains from M27.

## Reservoir grids — generic routes only

There is no **Reservoir** write lane in M28. Grids, their properties and the
framework interpretations they bind to are RESQML objects plus arrays, and the
gateway takes exactly those: `PUT /dataspaces/{ds}/resources` (JSON/XML objects)
and `PUT /dataspaces/{ds}/resources/arrays` (JSON) or the binary per-array route
for bulk data, or an EPC + HDF5 upload. The SDK builders remain the client-side
authoring layer for anyone composing RESQML from simulator or interpretation
tooling.

- **Removed in M28 (never shipped in M27)** —
  `PUT /dataspaces/{ds}/grids?format=grdecl` (GRDECL deck import),
  `GET /dataspaces/{ds}/grids/{uuid}/export?format=grdecl|egrid|init`,
  `GET|POST /dataspaces/grid-property-mappings` (keyword registry) and
  `PUT /dataspaces/{ds}/reservoir/{zones|fluid-model}`. They converted one
  vendor deck format inside the gateway, carried the whole corner-point
  geometry as JSON text or re-serialised it on read, and accepted invented
  request bodies for what is already a well-defined RESQML graph. Converting
  Eclipse/OPM/Petrel/RMS formats to RESQML is the sender's job (an external
  worker or the SDK), as it is for seismic interchange formats; the service
  stores and serves RESQML.
- **What stays** — the SDK builders `parseGrdecl`/`serializeGrdecl`,
  `buildIjkGrid`, `buildHdfProxy`, `buildGridConnectionSet`,
  `buildBlockedWellbore`, `buildRegionSet`, `buildIntervalStratigraphicUnits`,
  `buildCellFluidPhaseUnits`, `buildStratigraphicColumn`, `buildRockFluidModel`
  and the EGRID/INIT serialisers, plus `RddmsClient.grid.put` /
  `grid.putGrdecl` / `grid.toGrdecl`, which run the conversion in the client
  and talk to the store only through the generic routes.
- **How to write a grid** — build the objects client-side and write them
  generically, in one batch so the array container (`EpcExternalPartReference`)
  lands with the grid:
  ```ts
  const proxy = builders.buildHdfProxy({ version: "2.0.1" });
  const grid  = builders.buildIjkGrid({ title, hdfUuid: proxy.uuid, crsUuid,
                                        grid: builders.parseGrdecl(deck) });
  await rddms.model.put(ds, { objects: [proxy.object], parts: [grid] });
  ```
  Postman `09 Reservoir` and Bruno `Grids` seed exactly this (SDK builder output
  pasted as request bodies) and then exercise the grid bindings
  (`buildGridConnectionSet`, `buildBlockedWellbore`, `buildRegionSet`, the two
  grid child elements) through the same two routes.

## Seismic routes

One write route and one check, kept as their own **Seismic** section. The
write auto-opens a transaction unless `transactionId` is set.

| Method | Path | Use case |
| ------ | ---- | -------- |
| PUT | `/dataspaces/{ds}/import/bingrid?version=` | OSDU P6/98 `SeismicBinGrid` definition -> `SeismicLatticeFeature` + `GenericFeatureInterpretation` + `Grid2dRepresentation` with an analytic lattice (metadata only, no arrays). |
| POST | `/vocab/seismic/validate` | Stateless P6 round-trip and kind/UOM check (no store access). |

- **Why only the bin grid** - its input is a standard record (the OSDU
  `SeismicBinGrid` WPC, i.e. a P6 load sheet) and its output is pure metadata
  that every seismic object in the dataspace is indexed against through
  `SeismicSupport`. Horizons, faults, picks, velocity models and checkshots are
  RESQML representations whose content is numerical arrays; the gateway does
  not take those as JSON. Write them as RESQML objects through `PUT /resources`
  + `PUT /resources/arrays` (or EPC + HDF5 upload), referencing the lattice.
  Conversion from interchange formats (ZMAP+, Charisma, SEG-Y picks, GOCAD)
  belongs to external workers producing RESQML, not to this service.
- **Removed in M28 (never shipped in M27)** - the `PUT /seismic/{kind}` JSON
  lanes for `horizons`, `faults`, `velocity` and `checkshots` and the matching
  builder specs (`GriddedHorizonSpec`, `HorizonControlPointsSpec`,
  `FaultSticksSpec`, `FaultControlPointsSpec`). They invented request bodies
  and carried bulk data through TypeScript JSON. The pure geometry and property
  builders (`buildGrid2d`, `buildPointSet`, `buildPolylineSet`,
  `buildVelocityModel`, `buildCheckshot`) stay available in the SDK for callers
  that compose RESQML client-side and write it generically.

## Well & tabular convenience routes

Two more dedicated builder lanes (same "domain spec in → spec-correct RESQML
object graph + bulk arrays out, written through the shared ETP session path"
pattern as the Seismic bin-grid lane). Writes auto-open a transaction unless a
`transactionId` is supplied.

| Method | Path | Section | Use case |
| ------ | ---- | ------- | -------- |
| PUT | `/dataspaces/{ds}/import/trajectory` | **Well** | WITSML 2.1 `Trajectory` (JSON or XML) → `WellboreTrajectoryRepresentation` + `MdDatum` + `WellboreInterpretation`/`WellboreFeature`; survey positions when every station carries them, minimum-curvature integration otherwise (returns `geometry`). |
| PUT | `/dataspaces/{ds}/import/trajectory` (body `id`) | **Well** | Same output, input is a Wellbore DDMS `Trajectory` record id (see "Wellbore DDMS import"). |
| PUT | `/dataspaces/{ds}/import/markers` | **Well** | Wellbore marker frame → `WellboreMarkerFrameRepresentation` (MD picks along a trajectory + one `WellboreMarker` per pick). |
| PUT | `/dataspaces/{ds}/resources?format=column-table` | **Write** | Column-based table → EML 2.3 `ColumnBasedTable` (KrPc / PVT / facies): one `Column` per curve, each bound to a PropertyKind + external value array. |

- **`buildWellboreMarkerFrame`** (`src/lib/builders/wellbore.ts`) — honours the
  **stratigraphy/FIRP** model per marker via the shared `resolveInterpretedFeature`
  resolver: each marker reuses an existing boundary interpretation
  (`interpretationUuid`), links to OSDU masterdata by SRN
  (`interpretationSrn`/`featureSrn`, deterministic UUID → idempotent upsert), or
  has its Feature + Interpretation auto-created from a title. Objects are deduped
  by UUID so markers sharing an SRN write their interpretation once. Version-aware
  (2.0.1/2.2.0); returns `{ representationUuid, interpretationUuids }`.
- **`buildColumnBasedTable`** (`src/lib/builders/columnBasedTable.ts`) — emits an
  EML 2.3 `eml23.ColumnBasedTable` (a 2.2+ common object; the builder rejects the
  2.0.x lines). Each `Column`/`KeyColumn` references a `PropertyKind` DOR (uuid,
  SRN, or a deterministic UUID derived from the kind name), carries an optional
  UOM override + `ValueCountPerRow`, and stores its values in an external
  (HDF5-backed) array — one bulk array per column.
- **Naming** — the OpenAPI/Swagger **`WITSML` tag was renamed to `Well`**
  (the `/witsml/*` store/query routes, the `/wells` search route and the new
  `…/import/markers` route now group under **Well**); the Postman collection folder
  `9. WITSML` is likewise `9. Well`. Route paths are unchanged.
- **Example**
  ```bash
  curl -X PUT "$API/dataspaces/demo%2Ffield/import/markers" \
       -H "Authorization: Bearer $TOK" -H "data-partition-id: osdu" \
       -H 'content-type: application/json' -d @markers.json
  curl -X PUT "$API/dataspaces/demo%2Ffield/resources?format=column-table" \
       -H "Authorization: Bearer $TOK" -H "data-partition-id: osdu" \
       -H 'content-type: application/json' -d @krpc.json     # version 2.2.0 (EML 2.3)
  ```

## Wellbore DDMS import (replaces the `/ddms/v3` shim)

The earlier `ddms/v3` controller mimicked the OSDU Wellbore DDMS API path
(`/api/reservoir-ddms/v2/ddms/v3/...`) and only wrapped `/witsml/store` and the
RESQML builders behind a Wellbore-DDMS-shaped surface. It has been **removed**
(`src/lib/restApi/ddms.module/`, its six routes, the Bruno `W08`/`W09` requests
and the Postman `WB1-WB3` / `WT03b` / `WT07` / `WT08` items). RDDMS is not a
Wellbore DDMS replacement; what is useful is copying well logs **from** the
Wellbore DDMS **into** a dataspace while keeping their master-data identity.

| Method | Path | Purpose |
| ------ | ---- | ------- |
| PUT | `/dataspaces/{dataspaceId}/import/logs` | Copy one Wellbore DDMS `WellLog` (record + bulk) into the dataspace as a WITSML 2.1 `ChannelSet` with channel arrays. |
| PUT | `/dataspaces/{dataspaceId}/import/trajectory` (body `id`) | Copy one Wellbore DDMS `Trajectory` record (stations + bulk) into the dataspace through the same WITSML 2.1 `Trajectory` builder as `PUT .../wells/trajectory`, with the Well/Wellbore anchors resolved as for logs. |

Body: `{ "id": "osdu:work-product-component--WellLog:...", "version"?: n,
"wellboreUuid"?: uuid, "wellUuid"?: uuid, "originator"?: string }`, optional
`?transactionId`. Steps:

1. `GET {RDMS_WDMS_PATH}/welllogs/{id}` (or `/versions/{version}`) and
   `GET .../welllogs/{id}/data?orient=split` with the caller's bearer and
   `data-partition-id` (`OSDUContext.fetchOSDU`). `RDMS_WDMS_PATH` defaults to
   `/api/os-wellbore-ddms/ddms/v3` relative to `RDMS_OSDU_URL`.
2. `data.WellboreID` -> `GET .../wellbores/{id}` -> `data.WellID`. Unless
   `wellboreUuid` / `wellUuid` point at existing WITSML objects, a
   `witsml21.Well` and `witsml21.Wellbore` are written with UUIDs derived
   deterministically from the master-data ids (`uuidV5`), each carrying the
   OSDU record id as `Aliases/Authority="osdu"`, so the catalog identity stays
   the `master-data--Well` / `master-data--Wellbore` record.
3. `data.Curves[]` -> `ChannelSet` (`buildChannelSet`): `ReferenceCurveID`
   becomes the `Index` (measured depth or date time), each other curve a
   `Channel` with its unit symbol taken from the `UnitOfMeasure` reference id;
   the split-orient columns become the channel arrays (null -> NaN). The
   `ChannelSet` carries the WellLog id as an `osdu` alias, a `Wellbore` DOR and
   `osdu:sourceId` / `osdu:sourceVersion` / `osdu:legalTags` / `osdu:acl`
   provenance as `ExtraMetadata`.
4. Everything is stored through `WitsmlController.putWitsmlObjects` in one
   transaction (auto-opened and committed unless `transactionId` is given).
5. Response: `{ channelSetUuid, wellboreUuid, wellUuid, mnemonics, source: {
   id, version, wellboreId, wellId }, objectsStored, arraysStored }`. A missing
   WellLog answers `404`; a WellLog without curves or bulk answers `400`.

The pure converters under `src/lib/wellbore/` (LAS/CSV/DLIS parsers,
`witsmlChannels`, `bridge`, `trajectory`, `logProject`, `facade`) are unchanged
and remain available to the SDK. The Grids Bruno/Postman flows that used the
design-first `wellbores/resqml` + `wellboretrajectories/.../resqml` routes to
give the blocked wellbore a trajectory now author `WellboreFeature`,
`WellboreInterpretation`, `MdDatum` and a metadata-only
`WellboreTrajectoryRepresentation` through the generic `PUT /resources`
(`bruno/Grids/Put Wellbore And Trajectory For Blocked Wellbore.bru`, Postman
`07 Well / WB1`).

The WDMS record mapping is a pure module (`src/lib/wellbore/wdms.ts`) covered by
`src/__tests__/TestWdmsImport.ts`; `buildChannelSet` gained optional `aliases`,
`wellbore` and `extraMetadata` inputs.

## Array statistics (server-computed reductions)

A read-side capability that asks the **server** to reduce a stored array to a
fixed-size statistical summary instead of streaming the whole array to the client
and reducing it here. Bulk stays in the store; only an O(1) summary crosses the
wire. This is the client half of the server's `GetDataArrayStats` reducer (see the
**open-etp-server** release notes) and the first "push compute to the bytes"
primitive in the stack.

| Layer | Surface | Purpose |
| ----- | ------- | ------- |
| ETP    | `DataArrayCustomer.stats(dataArrayId, range?, histogramBins?)` | Sends the `STATS` / `STATS\|lo\|hi` / `STATS\|lo\|hi\|bins` correlation-id marker on `GetDataArrayMetadata`; parses `stats.*` (incl. the `stats.histogram` `ArrayOfLong` and `stats.p10/p50/p90`) from `customData`. |
| Client | `ResqmlClient.getDataArrayStats(uri, pathInResource, range?, histogramBins?)` | Resolves the array id then calls `stats()`; returns `IArrayStatsSummary \| null`. |
| REST   | `POST /query/arrays` with `{ op: "stats", target: { dataObjectType, guid, pathInResource }, rangeLo?, rangeHi?, bins? }` | HTTP surface; `501` when the server lacks the extension, `400` on a malformed range or `bins` without a range. |

- **Return shape** — `IArrayStatsSummary { valid, count, nullCount, minimum?,
  maximum?, mean?, stddev?, sum?, inRangeCount?, rangeLo?, rangeHi?, histogram?,
  histBins?, histLo?, histHi?, histUnderflow?, histOverflow?, p10?, p50?, p90? }`.
  `parseArrayStats()` returns `null` when the server did **not** answer with
  `stats.*` keys (older server), which callers use as the "fall back to a
  client-side reduction" signal.
- **Histogram + percentiles (new)** — passing `bins` (with a `[rangeLo, rangeHi]`
  domain) asks the store to fold a fixed-width **histogram** and derive
  **p10/p50/p90** in the *same* single pass. The per-bin counts come back as a
  native `ArrayOfLong` (`stats.histogram`), with out-of-domain finite values split
  into `histUnderflow`/`histOverflow`; percentiles are interpolated from the
  cumulative histogram (accurate to within one bin width, clamped to `[min,max]`).
  Backward compatible — bare `STATS` and `STATS|lo|hi` are unchanged.
- **ORES geology-targeting consumer** — this distribution surface is what the ORES
  GraphQL targeting / fitness routes need for net-pay & saturation **distributions**
  and the OWC/HCPV **uncertainty** screen (`app/grid_geometry.py`
  `score_target_fitness` + the §9.3 push-compute roadmap): a single
  `POST /query/arrays` (`op=stats` with `rangeLo`/`rangeHi`/`bins`) answers "what fraction of this
  property is pay, and how is it distributed" without ever downloading the 3-D
  array.
- **RESQML property fast-path** — `GenericProperty` / `GenericProperty22`
  continuous-statistics (`MinValue`/`MaxValue`/`MeanValue`/`StdDeviation`/`ValueCount`)
  now try the server reducer first (single-patch, HDF5-backed) and only fall back
  to the in-process JS single-pass loop when the server has no stats extension or
  the array is constant/lattice/inline. Fixed alongside: a **multi-patch reset
  bug** in the RESQML 2.2 continuous path where per-patch seeds reset the running
  min/max instead of folding across patches.
- **WellLog depth-range fast-path** — the RESQML `WellboreFrameRepresentation` →
  `WellLog` converter now folds the `NodeMd` index into a server-side min/max
  summary (`getDataArrayStats`) to derive top/bottom/interval, inserted between
  the first/last-element `GetDataSubarray` probe and the previous
  **full-array download** fallback — so an unindexed / subarray-less store no
  longer has to stream the whole depth column. Same graceful degradation.
- **ProdML `ProductionValues` value summary** — the `prodml23.TimeSeriesData`
  converter now **folds on the server first**: when the object's samples were
  externalized into a store-backed array at `/PRODML/<uuid>/Value` (see the
  first-class ingest below), it calls `getDataArrayStats` and lifts
  `MinValue`/`MaxValue`/`MeanValue`/`Sum`/`ValueCount` from the O(1) summary — no
  sample bytes cross the wire. For genuinely **inline** objects (or a store
  without the stats extension) it falls back to a single in-memory pass over the
  inline samples (manual loop, not `Math.min(...arr)`, to stay safe on long
  series), still emitting `SampleCount`.
- **Domain reach** — the stats capability itself is domain-agnostic (keyed by
  array URI + path), so WITSML / ProdML / EML arrays are summarisable through the
  generic `POST /query/arrays` (`op=stats`) route today; the typed fast-paths above are
  the RESQML/well/ProdML convenience wrappers. (WITSML per-curve stats and a
  seismic-lane accessor remain follow-ups — see `ToDo`.)
- **Back-compat** — the marker is opaque to servers without the extension, so a
  mixed fleet degrades gracefully to the client-side reduction.
- **Capability advertisement (M27-server guard)** — a compute-capable store now
  advertises a `supportedArrayExtensions` endpoint capability (comma list:
  `stats,histogram,reduce,where,where-multi,arith`) in its `ServerCapabilities`
  and per-session `OpenSession` response. An **un-updated M27 store** omits the
  key, so a caller can detect a non-compute build *up front* at session
  negotiation and route the request to a compute-capable server — instead of only
  discovering it per-request through the `null` fallback above. The key's
  **presence** is the signal (its value is an advisory extension list); omission
  is treated as "not compute-capable". This guard covers every compute operation
  below (`reduce` / `where` / `where-multi` / `arith`), not just `stats`.

### Array reduce & where (targeting maps & aim points)

The targeting-query generalisation of array statistics: the same "compute at the
bytes" contract, but returning the two primitives targeting workflows actually
need — a **K-axis column map** and a **masked predicate with an aim point** —
still without ever downloading the 3-D array. Client half of the server's
`REDUCE` / `WHERE` extensions (see the **open-etp-server** release notes).

| Layer | Surface | Purpose |
| ----- | ------- | ------- |
| ETP    | `DataArrayCustomer.reduce(id, op, { kRange?, range?, cellDz? })` · `DataArrayCustomer.where(id, { lo, hi })` · `DataArrayCustomer.whereMulti(predicates)` | Sends the `REDUCE\|<op>\|…` / `WHERE\|lo\|hi` / per-array `WHEREN\|<idx>\|lo\|hi` correlation-id marker on `GetDataArrayMetadata`; parses `reduce.*` (incl. the `reduce.map` `ArrayOfDouble`) / `where.*` (incl. `where.arrays`) from `customData`. |
| Client | `ResqmlClient.getDataArrayReduce(uri, path, op, opts?)` · `ResqmlClient.getDataArrayWhere(uri, path, range)` · `ResqmlClient.getDataArrayWhereMulti(predicates)` | Resolves the array id(s) then calls `reduce()` / `where()` / `whereMulti()`; returns `IArrayReduceResult \| null` / `IArrayWhereResult \| null` / `IArrayMultiWhereResult \| null`. |
| REST   | `POST /query/arrays` (`op=reduce`, `reducer=`, `k0`/`k1`/`rangeLo`/`rangeHi`/`cellDz`; `op=where` with `rangeLo`/`rangeHi`; `op=where-multi` with `predicates`) | HTTP surface; `501` when the server lacks the extension, `400` on a bad operator / range / K-zone. |

- **`reduce` — column maps.** Collapses a 3-D property `[Nk, Nj, Ni]` down the K
  axis into a 2-D `[Nj, Ni]` map. `op` ∈ `sum`/`mean`/`min`/`max`/`count` (cells in
  `[rangeLo, rangeHi]`) / `net` (net-thickness = in-range count × `cellDz`); optional
  `[k0, k1)` K-zone. `IArrayReduceResult { op, ni, nj, columns, map }` — `map` is the
  row-major `[nj, ni]` column map (empty columns NaN for min/max/mean, 0 for
  sum/count/net). This is the net-pay / net-to-gross / targeting-map backbone the
  ORES geology-targeting routes need.
- **`where` — aim points.** Counts the cells whose value is in `[rangeLo, rangeHi]`
  and returns their inclusive **ijk bounding box** and **ijk centroid** (aim point):
  `IArrayWhereResult { valid, count, rangeLo?, rangeHi?, iMin?…kMax?, ci?, cj?, ck? }`
  — i.e. "where is φ·(1−Sw) > cutoff, and where is its centre of mass?".
- **`whereMulti` — intersected aim points (logical AND).** Takes several
  `{ dataArrayId, range }` predicates evaluated on the **same grid** and returns the
  cells satisfying *every* band simultaneously: `IArrayMultiWhereResult { valid, arrays,
  count, iMin?…kMax?, ci?, cj?, ck? }` where `arrays` is the number of predicates
  intersected — e.g. "where is φ in-range **and** Sw below cutoff **and** Kh above
  threshold?". A single predicate degenerates to the same answer as `where`.
- **Largest connected body (the drillable target).** The whole passing set may be a dust
  of isolated cells scattered through tight rock, so `IArrayMultiWhereResult` also carries
  the biggest **6-connected** body: `components` (number of separate bodies), `bodyCount`
  (its volume), `biMin?…bkMax?` (its ijk bbox) and `bci?`/`bcj?`/`bck?` (its ijk centroid =
  the aim point). Compare `bodyCount` against `count` to judge fragmentation. The store cuts
  only geometric gaps today; sealing (low-transmissibility) fault faces will split bodies
  once `GridConnectionSet` transmissibilities are extracted server-side.
- **Graceful degradation** — `parseArrayReduce()` / `parseArrayWhere()` /
  `parseArrayMultiWhere()` return `null`
  when the server did not answer with `reduce.*` / `where.*` keys (older server),
  the same "fall back to a client-side reduction" signal as `stats`.
- **Back-compat** — additive; the markers are opaque to servers without the
  extension, and non-extension `GetDataArrayMetadata` behaviour is unchanged.

### Verified semantics, guards & numbers (validated against open-etp-server !611/!612)

What the store actually computes — asserted by the client test suites rather than
assumed:

- **`stddev` is the population standard deviation** (`sqrt(m2 / count)`), not the
  sample one. `count + nullCount == Nk·Nj·Ni`; `sum == mean · count`; integer-null
  sentinels (`INT32_MIN`, …) are excluded from `count` and the folds.
- **Percentiles are clamped to `[minimum, maximum]`.** A percentile falling in the
  under-tail returns `min(minimum, rangeLo)`, in the over-tail `max(maximum,
  rangeHi)`; inside a bin it is linearly interpolated (accuracy one bin width). So a
  window entirely above the data yields all-underflow, zero bins and three finite
  percentiles equal to the minimum.
- **Conservation across paths** (checked on Drogon PORO, `[31,73,46]`):
  `histUnderflow + Σbins + histOverflow == count`, `Σbins == inRangeCount`,
  `Σ reduce(sum) == stats.sum`, `Σ reduce(count,[lo,hi]) == stats.inRangeCount ==
  where.count` (49 535), `Σ reduce(net, dz) == dz · inRangeCount`, full K-zone
  `[0, Nk)` == un-zoned, single-predicate `whereMulti` == `where`.
- **Guards (REST status ← ETP code).** `400 ← EINVALID_ARGUMENT`: `rangeLo >
  rangeHi`, non-finite bound, `bins` without a range, `bins > 65536`, `op=count`
  without a range, unknown `op`, `k0 >= Nk` (`k1 > Nk` is clamped), `cellDz <= 0`,
  more than 16 `where-multi` predicates. `404 ← ENOT_FOUND`: any missing array
  (also inside a `where-multi` batch). `412 ← EINVALID_STATE`: `where-multi`
  predicates on arrays of different shape. `501 ← ENOTSUPPORTED`: store without
  the extension.
- **Marker grammar fix (client side).** `REDUCE|<op>|k0|k1|lo|hi|dz` is positional;
  `DataArrayCustomer.reduce()` used to send `0|0` for "no K-zone", which the store
  rejects as `k1 <= k0`, so every range-only `count` / `net` reduce failed with
  `400`. It now emits the documented `-|-` placeholder. No server change.
- **Coverage.** Bruno `Drogon/D41–D71` (31 requests, 83 assertions: the invariants
  above, the tails cases, integer-valued properties, every guard) and jest
  `TestClient` exact-value cases on a `[3,2,2]` grid with `V[g] = g` (e.g. `sum 66`,
  `mean 5.5`, `stddev √(143/12)`, `p10/p50/p90 = 1.2/6/10.8` over 12 unit bins,
  `reduce sum [12,15,18,21]`, `where [3,8] → bbox i[0,1] j[0,1] k[0,2], centroid
  (0.5,0.5,1.0)`) plus the rejection matrix. Run: `cd bruno && npx @usebruno/cli
  run Drogon/D4*.bru Drogon/D5*.bru Drogon/D6*.bru Drogon/D7*.bru --env Local`.
- **Indicative cost** through this gateway against a debug (+coverage) server build
  on one host, 5-run median — the M27 alternative is `GET …/arrays/{path}` and
  compute client-side:

  | Path | 104 098 cells | 899 944 cells |
  | ---- | ------------- | ------------- |
  | M27: GET full array (JSON) | 50 ms · 1.47 MB | 167 ms · 1.80 MB |
  | `stats` (+range, 10 bins, p10/50/90) | 13 ms · 176–429 B | 31–36 ms · 145–356 B |
  | `reduce` (`sum` / `count` / `net` → `[nj,ni]` map) | 13–16 ms · 10–62 KB | 23–28 ms · 36–45 KB |
  | `where` (bbox + centroid) | 14 ms · 195 B | 28 ms · 191 B |
  | `where-multi` (2 predicates + bodies) | 23 ms · 349 B | 77 ms · 346 B |

  Reply size is the hard number (O(1) for `stats`/`where`, O(nj·ni) for `reduce`);
  the time ratio on this host is dominated by JSON serialisation of the full array
  and is not a throughput claim.

## First-class array ingest (ProdML / WITSML unification)

Inline, XML-encoded sample data (WITSML logs & trajectories, ProdML time-series /
DAS / DTS) is now unified behind one domain-neutral extraction layer,
`src/lib/restApi/shared/channelArrays.ts`, so every domain externalizes bulk into
ETP data arrays the same way through `ResqmlClient.putDataArray`.

> **Design note — params over routes.** This lane adds **no** per-domain
> endpoints. All convenience is exposed as **query params / options on the
> existing generic array routes** (and options bags on the SDK), so WITSML, ProdML
> and EML arrays share one surface: `?starts=&counts=` (windowed reads),
> `…/stats?rangeLo=&rangeHi=` (server-side reduction), `?override=true|false`
> (force/skip extraction), and advisory compression via ETP `customData` — never a
> new route. SDK helpers are option-driven too (`parseCsvLog(csv, opts)`,
> `importCsv(text, opts)`, `getDataSubarray(uri, path, starts, counts)`).

- **Domain-neutral extractors** — `extractChannelArrays` (WITSML logs / ChannelSet),
  `extractTrajectoryArrays`, `extractProdmlTimeSeriesArrays`, plus the
  `extractProdmlArrays(xml, uri)` dispatcher that returns `{ arrays, kind }`
  (`das` | `timeseries` | `channel` | `none`). Common `injectExternalArrayRefs` /
  `arrayPathFor("<PREFIX>", uuid, mnemonic)` helpers wire the external-array
  references and the `/PREFIX/<uuid>/<mnemonic>` path convention.
- **N-D shape preservation (UDAR / DAS / tensor channels)** — `injectExternalArrayRefs`
  now emits EML `ExternalDataArrayPart.Count` and `.StartIndex` as the
  **per-dimension** lists the schema defines (`PositiveLong[]` / `NonNegativeLong[]`),
  one `<eml:Count>` per axis plus a whole-array `<eml:StartIndex>0</eml:StartIndex>`
  per axis, in XSD sequence order (`Count[]` → `PathInExternalFile` → `StartIndex[]`).
  A rank-3 UDAR azimuthal-resistivity tensor `[depth, spacing, freq]` therefore
  round-trips its shape (`4·3·2` axes) instead of collapsing to a single flattened
  length; 1-D curves are unchanged (one Count, one StartIndex).
- **DAS / DTS classification** — `isDasHdf5Object` routes ProdML DAS
  (DasRaw/Fbe/Spectra) to the HDF5/EPC path (samples live only in companion HDF5,
  never inline); `isDtsChannelObject` recognises DTS temperature-vs-distance
  ChannelSets so `extractChannelArrays` handles their numeric payload. Rank-agnostic
  `ChannelArray.dimensions` keeps N-D tensors (e.g. UDAR azimuthal resistivity)
  ingestible as external arrays even absent a public schema.
- **First-class ingest policy** — `shouldExtractArrays({ override, byteLength })`
  is tri-state: `override="false"` never extracts, `"true"` always, and unset
  auto-extracts only when the serialized payload exceeds
  `INLINE_ARRAY_THRESHOLD_BYTES` (64 KiB) — matching the store's inline/`bin`
  boundary, so small objects stay cheaply inline. The `@Put` object-write gate
  honours this per object.
- **Windowed / lazy reads** — `GET …/arrays/{path}?starts=&counts=` fetches an
  N-D subarray (`ResqmlClient.getDataSubarray`, Protocol 9 `starts[]`/`counts[]`)
  instead of the whole array, with `starts`/`counts` validated against the array
  dimensions; large windows are auto-sliced to fit the negotiated message size.
  Domain-agnostic, so DAS/DTS/time-series windows all read through the same route.
- **Compression hints** — `compressionHintFor({ byteLength })` emits an advisory
  `{ zcomp: true, PreferredCompression: "gzip" }` for arrays above
  `ZCOMP_HINT_THRESHOLD_BYTES`, attached as ETP `customData` on the array put. It
  is purely advisory: a store that supports `zcomp` may compress the `bin` chunks,
  and any store that does not simply round-trips the keys back in the array
  metadata — keeping the client server-independent.
- **Tests** — `src/__tests__/TestChannelArrays.ts` covers the extractors,
  DAS/DTS classification, the dispatcher (incl. a DTS ChannelSet round-trip), the
  ingest policy and the compression-hint thresholds (`tsc --noEmit` clean).

## `…/import/witsml` binary-array hardening (M28)

`PUT /dataspaces/{ds}/import/witsml` historically accepted bulk sample data **only** as inline-XML
`<Data>` arrays. That path is lossless but balloons the payload (a single Chevron
KKS1 CMR ingest produced ~**178 MB** of XML) and left the caller to hand-roll an
orphan/missing-array transaction dance. The endpoint now accepts **pre-computed
binary arrays** so a lossless N-D ingest is a single call.

- **`WitsmlStoreDto.arrays?: WitsmlArrayDto[]`** (`src/lib/.../Witsml.controller.ts`)
  — each entry is `{ mnemonic, dimensions, data?: (number|null)[] | base64?,
  arrayType?, containerUuid? }`. `data` carries JSON floats (`null` → `NaN`);
  `base64` carries little-endian `Float64` bytes (≈ 40 % smaller on the wire, no
  JSON number parsing).
- **Conversion + validation** — `decodeFloat64Base64` + `witsmlArrayDtoToChannelArray`
  validate element type, dimensions and value count, then merge each entry into the
  existing `objectArrayMap` keyed by `containerUuid` (defaulting to the sole object
  when only one is stored) **after** inline-XML extraction and **before** the
  inject-refs loop. The **existing** `injectExternalArrayRefs` + `putDataObjects` +
  `putDataArray` + commit flow then runs — all inside one transaction. Pass
  `?transactionId=` to co-manage with a caller-owned txn, omit it to auto
  open+commit. This collapses the four-step (open txn → PUT metadata → PUT arrays →
  commit) ingest into server-side logic.
- **Approaches** — inline-XML arrays (one call, no bookkeeping, but XML balloons;
  use for tiny logs); manual four-step binary (full control + custom batching/row
  slicing for multi-GB arrays, but caller injects refs and manages the txn); and
  the new `arrays[]` field (single call, binary float64/base64 efficiency, refs +
  txn handled server-side, N-D shape preserved) — the recommended default.
- Validated: `tsc` clean; KKS1 round-trip (`T2_DIST [1385,30]`, 41 550 values)
  still green; the same scripts drove real WITSML ChannelSets into the Interop RDDMS
  (`maap/udar`, `maap/kks`) over ETP with shapes intact.

## PWLS intuitive-mnemonic alias layer (M28)

`getPropertyFromMnemonic` (`src/lib/jsonTypes/PwlsCurveCatalog.ts`) gains a curated
`intuitiveAliasMap` so common vendor curve mnemonics that are **not** in the PWLS v4
catalog still resolve to one unambiguous canonical property: `INC` → *hole deviation*
(`0d7bf711…`), `AZM` → *hole azimuth* (`69e09051…`), `EAST` → *x coordinate*
(`620cec71…`), `NORTH` → *y coordinate* (`cfcfdb04…`), `DOD` → *radius*
(`977d5685…`). Exact vendor mnemonics still win first; the alias map is only a
fallback. `/vocab/pwls?mnemonic=` therefore returns `property` + `quantityClass` +
`propertyTypeId` for these intuitive spellings end-to-end.

## SDK, builders & OSDU converters (M28)

> These shipped as SDK / converter deltas over M27 (the REST routes above are their
> HTTP façade). Migrated here from the roadmap's "Recently shipped" log so the todo
> tracks only open work.

### Seismic-interpretation SDK lane

Built on RESQML **2.2.0** (with **2.0.1** fallback).

- **Object builders** (`src/lib/builders/`, pure, validator-passing):
  `buildGrid2d`, `buildPointSet`, `buildPolylineSet`,
  `buildContinuousProperty` / `buildDiscreteProperty`, `buildLocalCrs`,
  feature/interpretation stubs; plus `buildVelocityModel`,
  `buildWellboreFrame` / `buildCheckshot`.
- **Domain SDK** `RddmsClient.seismic.*` — transaction-aware `put`/`get` for
  `velocity`, `checkshots`, `horizons.{putGridded,putPicks}`, `faults.putSticks`,
  `properties`, with **reversible** OSDU projection on `get`.
- **Reversible OSDU projections**:
  `toOsduGenericProperty` → `GenericProperty:1.0.0`; `toOsduWellLog` →
  `WellLog:1.3.0` (flattened MinMd/MaxMd/SamplingInterval). Round-trip fidelity is
  stamped honestly in `ExtensionProperties.RoundTripFidelity`: checkshots are
  `lossy` on 2.2.0/2.0.1 (decomposed into a `WellboreFrame` + time property), while
  velocity round-trips fully on every line. *(A `full` checkshot path via a native
  `SeismicWellboreFrameRepresentation` is wired in but forward-looking — that object
  arrives in a future RESQML line and is not exercised on 2.2.0/2.0.1.)*
- **Manifest classification** (`buildSeismicWpc` / `classifySeismicObject`):
  CRS-domain-driven WPC — `Grid2d` time → `SeismicHorizon`, `Grid2d` depth →
  `StructureMap`, `PolylineSet` → `SeismicFault`, `PointSet`/`ContinuousProperty` →
  `GenericProperty`.
- **SDMS↔RDDMS bridge resolver** (`src/lib/builders/bridge.ts`, pure/I-O-free):
  forward `resolveCubeRefs(wpc)`, attach `withCubeRefs`, reverse
  `interpretationsForCube` / `indexInterpretationsByCube` — answers "which cube was
  this picked on?" over a caller-supplied catalog-WPC set without moving bulk data.
- **Seismic property-kind vocabulary** — `resolveSeismicKind` / `uomCompatible`
  (`vocabulary.ts`), 15 canonical SKOS kinds, lockstep-verified against the datadef
  vocab (`datadef/interpretation/vocab/seismic-property-kinds.{json,ttl}`).

### OSDU converter & data-model deltas

- **CRS (O1)** hollow-record fix — `LocalModelCompoundCrs` converter fills the
  pure-geodetic identity (`CoordinateReferenceSystemID`,
  `VerticalCoordinateReferenceSystemID`, `PersistableReference*`, `*CrsName`);
  local frame kept on dataset metadata; `ExtensionProperties` fallback until the
  ≥1.3.0 kind is registered in the Schema/Search service.
- **CRS (O1a) preferred Coordinate Transformation (opt-in)** — RESQML has no
  Bound CRS, so a bare projected EPSG code cannot say *which* datum-shift
  operation to WGS84 applies. New `RDMS_PREFERRED_CT` env (format
  `sourceEpsg:ctEpsg,…` with `*` fallback) lets an operator pin the CT. When set,
  `OSDUContext.findBoundedEPSGCrs` fetches the exact
  `BoundProjected:EPSG::<base>_EPSG::<ct>` record by deterministic id (instead of
  taking an arbitrary search hit) so WGS84 conversion is reproducible, and
  `LocalModelCompoundCrs` stamps that BoundProjected id on write. **Purely
  additive** — unset leaves all CRS behaviour byte-for-byte unchanged. No new
  route; applies server-side to every REST/SDK call that resolves a CRS.
- **Well converters complete** — Well, Wellbore, Trajectory, Tubular, Completion,
  WellLog, Activity, BhaRun, Rig, FluidsReport.
- **RESQML strict validator** — PropertyKind-hierarchy validation (P02–P04);
  Drogon demo EPC verified to emit **concrete** property kinds throughout (0
  validator errors).
- **ProdML 2.3 production converters (new)** — six ProdML→OSDU manifest converters
  registered in `ResqmlOsdu` (ProdML coverage 2 → 8): `ProductVolume` and
  `AssetProductionVolumes` → `ProductionValues:1.1.1`; `ProductionWellTests`,
  `WellProductionParameters`, `Report` and `ReportingEntity` →
  `GenericRepresentation:1.2.0` (no dedicated OSDU production kind is registered
  yet). Domain specifics (facility, reporting period, flow rates, report / entity
  metadata) are preserved in `ExtensionProperties`; the kind resolver uses
  `getKindOrFallback("<IntendedKind>")`, degrading gracefully to
  GenericRepresentation rather than inventing `osdu:wks:*` kind strings, with
  `TODO(osdu-kinds)` markers where a dedicated kind should later be retargeted.
  Converters read measurement values inline from the parsed ProdML XML (no array
  round-trip). Dispatched through the existing `/manifest` route, listed by
  `GET /health/converters`; `tsc --noEmit` clean.

## Manifest build — selective inclusion & reference closure

Two additions to `POST /manifests/build` (and `createManifest` in
`src/lib/jsonTypes/Manifest.ts`) make it convenient to manifest a hand-picked
selection of objects together with everything they depend on, while dropping
whole categories of records:

- **`followReferences`** (boolean, default `false`) — when the request `uris`
  list names specific objects (rather than a whole dataspace), each selected
  object is expanded to its **full transitive dependency closure**
  (interpretations, features, CRS, property kinds, supporting representations, …)
  and every referenced object is emitted as a **first-class record** — not merely
  resolved internally for DOR/CRS wiring. The objects you listed are never
  filtered out; the pulled-in references still honour
  `typePatterns`/`propertyFilter`/`excludePatterns` (CRS always kept). No effect
  on whole-dataspace inputs, which already enumerate everything.
- **`excludePatterns` friendly kind aliases** — in addition to raw Energistics
  type wildcards (e.g. `"*Activity"`), `excludePatterns` now accepts OSDU-ish
  kind shortnames that expand to the underlying ETP type patterns: `wells`,
  `wellbores`, `logs`, `markers`, `trajectories`, `properties`, `activities`,
  `grids`, `seismic`, `interpretations`, `representations`, `features`. Unknown
  tokens fall through as literal patterns, so `["wells","*GridConnectionSet"]`
  works. Matching stays generic (ETP type names, evaluated at enumeration time
  before OSDU conversion); the aliases are a convenience layer only.

Typical "cherry-pick + closure, minus wells" request:

```jsonc
{
  "uris": ["eml:///dataspace('demo/drogon')/resqml20.obj_TriangulatedSetRepresentation(a3f3…)"],
  "followReferences": true,
  "excludePatterns": ["wells", "logs"]
}
```

## Tooling — one-command spec regeneration

`npm run openAPI` now emits **all three** API spec artifacts from the single
in-memory Nest document so they can never drift: `swagger.json` (legacy filename),
`openapi.json` (byte-identical) and `openapi.yaml` (js-yaml rendering). Previously
only `swagger.json` was written and the `openapi.*` files had to be produced by
hand. `npm run build` runs this step automatically.

## Bug fixes (M28 hardening)

- **LAS/CSV/DLIS channel conversion now yields a valid WITSML 2.1 `ChannelSet`.** The old generator (`lasToWitsml`) emitted each curve as a *separate*
  top-level `Channel` object with its own UUID and produced a `ChannelSet` with **no
  mandatory `<Index>`** — both invalid per the WITSML 2.1 schema, so the store rejected
  every object (surfaced only as a misleading `check UUID format` `400`). Replaced with
  `lasToWitsmlChannelSetXml`, which authors a single schema-complete `ChannelSet` XML
  document directly (default WITSML namespace, **unprefixed** `uuid=` attribute,
  `<eml:Citation>`, **inline** `<Channel>` children — each with `Mnemonic` / `DataType` /
  `Uom` — followed by the required `<Index>`, channels before index) and stores it over
  the working `/witsml/store` `xml` path instead of round-tripping through the
  `xsi:type`-decorated JSON→XML builder (which the server rejects for WITSML growing
  objects). All three input formats (`las` / `csv` / `dlis`) normalise to `ParsedLas` and
  share this one emitter. File: `src/lib/wellbore/witsmlChannels.ts`.
- **`GET /dataspaces/{id}/deleted` no longer hangs on a missing/errored dataspace.**
  `DiscoveryCustomer.onDiscoveryError` routed a `Core.ProtocolException` **only** to the
  `GetResources` handler, never to the `GetDeletedResources` handler. So when the server
  answered a deleted-resources request with a `fatalError` (e.g. `ENOT_FOUND` for a dataspace
  that does not exist), the exception was silently dropped and `waitForRequest` never settled —
  the REST call hung indefinitely. The exception is now offered to both handlers, so the
  request rejects and surfaces the proper HTTP error (e.g. `404`) instead of hanging.
  File: `src/lib/protocols/DiscoveryCustomer.ts`.
- **Preship integration test — clone/reidentify object counts.** `grep -c .` prints `0` **and**
  exits non-zero on no match, so the `|| echo 0` fallback appended a second line, yielding a
  `"0\n0"` value that broke the `[[ … -eq 0 ]]` arithmetic test. Switched the five count
  expressions to `|| true`. File: `test-preship-integration.sh`.
- **`GenericProperty` realisation-index join key (`RealizationIndices`).** The OSDU
  `GenericProperty` record carries `RealizationIndices: number[]`, but the converters only
  emitted the RESQML *scalar* `RealizationIndex` and dropped the inline `RealizationIndices`
  integer array — and the 2.2 path (`GenericProperty22`) blindly cast the whole
  `AbstractIntegerArray` **object** to a number, producing a malformed `[{…}]` element and
  ignoring the 2.2 scalar entirely. Both converters now route through one shared
  `collectRealizationIndices` helper that unions the scalar with any inline
  `IntegerConstant` / `IntegerRange` / `IntegerLattice` array (in the `resqml20` or `eml23`
  namespace), de-duplicates and sorts. HDF5-backed or multi-dimensional index arrays are left
  unresolved and logged (`[U6]`) rather than emitted as garbage. Files:
  `src/lib/jsonTypes/WorkProductComponent.ts`, `GenericProperty.ts`, `GenericProperty22.ts`;
  tests in `src/__tests__/TestReservoirConverters.ts` and `TestManifest.ts`.
- **Store rejections of a `PutDataObjects` batch are no longer swallowed.**
  `StoreCustomer.put` collapsed a scalar `ProtocolException` (for example
  `ETP-8 1 Missing reference(s) in space X`, a locked dataspace or an invalid object) into
  `Unknown error`, and `ResqmlClient.putDataObjects` then logged it and returned `false`.
  Every builder lane (`/seismic/*`, `/grid/*`, `/tables/*`, `/wells/*`),
  `/witsml/store` and `/epc/upload` awaited that boolean without checking it, so a rejected
  write answered `200` with nothing stored (or a misleading `check UUID format` `400`). The
  protocol layer now keeps the server's message and code, `putDataObjects` /
  `lockDataspaces` / `unlockDataspaces` accept `{ throwOnError: true }`, and all write lanes
  use it, so the store reason reaches the client with the right status (`412` for a missing
  reference, `409` for a lock conflict, `404` for an unknown dataspace). Files:
  `src/lib/protocols/StoreCustomer.ts`, `src/lib/client/ResqmlClient.ts`, the write
  controllers.
- **`PUT /dataspaces/{id}/lock` and `/unlock` answer `409 Conflict`** with the store's
  reason when the dataspace is already in the requested state (or an `intoExisting` clone
  still references it) instead of `404 Not Found`. A missing dataspace stays `404`.
  File: `src/lib/restApi/read-etp.module/Resource.controller.ts`.
- **Table / Well / Seismic lanes write the HDF proxy when absent.** The builders emit
  arrays whose container is the caller's `hdfUuid` `EpcExternalPartReference`; if that object
  had never been written the store rejected the arrays with `Missing array container(s)`.
  `ensureHdfProxies` now looks the proxy up (either EML version, same session so a joined
  transaction is honoured) and prepends a freshly built one to the batch when it is missing.
  The Grid lane already did this. File: `src/lib/restApi/HdfProxyUtils.ts`.
- **`GET /dataspaces/{id}/arrays/{uri}` honours `Accept: application/octet-stream`** as an
  alternative to `?format=binary`. File: `src/lib/restApi/read-etp.module/Array.controller.ts`.
- **`format=binary` element type header is derived from the emitted bytes.** The
  octet-stream branch now packs the buffer with `ResqmlClient.arrayDataToBuffer`
  (the same routine the base64 path uses) and advertises *its* typed-array name in
  `x-array-dtype`, instead of a second, hand-maintained table keyed on the ETP
  transport type. Default deployments see one change: an Int8 array written through
  the binary `PUT` (`arrayType=Int8Array`, ETP `bytes` branch) now reads back as
  `x-array-dtype: Int8Array` (was `Uint8Array`), and a boolean array as `Uint8Array`
  (0/1 bytes; was `Int8Array`). Why: the header must name the layout the wire carries,
  so the PUT `arrayType` round-trips and the JSON (`Array.from(Int8Array)`), base64 and
  binary readers agree. One source of truth also removes the drift between the two
  tables. Bruno `Arrays/A19` asserts the round-trip. Note the M27 line (`release/0.30`)
  spells the headers `X-Array-Type` / `X-Array-Dimensions`; M28 uses `x-array-dtype` /
  `x-array-dimensions` (HTTP header names are case-insensitive, the *name* differs).
- **Array write coverage (Bruno `Arrays` folder).** The two array `PUT` routes are
  kept separate on purpose: `PUT /resources/arrays` (JSON batch) carries *N* arrays per
  request with the data inline (JSON numbers or a base64 string in `Data`), the binary
  `PUT /resources/{type}/{guid}/arrays/{path}` carries *one* array as raw
  `application/octet-stream` bytes (no JSON envelope, so it cannot be folded into the
  batch body). Both reach the same ETP `PutDataArrays` / `PutDataSubarrays` /
  `PutUninitializedDataArrays` calls:

  | Feature | `PUT /resources/arrays` (JSON batch) | `PUT /resources/{type}/{guid}/arrays/{path}` (binary) |
  |---|---|---|
  | Full array write | `Data` = JSON number array | body = little-endian bytes, `arrayType` + `dimensions` query |
  | Compact payload | `Data` = base64 string | body is already raw bytes |
  | Subarray (hyperslab) | `Starts` + `Counts` per element | repeated `starts` + `counts` query params |
  | Null / missing values | JSON `null` -> IEEE 754 NaN (float types) | caller encodes NaN bytes |
  | Pre-allocate (uninitialized) | - | empty body |
  | Many arrays per request | yes (one boolean per element in the reply) | no (one array per call) |
  | Int8 / UInt8 (ETP `_bytes` branch) | yes | yes |
  | Auto-commit (no `transactionId`) | yes (M28 store) | yes (M28 store) |

  Every cell is exercised end to end by the Bruno `Arrays` folder (run by
  `devops/scripts/run-bruno-suites.sh` with `_Setup`): JSON batch (A6), base64 `Data`
  (A7), `null` -> NaN (A8), binary Int8 (A9), empty binary (A10), JSON subarray (A16),
  binary subarray (A17), and the read-backs as JSON, base64 and `format=binary`
  (A11-A15, A18-A19). The folder declares one RESQML property per test array
  (`A5 Declare Array Properties`) so the arrays are referenced, which is also what the
  M27 store insists on (412 `Orphan array(s)` / `Missing array(s)` at commit, and
  array writes only inside a REST transaction); on M28 the same folder runs
  auto-commit. The M27 variant of the folder (transactional, `A5 Start Arrays
  Transaction` ... `A12 Commit`) lives on `release/0.30`.
- **Collections.** Postman `06 Query` is split into `Find` / `Compute` / `Graph languages` /
  `Linked data` (the RDF artifacts use the `/rdf/:artifact` path variable); lock tests assert
  the `409` states; `SE3` writes the checkshot as RESQML 2.0.1 to match the 2.0.1 trajectory of
  `WB2` (a 2.2.0 object cannot reference a 2.0.1 one). Bruno `W02` / `W03` assert the stored
  WITSML object (W03 read the dataspace with `bru.getVar`, which does not see environment
  variables; it now uses `bru.getEnvVar`), and the LAS header checks are case-insensitive.

> Server-side companion: the reidentify/clone round-trip failure (`ETP-8 … vector::reserve`) on
> large dataspaces is fixed in **open-etp-server** (partial-final-batch clamp `1115d82`,
> `typ_id` array-escape `f1461fe`) — see [open-etp-server !586](https://community.opengroup.org/osdu/platform/domain-data-mgmt-services/reservoir/open-etp-server/-/merge_requests/586)
> and the server M28 release notes.

## Verified against open-etp-server (live integration, 2026-11-14)

The whole M28 delta was exercised against a live open-etp-server built from
`maap/3-growing-channel` `d06dce6` (DiscoveryQuery 13, GrowingObject 6,
ChannelSubscribe 21 and the array compute extensions, stacked on server !583 `d91e958`
and !616), started with `--authN none` on port 9002, `demo/Volve` seeded from
`tests/data/eml/WELL_RESQML.epc` (91 objects, 16 types), REST gateway on port 8080.

| Suite | What it covers | Result |
|---|---|---|
| `npm run test:integration` (`TestClient.ts`) | store / discovery / arrays / dataspace copy, lock, reidentify / REST round trips | 131 passed, 2 skipped |
| `TestProtocolsIntegration.ts` (new, live-only: part of `npm run test:integration`, excluded from the unit run because it needs a seeded dataspace and a P13/P6/P21 server) | P13 `FindResources` x 5 scopes x depth 1..3 compared with P3 on the same seed; P6 parts round trip (Md and DTim indexed parts, ranges, metadata, change annotations, upsert, delete); P21 `GetChannelMetadata` on object and dataspace URIs; REST `/query/*` facade | 35 passed |
| `TestWitsmlQuery.ts` functional | `…/import/witsml` (XML and JSON) and `/query/resources/find` filters, paging, content formats and page-restricted edges against a self-contained `test/witsml-<ts>` dataspace with canonical UUIDs; asserts `/witsml/query` answers 404 | 20 passed |

Bugs found by the live run and fixed in this delta:

- `Manifest.ts`: ACL key ordering regression in the generated OSDU manifest.
- `Metrics.provider.ts`: Prometheus counters were registered against the global
  registry instead of the module registry (duplicate registration on hot reload).
- `Witsml.controller.ts`: a store request without a dataspace returned 500; it is
  now a 400 with a problem message.
- WITSML sample Well used a non-canonical UUID; the server rejects those with 400
  "ETP requires standard UUID format", so fixtures and tests use canonical UUIDs.
- P21 dataspace-scope test derives its expectation from P3: a dataspace without
  Log / Channel / Trajectory objects correctly yields 0 channels.

Server facts the tests now rely on: `CopyToDataspace` / `CopyDataspacesContent`
require the source dataspace to be locked and leave an `admin.space_rel` reference that
blocks a later unlock of the referenced dataspace; `PutDataArrays` needs the container
data object to exist first; `activeStatusFilter` was accepted but ignored by P3 / P13
until server `d91e958`.

Against a stock server `main` (without !583 / !616) the `/query/*` routes and the
P13 / P6 / P21 customers answer 501 Not Implemented; everything else in this delta is
compatible with the M27 server.

## Not yet included

- **EPC + H5 upload against a store that enforces the orphan-array rule (#247).**
  `POST /dataspaces/{id}/epc/upload` commits in sub-transactions of
  `RDMS_COMMIT_BATCH_SIZE` (default 49) objects and puts each array in the batch
  that commits its *container* (`EpcExternalPartReference`, batch 1) rather than
  its *owner* object (a later batch). An M28 open-etp-server rejects batch 1 with
  `412 "N Orphan array(s)"` and the whole upload fails. Workaround until fixed:
  `RDMS_COMMIT_BATCH_SIZE=0` (single transaction).

- **Real-time channel streaming (Protocol 21)** - `SubscribeChannels` /
  `UnsubscribeChannels` return `ENOTSUPPORTED` server-side; `POST /query/growing` with `includeChannels` is
  discovery-only. Streaming (SSE / WebSocket) is deferred - see `ToDo.md`.
- **GrowingObjectNotification (Protocol 7)** - not implemented (no server handler,
  no client customer).
