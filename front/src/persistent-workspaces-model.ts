import { HumanContractError, object, uuid, type HumanContext } from "./human-model.ts";
import { can } from "./access-model.ts";
import { getLocaleDefinition, translateMessage } from "./i18n/locales/index.ts";

export type PersistentWorkspaceStateV1 =
  | "PROVISIONING"
  | "RUNNING"
  | "PAUSED"
  | "STOPPED"
  | "KILLED"
  | "ERROR";

export type PersistentWorkspaceRuntimeKindV1 = "docker" | "kubernetes";

export interface PersistentWorkspaceResourcesV1 {
  cpu_millicores: number;
  memory_mib: number;
  storage_gib: number;
  storage_mib?: number;
  pids_limit: number;
}

export interface PersistentWorkspaceRecordV1 {
  schema_version: string;
  workspace_id: string;
  installation_id: string;
  tenant_id: string;
  data_workspace_id?: string;
  data_workspace_slug?: string;
  owner_principal_id: string;
  owner_display_name: string;
  label: string;
  state: PersistentWorkspaceStateV1;
  generation: number;
  runtime_kind: PersistentWorkspaceRuntimeKindV1;
  image_digest: string;
  image_ref: string;
  volume_name: string;
  workload_name: string;
  ui_base_path: string;
  ui_origin?: string;
  resources: PersistentWorkspaceResourcesV1;
  idle_sleep_secs: number;
  ttl_secs: number;
  latest_checkpoint_sha256?: string;
  latest_checkpoint_bytes?: number;
  storage_bytes_used: number;
  created_at: number;
  updated_at: number;
  last_active_at: number;
  expires_at: number;
  killed_at?: number;
  kill_reason?: string;
}

export interface PersistentWorkspaceDeleteResponseV1 {
  schema_version: string;
  workspace_id: string;
  state: PersistentWorkspaceStateV1;
  volume_removed: boolean;
  volume_erasure_status?: "deleted" | "retained_or_purge_pending" | "not_requested";
  ui_sessions_revoked: number;
}

export interface DataWorkspaceKillSwitchResponseV1 {
  schema_version: string;
  tenant_id: string;
  data_workspace_id: string;
  revocation_id: string;
  revoked_mission_ids: string[];
  affected_operation_ids: string[];
  killed_persistent_workspace_ids: string[];
  ui_sessions_revoked: number;
  cleanup_confirmed: boolean;
}

const STATES = new Set<PersistentWorkspaceStateV1>([
  "PROVISIONING",
  "RUNNING",
  "PAUSED",
  "STOPPED",
  "KILLED",
  "ERROR",
]);

const RUNTIMES = new Set<PersistentWorkspaceRuntimeKindV1>(["docker", "kubernetes"]);

export interface PersistentWorkspaceUiTicketResponseV1 {
  schema_version: string;
  workspace_id: string;
  ticket: string;
  expires_at: number;
  exchange_path?: string;
  ui_base_path: string;
  ui_origin?: string;
}

export const persistentWorkspaceUrls = {
  list: (dataWorkspaceId?: string) => {
    if (dataWorkspaceId !== undefined) {
      if (!uuid(dataWorkspaceId)) throw new HumanContractError();
      return `/api/v1/human/persistent-workspaces?data_workspace_id=${dataWorkspaceId}`;
    }
    return "/api/v1/human/persistent-workspaces";
  },
  ensurePersonal: () => "/api/v1/human/persistent-workspaces",
  action: (workspaceId: string, action: "pause" | "kill" | "ui-ticket") => {
    if (!uuid(workspaceId)) throw new HumanContractError();
    return `/api/v1/human/persistent-workspaces/${workspaceId}/${action}`;
  },
  killDataWorkspace: (dataWorkspaceId: string) => {
    if (!uuid(dataWorkspaceId)) throw new HumanContractError();
    return `/api/v1/human/data-workspaces/${dataWorkspaceId}/kill-switch`;
  },
};

function parseOptionalUiOrigin(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new HumanContractError();
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new HumanContractError();
  }
  const isLoopback =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "[::1]";
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) ||
    value.replace(/\/$/, "") !== parsed.origin
  ) {
    throw new HumanContractError();
  }
  return parsed.origin;
}

