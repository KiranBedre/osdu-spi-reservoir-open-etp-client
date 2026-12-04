#!/usr/bin/env node
// ============================================================================
// Copyright 2019-2026 Open ETP Client contributors. All rights reserved.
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
 * Canned OSDU back-end for the Bruno `Wells` folder (rddmsmg
 * rddms/WellboreDdmsReplacement.md §10, fixture `synth-wdms`).
 *
 * Plain Node, no dependencies, so it runs unchanged in the compose stack
 * (`node:20-alpine`, service etp-client-wdms-stub) and on a developer host:
 *
 *   node devops/scripts/wdms-stub.js            # :8090
 *   RDMS_OSDU_URL=http://127.0.0.1:8090 ...      # point the gateway at it
 *
 * Served (all under WDMS_PATH, default /api/os-wellbore-ddms/ddms/v3):
 *   GET  /welllogs/{id}[/versions/{v}][/data?orient=split]
 *   GET  /wellboretrajectories/{id}[/versions/{v}][/data?orient=split]  (WDMS v3 spelling)
 * Storage (catalog of record):
 *   GET  /api/storage/v2/records/{id}           -> master-data Well/Wellbore
 *                                                  (anchors; the WDMS /wellbores
 *                                                  facade is deliberately NOT served)
 *   POST /api/storage/v2/query/records          -> { records: [{id, version}] }
 *                                                  (manifest dedup; ids marked
 *                                                  "existing" through the admin API)
 *   GET  /api/storage/v2/records/versions/{id}  -> { recordId, versions }
 * References inside records use the OSDU relationship forms seen in real
 * partitions: `id:` (any version) on logX/logZ/trajectory, `id:<version>` on
 * logY, so the gateway's identity rule (record id) is exercised on both.
 * Admin (tests drive and observe the stub):
 *   GET  /_stub/calls          every request seen since the last reset
 *   DELETE /_stub/calls        reset the call log
 *   POST /_stub/storage        body { ids: [...] } marks ids as existing in Storage
 *   DELETE /_stub/storage      forget all marked ids
 *   DELETE /_stub/state        reset both (call log + Storage inventory)
 *   GET  /_stub/fixtures       the fixture ids and shapes (self-describing)
 *
 * Every record id below is fixed so the gateway's deterministic identities
 * (uuidV5 of the id) can be asserted as constants in the Bruno tests.
 */

"use strict";

const http = require("http");
const { URL } = require("url");

const PORT = Number(process.env.PORT || 8090);
const WDMS_PATH = process.env.WDMS_PATH || "/api/os-wellbore-ddms/ddms/v3";
const PARTITION = "osdu";

// ── fixtures ─────────────────────────────────────────────────────────────────

const ID = {
    well: `${PARTITION}:master-data--Well:SYNTH-1`,
    wellbore: `${PARTITION}:master-data--Wellbore:SYNTH-1-B`,
    wellboreC: `${PARTITION}:master-data--Wellbore:SYNTH-1-C`,
    otherWellbore: `${PARTITION}:master-data--Wellbore:OTHER`,
    logX: `${PARTITION}:work-product-component--WellLog:SYNTH-LOG-X`,
    logY: `${PARTITION}:work-product-component--WellLog:SYNTH-LOG-Y`,
    logZ: `${PARTITION}:work-product-component--WellLog:SYNTH-LOG-Z`,
    logOther: `${PARTITION}:work-product-component--WellLog:SYNTH-LOG-OTHER`,
    logNoWellbore: `${PARTITION}:work-product-component--WellLog:SYNTH-LOG-NOWB`,
    logBroken: `${PARTITION}:work-product-component--WellLog:SYNTH-LOG-500`,
    logForbidden: `${PARTITION}:work-product-component--WellLog:SYNTH-LOG-403`,
    trajectory: `${PARTITION}:work-product-component--WellboreTrajectory:SYNTH-TRAJ-1`
};

