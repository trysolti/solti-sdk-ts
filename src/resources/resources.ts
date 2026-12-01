/**
 * Resources resource — cloud resource discovery across the project's
 * connections (api spec §3.5, `GET /1/resources/storages|repositories|
 * virtual-machine-pools`; py/TS backfill of the Go reference surface,
 * change 118 WS8).
 *
 * Partial-failure semantics: a failing connection (invalid credentials,
 * permission denied) is skipped without failing the request. Every row
 * shares one shape discriminated by its `type` wire value (`storage` |
 * `repository` | `vm-pool`); snake_case response fields map to camelCase
 * (`connectionId`), and provider-specific extras (e.g. `provider_scope`)
 * pass through verbatim via the index signature.
 */

import type { SoltiClient } from "../client.js";
import { rawString, rawUnion, type RawRecord } from "./shared.js";

/** Platform discriminator on discovery rows (adds `docker` alongside the connection types). */
export type ResourcePlatform = "aws" | "gcp" | "azure" | "r2" | "github" | "docker";

/** Discriminator wire values of a discovered resource row. */
export type ResourceKind = "storage" | "repository" | "vm-pool";

/** One discovered cloud resource row (storage bucket, image repository, or VM pool). */
export interface ResourceData {
  /** Row discriminator (`storage` | `repository` | `vm-pool`). */
  type: ResourceKind;
  /** Unique resource identifier (e.g. `aws:bucket`, `ecr:ns/name`, `aws:account:123`). */
  id: string;
  /** Human-readable name. */
  name: string;
  /** Connection the resource belongs to (empty for Solti-managed platform pools). */
  connectionId: string;
  /** Provider type of the owning connection. */
  connectionType: ResourcePlatform;
  /** Platform discriminator (same value as `connectionType`). */
  platform: ResourcePlatform;
  /** Type-specific extra info (region, repository_uri, regions, …). */
  metadata: Record<string, unknown>;
  /** Remaining provider-specific fields (e.g. `provider_scope`) pass through verbatim. */
  [key: string]: unknown;
}

/** Maps a discovery row from the snake_case wire shape. */
export function mapResource(raw: RawRecord): ResourceData {
  const { connection_id: _connectionId, connection_type: _connectionType, metadata, ...rest } = raw;
  return {
    ...rest,
    type: rawUnion<ResourceKind>(raw, "type") ?? ("" as ResourceKind),
    id: rawString(raw, "id") ?? "",
    name: rawString(raw, "name") ?? "",
    connectionId: rawString(raw, "connection_id") ?? "",
    connectionType: rawUnion<ResourcePlatform>(raw, "connection_type") ?? ("" as ResourcePlatform),
    platform: rawUnion<ResourcePlatform>(raw, "platform") ?? ("" as ResourcePlatform),
    metadata:
      typeof metadata === "object" && metadata !== null && !Array.isArray(metadata)
        ? (metadata as Record<string, unknown>)
        : {},
  };
}

// The response envelope key differs per endpoint (`storages` / `repositories`
// / `virtual_machine_pools`); decoded generically like the Go SDK.
function envelopeItems(data: RawRecord): RawRecord[] {
  for (const key of ["storages", "repositories", "virtual_machine_pools"]) {
    const items = data[key];
    if (Array.isArray(items)) return items as RawRecord[];
  }
  return [];
}

export class ResourcesResource {
  constructor(private readonly client: SoltiClient) {}

  /**
   * Lists storages (AWS S3, GCP GCS, Azure Blob, Cloudflare R2) across the
   * active connections. Pass `connectionId` to filter to one connection.
   */
  async listStorages(connectionId?: string): Promise<ResourceData[]> {
    return this.list("storages", connectionId);
  }

  /**
   * Lists container image repositories (AWS ECR, GCP Artifact Registry,
   * Azure CR, GHCR, Docker Registry). Pass `connectionId` to filter to one
   * connection.
   */
  async listRepositories(connectionId?: string): Promise<ResourceData[]> {
    return this.list("repositories", connectionId);
  }

  /**
   * Lists virtual machine compute scopes — one resource per connection
   * scope, plus Solti-managed platform pools. Pass `connectionId` to filter
   * to one connection.
   */
  async listVMPools(connectionId?: string): Promise<ResourceData[]> {
    return this.list("virtual-machine-pools", connectionId);
  }

  private async list(path: string, connectionId?: string): Promise<ResourceData[]> {
    const data = (await this.client.request(`resources/${path}`, {
      query: { connection_id: connectionId },
    })) as RawRecord;
    return envelopeItems(data).map(mapResource);
  }
}
