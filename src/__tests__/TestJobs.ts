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
import request from "supertest";

import restApp from "../lib/restApi/App";
import { restApiServerPath } from "../lib/common/config";
import { computeJobQueue } from "../lib/restApi/compute-jobs.module/ComputeJobQueue";
import { listJobs } from "../lib/restApi/compute-jobs.module/Jobs.controller";

// Unified /jobs surface: one queue for compute, manifest-build and
// dataspace-remote-copy jobs (the only job routes of the gateway).

const settle = () => new Promise(r => setTimeout(r, 20));

const submit = (type: string, result: unknown = { ok: true }) =>
    computeJobQueue.submit({ type, total: 1, run: async () => result });

afterEach(() => computeJobQueue.clear());

describe("listJobs filters", () => {
    test("type=compute selects compute ops, named families select themselves", async () => {
        submit("stats");
        submit("where-multi");
        submit("manifest-build");
        submit("dataspace-remote-copy");
        await settle();
        expect(listJobs().map(j => j.type).sort()).toEqual(
            ["dataspace-remote-copy", "manifest-build", "stats", "where-multi"]
        );
        expect(listJobs("compute").map(j => j.type).sort()).toEqual(["stats", "where-multi"]);
        expect(listJobs("manifest-build").map(j => j.type)).toEqual(["manifest-build"]);
        expect(listJobs("stats,manifest-build").map(j => j.type).sort()).toEqual(["manifest-build", "stats"]);
    });

    test("status filter", async () => {
        submit("stats");
        await settle();
        expect(listJobs(undefined, "succeeded")).toHaveLength(1);
        expect(listJobs(undefined, "queued,running")).toHaveLength(0);
    });
});

describe("GET/DELETE /jobs", () => {
    test("end-to-end", async () => {
        const nestApp = await restApp();
        const server = (await nestApp.init()).getHttpServer();
        try {
            const job = submit("manifest-build", { manifest: { Data: {} }, durationMs: 1 });
            await settle();
            const base = restApiServerPath;

            const list = await request(server).get(`${base}/jobs?type=manifest-build`).expect(200);
            expect(list.body.map((j: { id: string }) => j.id)).toEqual([job.id]);
            expect(list.headers["deprecation"]).toBeUndefined();

            const one = await request(server).get(`${base}/jobs/${job.id}`).expect(200);
            expect(one.body).toEqual(expect.objectContaining({ id: job.id, type: "manifest-build", status: "succeeded" }));

            // removed spellings are gone, not aliased
            await request(server).get(`${base}/compute/jobs`).expect(404);
            await request(server).get(`${base}/manifests/jobs/${job.id}`)
                .set({ Authorization: "Bearer test", "data-partition-id": "osdu" }).expect(404);

            // cancel finished job → canceled:false; unknown → 404
            const cancel = await request(server).delete(`${base}/jobs/${job.id}`).expect(200);
            expect(cancel.body).toEqual({ canceled: false });
            await request(server).get(`${base}/jobs/nope`).expect(404);
        } finally {
            await nestApp.close();
        }
    });
});