const acl = { owners: [`data.default.owners@${PARTITION}.example.com`], viewers: [`data.default.viewers@${PARTITION}.example.com`] };
const legal = { legaltags: [`${PARTITION}-public-usa-dataset`], otherRelevantDataCountries: ["US"] };
const uom = s => `${PARTITION}:reference-data--UnitOfMeasure:${s}:`;

function record(id, kind, version, data) {
    return { id, kind, version, acl, legal, createTime: "2026-01-01T00:00:00Z", data };
}

const well = record(ID.well, `${PARTITION}:wks:master-data--Well:1.2.0`, 1, {
    FacilityName: "SYNTH-1",
    CountryID: `${PARTITION}:reference-data--Country:NO:`
});
const wellbore = record(ID.wellbore, `${PARTITION}:wks:master-data--Wellbore:1.3.0`, 1, {
    FacilityName: "SYNTH-1 B",
    WellID: `${ID.well}:`
});
/** Second wellbore of the same well: only its log (logZ) refers to it, so an
 *  import of logZ creates a NEW Wellbore (transaction-abort oracle). */
const wellboreC = record(ID.wellboreC, `${PARTITION}:wks:master-data--Wellbore:1.3.0`, 1, {
    FacilityName: "SYNTH-1 C",
    WellID: `${ID.well}:`
});
const masterData = new Map([well, wellbore, wellboreC].map(r => [r.id, r]));

/** 50 rows of DEPTH/GR/RHOB + one 2-column curve; v2 changes one GR sample. */
const LOG_ROWS = 50;
const CHANGED_ROW = 7;
function logData(version) {
    const columns = ["DEPTH", "GR", "RHOB", "WF[0]", "WF[1]"];
    const data = [];
    for (let i = 0; i < LOG_ROWS; i++) {
        const gr = 40 + (i % 10) * 3.5;
        data.push([1000 + i * 0.5, version === 2 && i === CHANGED_ROW ? 999.5 : gr, 2.2 + (i % 7) * 0.01, i, i * 2]);
    }
    return { columns, index: data.map((_, i) => i), data };
}
function logRecord(id, version, wellboreId, curves, name) {
    return record(id, `${PARTITION}:wks:work-product-component--WellLog:1.3.0`, version, {
        Name: name,
        ...(wellboreId ? { WellboreID: wellboreId } : {}),
        ReferenceCurveID: "DEPTH",
        SamplingDomainTypeID: `${PARTITION}:reference-data--WellLogSamplingDomainType:MeasuredDepth:`,
        Curves: curves
    });
}
const logCurves = [
    { CurveID: "DEPTH", Mnemonic: "DEPTH", CurveUnit: uom("m") },
    { CurveID: "GR", Mnemonic: "GR", CurveUnit: uom("gAPI") },
    { CurveID: "RHOB", Mnemonic: "RHOB", CurveUnit: uom("g/cm3") },
    { CurveID: "WF", Mnemonic: "WF", NumberOfColumns: 2 }
];
const logX = { 1: logRecord(ID.logX, 1, `${ID.wellbore}:`, logCurves, "SYNTH-1 B GR run 1"), 2: logRecord(ID.logX, 2, `${ID.wellbore}:`, logCurves, "SYNTH-1 B GR run 1") };
const logXData = { 1: logData(1), 2: logData(2) };

const logYCurves = [
    { CurveID: "DEPTH", Mnemonic: "DEPTH", CurveUnit: uom("m") },
    { CurveID: "NPHI", Mnemonic: "NPHI", CurveUnit: uom("v/v") }
];
const logY = logRecord(ID.logY, 1, `${ID.wellbore}:1`, logYCurves, "SYNTH-1 B NPHI run 2");
const logZ = logRecord(ID.logZ, 1, `${ID.wellboreC}:`, logYCurves, "SYNTH-1 C NPHI run 1");
const logYData = { columns: ["DEPTH", "NPHI"], index: [...Array(20).keys()], data: [...Array(20).keys()].map(i => [1200 + i, 0.2 + i * 0.001]) };

