/**
 * Agent Sessions resource — interactive pi-based coding-agent sessions on
 * Solti-provisioned VMs (api 0.7.0, change 134). A session provisions a VM
 * through the same pipeline as workloads (the linked internal job is never
 * listed under `/1/jobs`), mounts a volume-backed `/workspace`, and is
 * supervised by a 15-minute idle timeout plus a hard lifetime cap. Chat is
 * delivered through the session gateway; the REST surface here covers the
 * lifecycle (create/list/get/stop/delete), the synchronous proxied send, the
 * storage-backed history cursor, and the linked job's observability mirrors
 * (usage/metrics/logs).
 *
 * Wire contract: solti-docs `api/openapi.json` 0.7.0. Request payloads use
 * camelCase keys; responses are snake_case and mapped to camelCase SDK types
 * — except the observability readers and the chat surface, whose wire keys
 * are camelCase (`jobId`, `cpuPercent`, `lastSeq`, `nextFromSeq`, `hasMore`,
 * `createdAt`) and pass through unchanged, exactly as the API documents.
 *
 * Error semantics (the `{"error": {"code", "message"}}` envelope arrives on
 * the `payload` of every thrown `SoltiApiError`): create is credit-gated
 * (402 `insufficient_credits`) and BYOK-gated (422
 * `model_credentials_missing` when the project has no model-provider
 * connection; 409 on duplicate session names). Send/stop answer `202` while
 * the action is accepted asynchronously; send returns 409 on a terminal
 * session and 503 (+ `Retry-After`) while the gateway tunnel is momentarily
 * down. Delete is only allowed once the session is terminal (409 otherwise).
 */

import type { SoltiClient } from "../client.js";
import {
  rawNumber,
  rawString,
  rawUnion,
  type RawRecord,
} from "./shared.js";

/** Session lifecycle status (strictly monotonic: `creating` → … → terminal). */
export type AgentSessionStatus =
  | "creating"
  | "starting"
  | "ready"
  | "terminating"
  | "terminated"
  | "failed";

/** Why the session left `ready` (null/absent while still active). Spot preemption surfaces as `vm_lost`. */
export type AgentSessionTerminationReason =
  | "idle_timeout"
  | "stopped_by_user"
  | "max_lifetime"
  | "insufficient_credits"
  | "boot_failure"
  | "vm_lost"
  | "error";

/** Instance sizing of the session's VM (jobs `resources` convention). */
export interface AgentSessionResources {
  cpu: number;
  /** Kubernetes quantity string (e.g. `"8Gi"`). */
  memory: string;
}

/** The session's single workspace volume (always attached). */
export interface AgentSessionVolumes {
  /** True for the project's fixed auto-managed `agent-sessions` volume. */
  autoManaged: boolean;
  /** User-supplied storage connection name (null on the auto-managed volume). */
  connection?: string | null;
}

export interface CreateAgentSessionRequest {
  /** Optional unique session name per project; auto-generated `sess-<id8>` when omitted. 409 on collision. */
  name?: string;
  /** pi model id (virtual model via the router); default `jev/auto`. */
  model?: string;
  /** Instance sizing; defaults `{ cpu: 2, memory: "8Gi" }`. */
  resources?: AgentSessionResources;
  /**
   * Storage connection name backing the workspace volume. Omitted ⇒ the
   * project's fixed auto-managed `agent-sessions` volume (created on first
   * use, reused when it already exists).
   */
  storage?: string;
}

export interface AgentSessionListFilters {
  status?: AgentSessionStatus;
  /** Number of items to skip (default 0). */
  offset?: number;
  /** Page size (default 50, max 200). */
  limit?: number;
}

