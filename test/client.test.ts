import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import {
  AuthenticationError,
  PermissionDeniedError,
  RateLimitError,
  SoltiApiError,
  SoltiClient,
  TimeoutError,
  ValidationError,
  WorkloadFailedError,
} from "../src/index.js";

interface CapturedRequest {
  method: string;
  url: string;
  headers: Record<string, string | undefined>;
  body: unknown;
}

interface TestServer {
  server: Server;
  url: string;
  requests: CapturedRequest[];
  /** Override the handler mid-test. */
  setHandler: (handler: (req: IncomingMessage, res: ServerResponse, body: unknown) => void) => void;
}

function startServer(handler: (req: IncomingMessage, res: ServerResponse, body: unknown) => void): Promise<TestServer> {
  const requests: CapturedRequest[] = [];
  let current = handler;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body: unknown = null;
      try {
        body = text === "" ? null : JSON.parse(text);
      } catch {
        body = text;
      }
      requests.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body,
      });
      current(req, res, body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        server,
        url: `http://127.0.0.1:${port}/1`,
        requests,
        setHandler: (h) => {
          current = h;
        },
      });
    });
  });
}

function json(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(payload));
}

let ts: TestServer;
let client: SoltiClient;

beforeEach(async () => {
  ts = await startServer(() => json({} as ServerResponse, 200, {}));
  client = new SoltiClient({ apiKey: "test-key", apiUrl: ts.url, projectId: "proj-1" });
});

afterEach(async () => {
  await new Promise<void>((resolve) => ts.server.close(() => resolve()));
});

describe("SoltiClient construction", () => {
  it("throws when no API key is provided", () => {
    const prev = process.env.SOLTI_API_KEY;
    delete process.env.SOLTI_API_KEY;
    try {
      expect(() => new SoltiClient({ apiUrl: ts.url })).toThrow(/SOLTI_API_KEY/);
    } finally {
      if (prev !== undefined) process.env.SOLTI_API_KEY = prev;
    }
  });

  it("falls back to the SOLTI_API_KEY environment variable", async () => {
    const prev = process.env.SOLTI_API_KEY;
    process.env.SOLTI_API_KEY = "env-key";
    try {
      const envClient = new SoltiClient({ apiUrl: ts.url });
      ts.setHandler((_req, res) => json(res, 200, { jobs: [] }));
      await envClient.jobs.list();
      expect(ts.requests[0].headers["x-solti-api-key"]).toBe("env-key");
    } finally {
      if (prev === undefined) delete process.env.SOLTI_API_KEY;
      else process.env.SOLTI_API_KEY = prev;
    }
  });

  it("defaults to the global host when no apiUrl is given", () => {
    const prev = process.env.SOLTI_API_URL_GLOBAL;
    delete process.env.SOLTI_API_URL_GLOBAL;
    try {
      const c = new SoltiClient({ apiKey: "k" });
      expect(c.apiUrl).toBe("https://api.solti.run/1");
    } finally {
      if (prev !== undefined) process.env.SOLTI_API_URL_GLOBAL = prev;
    }
  });

  it("does not resolve per-project wildcard hosts", () => {
    const c = new SoltiClient({ apiKey: "k", projectId: "proj-38749" });
    expect(c.apiUrl).toBe("https://api.solti.run/1");
  });
});

describe("auth and project headers", () => {
  it("sends X-Solti-API-Key and X-Solti-Project-Id", async () => {
    ts.setHandler((_req, res) => json(res, 200, { jobs: [] }));
    await client.jobs.list();
    const req = ts.requests[0];
    expect(req.headers["x-solti-api-key"]).toBe("test-key");
    expect(req.headers["x-solti-project-id"]).toBe("proj-1");
    expect(req.url).toBe("/1/jobs");
  });

  it("omits X-Solti-Project-Id when no project is set", async () => {
    const c = new SoltiClient({ apiKey: "test-key", apiUrl: ts.url });
    ts.setHandler((_req, res) => json(res, 200, { jobs: [] }));
    await c.jobs.list();
    expect(ts.requests[0].headers["x-solti-project-id"]).toBeUndefined();
  });
});

