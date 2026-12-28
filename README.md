# @osdu/open-etp-client

REST and GraphQL gateway and SDK for [OpenETPServer](https://community.opengroup.org/osdu/platform/domain-data-mgmt-services/reservoir/open-etp-server). Bridges HTTP/JSON consumers to the binary Avro ETP 1.2 protocol - dataspace management, RESQML/WITSML/PRODML object access, data array streaming, OSDU manifest generation, EPC upload, and well search.

```mermaid
graph LR
    A["Consumers<br/>(apps, CI, Swagger)"] <-->|"REST / GraphQL<br/>HTTP · JSON · GQL"| B["open-etp-client<br/>(this service)<br/>NestJS · :8003"]
    B <-->|"Binary Avro ETP 1.2<br/>WebSocket frames"| C["open-etp-server<br/>(C++ binary)<br/>:9004 → PG"]
    B -.->|"OSDU APIs (optional)"| D["Schema Service - Kind version resolution<br/>Storage Service - Manifest ingestion<br/>CRS Service - Coordinate transforms"]
```

| Document                                                                                                                                 | Description                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [REST SDK](./sdk/README.md)                                                                                                              | **Typed TypeScript SDK** - API reference, examples, quick start    |
| [Release Notes](./ReleaseNotes.md)                                                                                                       | Features, interfaces, and behavioral changes per milestone         |
| [Swagger UI](http://localhost:8003/Reservoir/v2/)                                                                                        | Interactive endpoint reference (served by the running application) |
| [RESQML → OSDU Guide](./ResqmlOsduGuide.md)                                                                                              | Populating RESQML metadata for lossless OSDU roundtrips            |
| [OpenETPServer](https://community.opengroup.org/osdu/platform/domain-data-mgmt-services/reservoir/open-etp-server/-/blob/main/README.md) | C++ ETP server: build, deploy, telemetry                           |

---

## Quick Start

```sh
# 1. Clone and install for standalone deployment/testing
git clone https://community.opengroup.org/osdu/platform/domain-data-mgmt-services/reservoir/open-etp-client.git
cd open-etp-client
npm install && npm run build

# 2. Configure
cp config.user.env.sample config.user.env
# Edit config.user.env - set RDMS_ETP_HOST, RDMS_ETP_PORT, etc.

# 3. Start ETP server (Docker) + REST API
npm run docker:compose:start    # OpenETPServer + PostgreSQL on :9004
npm run start                   # REST API on :8003
```

Open [http://localhost:8003/Reservoir/v2/](http://localhost:8003/Reservoir/v2/) for Swagger UI.

### Configuration

Set values in `config.user.env` (overrides `config.default.env`):

| Variable                   | Default         | Description                                                      |
| -------------------------- | --------------- | ---------------------------------------------------------------- |
| `RDMS_ETP_HOST`            | `localhost`     | ETP server hostname                                              |
| `RDMS_ETP_PORT`            | `9004`          | ETP server port                                                  |
| `RDMS_ETP_PROTOCOL`        | `ws`            | `ws` or `wss`                                                    |
| `RDMS_REST_PORT`           | `8003`          | REST API listen port                                             |
| `RDMS_REST_ROOT_PATH`      | `/Reservoir/v2` | REST API base path                                               |
| `RDMS_DATA_PARTITION_MODE` | `single`        | `single` or `multipartition` - see [Partitioning](#partitioning) |
| `RDMS_ETP_SSL_VERIFY`      | `true`          | Set `false` for self-signed certs                                |
| `RDMS_OSDU_URL`            | -               | OSDU platform URL (enables Schema Service, CRS lookups)          |
| `OSDU_MILESTONE`           | -               | Schema milestone hint (`M26`, `M27`, `M28`) - auto-resolved via Schema Service |

---

## API Reference

### REST API

Interactive Swagger UI at the configured root path. Includes full endpoint descriptions, workflow examples, and try-it-out.

| Category         | Key endpoints                                                             |
| ---------------- | ------------------------------------------------------------------------- |
| **Health**       | Liveness, readiness, server info, converter registry                      |
| **Dataspaces**   | CRUD, clone, lock/unlock                                                  |
| **Resources**    | List, get, validate, graph traversal (sources/targets)                    |
| **Data Arrays**  | Array metadata, content, upload with chunking                             |
| **Query**        | FindObjects, batch graph search                                           |
| **Write**        | PutDataObjects, DeleteDataObjects (requires transaction)                  |
| **Transactions** | Start, commit, rollback                                                   |
| **EPC Upload**   | Upload EPC + H5 file pair with auto-transaction and diagnostics           |
| **Manifest**     | OSDU manifest generation from ETP dataspaces                              |
| **Collaboration**| Bind a dataspace to an OSDU (PWS) collaboration project; add objects as trusted or WIP members |
| **Wells**        | Cross-dataspace well search with hierarchy resolution                     |
| **WITSML**       | Store/query WITSML 2.1 and 1.4.1 XML objects                              |
| **PWLS**         | Curve mnemonic resolution and validation                                  |

#### Transaction authorization

Transaction reuse, commit and rollback authenticate the incoming credentials with
a fresh, non-pooled backend ETP session before using the retained transaction.
Ordinary non-transaction requests can still use the session pool. Callers must
match the creating principal, issuer and data partition. JWT renewal is supported:
identity uses issuer + tenant/object IDs when an object ID is present, otherwise
issuer + subject (including tokens with a tenant hint but no object ID).
Basic authentication compares the credential without scheme casing or separator
whitespace; opaque bearer credentials require an exact match.
Malformed JWT identity claims are rejected rather than treated as opaque
credentials. Transaction ownership checks return HTTP 401 for missing credentials,
invalid identity claims or backend authentication rejection, and HTTP 403 for
authenticated ownership mismatches. Existing shared authorization-header validation,
route guards, dataspace checks and automatic timeout rollback remain unchanged.

#### Manifest failure diagnostics

Unexpected fatal manifest-build failures include the failing stage and underlying error
message. Existing ETP errors retain their HTTP status mapping; unexpected
failures return HTTP 500, and empty input returns HTTP 400. Server logs retain
the original error name and stack without serializing attached request or
authentication objects. Stack traces are not returned in HTTP responses.

DMS registration, object-batch resolution, and individual object-conversion
failures remain best-effort. Their diagnostic logs include sanitized error
details and identify the affected ETP object URIs where applicable.
Synchronous requests and asynchronous build jobs
use the same diagnostic logging.

### GraphQL API

Available at `POST {base path}/graphql` (e.g. `/Reservoir/v2/graphql`, `/api/reservoir-ddms/v2/graphql`; Playground in development mode) - the same base path as the REST routes, so it is reachable through the same ingress and documented in the OpenAPI spec. The bare `/graphql` is kept as an alias for standalone deployments. Same data as REST with field-level selection and DataLoader batching.

Query types: `dataspaces`, `resources`, `graph`, `objectContent`, `arrayMetadata`.

### TypeScript REST SDK - `RddmsClient`

The `RddmsClient` class provides a **typed HTTP/JSON SDK** for the REST API. No ETP protocol knowledge, no binary framing, no XML - just typed method calls.

```typescript
import { RddmsClient } from "./sdk";

const rddms = new RddmsClient({
  baseUrl: "http://localhost:8080/api/reservoir-ddms/v2",
  partitionId: "dev"
});

// Atomic write: transaction → put objects → put arrays → commit (auto-rollback on error)
await rddms.atomicWrite("demo/test", [crs, hdfProxy, pointSet], [coordArray]);

// Read back
const types = await rddms.resources.types("demo/test");
const arr = await rddms.arrays.get(
  "demo/test",
  containerType,
  containerUuid,
  arrayPath
);
```

See [sdk/README.md](./sdk/README.md) for the full API reference and [src/examples/sdk/](./src/examples/sdk/) for runnable examples.

### TypeScript Library (low-level)

The `ResqmlClient` class talks raw ETP 1.2 binary protocol over WebSocket - you manage connections, Avro frame encoding, session negotiation, and multi-part message assembly. See [src/examples/](./src/examples/).

> **When to use which?**

```mermaid
flowchart TD
    Q["Choose client"] --> A1{"Large arrays?<br/>> 100k floats"}
    A1 -->|Yes| A2{"Need streaming<br/>or real-time push?"}
    A2 -->|Yes| ETP["ResqmlClient<br/>(ETP WebSocket)"]
    A2 -->|No| UPLOAD["EPC Upload endpoint<br/>or ResqmlClient"]
    A1 -->|No| A3{"Need direct protocol<br/>control?"}
    A3 -->|Yes| ETP
    A3 -->|No| SDK["RddmsClient<br/>(REST SDK)"]
```

#### Performance: SDK vs Direct ETP vs fesapi/pyetp

| Operation                     | SDK (REST/JSON)  | Direct ETP (ResqmlClient) | fesapi (C++) |  pyetp  |
| ----------------------------- | :--------------: | :-----------------------: | :----------: | :-----: |
| Metadata (list, get, graph)   |      ~20 ms      |          ~15 ms           |    ~12 ms    | ~17 ms  |
| atomicWrite (2 objects)       |      ~44 ms      |          ~30 ms           |    ~25 ms    | ~35 ms  |
| atomicWrite (1000 objects)³   |     ~180 ms      |          ~120 ms          |    ~80 ms    | ~150 ms |
| 100k float array read         |     ~200 ms      |          ~50 ms           |    ~30 ms    | ~80 ms  |
| 1M float array read           |       ~2 s       |          ~300 ms          |   ~150 ms    | ~500 ms |
| 1GB float array (125M floats) | **impractical**¹ |          ~50 s²           |    ~25 s     |  ~80 s  |

¹ JSON text for 125M floats is ~2.5 GB - exceeds Node.js heap and HTTP chunking limits. Use EPC upload or direct ETP for arrays this size.
² ETP chunks at 4 MB (~250 chunks for 1 GB). Throughput is ~20 MB/s over WebSocket with Avro framing.
³ Object writes scale sub-linearly: the gateway batches 100 objects per ETP message, so 1000 objects = 10 ETP messages inside 1 HTTP call + fixed transaction overhead (~22 ms). Not 500× the 2-object time.

For **metadata operations**, the SDK adds ~5–8 ms overhead per call - negligible for application use (ETP server + PG query time dominates). For **large array I/O** (>100k floats), JSON serialization becomes the bottleneck (~5–7× slower than binary Avro). For array-heavy workflows (seismic grids, simulation results), use the EPC upload endpoint or direct ETP.

---

## Deployment

### Docker Compose (local)

```sh
npm run docker:compose:start    # OpenETPServer + PostgreSQL
npm run start                   # REST API against Docker ETP server
```

### OSDU CIMPL (Kubernetes)

Helm chart and deploy jobs live in [devops/core-plus/](devops/core-plus/deploy/README.md); the Azure and GC pipelines were removed (#254).

### Production notes

- ETP server and client are **separate containers** - deploy with shared network
- OpenETPServer requires **PostgreSQL** (stores XML metadata and HDF5 arrays)
- Configure `RDMS_OSDU_URL` for Schema Service kind resolution; falls back to static versions (data-definitions aligned) if unavailable
- Health endpoints (`/health/liveness`, `/health/readiness`) are Kubernetes-ready
- SIGTERM triggers graceful shutdown: stops accepting requests, rolls back open transactions, exits within 30s

---

## Architecture

### ETP Protocols

All protocols are **auto-negotiated** at session open. Unsupported endpoints return 501.

| Protocol         | ID  | Purpose                                                      |
| ---------------- | --- | ------------------------------------------------------------ |
| Core             | 0   | Session management                                           |
| Discovery        | 3   | Resource enumeration, graph traversal                        |
| Store            | 4   | Get/Put/Delete data objects                                  |
| DataArray        | 9   | Array read/write with chunking                               |
| Transaction      | 18  | Start/commit/rollback                                        |
| Dataspace        | 24  | Create/delete/lock dataspaces                                |
| SupportedTypes   | 25  | Type enumeration                                             |
| StoreQuery       | 14  | FindDataObjects with content → `POST /query/resources/find` (`includeContent`)    |

---

## Testing

### Unit tests

```sh
npm run test                              # all (parallel, with coverage)
npm run test pattern1 pattern2            # subset by pattern
npm run test:single pattern1              # sequential, no coverage (debugging)
```

### Integration tests

Require a running ETP server:

```sh
npm run test:integration                  # TestClient + TestWitsmlQuery + TestProtocolsIntegration (live ETP server; ignored by `npm test`)
```

`TestProtocolsIntegration` skips the blocks whose protocols the store does not negotiate. Its `DataspaceOSDU.CopyDataspaceToRemote` push block is opt-in: set `RDMS_TEST_PUSH_TARGET_URL` (see `config.default.env`).

### Bruno API tests

The `bruno/` folder contains a [Bruno](https://www.usebruno.com/) collection covering every REST route; it is the CI gate (`bruno-integration-test`) and runs identically against the local compose stack. See [bruno/README.md](bruno/README.md) for the dataspace contract, capability-driven tests and the fixture.

```sh
export BRU_ENV="--env CI --env-var access_token=<jwt> --env-var RESERVOIR_DDMS_HOST=http://localhost:8003/Reservoir/v2 \
  --env-var graphqlHost=http://localhost:8003/Reservoir/v2/graphql --env-var DATA_PARTITION_ID=osdu --env-var ENTITLEMENTS_DOMAIN=example.com"
devops/scripts/run-bruno-suites.sh reports              # all folders, one bru run, per-folder summary
devops/scripts/run-bruno-suites.sh reports _Setup Drogon _Cleanup
```

Manual workflow (GUI): run `_Setup/` → any folder → `_Cleanup/`.

### Postman collection

`RDDMS_M28.postman_collection.json` is the equivalent collection for Postman users and the `postman-integration-test` CI job:

```sh
npx newman run RDDMS_M28.postman_collection.json --working-dir . \
  --global-var RDDMS_URL=http://localhost:8003/Reservoir/v2 --global-var graphql_url=http://localhost:8003/Reservoir/v2/graphql \
  --global-var access_token=<jwt> --global-var data-partition-id=osdu
```

Against an OSDU deployment (CIMPL, ADME, ...) import `RDDMS_M28_CIMPL_Preship.postman_environment.sample.json`, set `RDDMS_URL` (`https://<host>/api/reservoir-ddms/v2`), `data-partition-id`, `domain` and a bearer token, then run the folders **in order** with the Collection Runner (`00 Auth` → `01 Health` → `02 Dataspaces` → `03 Write` → ...). Request bodies such as `{{create_ds_body}}`, `{{resources_body}}` and `{{arrays_body}}` are generated by the pre-request script of the same request (fresh UUIDs per run): the editor shows the placeholder, the value exists only once that request has been sent.

- **`D2 Create Test Dataspace` → 403 `Could not register dataspace`**: the store registers the dataspace with OSDU and that step failed. Either the legal tag (`<data-partition-id>-RDDMS-Legal-Tag`, override with `defaultLegalTag`) does not exist in the partition — `D1` creates it when `LEGAL_URL` is set (derived from `RDDMS_URL` as `<host>/api/legal/v1`) — or the caller is not a member of the `owners` ACL group `data.default.owners@<partition><domain>`. Membership of `service.reservoir-dms.viewers|owners` alone is not sufficient. The test output prints the server description.
- **Files** (`D6 Upload EPC`, `DR02 Drogon Upload`): the form parts read `{{epc_file_path}}` / `{{h5_file_path}}` (sample environment: `data/Demo_Drogon.epc`, `data/drogon_small.h5`). newman resolves them against `--working-dir`; the Postman GUI against *Settings → General → Working directory* (Windows default `C:\Users\<you>\Postman\files`) — copy `data/` there, or use absolute paths with *Allow reading files outside working directory* enabled.

### Local ETP Server (Docker)

```sh
npm run docker:login               # once, for ACR access
npm run docker:update              # pull latest images
npm run docker:compose:start       # OpenETPServer on localhost:9004
```

---

## Reference

### Partitioning

Two modes (same as [ETP server](https://community.opengroup.org/osdu/platform/domain-data-mgmt-services/reservoir/open-etp-server/-/blob/main/README.md#partition-modes)):

- **Single-partition** - client handles one partition, does not transmit `data-partition-id` to server
- **Multi-partition** - expects `data-partition-id` header in REST requests, forwards to server

Set `RDMS_DATA_PARTITION_MODE` in config.

### Schema Version Support

Manifest builder resolves OSDU kind versions at startup:

1. **Schema Service query** - queries OSDU Schema Service for latest published versions (auto-adapts to M26/M27/M28+)
2. **Static fallback** - built-in `FALLBACK_KINDS` map (aligned with [data-definitions master](https://community.opengroup.org/osdu/data/data-definitions/-/tree/master/E-R)) if service unavailable

No configuration needed - adapts automatically to the target platform.

### Catalog ingestion (manifest build & ingest)

Two entry points share one ingestion path (`ingestManifest`: kind remap to a
registered schema, schema guard, ACL/legal from the dataspace `CustomData`):

- `PUT /dataspaces/{id}/epc?autoIngest=<mode>` - ingest the EPC, then build and push its manifest.
- `POST /manifests/build` `{uris, ..., ingest: <mode>, registerMissingSchemas?}` - build (and push) an
  exact manifest; works with `async: true` (result in the job `catalogIngestion`).

`<mode>`: `true`/`"workflow"` (default) submits the manifest to the `Osdu_ingest`
workflow (full OSDU QC: schema, referential integrity, entitlements; poll
`catalogIngestion.workflowRunId` on the Workflow Service); `"records"` PUTs the
records to Storage directly (schema-only QC, synchronous). `registerMissingSchemas`
registers kinds without a schema from `RDMS_SCHEMA_DIR` before pushing; kinds that
still have no schema are skipped and reported under `catalogIngestion.unsupportedKinds`.
The Airflow DAGs in `devops/osdu/dags/` (`Rddms_pipeline`, `Osdu_ingest_rddms`)
drive the same routes.

### Collaboration projects (OSDU PWS)

Nothing is tagged with a collaboration implicitly. `POST /dataspaces/{id}/collaboration`
`{project?, uris?, membership: "trusted" | "wip"}` resolves or creates the
`master-data--CollaborationProject` of a dataspace in the Project-and-Workflow
service (`RDMS_OSDU_URL` + `/api/pws/v1`) and either assigns already-catalogued
records to it (`trusted`) or ingests the objects under the project namespace
(`wip`, Storage `x-collaboration: id=<Namespace>,application=rddms`).
`GET /dataspaces/{id}/collaboration` lists the project with its trusted and WIP
members. `x-collaboration` can also be passed explicitly on `POST /manifests/build`
and EPC upload auto-ingest; it is only forwarded on collaboration-scoped calls
(own-record writes/lookups), never on reference-data reads.

---

## Development

### Code style

```sh
npm run lint                  # eslint analysis
npm run prettier              # formatting check
npm run validate              # lint + prettier + tests in parallel
npm run lint:fix              # auto-fix lint issues
npm run prettier:write        # auto-fix formatting
```

Pre-commit hook runs `lint-staged` automatically.

### Packaging

```sh
npm run build && npm pack     # creates osdu-open-etp-client-x.x.x.tgz
npm i /path/to/osdu-open-etp-client-x.x.x.tgz   # install in another project
```

### Publishing

1. Update version in `package.json` + `npm i` to sync lock file
2. Update `CHANGELOG.md`
3. Create MR "Bump version to vX.Y.Z"