/** Mapped agent session (camelCase view of the snake_case API response). */
export interface AgentSession {
  id: string;
  organizationId: string;
  projectId: string;
  name: string;
  status: AgentSessionStatus;
  /** Why the session left `ready`; null while active. */
  terminationReason?: AgentSessionTerminationReason | null;
  model: string;
  /** First-party session image tag (e.g. `"1.4.0"`), stamped at create time. */
  imageTag: string;
  resources: AgentSessionResources;
  volumes: AgentSessionVolumes;
  /** Idle exit timeout (fixed 900 = 15 minutes in v1). */
  idleTimeoutSeconds: number;
  /** Hard lifetime cap (maps to the linked job's timeout watchdog; default 86400). */
  maxLifetimeSeconds: number;
  /** Creator principal: user id (OAuth sub) or API key id. */
  createdBy: string;
  createdAt?: string;
  updatedAt?: string;
  /** Set when the session server registers over the gateway tunnel; null before. */
  startedAt?: string | null;
  /** Later of the last accepted user message and the end of the last agent run. */
  lastActivityAt?: string | null;
  /** Instant the idle timeout fires; null while not `ready`. */
  idleDeadlineAt?: string | null;
  /** Terminal timestamp; null while active. */
  endedAt?: string | null;
  /** Failure detail (set on `failed`). */
  errorMessage?: string | null;
  /** The linked internal job (the session's VM) — observability proxies derive from it. */
  jobId?: string | null;
  /** Proxied VM metrics reader path for the session. */
  metricsUrl: string;
  /** Proxied runtime logs reader path for the session. */
  logsUrl: string;
}

export interface SendMessageRequest {
  /** User message text delivered to the session's agent. */
  text: string;
}

/** 202 response to a synchronous proxied send. */
export interface AgentSessionMessageAccepted {
  /** Transcript sequence assigned by the session server (the chat.jsonl line number). */
  seq: number;
  status: "accepted";
}

export interface AgentSessionHistoryOptions {
  /** Cursor: only messages with `seq > fromSeq` (0 = from the beginning). */
  fromSeq?: number;
  /** Page size (default 100). */
  limit?: number;
}

export interface AgentSessionLogsOptions {
  /** Cursor: only log batches with `seq > fromSeq` (API default 1). */
  fromSeq?: number;
  /** Page size (default 20). */
  limit?: number;
}

/** Message author (public `chat.jsonl` contract). */
export type ChatMessageRole = "user" | "assistant";

/** One transcript message (the public `chat.jsonl` contract). */
export interface ChatMessage {
  /** Transcript line number in the session's `chat.jsonl`; the history cursor. */
  seq: number;
  role: ChatMessageRole;
  /** Free-form content: the message text lives at `content.text`, plus pi message parts. */
  content: Record<string, unknown> & { text?: string };
  /** Display-only token usage (BYOK — recorded, never billed by Solti). */
  usage?: Record<string, unknown> | null;
  /** camelCase wire key as-is (public `chat.jsonl` field name). */
  createdAt: string;
}

/** Storage-backed history page (seq-ascending cursor paging). */
export interface AgentSessionMessagesPage {
  items: ChatMessage[];
  /** Cursor for the next page: the highest seq returned (0 when empty). */
  nextFromSeq: number;
  /** True when more messages exist beyond `nextFromSeq`. */
  hasMore: boolean;
}

/** Session usage summary derived from the linked internal job. */
export interface AgentSessionUsage {
  /** Billed VM run minutes (idle minutes included for serverless sessions). */
  runMinutes: number;
  /** VM allocation seconds from the linked job's teardown accounting. */
  vmAllocatedSeconds: number;
  estimatedCost: number;
  actualCost: number;
  /** Instance class of the session's VM (documented camelCase wire exception). */
  instanceClass: string;
  /** Workspace-volume storage billed through the `storage_gb_month` meter. */
  storageGbMonth: number;
}

/** One whole-VM metrics sample (mirrors the jobs metrics reader point). */
export interface AgentSessionMetricPoint {
  ts: string;
  cpuPercent: number;
  memBytes: number;
  /** Present only when the sample carries a GPU. */
  gpuPercent?: number;
  /** Present only when the sample carries a GPU. */
  gpuMemBytes?: number;
}

/** Proxied VM metrics for the session (camelCase observability wire). */
export interface AgentSessionMetrics {
  /** The session's linked internal job whose metrics are proxied. */
  jobId: string;
  /** Downsampled whole-VM series, at most the most recent 720 points. */
  points: AgentSessionMetricPoint[];
}