export function parsePersistentWorkspaceRecord(value: unknown): PersistentWorkspaceRecordV1 {
  if (!object(value)) throw new HumanContractError();
  if (
    value.schema_version !== "aifm.persistent-workspace.v1" ||
    typeof value.workspace_id !== "string" ||
    !uuid(value.workspace_id) ||
    typeof value.installation_id !== "string" ||
    !uuid(value.installation_id) ||
    typeof value.tenant_id !== "string" ||
    !uuid(value.tenant_id) ||
    typeof value.owner_principal_id !== "string" ||
    typeof value.owner_display_name !== "string" ||
    typeof value.label !== "string" ||
    typeof value.state !== "string" ||
    !STATES.has(value.state as PersistentWorkspaceStateV1) ||
    typeof value.generation !== "number" ||
    typeof value.runtime_kind !== "string" ||
    !RUNTIMES.has(value.runtime_kind as PersistentWorkspaceRuntimeKindV1) ||
    typeof value.image_digest !== "string" ||
    typeof value.image_ref !== "string" ||
    typeof value.volume_name !== "string" ||
    typeof value.workload_name !== "string" ||
    typeof value.ui_base_path !== "string" ||
    !object(value.resources) ||
    typeof value.resources.cpu_millicores !== "number" ||
    typeof value.resources.memory_mib !== "number" ||
    typeof value.resources.storage_gib !== "number" ||
    typeof value.resources.pids_limit !== "number" ||
    typeof value.idle_sleep_secs !== "number" ||
    typeof value.ttl_secs !== "number" ||
    typeof value.storage_bytes_used !== "number" ||
    typeof value.created_at !== "number" ||
    typeof value.updated_at !== "number" ||
    typeof value.last_active_at !== "number" ||
    typeof value.expires_at !== "number"
  ) {
    throw new HumanContractError();
  }
  return {
    schema_version: value.schema_version,
    workspace_id: value.workspace_id,
    installation_id: value.installation_id,
    tenant_id: value.tenant_id,
    data_workspace_id:
      typeof value.data_workspace_id === "string" && uuid(value.data_workspace_id)
        ? value.data_workspace_id
        : undefined,
    data_workspace_slug:
      typeof value.data_workspace_slug === "string" && value.data_workspace_slug.length <= 64
        ? value.data_workspace_slug
        : undefined,
    owner_principal_id: value.owner_principal_id,
    owner_display_name: value.owner_display_name,
    label: value.label,
    state: value.state as PersistentWorkspaceStateV1,
    generation: value.generation,
    runtime_kind: value.runtime_kind as PersistentWorkspaceRuntimeKindV1,
    image_digest: value.image_digest,
    image_ref: value.image_ref,
    volume_name: value.volume_name,
    workload_name: value.workload_name,
    ui_base_path: value.ui_base_path,
    ui_origin: parseOptionalUiOrigin(value.ui_origin),
    resources: {
      cpu_millicores: value.resources.cpu_millicores,
      memory_mib: value.resources.memory_mib,
      storage_gib: value.resources.storage_gib,
      ...(typeof value.resources.storage_mib === "number" && value.resources.storage_mib > 0
        ? { storage_mib: value.resources.storage_mib }
        : {}),
      pids_limit: value.resources.pids_limit,
    },
    idle_sleep_secs: value.idle_sleep_secs,
    ttl_secs: value.ttl_secs,
    latest_checkpoint_sha256:
      typeof value.latest_checkpoint_sha256 === "string"
        ? value.latest_checkpoint_sha256
        : undefined,
    latest_checkpoint_bytes:
      typeof value.latest_checkpoint_bytes === "number"
        ? value.latest_checkpoint_bytes
        : undefined,
    storage_bytes_used: value.storage_bytes_used,
    created_at: value.created_at,
    updated_at: value.updated_at,
    last_active_at: value.last_active_at,
    expires_at: value.expires_at,
    killed_at: typeof value.killed_at === "number" ? value.killed_at : undefined,
    kill_reason: typeof value.kill_reason === "string" ? value.kill_reason : undefined,
  };
}

export function parsePersistentWorkspaceList(value: unknown): PersistentWorkspaceRecordV1[] {
  if (!object(value) || value.schema_version !== "aifm.persistent-workspace.v1" || !Array.isArray(value.items)) {
    throw new HumanContractError();
  }
  return value.items.map(parsePersistentWorkspaceRecord);
}

export function parsePersistentWorkspaceDeleteResponse(
  value: unknown,
): PersistentWorkspaceDeleteResponseV1 {
  if (
    !object(value) ||
    value.schema_version !== "aifm.persistent-workspace.v1" ||
    typeof value.workspace_id !== "string" ||
    !uuid(value.workspace_id) ||
    typeof value.state !== "string" ||
    !STATES.has(value.state as PersistentWorkspaceStateV1) ||
    typeof value.volume_removed !== "boolean" ||
    typeof value.ui_sessions_revoked !== "number"
  ) {
    throw new HumanContractError();
  }
  const erasureStatus =
    value.volume_erasure_status === "deleted" ||
    value.volume_erasure_status === "retained_or_purge_pending" ||
    value.volume_erasure_status === "not_requested"
      ? value.volume_erasure_status
      : undefined;
  return {
    schema_version: value.schema_version,
    workspace_id: value.workspace_id,
    state: value.state as PersistentWorkspaceStateV1,
    volume_removed: value.volume_removed,
    volume_erasure_status: erasureStatus,
    ui_sessions_revoked: value.ui_sessions_revoked,
  };
}