describe("error mapping (sdk.md §5)", () => {
  const cases: Array<{ status: number; expected: new (...args: never[]) => Error; name: string }> = [
    { status: 401, expected: AuthenticationError, name: "AuthenticationError" },
    { status: 403, expected: PermissionDeniedError, name: "PermissionDeniedError" },
    { status: 422, expected: ValidationError, name: "ValidationError" },
  ];
  for (const { status, expected, name } of cases) {
    it(`maps HTTP ${status} to ${name}`, async () => {
      ts.setHandler((_req, res) => json(res, status, { detail: "boom" }));
      await expect(client.jobs.list()).rejects.toMatchObject({
        name,
        status,
        payload: { detail: "boom" },
      });
      await expect(client.jobs.list()).rejects.toBeInstanceOf(expected);
    });
  }

  it("maps other statuses to the generic SoltiApiError", async () => {
    ts.setHandler((_req, res) => json(res, 404, { detail: "missing" }));
    await expect(client.jobs.get("nope")).rejects.toBeInstanceOf(SoltiApiError);
    await expect(client.jobs.get("nope")).rejects.toMatchObject({ status: 404 });
  });

  it("maps HTTP 429 to RateLimitError with retryAfter and X-RateLimit-* headers", async () => {
    ts.setHandler((_req, res) =>
      json(res, 429, { detail: "slow down" }, {
        "Retry-After": "17",
        "X-RateLimit-Limit": "120",
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": "1728123456",
      }),
    );
    const err = await client.jobs.create({ image: "alpine:latest" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    const rle = err as RateLimitError;
    expect(rle.retryAfter).toBe(17);
    expect(rle.limit).toBe(120);
    expect(rle.remaining).toBe(0);
    expect(rle.reset).toBe(1728123456);
  });
});

describe("rate-limit auto-retry", () => {
  it("retries idempotent GETs honoring Retry-After (at most 2 retries)", async () => {
    let calls = 0;
    ts.setHandler((_req, res) => {
      calls += 1;
      if (calls <= 2) json(res, 429, {}, { "Retry-After": "0" });
      else json(res, 200, { jobs: [] });
    });
    await client.jobs.list();
    expect(calls).toBe(3);
  });

  it("does not retry mutations", async () => {
    let calls = 0;
    ts.setHandler((_req, res) => {
      calls += 1;
      json(res, 429, {}, { "Retry-After": "0" });
    });
    await expect(client.jobs.create({ image: "alpine:latest" })).rejects.toBeInstanceOf(RateLimitError);
    expect(calls).toBe(1);
  });

  it("gives up after 2 retries on persistent 429s", async () => {
    let calls = 0;
    ts.setHandler((_req, res) => {
      calls += 1;
      json(res, 429, {}, { "Retry-After": "0" });
    });
    await expect(client.jobs.list()).rejects.toBeInstanceOf(RateLimitError);
    expect(calls).toBe(3);
  });
});

describe("jobs resource", () => {
  it("creates a job with a camelCase wire payload", async () => {
    ts.setHandler((_req, res) => json(res, 200, { id: "job-1", name: "train-a1b2", status: "queued" }));
    const job = await client.jobs.create({
      namePrefix: "train-",
      image: "pytorch/pytorch:2.2.1-cuda12.1-cudnn8-runtime",
      command: ["python3"],
      args: ["train.py"],
      env: { EPOCHS: "50" },
      volumes: { datasets: { bucket: "ml-artifacts", mountPath: "/mnt/s3", connection: "my-aws-s3", prefix: "ckpts" } },
      resources: { cpu: 8, memory: "32Gi", gpu: "24Gi" },
      cloud: ["aws", "gcp"],
      region: "us-east-1",
      maxRetries: 3,
      labels: { team: "ml" },
      tags: ["training"],
    });
    expect(job.id).toBe("job-1");
    expect(job.status).toBe("queued");
    const body = ts.requests[0].body as Record<string, unknown>;
    expect(ts.requests[0].method).toBe("POST");
    expect(ts.requests[0].url).toBe("/1/jobs");
    expect(body).toMatchObject({
      namePrefix: "train-",
      image: "pytorch/pytorch:2.2.1-cuda12.1-cudnn8-runtime",
      maxRetries: 3,
      volumes: { datasets: { bucket: "ml-artifacts", mountPath: "/mnt/s3" } },
      resources: { cpu: 8, memory: "32Gi", gpu: "24Gi" },
    });
  });

  it("sends runAfter in the payload when given and omits it otherwise", async () => {
    ts.setHandler((_req, res) => json(res, 200, { id: "job-1", name: "a", status: "queued" }));
    await client.jobs.create({
      namePrefix: "batch-",
      image: "alpine:latest",
      runAfter: "2026-11-25T02:00:00Z",
    });
    expect(ts.requests[0].method).toBe("POST");
    expect(ts.requests[0].url).toBe("/1/jobs");
    expect(ts.requests[0].body).toMatchObject({
      namePrefix: "batch-",
      image: "alpine:latest",
      runAfter: "2026-11-25T02:00:00Z",
    });
    await client.jobs.create({ image: "alpine:latest" });
    const body = ts.requests[1].body as Record<string, unknown>;
    expect(body).toEqual({ image: "alpine:latest" });
    expect("runAfter" in body).toBe(false);
  });

  it("maps the run_after response field onto runAfter", async () => {
    ts.setHandler((_req, res) =>
      json(res, 200, {
        id: "job-1",
        name: "batch-a1b2",
        status: "queued",
        run_after: "2026-11-25T02:00:00Z",
      }),
    );
    const job = await client.jobs.get("job-1");
    expect(job.runAfter).toBe("2026-11-25T02:00:00Z");
  });

  it("maps snake_case response fields to camelCase", async () => {
    ts.setHandler((_req, res) =>
      json(res, 200, {
        id: "job-1",
        name: "train-a1b2",
        status: "running",
        vm_status: "provisioned",
        estimated_cost: 1.5,
        actual_cost: 2.5,
        retry_count: 1,
        max_retries: 3,
        error_summary: null,
        exit_code: null,
      }),
    );
    const job = await client.jobs.get("job-1");
    expect(job.vmStatus).toBe("provisioned");
    expect(job.estimatedCost).toBe(1.5);
    expect(job.actualCost).toBe(2.5);
    expect(job.retryCount).toBe(1);
    expect(job.maxRetries).toBe(3);
  });

  it("lists jobs with query filters and unwraps the jobs array", async () => {
    ts.setHandler((_req, res) =>
      json(res, 200, { jobs: [{ id: "job-1", name: "a", status: "queued" }, { id: "job-2", name: "b", status: "running" }] }),
    );
    const jobs = await client.jobs.list({ status: "queued", label: "environment:production", limit: 50, offset: 0 });
    expect(jobs.map((j) => j.id)).toEqual(["job-1", "job-2"]);
    expect(ts.requests[0].url).toBe(
      "/1/jobs?status=queued&label=environment%3Aproduction&limit=50&offset=0",
    );
  });

  it("cancels via POST /1/jobs/{id}/cancel accepting id or name", async () => {
    ts.setHandler((_req, res) => json(res, 200, {}));
    await client.jobs.cancel("my-job-name");
    expect(ts.requests[0]).toMatchObject({ method: "POST", url: "/1/jobs/my-job-name/cancel" });
  });
});

describe("workflows resource (api 0.3.0)", () => {
  it("creates a workflow with a camelCase templates payload and maps the create response", async () => {
    ts.setHandler((_req, res) =>
      json(res, 201, {
        workflow_id: "wf-1",
        name: "etl-a1b2",
        status: "running",
        nodes: { extract: { job_id: "job-1", name: "etl-a1b2--extract" } },
      }),
    );
    const workflow = await client.workflows.create({
      namePrefix: "etl-",
      templates: [
        {
          name: "extract",
          job: { image: "alpine:latest", command: ["python3", "extract.py"] },
        },
        {
          name: "load",
          job: { image: "alpine:latest", args: ["--item", "{{item}}"] },
          dependencies: ["extract"],
          withItems: ["a", "b"],
        },
      ],
    });
    expect(workflow.workflowId).toBe("wf-1");
    expect(workflow.name).toBe("etl-a1b2");
    expect(workflow.status).toBe("running");
    expect(workflow.nodes?.extract).toEqual({ jobId: "job-1", name: "etl-a1b2--extract" });
    expect(ts.requests[0]).toMatchObject({ method: "POST", url: "/1/workflows" });
    expect(ts.requests[0].body).toEqual({
      namePrefix: "etl-",
      templates: [
        { name: "extract", job: { image: "alpine:latest", command: ["python3", "extract.py"] } },
        {
          name: "load",
          job: { image: "alpine:latest", args: ["--item", "{{item}}"] },
          dependencies: ["extract"],
          withItems: ["a", "b"],
        },
      ],
    });
  });

  it("auto-generates the name when neither name nor namePrefix is given", async () => {
    ts.setHandler((_req, res) =>
      json(res, 201, { workflow_id: "wf-1", name: "tidal-star-1234", status: "running", nodes: {} }),
    );
    const workflow = await client.workflows.create({
      templates: [{ name: "train", job: { image: "alpine:latest", maxRetries: 1 } }],
    });
    expect(workflow.name).toBe("tidal-star-1234");
    expect(ts.requests[0].body).toEqual({
      templates: [{ name: "train", job: { image: "alpine:latest", maxRetries: 1 } }],
    });
  });

  it("gets by UUID or name and maps WorkflowDetail snake_case fields", async () => {
    ts.setHandler((_req, res) =>
      json(res, 200, {
        id: "wf-1",
        organization_id: "org-1",
        project_id: "proj-1",
        name: "etl-a1b2",
        status: "running",
        error_message: null,
        created_at: "2026-11-20T10:00:00Z",
        updated_at: "2026-11-20T10:01:00Z",
        ended_at: null,
        node_count: 2,
        nodes: [
          {
            job_id: "job-1",
            name: "etl-a1b2--extract",
            status: "succeeded",
            started_at: "2026-11-20T10:00:01Z",
            ended_at: "2026-11-20T10:00:05Z",
            estimated_cost: 0.1,
            actual_cost: 0.2,
            ondemand_cost: 0.4,
          },
          { job_id: "job-2", name: "etl-a1b2--load-a", status: "running", vm_status: "provisioned" },
        ],
        estimated_cost: 0.3,
        actual_cost: 0.5,
        ondemand_cost: 0.9,
      }),
    );
    const detail = await client.workflows.get("etl-a1b2");
    expect(ts.requests[0].url).toBe("/1/workflows/etl-a1b2");
    expect(detail.workflowId).toBe("wf-1");
    expect(detail.organizationId).toBe("org-1");
    expect(detail.projectId).toBe("proj-1");
    expect(detail.createdAt).toBe("2026-11-20T10:00:00Z");
    expect(detail.updatedAt).toBe("2026-11-20T10:01:00Z");
    expect(detail.nodeCount).toBe(2);
    expect(detail.nodes[0]).toMatchObject({
      jobId: "job-1",
      name: "etl-a1b2--extract",
      status: "succeeded",
      startedAt: "2026-11-20T10:00:01Z",
      endedAt: "2026-11-20T10:00:05Z",
      estimatedCost: 0.1,
      actualCost: 0.2,
      ondemandCost: 0.4,
    });
    expect(detail.nodes[1].vmStatus).toBe("provisioned");
    expect(detail.estimatedCost).toBe(0.3);
    expect(detail.actualCost).toBe(0.5);
    expect(detail.ondemandCost).toBe(0.9);
  });

  it("lists workflows with query filters and the pagination envelope", async () => {
    ts.setHandler((_req, res) =>
      json(res, 200, {
        workflows: [
          { id: "wf-1", name: "a", status: "running", node_count: 2 },
          { id: "wf-2", name: "b", status: "succeeded", node_count: 3 },
        ],
        total: 12,
        offset: 20,
        limit: 10,
      }),
    );
    const page = await client.workflows.list({ status: "running", limit: 10, offset: 20 });
    expect(ts.requests[0].url).toBe("/1/workflows?status=running&offset=20&limit=10");
    expect(page.total).toBe(12);
    expect(page.offset).toBe(20);
    expect(page.limit).toBe(10);
    expect(page.workflows.map((w) => w.workflowId)).toEqual(["wf-1", "wf-2"]);
    expect(page.workflows[0].nodeCount).toBe(2);
  });

  it("lists a cronjob's spawned workflows via GET /1/cronjobs/{idOrName}/workflows", async () => {
    ts.setHandler((_req, res) =>
      json(res, 200, {
        workflows: [
          {
            id: "wf-1",
            name: "nightly-etl-1730000000",
            status: "succeeded",
            node_count: 1,
            cronjob_name: "nightly-etl",
          },
          { id: "wf-2", name: "nightly-etl-1730003600", status: "failed", node_count: 2, cronjob_name: null },
        ],
        total: 5,
        offset: 3,
        limit: 2,
      }),
    );
    const page = await client.workflows.listForCronjob("nightly-etl", { status: "failed", limit: 2, offset: 3 });
    expect(ts.requests[0].url).toBe("/1/cronjobs/nightly-etl/workflows?status=failed&offset=3&limit=2");
    expect(page.total).toBe(5);
    expect(page.offset).toBe(3);
    expect(page.limit).toBe(2);
    expect(page.workflows.map((w) => w.workflowId)).toEqual(["wf-1", "wf-2"]);
    expect(page.workflows[0].cronjobName).toBe("nightly-etl");
    expect(page.workflows[1].cronjobName).toBeNull();
  });

  it("cancels via POST /1/workflows/{idOrName}/cancel and maps the cancel response", async () => {
    ts.setHandler((_req, res) =>
      json(res, 200, { workflow_id: "wf-1", name: "etl-a1b2", status: "cancelled" }),
    );
    const cancelled = await client.workflows.cancel("etl-a1b2");
    expect(ts.requests[0]).toMatchObject({ method: "POST", url: "/1/workflows/etl-a1b2/cancel" });
    expect(cancelled).toMatchObject({ workflowId: "wf-1", name: "etl-a1b2", status: "cancelled" });
    expect(cancelled.nodes).toBeUndefined();
  });
});

describe("resources discovery (api spec §3.5)", () => {
  it("lists storages, unwraps the storages envelope, and maps snake_case rows", async () => {
    ts.setHandler((_req, res) =>
      json(res, 200, {
        storages: [
          {
            type: "storage",
            id: "aws:ml-training-artifacts",
            name: "ml-training-artifacts",
            connection_id: "conn-1",
            connection_type: "aws",
            platform: "aws",
            provider_scope: "123456789012",
            metadata: { region: "us-east-1" },
          },
          {
            type: "storage",
            id: "r2:backup-bucket",
            name: "backup-bucket",
            connection_id: "conn-2",
            connection_type: "r2",
            platform: "r2",
            metadata: {},
          },
        ],
      }),
    );
    const storages = await client.resources.listStorages();
    expect(ts.requests[0].url).toBe("/1/resources/storages");
    expect(storages.map((s) => s.id)).toEqual(["aws:ml-training-artifacts", "r2:backup-bucket"]);
    expect(storages.every((s) => s.type === "storage")).toBe(true);
    expect(storages[0]).toMatchObject({
      connectionId: "conn-1",
      connectionType: "aws",
      platform: "aws",
      metadata: { region: "us-east-1" },
    });
    // Provider-specific extras pass through verbatim.
    expect(storages[0].provider_scope).toBe("123456789012");
  });

  it("lists repositories with a connection_id query filter", async () => {
    ts.setHandler((_req, res) =>
      json(res, 200, {
        repositories: [
          {
            type: "repository",
            id: "ecr:ml-images/train",
            name: "ml-images/train",
            connection_id: "conn-1",
            connection_type: "aws",
            platform: "aws",
            metadata: {},
          },
        ],
      }),
    );
    const repos = await client.resources.listRepositories("conn-1");
    expect(ts.requests[0].url).toBe("/1/resources/repositories?connection_id=conn-1");
    expect(repos).toEqual([
      {
        type: "repository",
        id: "ecr:ml-images/train",
        name: "ml-images/train",
        connectionId: "conn-1",
        connectionType: "aws",
        platform: "aws",
        metadata: {},
      },
    ]);
  });

  it("lists VM pools via GET /1/resources/virtual-machine-pools", async () => {
    ts.setHandler((_req, res) =>
      json(res, 200, {
        virtual_machine_pools: [
          {
            type: "vm-pool",
            id: "platform:serverless-pool",
            name: "Solti Serverless Pool",
            connection_id: "",
            connection_type: "aws",
            platform: "aws",
            metadata: { regions: ["us-east-1", "us-west-2"] },
          },
        ],
      }),
    );
    const pools = await client.resources.listVMPools();
    expect(ts.requests[0].url).toBe("/1/resources/virtual-machine-pools");
    expect(pools[0]).toMatchObject({
      type: "vm-pool",
      id: "platform:serverless-pool",
      name: "Solti Serverless Pool",
      connectionId: "",
      metadata: { regions: ["us-east-1", "us-west-2"] },
    });
  });
});

describe("waitUntilComplete", () => {
  it("polls until a terminal state and reports progress", async () => {
    const statuses = ["queued", "booting", "running", "succeeded"];
    let calls = 0;
    ts.setHandler((_req, res) => {
      json(res, 200, { id: "job-1", name: "a", status: statuses[Math.min(calls, statuses.length - 1)] });
      calls += 1;
    });
    const seen: string[] = [];
    const final = await client.jobs.waitUntilComplete("job-1", {
      pollIntervalMs: 1,
      onProgress: (s) => seen.push(s),
    });
    expect(final.status).toBe("succeeded");
    expect(seen).toEqual(["queued", "booting", "running", "succeeded"]);
  });

  it("throws WorkloadFailedError with exitCode/errorSummary/oom on failure", async () => {
    ts.setHandler((_req, res) =>
      json(res, 200, {
        id: "job-1",
        name: "a",
        status: "failed",
        exit_code: 3,
        error_summary: "segfault in trainer",
        oom: true,
      }),
    );
    const err = await client.jobs.waitUntilComplete("job-1", { pollIntervalMs: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkloadFailedError);
    const wfe = err as WorkloadFailedError;
    expect(wfe.exitCode).toBe(3);
    expect(wfe.errorSummary).toBe("segfault in trainer");
    expect(wfe.oom).toBe(true);
    expect(wfe.job?.id).toBe("job-1");
  });

  it("treats oom_killed as the OOM flag", async () => {
    ts.setHandler((_req, res) =>
      json(res, 200, { id: "job-1", name: "a", status: "failed", exit_code: 137, oom_killed: true }),
    );
    const err = await client.jobs.waitUntilComplete("job-1", { pollIntervalMs: 1 }).catch((e: unknown) => e);
    expect((err as WorkloadFailedError).oom).toBe(true);
  });

  it("throws TimeoutError on client-side timeout and can cancel on timeout", async () => {
    ts.setHandler((req, res) => {
      if (req.method === "POST" && req.url?.endsWith("/cancel")) {
        json(res, 200, {});
        return;
      }
      json(res, 200, { id: "job-1", name: "a", status: "running" });
    });
    await expect(
      client.jobs.waitUntilComplete("job-1", { pollIntervalMs: 2, timeoutMs: 30, cancelOnTimeout: true }),
    ).rejects.toBeInstanceOf(TimeoutError);
    const cancel = ts.requests.find((r) => r.method === "POST" && r.url === "/1/jobs/job-1/cancel");
    expect(cancel).toBeDefined();
  });

  it("is also available on the returned Job instance", async () => {
    let calls = 0;
    ts.setHandler((_req, res) => {
      json(res, 200, { id: "job-1", name: "a", status: calls === 0 ? "queued" : "succeeded" });
      calls += 1;
    });
    const job = await client.jobs.get("job-1");
    const final = await job.waitUntilComplete({ pollIntervalMs: 1 });
    expect(final.status).toBe("succeeded");
  });
});

describe("connections resource", () => {
  it("creates a connection, flattening credentials into the wire payload", async () => {
    ts.setHandler((_req, res) => json(res, 200, { name: "new-s3", type: "aws" }));
    await client.connections.create({
      name: "new-s3",
      type: "aws",
      credentials: { access_key_id: "AKIA...", secret_access_key: "wJalr..." },
    });
    expect(ts.requests[0]).toMatchObject({ method: "POST", url: "/1/connections" });
    expect(ts.requests[0].body).toEqual({
      name: "new-s3",
      type: "aws",
      access_key_id: "AKIA...",
      secret_access_key: "wJalr...",
    });
  });

  it("supports get/list/delete", async () => {
    ts.setHandler((req, res) => {
      if (req.url === "/1/connections") {
        json(res, 200, { connections: [{ name: "my-aws-s3", type: "aws" }] });
      } else {
        json(res, 200, { name: "my-aws-s3", type: "aws" });
      }
    });
    const conn = await client.connections.get("my-aws-s3");
    expect(conn.name).toBe("my-aws-s3");
    const list = await client.connections.list();
    expect(list.map((c) => c.type)).toEqual(["aws"]);
    await client.connections.delete("my-aws-s3");
    expect(ts.requests.at(-1)).toMatchObject({ method: "DELETE", url: "/1/connections/my-aws-s3" });
  });

  it("maps created_at to createdAt", async () => {
    ts.setHandler((_req, res) => json(res, 200, { name: "c", type: "github", created_at: "2026-01-01T00:00:00Z" }));
    const conn = await client.connections.get("c");
    expect(conn.createdAt).toBe("2026-01-01T00:00:00Z");
    expect("created_at" in conn).toBe(false);
  });
});

describe("cronjobs resource", () => {
  it("creates a cronjob with a snake_case wire payload", async () => {
    ts.setHandler((_req, res) =>
      json(res, 200, { id: "c1a92df4", name: "nightly-backup", cron_spec: "0 2 * * *", is_active: true }),
    );
    const cron = await client.cronjobs.create({
      name: "nightly-backup",
      cronSpec: "0 2 * * *",
      jobDefinition: { image: "alpine:latest", command: ["echo", "backup complete"] },
    });
    expect(cron.cronSpec).toBe("0 2 * * *");
    expect(cron.isActive).toBe(true);
    expect(ts.requests[0].body).toEqual({
      name: "nightly-backup",
      cron_spec: "0 2 * * *",
      is_active: true,
      job_definition: { image: "alpine:latest", command: ["echo", "backup complete"] },
    });
  });

  it("patches by name or id with snake_case wire fields", async () => {
    ts.setHandler((_req, res) => json(res, 200, { id: "c1", name: "nightly", cron_spec: "0 3 * * *", is_active: false }));
    await client.cronjobs.patch("nightly", { isActive: false, cronSpec: "0 3 * * *" });
    expect(ts.requests[0]).toMatchObject({ method: "PATCH", url: "/1/cronjobs/nightly" });
    expect(ts.requests[0].body).toEqual({ cron_spec: "0 3 * * *", is_active: false });

    await client.cronjobs.update("c1a92df4", { isActive: true });
    expect(ts.requests[1]).toMatchObject({ method: "PATCH", url: "/1/cronjobs/c1a92df4" });
    expect(ts.requests[1].body).toEqual({ is_active: true });
  });

  it("gets by unique name or UUID and lists cronjobs", async () => {
    ts.setHandler((req, res) => {
      if (req.url === "/1/cronjobs") {
        json(res, 200, { cronjobs: [{ id: "c1", name: "nightly", cron_spec: "0 2 * * *", is_active: true }] });
      } else {
        json(res, 200, { id: "c1", name: "nightly", cron_spec: "0 2 * * *", is_active: true });
      }
    });
    const byName = await client.cronjobs.get("nightly-backup");
    const byId = await client.cronjobs.get("c1a92df4-0000");
    expect(byName.cronSpec).toBe("0 2 * * *");
    expect(byId.isActive).toBe(true);
    expect(ts.requests[0].url).toBe("/1/cronjobs/nightly-backup");
    expect(ts.requests[1].url).toBe("/1/cronjobs/c1a92df4-0000");
    const list = await client.cronjobs.list();
    expect(list.map((c) => c.name)).toEqual(["nightly"]);
  });

  it("deletes by id or name", async () => {
    ts.setHandler((_req, res) => json(res, 200, {}));
    await client.cronjobs.delete("nightly-backup");
    expect(ts.requests[0]).toMatchObject({ method: "DELETE", url: "/1/cronjobs/nightly-backup" });
  });
});

describe("keys resource", () => {
  it("creates a key and returns the one-time token", async () => {
    ts.setHandler((_req, res) => json(res, 200, { name: "ci-key", api_key: "pat_123" }));
    const created = await client.keys.create({ name: "ci-key", role: "admin", expiresAt: "2026-12-31T00:00:00Z" });
    expect(created.apiKey).toBe("pat_123");
    expect(ts.requests[0].body).toEqual({ name: "ci-key", role: "admin", expires_at: "2026-12-31T00:00:00Z" });
  });

  it("lists and deletes keys", async () => {
    ts.setHandler((req, res) => {
      if (req.url === "/1/keys") json(res, 200, { keys: [{ name: "ci-key", role: "admin", created_at: "2026-01-01T00:00:00Z" }] });
      else json(res, 200, {});
    });
    const keys = await client.keys.list();
    expect(keys[0]).toMatchObject({ name: "ci-key", role: "admin", createdAt: "2026-01-01T00:00:00Z" });
    await client.keys.delete("ci-key");
    expect(ts.requests.at(-1)).toMatchObject({ method: "DELETE", url: "/1/keys/ci-key" });
  });
});

describe("agent sessions resource (api 0.7.0)", () => {
  const SESSION_RAW = {
    id: "0193c7e0-aaaa-7e3a-9b1c-2d4f6a8b0c1d",
    organization_id: "org-1",
    project_id: "proj-1",
    name: "sess-ab12cd34",
    status: "creating",
    termination_reason: null,
    model: "jev/auto",
    image_tag: "1.4.0",
    resources: { cpu: 2, memory: "8Gi" },
    volumes: { autoManaged: true, connection: null },
    idle_timeout_seconds: 900,
    max_lifetime_seconds: 86400,
    created_by: "user-1",
    created_at: "2026-12-08T10:00:00Z",
    updated_at: "2026-12-08T10:00:00Z",
    started_at: null,
    last_activity_at: null,
    idle_deadline_at: null,
    ended_at: null,
    error_message: null,
    job_id: null,
    metrics_url: "/1/agent-sessions/0193c7e0-aaaa-7e3a-9b1c-2d4f6a8b0c1d/metrics",
    logs_url: "/1/agent-sessions/0193c7e0-aaaa-7e3a-9b1c-2d4f6a8b0c1d/logs",
  };

  it("creates a session with a camelCase body and maps the 201 snake_case response", async () => {
    ts.setHandler((_req, res) => json(res, 201, SESSION_RAW));
    const session = await client.agentSessions.create({
      name: "pair-programming",
      model: "jev/auto",
      resources: { cpu: 4, memory: "16Gi" },
      storage: "my-workspace",
    });
    expect(ts.requests[0]).toMatchObject({ method: "POST", url: "/1/agent-sessions" });
    expect(ts.requests[0].body).toEqual({
      name: "pair-programming",
      model: "jev/auto",
      resources: { cpu: 4, memory: "16Gi" },
      storage: "my-workspace",
    });
    expect(session).toMatchObject({
      id: "0193c7e0-aaaa-7e3a-9b1c-2d4f6a8b0c1d",
      organizationId: "org-1",
      projectId: "proj-1",
      name: "sess-ab12cd34",
      status: "creating",
      model: "jev/auto",
      imageTag: "1.4.0",
      resources: { cpu: 2, memory: "8Gi" },
      volumes: { autoManaged: true, connection: null },
      idleTimeoutSeconds: 900,
      maxLifetimeSeconds: 86400,
      createdBy: "user-1",
      createdAt: "2026-12-08T10:00:00Z",
      metricsUrl: "/1/agent-sessions/0193c7e0-aaaa-7e3a-9b1c-2d4f6a8b0c1d/metrics",
      logsUrl: "/1/agent-sessions/0193c7e0-aaaa-7e3a-9b1c-2d4f6a8b0c1d/logs",
    });
    expect(session.terminationReason).toBeNull();
    expect(session.startedAt).toBeUndefined();
  });

  it("creates with an empty body when every field is omitted", async () => {
    ts.setHandler((_req, res) => json(res, 201, SESSION_RAW));
    await client.agentSessions.create();
    expect(ts.requests[0].body).toEqual({});
  });

  it("lists sessions with query filters and the pagination envelope", async () => {
    ts.setHandler((_req, res) =>
      json(res, 200, {
        items: [SESSION_RAW, { ...SESSION_RAW, id: "0193c7e0-bbbb-7e3a-9b1c-2d4f6a8b0c1d", name: "sess-ef56ab78", status: "ready" }],
        total: 12,
        offset: 20,
        limit: 10,
      }),
    );
    const page = await client.agentSessions.list({ status: "ready", limit: 10, offset: 20 });
    expect(ts.requests[0].url).toBe("/1/agent-sessions?status=ready&offset=20&limit=10");
    expect(page.total).toBe(12);
    expect(page.offset).toBe(20);
    expect(page.limit).toBe(10);
    expect(page.items.map((s) => s.name)).toEqual(["sess-ab12cd34", "sess-ef56ab78"]);
  });

  it("gets a terminal session by name and maps the nullable lifecycle fields", async () => {
    ts.setHandler((_req, res) =>
      json(res, 200, {
        ...SESSION_RAW,
        status: "terminated",
        termination_reason: "idle_timeout",
        started_at: "2026-12-08T10:01:30Z",
        last_activity_at: "2026-12-08T11:40:00Z",
        idle_deadline_at: "2026-12-08T11:55:00Z",
        ended_at: "2026-12-08T11:55:01Z",
        job_id: "0193c7e1-cccc-7e3a-9b1c-2d4f6a8b0c1d",
      }),
    );
    const session = await client.agentSessions.get("sess-ab12cd34");
    expect(ts.requests[0].url).toBe("/1/agent-sessions/sess-ab12cd34");
    expect(session.status).toBe("terminated");
    expect(session.terminationReason).toBe("idle_timeout");
    expect(session.startedAt).toBe("2026-12-08T10:01:30Z");
    expect(session.idleDeadlineAt).toBe("2026-12-08T11:55:00Z");
    expect(session.endedAt).toBe("2026-12-08T11:55:01Z");
    expect(session.jobId).toBe("0193c7e1-cccc-7e3a-9b1c-2d4f6a8b0c1d");
  });

  it("sends a message and maps the 202 accepted response with the assigned seq", async () => {
    ts.setHandler((_req, res) => json(res, 202, { seq: 7, status: "accepted" }));
    const accepted = await client.agentSessions.sendMessage("sess-ab12cd34", { text: "fix the flaky test" });
    expect(ts.requests[0]).toMatchObject({
      method: "POST",
      url: "/1/agent-sessions/sess-ab12cd34/messages",
    });
    expect(ts.requests[0].body).toEqual({ text: "fix the flaky test" });
    expect(accepted).toEqual({ seq: 7, status: "accepted" });
  });

  it("surfaces send failures with the {error:{code,message}} envelope on the payload", async () => {
    ts.setHandler((_req, res) =>
      json(res, 503, { error: { code: "session_tunnel_unavailable", message: "The session tunnel is momentarily down; retry shortly." } }),
    );
    const error = await client.agentSessions.sendMessage("sess-ab12cd34", { text: "ping" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SoltiApiError);
    expect((error as SoltiApiError).status).toBe(503);
    expect((error as SoltiApiError).payload).toEqual({
      error: { code: "session_tunnel_unavailable", message: "The session tunnel is momentarily down; retry shortly." },
    });
  });

  it("maps BYOK model-credential validation failures (422 model_credentials_missing)", async () => {
    ts.setHandler((_req, res) =>
      json(res, 422, { error: { code: "model_credentials_missing", message: "The project has no model-provider connection (BYOK)." } }),
    );
    const error = await client.agentSessions.create({}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as SoltiApiError).payload).toMatchObject({ error: { code: "model_credentials_missing" } });
  });

  it("pages history with the seq cursor and maps the camelCase envelope", async () => {
    ts.setHandler((_req, res) => {
      if (ts.requests.length < 2) {
        json(res, 200, {
          items: [
            { seq: 1, role: "user", content: { text: "fix the flaky test" }, usage: null, createdAt: "2026-12-08T10:02:00Z" },
            {
              seq: 2,
              role: "assistant",
              content: { text: "On it — rerunning the suite." },
              usage: { input_tokens: 1200, output_tokens: 45 },
              createdAt: "2026-12-08T10:02:11Z",
            },
          ],
          nextFromSeq: 2,
          hasMore: true,
        });
      } else {
        json(res, 200, { items: [], nextFromSeq: 0, hasMore: false });
      }
    });
    const page = await client.agentSessions.history("sess-ab12cd34", { fromSeq: 0, limit: 2 });
    expect(ts.requests[0].url).toBe("/1/agent-sessions/sess-ab12cd34/messages?fromSeq=0&limit=2");
    expect(page.items).toHaveLength(2);
    expect(page.items[0]).toMatchObject({ seq: 1, role: "user", createdAt: "2026-12-08T10:02:00Z" });
    expect(page.items[0]?.content.text).toBe("fix the flaky test");
    expect(page.items[1]?.usage).toEqual({ input_tokens: 1200, output_tokens: 45 });
    expect(page.nextFromSeq).toBe(2);
    expect(page.hasMore).toBe(true);
    const next = await client.agentSessions.history("sess-ab12cd34", { fromSeq: page.nextFromSeq });
    expect(ts.requests[1].url).toBe("/1/agent-sessions/sess-ab12cd34/messages?fromSeq=2");
    expect(next.items).toEqual([]);
  });

  it("stops a session and deletes a terminal one", async () => {
    ts.setHandler((req, res) => {
      if (req.url === "/1/agent-sessions/sess-ab12cd34/stop") json(res, 202, { status: "terminating" });
      else if (req.method === "DELETE") {
        res.writeHead(204);
        res.end();
      } else json(res, 200, {});
    });
    await client.agentSessions.stop("sess-ab12cd34");
    expect(ts.requests[0]).toMatchObject({ method: "POST", url: "/1/agent-sessions/sess-ab12cd34/stop" });
    await client.agentSessions.delete("sess-ab12cd34");
    expect(ts.requests[1]).toMatchObject({ method: "DELETE", url: "/1/agent-sessions/sess-ab12cd34" });
  });

  it("maps the usage summary with the instanceClass camelCase exception", async () => {
    ts.setHandler((_req, res) =>
      json(res, 200, {
        run_minutes: 115,
        vm_allocated_seconds: 6941,
        estimated_cost: 2.3,
        actual_cost: 2.42,
        instanceClass: "S",
        storage_gb_month: 0.23,
      }),
    );
    const usage = await client.agentSessions.usage("sess-ab12cd34");
    expect(ts.requests[0].url).toBe("/1/agent-sessions/sess-ab12cd34/usage");
    expect(usage).toEqual({
      runMinutes: 115,
      vmAllocatedSeconds: 6941,
      estimatedCost: 2.3,
      actualCost: 2.42,
      instanceClass: "S",
      storageGbMonth: 0.23,
    });
  });

  it("maps the proxied metrics and logs readers (camelCase observability wire)", async () => {
    ts.setHandler((req, res) => {
      if (req.url?.startsWith("/1/agent-sessions/sess-ab12cd34/metrics")) {
        json(res, 200, {
          jobId: "0193c7e1-cccc-7e3a-9b1c-2d4f6a8b0c1d",
          points: [
            { ts: "2026-12-08T10:05:00Z", cpuPercent: 12.5, memBytes: 3_221_225_472 },
            { ts: "2026-12-08T10:10:00Z", cpuPercent: 48.1, memBytes: 5_368_709_120, gpuPercent: 0, gpuMemBytes: 0 },
          ],
        });
      } else {
        json(res, 200, {
          jobId: "0193c7e1-cccc-7e3a-9b1c-2d4f6a8b0c1d",
          objects: [{ seq: 3, bytes: 512, content: "session server ready (pi 0.65.1)\n" }],
          lastSeq: 3,
        });
      }
    });
    const metrics = await client.agentSessions.metrics("sess-ab12cd34");
    expect(metrics.jobId).toBe("0193c7e1-cccc-7e3a-9b1c-2d4f6a8b0c1d");
    expect(metrics.points[0]).toEqual({ ts: "2026-12-08T10:05:00Z", cpuPercent: 12.5, memBytes: 3_221_225_472 });
    expect(metrics.points[1]?.gpuPercent).toBe(0);
    const logs = await client.agentSessions.logs("sess-ab12cd34", { fromSeq: 3, limit: 20 });
    expect(ts.requests[1].url).toBe("/1/agent-sessions/sess-ab12cd34/logs?fromSeq=3&limit=20");
    expect(logs.lastSeq).toBe(3);
    expect(logs.objects[0]).toMatchObject({ seq: 3, bytes: 512, content: "session server ready (pi 0.65.1)\n" });
  });
});