/** One newline-framed log batch (mirrors the jobs log reader entry). */
export interface AgentSessionLogsEntry {
  seq: number;
  /** Batch size in bytes. */
  bytes: number;
  /** Verbatim newline-framed batch payload. */
  content: string;
}

/** Proxied session-server runtime logs (camelCase observability wire). */
export interface AgentSessionLogsPage {
  /** The session's linked internal job whose log stream is proxied. */
  jobId: string;
  /** Page of log batches, seq-ascending. */
  objects: AgentSessionLogsEntry[];
  /** Highest seq returned (0 when the cursor is past every batch). */
  lastSeq: number;
}

/** Paginated `list` response envelope (`AgentSessionPage` wire shape). */
export interface AgentSessionPage {
  items: AgentSession[];
  /** Total number of sessions matching the filter. */
  total: number;
  offset: number;
  limit: number;
}

/** Maps an agent session row (`metrics_url`/`logs_url` wire keys → camelCase). */
export function mapAgentSession(raw: RawRecord): AgentSession {
  return {
    id: rawString(raw, "id") ?? "",
    organizationId: rawString(raw, "organization_id") ?? "",
    projectId: rawString(raw, "project_id") ?? "",
    name: rawString(raw, "name") ?? "",
    status: rawUnion<AgentSessionStatus>(raw, "status") ?? ("" as AgentSessionStatus),
    terminationReason: rawUnion<AgentSessionTerminationReason>(raw, "termination_reason") ?? null,
    model: rawString(raw, "model") ?? "",
    imageTag: rawString(raw, "image_tag") ?? "",
    resources: mapSessionResources((raw.resources ?? {}) as RawRecord),
    volumes: mapSessionVolumes((raw.volumes ?? {}) as RawRecord),
    idleTimeoutSeconds: rawNumber(raw, "idle_timeout_seconds") ?? 0,
    maxLifetimeSeconds: rawNumber(raw, "max_lifetime_seconds") ?? 0,
    createdBy: rawString(raw, "created_by") ?? "",
    metricsUrl: rawString(raw, "metrics_url") ?? "",
    logsUrl: rawString(raw, "logs_url") ?? "",
    createdAt: rawString(raw, "created_at"),
    updatedAt: rawString(raw, "updated_at"),
    startedAt: rawString(raw, "started_at"),
    lastActivityAt: rawString(raw, "last_activity_at"),
    idleDeadlineAt: rawString(raw, "idle_deadline_at"),
    endedAt: rawString(raw, "ended_at"),
    errorMessage: rawString(raw, "error_message") ?? null,
    jobId: rawString(raw, "job_id") ?? null,
  };
}

/** Maps the shared paginated `AgentSessionPage` envelope (list). */
function mapSessionPage(data: RawRecord): AgentSessionPage {
  const items = Array.isArray(data.items) ? (data.items as RawRecord[]) : [];
  return {
    items: items.map(mapAgentSession),
    total: rawNumber(data, "total") ?? items.length,
    offset: rawNumber(data, "offset") ?? 0,
    limit: rawNumber(data, "limit") ?? items.length,
  };
}

function mapSessionResources(raw: RawRecord): AgentSessionResources {
  return {
    cpu: rawNumber(raw, "cpu") ?? 0,
    memory: rawString(raw, "memory") ?? "",
  };
}

function mapSessionVolumes(raw: RawRecord): AgentSessionVolumes {
  const connection = raw.connection;
  return {
    autoManaged: raw.autoManaged === true,
    connection: typeof connection === "string" ? connection : connection === null ? null : undefined,
  };
}

/** Maps a transcript message (`createdAt` camelCase wire key passes through). */
export function mapChatMessage(raw: RawRecord): ChatMessage {
  return {
    seq: rawNumber(raw, "seq") ?? 0,
    role: rawUnion<ChatMessageRole>(raw, "role") ?? ("" as ChatMessageRole),
    content: (typeof raw.content === "object" && raw.content !== null ? raw.content : {}) as ChatMessage["content"],
    usage: raw.usage === null || raw.usage === undefined ? null : (raw.usage as Record<string, unknown>),
    createdAt: rawString(raw, "createdAt") ?? "",
  };
}