export function parseDataWorkspaceKillSwitchResponse(
  value: unknown,
): DataWorkspaceKillSwitchResponseV1 {
  if (
    !object(value) ||
    value.schema_version !== "ai-guard.data-workspace-kill-switch.v1" ||
    typeof value.tenant_id !== "string" ||
    !uuid(value.tenant_id) ||
    typeof value.data_workspace_id !== "string" ||
    !uuid(value.data_workspace_id) ||
    typeof value.revocation_id !== "string" ||
    !Array.isArray(value.revoked_mission_ids) ||
    !Array.isArray(value.affected_operation_ids) ||
    !Array.isArray(value.killed_persistent_workspace_ids) ||
    typeof value.ui_sessions_revoked !== "number" ||
    typeof value.cleanup_confirmed !== "boolean"
  ) {
    throw new HumanContractError();
  }
  return {
    schema_version: value.schema_version,
    tenant_id: value.tenant_id,
    data_workspace_id: value.data_workspace_id,
    revocation_id: value.revocation_id,
    revoked_mission_ids: value.revoked_mission_ids.filter((id): id is string => typeof id === "string"),
    affected_operation_ids: value.affected_operation_ids.filter((id): id is string => typeof id === "string"),
    killed_persistent_workspace_ids: value.killed_persistent_workspace_ids.filter(
      (id): id is string => typeof id === "string",
    ),
    ui_sessions_revoked: value.ui_sessions_revoked,
    cleanup_confirmed: value.cleanup_confirmed,
  };
}

export function isSafeWorkspaceAuthPath(
  value: unknown,
  suffix: "/_auth/exchange" | "/_auth/launch",
): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("/ui-proxy/workspaces/") &&
    value.endsWith(suffix) &&
    !/[?#\\]/.test(value) &&
    !value.includes("..")
  );
}

export function parsePersistentWorkspaceUiTicketResponse(
  value: unknown,
): PersistentWorkspaceUiTicketResponseV1 {
  if (
    !object(value) ||
    value.schema_version !== "aifm.persistent-workspace.v1" ||
    typeof value.workspace_id !== "string" ||
    !uuid(value.workspace_id) ||
    typeof value.ticket !== "string" ||
    value.ticket.length === 0 ||
    typeof value.expires_at !== "number" ||
    (value.exchange_path !== undefined &&
      value.exchange_path !== null &&
      !isSafeWorkspaceAuthPath(value.exchange_path, "/_auth/exchange")) ||
    typeof value.ui_base_path !== "string" ||
    !value.ui_base_path.startsWith("/ui-proxy/workspaces/")
  ) {
    throw new HumanContractError();
  }
  const ui_origin = parseOptionalUiOrigin(value.ui_origin);
  const exchange_path =
    typeof value.exchange_path === "string" ? value.exchange_path : undefined;
  return {
    schema_version: value.schema_version,
    workspace_id: value.workspace_id,
    ticket: value.ticket,
    expires_at: value.expires_at,
    ...(exchange_path ? { exchange_path } : {}),
    ui_base_path: value.ui_base_path,
    ...(ui_origin ? { ui_origin } : {}),
  };
}

/**
 * Unified PVC storage capacity formatter (AUI-3833):
 * Always prioritizes fine-grained `storage_mib` (matching Rust `storage_quantity()` / `storage_mib_effective()`)
 * and falls back to `storage_gib` only when `storage_mib` is absent or non-positive.
 */
export function formatWorkspaceStorageCapacity(
  resources: Pick<PersistentWorkspaceResourcesV1, "storage_gib" | "storage_mib">,
  locale: "fr" | "en" = "en",
  topLevelStorageMib?: number,
): string {
  const mib =
    typeof resources.storage_mib === "number" && Number.isFinite(resources.storage_mib) && resources.storage_mib > 0
      ? resources.storage_mib
      : typeof topLevelStorageMib === "number" && Number.isFinite(topLevelStorageMib) && topLevelStorageMib > 0
        ? topLevelStorageMib
        : undefined;
  if (mib !== undefined) {
    return `${mib} ${translateMessage(locale, "PersistentSessionWizardModal.mib_d9e091")}`;
  }
  return `${resources.storage_gib} ${translateMessage(locale, "persistent.workspaces.model.gib_ca0ce6")}`;
}