const logOther = logRecord(ID.logOther, 1, `${ID.otherWellbore}:`, logYCurves, "OTHER wellbore log");
const logNoWellbore = logRecord(ID.logNoWellbore, 1, undefined, logYCurves, "log without WellboreID");

/** 5 stations: MD/Incl/Azi plus TVD and north/east offsets (positional survey). */
const stations = [
    [0, 0, 45, 0, 0, 0],
    [500, 5, 45, 499.7, 15.4, 15.4],
    [1000, 10, 45, 995.3, 61.2, 61.2],
    [1500, 15, 45, 1483.9, 136.5, 136.5],
    [2000, 20, 45, 1962.1, 240.4, 240.4]
];
const trajectory = record(ID.trajectory, `${PARTITION}:wks:work-product-component--WellboreTrajectory:1.2.0`, 1, {
    Name: "SYNTH-1 B definitive survey",
    WellboreID: `${ID.wellbore}:`,
    AzimuthReferenceType: `${PARTITION}:reference-data--AzimuthReferenceType:TrueNorth:`,
    AvailableTrajectoryStationProperties: [
        { TrajectoryStationPropertyTypeID: `${PARTITION}:reference-data--TrajectoryStationPropertyType:MD:`, StationPropertyUnitID: uom("m"), Name: "MD" },
        { TrajectoryStationPropertyTypeID: `${PARTITION}:reference-data--TrajectoryStationPropertyType:Inclination:`, StationPropertyUnitID: uom("dega"), Name: "INCL" },
        { TrajectoryStationPropertyTypeID: `${PARTITION}:reference-data--TrajectoryStationPropertyType:AzimuthTN:`, StationPropertyUnitID: uom("dega"), Name: "AZIM_TN" },
        { TrajectoryStationPropertyTypeID: `${PARTITION}:reference-data--TrajectoryStationPropertyType:TVD:`, StationPropertyUnitID: uom("m"), Name: "TVD" },
        { TrajectoryStationPropertyTypeID: `${PARTITION}:reference-data--TrajectoryStationPropertyType:DY-TN:`, StationPropertyUnitID: uom("m"), Name: "DY" },
        { TrajectoryStationPropertyTypeID: `${PARTITION}:reference-data--TrajectoryStationPropertyType:DX-TN:`, StationPropertyUnitID: uom("m"), Name: "DX" }
    ]
});
const trajectoryData = { columns: ["MD", "INCL", "AZIM_TN", "TVD", "DY", "DX"], index: [0, 1, 2, 3, 4], data: stations };

// ── state ────────────────────────────────────────────────────────────────────

const calls = [];
const storage = new Set();

// ── routing ──────────────────────────────────────────────────────────────────

function json(res, status, body) {
    const text = body === undefined ? "" : JSON.stringify(body);
    res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
    res.end(text);
}

function readBody(req) {
    return new Promise(resolve => {
        let s = "";
        req.on("data", c => (s += c));
        req.on("end", () => {
            try { resolve(s ? JSON.parse(s) : {}); } catch { resolve({}); }
        });
    });
}

/** `/{collection}/{id}[/versions/{v}][/data]` -> parts, or undefined. */
function parseWdms(pathname) {
    if (!pathname.startsWith(WDMS_PATH + "/")) {return undefined;}
    const rest = pathname.slice(WDMS_PATH.length + 1).split("/").map(decodeURIComponent);
    const [collection, id, ...tail] = rest;
    let version;
    let data = false;
    for (let i = 0; i < tail.length; i++) {
        if (tail[i] === "versions") { version = Number(tail[++i]); }
        else if (tail[i] === "data") { data = true; }
        else { return undefined; }
    }
    return { collection, id, version, data };
}