/** Maps the storage-backed history page (camelCase `nextFromSeq`/`hasMore`). */
export function mapMessagesPage(data: RawRecord): AgentSessionMessagesPage {
  const items = Array.isArray(data.items) ? (data.items as RawRecord[]) : [];
  return {
    items: items.map(mapChatMessage),
    nextFromSeq: rawNumber(data, "nextFromSeq") ?? 0,
    hasMore: data.hasMore === true,
  };
}

/** Maps the usage summary (`instanceClass` camelCase exception preserved). */
export function mapSessionUsage(raw: RawRecord): AgentSessionUsage {
  return {
    runMinutes: rawNumber(raw, "run_minutes") ?? 0,
    vmAllocatedSeconds: rawNumber(raw, "vm_allocated_seconds") ?? 0,
    estimatedCost: rawNumber(raw, "estimated_cost") ?? 0,
    actualCost: rawNumber(raw, "actual_cost") ?? 0,
    instanceClass: rawString(raw, "instanceClass") ?? "",
    storageGbMonth: rawNumber(raw, "storage_gb_month") ?? 0,
  };
}

function mapMetricPoint(raw: RawRecord): AgentSessionMetricPoint {
  return {
    ts: rawString(raw, "ts") ?? "",
    cpuPercent: rawNumber(raw, "cpuPercent") ?? 0,
    memBytes: rawNumber(raw, "memBytes") ?? 0,
    gpuPercent: rawNumber(raw, "gpuPercent"),
    gpuMemBytes: rawNumber(raw, "gpuMemBytes"),
  };
}

/** Maps the proxied metrics reader (`jobId`/`cpuPercent`/`memBytes` camel wire). */
export function mapSessionMetrics(raw: RawRecord): AgentSessionMetrics {
  const points = Array.isArray(raw.points) ? (raw.points as RawRecord[]) : [];
  return {
    jobId: rawString(raw, "jobId") ?? "",
    points: points.map(mapMetricPoint),
  };
}

/** Maps the proxied logs reader (`jobId`/`objects`/`lastSeq` camel wire). */
export function mapSessionLogs(raw: RawRecord): AgentSessionLogsPage {
  const objects = Array.isArray(raw.objects) ? (raw.objects as RawRecord[]) : [];
  return {
    jobId: rawString(raw, "jobId") ?? "",
    objects: objects.map((entry) => ({
      seq: rawNumber(entry, "seq") ?? 0,
      bytes: rawNumber(entry, "bytes") ?? 0,
      content: rawString(entry, "content") ?? "",
    })),
    lastSeq: rawNumber(raw, "lastSeq") ?? 0,
  };
}

export class AgentSessionsResource {
  constructor(private readonly client: SoltiClient) {}

  /**
   * Opens a session (POST `agent-sessions`). The session returns in
   * `creating` state and reaches `ready` when the in-image session server
   * registers over the gateway tunnel (typically 1–3 minutes). Errors: 409
   * duplicate session name; 422 validation including
   * `model_credentials_missing` (BYOK — no model-provider connection on the
   * project); 402 `insufficient_credits`; sessions share the jobs rate-limit
   * bucket (429).
   */
  async create(request: CreateAgentSessionRequest = {}): Promise<AgentSession> {
    const raw = (await this.client.request("agent-sessions", { method: "POST", body: request })) as RawRecord;
    return mapAgentSession(raw);
  }

  /** Lists sessions, newest first, with the paginated envelope. */
  async list(filters: AgentSessionListFilters = {}): Promise<AgentSessionPage> {
    const data = (await this.client.request("agent-sessions", {
      query: {
        status: filters.status,
        offset: filters.offset,
        limit: filters.limit,
      },
    })) as RawRecord;
    return mapSessionPage(data);
  }

  /** Accepts either the session's UUID or its unique name (UUID precedence). */
  async get(idOrName: string): Promise<AgentSession> {
    const raw = (await this.client.request(
      `agent-sessions/${encodeURIComponent(idOrName)}`,
    )) as RawRecord;
    return mapAgentSession(raw);
  }