export function formatWorkspaceResourcesSummary(
  resources: PersistentWorkspaceResourcesV1,
  locale: "fr" | "en" = "en",
): string {
  const cpu = (resources.cpu_millicores / 1000).toLocaleString(getLocaleDefinition(locale).intlTag, {
    useGrouping: false, maximumFractionDigits: 3,
  });
  const gib = translateMessage(locale, "persistent.workspaces.model.gib_ca0ce6");
  const ram = resources.memory_mib % 1024 === 0
    ? `${resources.memory_mib / 1024} ${gib}`
    : `${resources.memory_mib} ${translateMessage(locale, "PersistentSessionWizardModal.mib_d9e091")}`;
  const storage = formatWorkspaceStorageCapacity(resources, locale);
  return `${cpu} vCPU · ${ram} · ${storage}`;
}

/**
 * Administration write access derived strictly from the Rust operation catalogue (`context.operations`,
 * never searching `context.capabilities`, per `source-boundary.test.mjs`).
 * Returns false for read-only auditors and `egress_grant_approve`-only contexts (AUI-3562 / AUI-3563).
 */
export function canAdminWritePersistentWorkspace(context: HumanContext | null | undefined): boolean {
  if (!context || context.mode !== "administration") return false;
  return can(context, "memberships_manage") || can(context, "grants_manage");
}

/**
 * Shared availability check for `POST /api/v1/human/persistent-workspaces/{id}/sync-skills` (AUI-3562).
 * Prefers the authoritative server-computed `serverCanSyncSkills` flag when available; otherwise derives
 * strictly from `context.operations` (never `context.capabilities`, never `egress_grant_approve` alone).
 */
export function canSyncPersistentWorkspaceSkills(
  context: HumanContext | null | undefined,
  serverCanSyncSkills?: boolean,
): boolean {
  if (typeof serverCanSyncSkills === "boolean") return serverCanSyncSkills;
  if (!context) return false;
  if (context.mode === "administration") {
    return canAdminWritePersistentWorkspace(context);
  }
  return can(context, "session_launch") || can(context, "session_message_send");
}

/**
 * Shared availability check for `POST /api/v1/human/persistent-workspaces/{id}/start` (AUI-3563).
 * Personal owners may wake their own workspace; read-only administration contexts (e.g. Auditor) cannot.
 */
export function canStartPersistentWorkspace(
  context: HumanContext | null | undefined,
  serverCanStart?: boolean,
): boolean {
  if (typeof serverCanStart === "boolean") return serverCanStart;
  if (!context) return false;
  if (context.mode === "administration") {
    return canAdminWritePersistentWorkspace(context);
  }
  return true;
}

/** True when a workspace's validity deadline (`expires_at`, Unix seconds) has passed (AUI-3832). */
export function isPersistentWorkspaceExpired(
  ws: { expires_at?: number },
  nowMs = Date.now(),
): boolean {
  return (
    typeof ws.expires_at === "number" &&
    Number.isFinite(ws.expires_at) &&
    ws.expires_at > 0 &&
    nowMs >= ws.expires_at * 1000
  );
}

/** Pick the best active, non-KILLED, non-expired personal workspace suitable for direct Unleash handoff (prefers RUNNING). */
export function pickOpenablePersonalWorkspace<
  T extends Pick<PersistentWorkspaceRecordV1, "state" | "expires_at">,
>(items: readonly T[], nowMs = Date.now()): T | null {
  const openable = items.filter((ws) => ws.state !== "KILLED" && !isPersistentWorkspaceExpired(ws, nowMs));
  return openable.find((ws) => ws.state === "RUNNING") ?? openable[0] ?? null;
}

export type SkillsSyncReceiptKind =
  | "scheduled_for_running_workspace"
  | "queued_for_next_start"
  | "request_recorded";

/** Classify the honest receipt status returned by `syncPersistentWorkspaceSkills` (AUI-3225). */
export function classifySkillsSyncStatus(status: string): SkillsSyncReceiptKind {
  if (status === "scheduled_for_running_workspace") return "scheduled_for_running_workspace";
  if (status === "queued_for_next_start") return "queued_for_next_start";
  return "request_recorded";
}

export interface PersonalSessionCapabilities {
  canLaunch: boolean;
  canMessage: boolean;
  canView: boolean;
  hasAnySessionAccess: boolean;
}

/**
 * Personal-mode session access derived strictly from the Rust operation catalogue (AUI-3214).
 * Never derives permissions from administration mode or hardcoded role names.
 */
export function personalSessionCapabilities(context: HumanContext | null): PersonalSessionCapabilities {
  if (!context || context.mode !== "personal") {
    return { canLaunch: false, canMessage: false, canView: false, hasAnySessionAccess: false };
  }
  const canLaunch = can(context, "session_launch_prepare") || can(context, "session_launch");
  const canMessage = can(context, "session_message_send");
  const canView =
    can(context, "resources_read") ||
    can(context, "session_messages_read") ||
    can(context, "session_attribution_read");
  return {
    canLaunch,
    canMessage,
    canView,
    hasAnySessionAccess: canLaunch || canMessage || canView,
  };
}
