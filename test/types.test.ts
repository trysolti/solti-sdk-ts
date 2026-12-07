/**
 * Typed-contract tests: string-union value sets and nested interfaces are
 * exercised end-to-end against a mock API, and the wire payloads keep the
 * exact shapes from sdk.md / api spec §3.0.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import {
  TERMINAL_STATUSES,
  type AgentSession,
  type AgentSessionMessagesPage,
  type AgentSessionStatus,
  type AgentSessionTerminationReason,
  type ChatMessage,
  type CloudProvider,
  type ConnectionCredentials,
  type ConnectionType,
  type Job,
  type Key,
  type KeyRole,
  type MacroRegion,
  SoltiClient,
  type ResourceData,
  type ResourceKind,
  type ResourcePlatform,
  type TerminalStatus,
  type VmStatus,
  type WorkflowData,
  type WorkflowDetailData,
  type WorkflowListData,
  type WorkflowStatus,
  type WorkflowTemplate,
  type WorkloadStatus,
} from "../src/index.js";

type AssertExtends<A, B> = A extends B ? true : never;

// String-union value sets cover exactly the finite wire values (api spec §3).
type AssertWorkloadStatus = AssertExtends<
  WorkloadStatus,
  "queued" | "booting" | "running" | "succeeded" | "failed" | "cancelled"
>;
type AssertTerminal = AssertExtends<TerminalStatus, "succeeded" | "failed" | "cancelled">;
type AssertVmStatus = AssertExtends<
  VmStatus,
  "nonassigned" | "provisioning" | "provisioned" | "terminating" | "terminated" | "error"
>;
type AssertCloud = AssertExtends<CloudProvider, "aws" | "gcp" | "azure">;
type AssertConnType = AssertExtends<ConnectionType, "aws" | "gcp" | "azure" | "r2" | "github">;
type AssertRole = AssertExtends<KeyRole, "admin" | "developer" | "viewer">;
type AssertMacro = AssertExtends<MacroRegion, "americas" | "europe" | "apac" | "africa" | "middle-east">;
type AssertResourcePlatform = AssertExtends<
  ResourcePlatform,
  "aws" | "gcp" | "azure" | "r2" | "github" | "docker"
>;
type AssertResourceKind = AssertExtends<ResourceKind, "storage" | "repository" | "vm-pool">;
type AssertWorkflowStatus = AssertExtends<
  WorkflowStatus,
  "running" | "succeeded" | "failed" | "cancelled"
>;
type AssertAgentSessionStatus = AssertExtends<
  AgentSessionStatus,
  "creating" | "starting" | "ready" | "terminating" | "terminated" | "failed"
>;
type AssertAgentSessionTermination = AssertExtends<
  NonNullable<AgentSession["terminationReason"]> | AgentSessionTerminationReason,
  AgentSessionTerminationReason | null
>;
type AssertChatMessageWireKeys = AssertExtends<
  keyof ChatMessage,
  "seq" | "role" | "content" | "usage" | "createdAt"
>;
type AssertMessagesPageWireKeys = AssertExtends<
  keyof AgentSessionMessagesPage,
  "items" | "nextFromSeq" | "hasMore"
>;

const typeAssertions: AssertExtends<
  [
    AssertWorkloadStatus,
    AssertTerminal,
    AssertVmStatus,
    AssertCloud,
    AssertConnType,
    AssertRole,
    AssertMacro,
    AssertWorkflowStatus,
    AssertAgentSessionStatus,
    AssertAgentSessionTermination,
    AssertChatMessageWireKeys,
    AssertMessagesPageWireKeys,
  ],
  [true, true, true, true, true, true, true, true, true, true, true, true]
> = true;

void typeAssertions;

let ts: {
  server: Server;
  url: string;
  requests: Array<{ method: string; url: string; body: unknown }>;
  setHandler: (h: (req: IncomingMessage, res: ServerResponse, body: unknown) => void) => void;
};
let client: SoltiClient;

beforeEach(async () => {
  const requests: Array<{ method: string; url: string; body: unknown }> = [];
  let current: (req: IncomingMessage, res: ServerResponse, body: unknown) => void = (_q, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") as unknown;
      requests.push({ method: req.method ?? "GET", url: req.url ?? "/", body });
      current(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  ts = {
    server,
    url: `http://127.0.0.1:${port}/1`,
    requests,
    setHandler: (h) => {
      current = h;
    },
  };
  client = new SoltiClient({ apiKey: "k", apiUrl: ts.url, projectId: "proj-1" });
});

afterEach(async () => {
  await new Promise<void>((resolve) => ts.server.close(() => resolve()));
});

function json(res: ServerResponse, payload: unknown): void {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

describe("string-union value sets", () => {
  it("exposes the exact terminal-status set", () => {
    expect([...TERMINAL_STATUSES]).toEqual(["succeeded", "failed", "cancelled"]);
  });

  it("accepts every workload status in job filters and rejects none of the wire values", async () => {
    const statuses: WorkloadStatus[] = [
      "queued",
      "booting",
      "running",
      "succeeded",
      "failed",
      "cancelled",
    ];
    for (const status of statuses) {
      ts.setHandler((_q, res) => json(res, { jobs: [] }));
      await client.jobs.list({ status });
      expect(ts.requests.at(-1)?.url).toBe(`/1/jobs?status=${status}`);
    }
  });

  it("maps vm_status wire values onto the VmStatus union", async () => {
    const vmStatuses: VmStatus[] = [
      "nonassigned",
      "provisioning",
      "provisioned",
      "terminating",
      "terminated",
      "error",
    ];
    for (const vm_status of vmStatuses) {
      ts.setHandler((_q, res) => json(res, { id: "j1", name: "n", status: "running", vm_status }));
      const job = await client.jobs.get("j1");
      expect(job.vmStatus).toBe(vm_status);
    }
  });
});

describe("nested typed request interfaces", () => {
  it("accepts the nested GpuRequest form alongside the VRAM shorthand", async () => {
    ts.setHandler((_q, res) => json(res, { id: "j1", name: "n", status: "queued" }));
    await client.jobs.create({
      image: "alpine:latest",
      resources: { cpu: 4, memory: "16Gi", gpu: { model: "A100", count: 2, vram: "48Gi" } },
    });
    expect(ts.requests[0].body).toMatchObject({
      resources: { cpu: 4, memory: "16Gi", gpu: { model: "A100", count: 2, vram: "48Gi" } },
    });
    await client.jobs.create({
      image: "alpine:latest",
      resources: { gpu: "24Gi" },
      cloud: ["aws", "gcp"],
      region: "americas",
    });
    expect(ts.requests[1].body).toMatchObject({ resources: { gpu: "24Gi" } });
  });

  it("accepts resources.storage as integer GiB or Gi/Mi quantity string", async () => {
    // change 100: boot/root disk override — omitted ⇒ provider default
    // (AWS 8 GiB, GCP 10 GB, Azure 30 GB); cronjob templates share the type.
    ts.setHandler((_q, res) => json(res, { id: "j1", name: "n", status: "queued" }));
    await client.jobs.create({
      image: "alpine:latest",
      resources: { memory: "16Gi", storage: "100Gi" },
    });
    await client.jobs.create({ image: "alpine:latest", resources: { storage: 100 } });
    expect(ts.requests[0].body).toMatchObject({ resources: { storage: "100Gi" } });
    expect(ts.requests[1].body).toMatchObject({ resources: { storage: 100 } });
  });

  it("accepts typed per-provider credentials for every connection type", async () => {
    ts.setHandler((_q, res) => json(res, { name: "c", type: "aws" }));
    const credentialSets: Array<[ConnectionType, ConnectionCredentials]> = [
      ["aws", { access_key_id: "AKIA", secret_access_key: "wJal" }],
      ["gcp", { gcp_project_id: "proj", keyfile_json: "{}" }],
      [
        "azure",
        { client_id: "c", client_secret: "s", subscription_id: "sub", tenant_id: "t" },
      ],
      ["r2", { account_id: "a", access_key_id: "k", secret_access_key: "s" }],
      ["github", { access_token: "t" }],
    ];
    let i = 0;
    for (const [type, credentials] of credentialSets) {
      await client.connections.create({ name: `c${i}`, type, credentials });
      expect(ts.requests[i].body).toMatchObject({ name: `c${i}`, type, ...credentials });
      i += 1;
    }
  });

  it("sends the timeout runtime bound verbatim on job + cronjob creates", async () => {
    // Change 119: `timeout` is a Kubernetes-style duration string passed
    // through; job_definition inherits it for every spawn (T-4).
    ts.setHandler((_q, res) => json(res, { id: "j1", name: "n", status: "queued" }));
    await client.jobs.create({ image: "alpine:3", timeout: "1h30m" });
    expect(ts.requests[0].body).toMatchObject({ image: "alpine:3", timeout: "1h30m" });
    ts.setHandler((_q, res) => json(res, { id: "c1", name: "n", cron_spec: "0 2 * * *", is_active: true }));
    await client.cronjobs.create({
      name: "bounded-nightly",
      cronSpec: "0 2 * * *",
      jobDefinition: { image: "alpine:3", timeout: "90s" },
    });
    expect(ts.requests[1].body).toMatchObject({
      job_definition: { image: "alpine:3", timeout: "90s" },
    });
  });

  it("types cronjob jobDefinition as a job template without name", async () => {
    ts.setHandler((_q, res) => json(res, { id: "c1", name: "n", cron_spec: "0 2 * * *", is_active: true }));
    await client.cronjobs.create({
      name: "nightly",
      cronSpec: "0 2 * * *",
      jobDefinition: {
        image: "python:3.13-slim",
        command: ["python", "run.py"],
        resources: { gpu: { vram: "24Gi" } },
        maxRetries: 1,
      },
    });
    expect(ts.requests[0].body).toMatchObject({
      job_definition: {
        image: "python:3.13-slim",
        command: ["python", "run.py"],
        resources: { gpu: { vram: "24Gi" } },
        maxRetries: 1,
      },
    });
    await client.cronjobs.patch("nightly", { isActive: false });
    expect(ts.requests[1].body).toEqual({ is_active: false });
  });

  it("constrains key roles to the API role union", async () => {
    ts.setHandler((_q, res) => json(res, { name: "ci", api_key: "pat" }));
    const roles: KeyRole[] = ["admin", "developer", "viewer"];
    let i = 0;
    for (const role of roles) {
      const created = await client.keys.create({ name: `k${i}`, role });
      expect(created.apiKey).toBe("pat");
      expect(ts.requests[i].body).toMatchObject({ name: `k${i}`, role });
      i += 1;
    }
    const listed: Key[] = await (async () => {
      ts.setHandler((_q, res) => json(res, { keys: [{ name: "k0", role: "viewer" }] }));
      return client.keys.list();
    })();
    expect(listed[0]?.role).toBe("viewer");
    const job: Job = await (async () => {
      ts.setHandler((_q, res) => json(res, { id: "j1", name: "n", status: "succeeded" }));
      return client.jobs.get("j1");
    })();
    expect(job.status).toBe("succeeded");
  });
});

describe("workflow typed contracts (api 0.3.0)", () => {
  it("accepts the exact workflow status set in list filters", async () => {
    const statuses: WorkflowStatus[] = ["running", "succeeded", "failed", "cancelled"];
    for (const status of statuses) {
      ts.setHandler((_q, res) => json(res, { workflows: [], total: 0, offset: 0, limit: 50 }));
      await client.workflows.list({ status });
      expect(ts.requests.at(-1)?.url).toBe(`/1/workflows?status=${status}`);
    }
  });

  it("accepts the exact workflow status set in listForCronjob filters (api 0.3.2)", async () => {
    const assertCronjobName: AssertExtends<
      WorkflowData["cronjobName"] | WorkflowDetailData["cronjobName"],
      string | null | undefined
    > = true;
    void assertCronjobName;
    const statuses: WorkflowStatus[] = ["running", "succeeded", "failed", "cancelled"];
    for (const status of statuses) {
      ts.setHandler((_q, res) => json(res, { workflows: [], total: 0, offset: 0, limit: 50 }));
      const page: WorkflowListData = await client.workflows.listForCronjob("nightly-etl", { status });
      expect(ts.requests.at(-1)?.url).toBe(`/1/cronjobs/nightly-etl/workflows?status=${status}`);
      expect(page.workflows).toEqual([]);
    }
  });

  it("types WorkflowTemplate as a job definition wired with dependencies and fan-out", async () => {
    ts.setHandler((_q, res) =>
      json(res, { workflow_id: "wf-1", name: "n", status: "running", nodes: {} }),
    );
    const templates: WorkflowTemplate[] = [
      { name: "root", job: { image: "alpine:latest", command: ["echo", "root"] } },
      {
        name: "fanout",
        job: { image: "alpine:latest", args: ["--item", "{{item}}"] },
        dependencies: ["root"],
        withSequence: { start: 1, end: 4, step: 2 },
      },
    ];
    const created: WorkflowData = await client.workflows.create({ namePrefix: "wf-", templates });
    expect(created.workflowId).toBe("wf-1");
    expect(created.status).toBe("running");
    expect(ts.requests[0].body).toMatchObject({ namePrefix: "wf-", templates });
    const page: WorkflowListData = await client.workflows.list({ status: "running" });
    expect(page.total).toBe(0);
    const detail: WorkflowDetailData = await client.workflows.get("wf-1");
    expect(detail.nodes).toEqual([]);
  });
});

describe("resources discovery typed contracts (api spec §3.5)", () => {
  it("types a discovery row with the exact type/platform unions", async () => {
    const assertPlatform: AssertExtends<
      ResourceData["connectionType"] | ResourceData["platform"],
      ResourcePlatform
    > = true;
    void assertPlatform;
    ts.setHandler((_q, res) =>
      json(res, {
        storages: [
          {
            type: "storage",
            id: "aws:bucket",
            name: "bucket",
            connection_id: "c1",
            connection_type: "aws",
            platform: "aws",
            metadata: {},
          },
        ],
      }),
    );
    const rows: ResourceData[] = await client.resources.listStorages();
    expect(rows).toHaveLength(1);
    const kinds: ResourceKind[] = [rows[0]!.type, "repository", "vm-pool"];
    expect(kinds).toContain("storage");
  });
});

describe("agent session typed contracts (api 0.7.0)", () => {
  it("accepts the exact session status set in list filters", async () => {
    const statuses: AgentSessionStatus[] = [
      "creating",
      "starting",
      "ready",
      "terminating",
      "terminated",
      "failed",
    ];
    for (const status of statuses) {
      ts.setHandler((_q, res) => json(res, { items: [], total: 0, offset: 0, limit: 50 }));
      await client.agentSessions.list({ status });
      expect(ts.requests.at(-1)?.url).toBe(`/1/agent-sessions?status=${status}`);
    }
  });

  it("types the create request with resources/storage and maps the camelCase session", async () => {
    const session: AgentSession = {
      id: "0193c7e0-aaaa-7e3a-9b1c-2d4f6a8b0c1d",
      organizationId: "org-1",
      projectId: "proj-1",
      name: "sess-ab12cd34",
      status: "creating",
      terminationReason: null,
      model: "jev/auto",
      imageTag: "1.4.0",
      resources: { cpu: 2, memory: "8Gi" },
      volumes: { autoManaged: true, connection: null },
      idleTimeoutSeconds: 900,
      maxLifetimeSeconds: 86400,
      createdBy: "user-1",
      metricsUrl: "/1/agent-sessions/0193c7e0-aaaa-7e3a-9b1c-2d4f6a8b0c1d/metrics",
      logsUrl: "/1/agent-sessions/0193c7e0-aaaa-7e3a-9b1c-2d4f6a8b0c1d/logs",
    };
    ts.setHandler((_q, res) => json(res, session));
    const created: AgentSession = await client.agentSessions.create({
      model: "jev/auto",
      resources: { cpu: 2, memory: "8Gi" },
      storage: "my-workspace",
    });
    expect(created.resources).toEqual({ cpu: 2, memory: "8Gi" });
    expect(created.volumes.autoManaged).toBe(true);
    expect(ts.requests[0].body).toEqual({
      model: "jev/auto",
      resources: { cpu: 2, memory: "8Gi" },
      storage: "my-workspace",
    });
  });

  it("keeps the chat.jsonl wire keys (createdAt camelCase) on ChatMessage history pages", async () => {
    ts.setHandler((_q, res) =>
      json(res, {
        items: [
          { seq: 1, role: "user", content: { text: "hello" }, usage: null, createdAt: "2026-12-08T10:02:00Z" },
        ],
        nextFromSeq: 1,
        hasMore: false,
      }),
    );
    const page: AgentSessionMessagesPage = await client.agentSessions.history("sess-ab12cd34");
    const message: ChatMessage = page.items[0]!;
    expect(message.createdAt).toBe("2026-12-08T10:02:00Z");
    expect(message.content.text).toBe("hello");
    expect(message.usage).toBeNull();
    expect(page.nextFromSeq).toBe(1);
    expect(page.hasMore).toBe(false);
  });
});