  /**
   * Sends a user message (POST `agent-sessions/{idOrName}/messages`). The
   * API proxies the send synchronously through the gateway to the session's
   * chat server, which assigns the transcript `seq` — answered `202` with
   * `{ seq, status: "accepted" }`. Errors: 409 when the session is terminal;
   * 503 (+ `Retry-After`) while the gateway tunnel is momentarily down
   * (the gateway buffers sends in memory, bounded per session).
   */
  async sendMessage(idOrName: string, request: SendMessageRequest): Promise<AgentSessionMessageAccepted> {
    const raw = (await this.client.request(
      `agent-sessions/${encodeURIComponent(idOrName)}/messages`,
      { method: "POST", body: request },
    )) as RawRecord;
    return {
      seq: rawNumber(raw, "seq") ?? 0,
      status: rawUnion<"accepted">(raw, "status") ?? ("" as "accepted"),
    };
  }

  /**
   * Reads chat history (GET `agent-sessions/{idOrName}/messages`), the
   * storage-backed cursor reader over the session's `chat.jsonl`. Exact
   * after exit; may lag by the sync window while the session runs (live
   * clients re-sync over the gateway WS instead). Page by passing the
   * previous page's `nextFromSeq` as {@link AgentSessionHistoryOptions.fromSeq}.
   */
  async history(
    idOrName: string,
    options: AgentSessionHistoryOptions = {},
  ): Promise<AgentSessionMessagesPage> {
    const raw = (await this.client.request(
      `agent-sessions/${encodeURIComponent(idOrName)}/messages`,
      {
        query: {
          fromSeq: options.fromSeq,
          limit: options.limit,
        },
      },
    )) as RawRecord;
    return mapMessagesPage(raw);
  }

  /**
   * Stops a session gracefully (POST `…/stop`): `terminating` → drain
   * (agent run aborted, state synced) → VM teardown, answered `202` with
   * `{ status: "terminating" }`. Idempotent — 409 only when the session is
   * already terminal.
   */
  async stop(idOrName: string): Promise<void> {
    await this.client.request(`agent-sessions/${encodeURIComponent(idOrName)}/stop`, {
      method: "POST",
    });
  }

  /**
   * Hard-deletes the session row and clears the session's area on its
   * volume (best-effort): `204` no body. Errors: 409 when the session is
   * not yet terminal — stop it first. The volume itself always persists.
   */
  async delete(idOrName: string): Promise<void> {
    await this.client.request(`agent-sessions/${encodeURIComponent(idOrName)}`, {
      method: "DELETE",
    });
  }

  /**
   * Usage summary derived from the linked internal job: VM run minutes
   * (idle included for serverless sessions), allocation seconds, estimated
   * and actual cost, instance class, and workspace storage GB-month. LLM
   * tokens are BYOK and never billed by Solti.
   */
  async usage(idOrName: string): Promise<AgentSessionUsage> {
    const raw = (await this.client.request(
      `agent-sessions/${encodeURIComponent(idOrName)}/usage`,
    )) as RawRecord;
    return mapSessionUsage(raw);
  }

  /** Whole-VM CPU/mem (and GPU, when present) series proxied from the linked job. */
  async metrics(idOrName: string): Promise<AgentSessionMetrics> {
    const raw = (await this.client.request(
      `agent-sessions/${encodeURIComponent(idOrName)}/metrics`,
    )) as RawRecord;
    return mapSessionMetrics(raw);
  }

  /**
   * Session-server runtime logs, proxied from the linked job's log stream
   * (same seq-cursor reader pattern as jobs — page via
   * {@link AgentSessionLogsOptions.fromSeq}/`lastSeq`).
   */
  async logs(idOrName: string, options: AgentSessionLogsOptions = {}): Promise<AgentSessionLogsPage> {
    const raw = (await this.client.request(
      `agent-sessions/${encodeURIComponent(idOrName)}/logs`,
      {
        query: {
          fromSeq: options.fromSeq,
          limit: options.limit,
        },
      },
    )) as RawRecord;
    return mapSessionLogs(raw);
  }
}