/** WPC lookup: record + bulk per version. */
function wpc(collection, id, version) {
    if (collection === "welllogs") {
        if (id === ID.logX) {
            const v = version ?? 2;
            return logX[v] ? { record: logX[v], bulk: logXData[v] } : undefined;
        }
        if (id === ID.logY && (version === undefined || version === 1)) {return { record: logY, bulk: logYData };}
        if (id === ID.logZ && (version === undefined || version === 1)) {return { record: logZ, bulk: logYData };}
        if (id === ID.logOther && (version === undefined || version === 1)) {return { record: logOther, bulk: logYData };}
        if (id === ID.logNoWellbore && (version === undefined || version === 1)) {return { record: logNoWellbore, bulk: logYData };}
        if (id === ID.logBroken) {return { fail: 500 };}
        if (id === ID.logForbidden) {return { fail: 403 };}
    }
    if (collection === "wellboretrajectories" && id === ID.trajectory && (version === undefined || version === 1)) {
        return { record: trajectory, bulk: trajectoryData };
    }
    return undefined;
}

async function handle(req, res) {
    const url = new URL(req.url, "http://stub");
    const { pathname } = url;
    if (!pathname.startsWith("/_stub/")) {
        calls.push({ method: req.method, path: pathname + url.search, partition: req.headers["data-partition-id"], auth: !!req.headers.authorization });
    }

    // admin
    if (pathname === "/_stub/state" && req.method === "DELETE") {
        calls.length = 0; storage.clear(); return json(res, 204);
    }
    if (pathname === "/_stub/calls") {
        if (req.method === "DELETE") { calls.length = 0; return json(res, 204); }
        return json(res, 200, calls);
    }
    if (pathname === "/_stub/storage") {
        if (req.method === "DELETE") { storage.clear(); return json(res, 204); }
        if (req.method === "POST") {
            const body = await readBody(req);
            (body.ids || []).forEach(i => storage.add(i.endsWith(":") ? i.slice(0, -1) : i));
            return json(res, 200, { existing: [...storage] });
        }
        return json(res, 200, { existing: [...storage] });
    }
    if (pathname === "/_stub/fixtures") {
        return json(res, 200, {
            ids: ID, wdmsPath: WDMS_PATH, logRows: LOG_ROWS, changedRow: CHANGED_ROW,
            logXVersions: [1, 2], logYRows: 20, stations: stations.length
        });
    }
    if (pathname === "/_stub/health") {return json(res, 200, { ok: true });}

    // Storage service (manifest dedup)
    if (pathname === "/api/storage/v2/query/records" && req.method === "POST") {
        const body = await readBody(req);
        const records = (body.records || []).filter(i => storage.has(i)).map(id => ({ id, version: 1 }));
        return json(res, 200, { records, invalidRecords: [], retryRecords: [] });
    }
    const storageRecord = pathname.match(/^\/api\/storage\/v2\/records\/(?!versions\/)(.+)$/);
    if (storageRecord && req.method === "GET") {
        const hit = masterData.get(decodeURIComponent(storageRecord[1]));
        return hit ? json(res, 200, hit) : json(res, 404, { message: "record not found" });
    }
    const versions = pathname.match(/^\/api\/storage\/v2\/records\/versions\/(.+)$/);
    if (versions && req.method === "GET") {
        const id = decodeURIComponent(versions[1]);
        return storage.has(id) ? json(res, 200, { recordId: id, versions: [1] }) : json(res, 404, { message: "record not found" });
    }

    // Wellbore DDMS
    const w = parseWdms(pathname);
    if (w && req.method === "GET") {
        const hit = wpc(w.collection, w.id, w.version);
        if (hit?.fail) {return json(res, hit.fail, { message: "synthetic upstream failure" });}
        if (hit) {return json(res, 200, w.data ? hit.bulk : hit.record);}
        return json(res, 404, { message: `${w.collection}/${w.id} not found` });
    }
    return json(res, 404, { message: `no route ${req.method} ${pathname}` });
}

http.createServer((req, res) => {
    handle(req, res).catch(err => json(res, 500, { message: String(err) }));
}).listen(PORT, () => {
    // eslint-disable-next-line no-console
    console.log(`wdms-stub listening on :${PORT} (${WDMS_PATH})`);
});
