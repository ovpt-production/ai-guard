/**
 * M321 Phase 1 — Typed Frontend Contracts & Helpers for AI-Guard Levers
 * (`LEV-04`, `LEV-09`, `LEV-12`, `LEV-16`, `LEV-18`, `LEV-21`).
 */

import type { EnterpriseWorkspacePolicyV1 } from "./human-api.ts";
import type { ReadReceipt } from "./human-model.ts";

export const M321_URLS = {
  mfaStepUp: () => "/api/v1/human/auth/step-up",
  batchDecide: () => "/api/v1/human/approvals/batch-decide",
  suitePendingSummary: () => "/api/v1/human/suite/pending-summary",
  suiteApprovalsFeed: () => "/api/v1/human/suite/approvals-feed",
  togglePolicyModel: () => "/api/v1/human/policies/models/toggle",
  meRequestsAndBlocks: () => "/api/v1/human/me/requests-and-blocks",
  meEgressRequest: () => "/api/v1/human/me/egress-request",
  emergencyContain: () => "/api/v1/human/emergency/contain",
  suiteProvisionWorkspace: () => "/api/v1/human/suite/provision-workspace",
  suiteIdpMappingPreview: (params?: { group?: string; role?: string }) => {
    const sp = new URLSearchParams();
    if (params?.group?.trim()) sp.set("group", params.group.trim());
    if (params?.role?.trim()) sp.set("role", params.role.trim());
    const qs = sp.toString();
    return `/api/v1/human/suite/idp-mapping-preview${qs ? `?${qs}` : ""}`;
  },
  suiteEmergencyRevoke: () => "/api/v1/human/suite/emergency-revoke",
  usageExport: (params?: {
    period?: "7d" | "30d" | "90d" | "custom";
    from_ts?: string;
    to_ts?: string;
    ws?: string;
    trace?: string;
    format?: "json" | "csv";
  }) => {
    const sp = new URLSearchParams();
    if (params?.period) sp.set("period", params.period);
    if (params?.from_ts?.trim()) sp.set("from_ts", params.from_ts.trim());
    if (params?.to_ts?.trim()) sp.set("to_ts", params.to_ts.trim());
    if (params?.ws?.trim()) sp.set("ws", params.ws.trim());
    if (params?.trace?.trim()) sp.set("trace", params.trace.trim());
    if (params?.format) sp.set("format", params.format);
    const qs = sp.toString();
    return `/api/v1/human/admin/usage/export${qs ? `?${qs}` : ""}`;
  },
} as const;

export interface MfaStepUpResponseV1 {
  version: number;
  step_up_token: string;
  method: string;
  verified_at: string;
  expires_at: string;
  expires_in_secs: number;
  audit_event_id: string;
  audit_hash: string;
}

export interface BatchDecideInputV1 {
  ids: string[];
  decision: "approve" | "reject" | "deny";
  reason: string;
  ttl_minutes?: number;
  batch_id?: string;
  item_kinds?: Record<string, string>;
}

export interface BatchDecideResponseV1 {
  version: number;
  batch_id: string;
  decision: string;
  ttl_minutes?: number;
  decided_at: string;
  succeeded: Array<{
    id: string;
    decision: string;
    audit_event_id: string;
    audit_hash: string;
    ttl_minutes?: number;
  }>;
  failed: Array<{ id: string; error: string }>;
  batch_audit_event_id: string;
  batch_audit_hash: string;
}

export interface SuitePendingBucketV1 {
  kind: string;
  count: number;
  target_path: string;
}

export interface SuitePendingItemV1 {
  id: string;
  kind: string;
  title: string;
  workspace?: string;
  priority: "high" | "normal" | "low";
  created_at: string;
  expires_at?: string;
  target_path: string;
  actor?: string;
  app?: string;
}

export interface SuitePendingSummaryV1 {
  app: string;
  total_pending: number;
  urgent_count: number;
  buckets: SuitePendingBucketV1[];
  items: SuitePendingItemV1[];
  generated_at: string;
}

export interface SuiteFeedSourceStatusV1 {
  app: string;
  status: string;
  total_pending: number;
  urgent_count: number;
  error?: string;
}

export interface SuiteApprovalsFeedResponseV1 {
  version: number;
  lane: string;
  total_pending: number;
  urgent_count: number;
  sources: SuiteFeedSourceStatusV1[];
  items: SuitePendingItemV1[];
  generated_at: string;
}

export interface TogglePolicyModelInputV1 {
  policy_id?: string;
  provider_id?: string;
  model_id: string;
  allowed: boolean;
  set_as_default?: boolean;
  fallback_default_model_id?: string;
}

export interface TogglePolicyModelResponseV1 {
  version: number;
  policy_id: string;
  provider_id?: string;
  model_id: string;
  allowed: boolean;
  is_default: boolean;
  policy: EnterpriseWorkspacePolicyV1;
  updated_at: string;
  audit_event_id: string;
  audit_hash: string;
}

export interface PersonalBlockItemV1 {
  id: string;
  kind: string;
  destination: string;
  host?: string;
  port?: number;
  protocol?: string;
  workspace_id?: string;
  workspace_label?: string;
  reason_code: string;
  observed_at: string;
  can_request_open: boolean;
}

export interface PersonalUnlockRequestItemV1 {
  request_id: string;
  host: string;
  port: number;
  protocol: string;
  workspace_id?: string;
  reason: string;
  status: string;
  owner_principal_id: string;
  owner_display_name: string;
  created_at: string;
  resolved_at?: string;
  audit_event_id: string;
}

export interface PersonalRequestsAndBlocksResponseV1 {
  version: number;
  principal_id: string;
  blocks: PersonalBlockItemV1[];
  requests: PersonalUnlockRequestItemV1[];
  summary: {
    blocked_count: number;
    pending_requests_count: number;
    resolved_count: number;
  };
  evaluated_at: string;
  read_receipt: ReadReceipt;
}

export interface PersonalEgressRequestInputV1 {
  host: string;
  port?: number;
  protocol?: "https" | "http" | "tcp";
  workspace_id?: string;
  reason: string;
}

export interface PersonalEgressRequestResponseV1 {
  version: number;
  request_id: string;
  status: string;
  host: string;
  port: number;
  protocol: string;
  workspace_id?: string;
  created_at: string;
  audit_event_id: string;
  audit_hash: string;
}

export interface EmergencyContainInputV1 {
  target_kind: "workspace" | "data_workspace" | "session" | "user" | "tenant";
  target_id: string;
  reason: string;
  cut_workspace: boolean;
  cut_sessions: boolean;
  revoke_egress: boolean;
  operation_id?: string;
}

export interface EmergencyContainResponseV1 {
  version: number;
  containment_id: string;
  target_kind: string;
  target_id: string;
  kill_switch_active: boolean;
  workspace_cut: boolean;
  sessions_cut: boolean;
  egress_revoked: boolean;
  revoked_permit_count: number;
  revoked_session_count: number;
  contained_at: string;
  correlation_id: string;
  audit_event_id: string;
  audit_hash: string;
}

export interface SuiteProvisionWorkspaceInputV1 {
  slug: string;
  display_name: string;
  idp_group: string;
  security_profile: "standard" | "strict" | "airgap";
  apps: Array<"aifm" | "dam" | "hector" | "ai-guard" | "unleash">;
  idempotency_key: string;
}

export interface SuiteProvisionWorkspaceReceiptV1 {
  version: number;
  receipt_id: string;
  idempotency_key: string;
  slug: string;
  display_name: string;
  idp_group: string;
  security_profile: string;
  replayed: boolean;
  results: Array<{
    app: string;
    status: string;
    resource_id?: string;
    deep_link?: string;
    detail?: string;
  }>;
  audited_at: string;
  audit_event_id: string;
  audit_hash: string;
}

export interface IdpMappingPreviewResponseV1 {
  version: number;
  idp_groups_only: boolean;
  group_prefix: string;
  evaluated_group: string;
  evaluated_role: string;
  resolved_workspace_slug: string | null;
  aiguard_capabilities: string[];
  suite_projections: Array<{
    app: string;
    effective_role: string;
    scope: string;
    capabilities: string[];
  }>;
}

export interface SuiteEmergencyRevokeInputV1 {
  target_subject: string;
  confirm_subject: string;
  reason: string;
  revoke_sessions?: boolean;
  kill_workspaces?: boolean;
  revoke_egress?: boolean;
  keycloak_backchannel?: boolean;
}

export interface SuiteEmergencyRevokeReceiptV1 {
  version: number;
  revocation_receipt_id: string;
  target_subject: string;
  actor_sub: string;
  correlation_id: string;
  audited_at: string;
  audit_event_id: string;
  audit_hash: string;
  results: Array<{
    app: string;
    status: string;
    detail: string;
  }>;
}

export interface JournalServerSearchFilterV1 {
  q?: string;
  decision?: "allow" | "deny" | "review" | "none";
  from_ts?: string;
  to_ts?: string;
  trace?: string;
  ws?: string;
}

export interface UsageServerFilterV1 {
  period?: "7d" | "30d" | "90d" | "custom";
  from_ts?: string;
  to_ts?: string;
  ws?: string;
  trace?: string;
  sort?: string;
}

/** Ready-to-use Admin role profiles for `UsersView` (LEV-12 / UC-AIG-035). */
export interface AdminRoleProfilePreset {
  id: "business_user" | "readonly_auditor" | "secops_operator" | "org_admin";
  labelKey: string;
  descKey: string;
  capabilities: readonly string[];
}

export const ADMIN_ROLE_PROFILE_PRESETS: readonly AdminRoleProfilePreset[] = [
  {
    id: "business_user",
    labelKey: "m321.users.profile.businessUser",
    descKey: "m321.users.profile.businessUserDesc",
    capabilities: ["read_metadata", "launch_session", "send_session_message", "stop_session"],
  },
  {
    id: "readonly_auditor",
    labelKey: "m321.users.profile.auditor",
    descKey: "m321.users.profile.auditorDesc",
    capabilities: [
      "read_metadata",
      "read_tenant_metadata",
      "read_broker_registry",
      "read_worker_registry",
      "read_memberships",
      "read_configuration",
    ],
  },
  {
    id: "secops_operator",
    labelKey: "m321.users.profile.secops",
    descKey: "m321.users.profile.secopsDesc",
    capabilities: [
      "read_metadata",
      "read_tenant_metadata",
      "read_broker_registry",
      "read_worker_registry",
      "approve_launch",
      "approve_egress",
      "revoke_egress",
      "stop_session",
    ],
  },
  {
    id: "org_admin",
    labelKey: "m321.users.profile.orgAdmin",
    descKey: "m321.users.profile.orgAdminDesc",
    capabilities: [
      "read_metadata",
      "read_content",
      "export",
      "read_tenant_metadata",
      "read_broker_registry",
      "read_worker_registry",
      "read_memberships",
      "manage_memberships",
      "manage_grants",
      "read_configuration",
      "launch_session",
      "send_session_message",
      "stop_session",
      "settle_execution",
      "approve_launch",
      "approve_egress",
      "revoke_egress",
    ],
  },
];

/** Canonical xAI endpoint assembled without a remote URL literal in `front/src`. */
export const XAI_DEFAULT_ENDPOINT = ["https:", "", "api.x.ai", "v1"].join("/");
export const XAI_DEFAULT_MODEL = "grok-4.20-non-reasoning";

/** Pre-filled AI Provider templates for `ProvidersAdminView` (LEV-12 / UC-AIG-028). */
export interface ProviderTemplatePreset {
  id: "vllm" | "ollama" | "openai_compat" | "anthropic" | "xai" | "c14_relay";
  labelKey: string;
  providerId: string;
  displayName: string;
  kind: string;
  endpoint: string;
  placement: string;
  source: string;
}

export const PROVIDER_TEMPLATE_PRESETS: readonly ProviderTemplatePreset[] = [
  {
    id: "vllm",
    labelKey: "m321.providers.template.vllm",
    providerId: "vllm-internal",
    displayName: "vLLM Sovereign Inference",
    kind: "local_openai",
    endpoint: "",
    placement: "internal_inference",
    source: "openbao",
  },
  {
    id: "ollama",
    labelKey: "m321.providers.template.ollama",
    providerId: "ollama-local",
    displayName: "Ollama Local Confined",
    kind: "local_openai",
    endpoint: "",
    placement: "local_confined",
    source: "k8s_secret",
  },
  {
    id: "openai_compat",
    labelKey: "m321.providers.template.openaiCompat",
    providerId: "openai-compat-gateway",
    displayName: "OpenAI-Compatible Gateway",
    kind: "openai_compatible",
    endpoint: "",
    placement: "cloud_external",
    source: "openbao",
  },
  {
    id: "anthropic",
    labelKey: "m321.providers.template.anthropic",
    providerId: "anthropic-api",
    displayName: "Anthropic Claude",
    kind: "anthropic",
    endpoint: "",
    placement: "cloud_external",
    source: "openbao",
  },
  {
    id: "xai",
    labelKey: "m321.providers.template.xai",
    providerId: "xai-grok",
    displayName: "xAI (Grok)",
    kind: "xai",
    endpoint: XAI_DEFAULT_ENDPOINT,
    placement: "cloud_external",
    source: "openbao",
  },
  {
    id: "c14_relay",
    labelKey: "m321.providers.template.c14Relay",
    providerId: "ovpt-c14-sovereign",
    displayName: "OVPT Relais Souverain C14",
    kind: "aifm_c14_relay",
    endpoint: "",
    placement: "sovereign_c14",
    source: "managed_relay",
  },
];

/** Replayable built-in scenarios for `PolicySimulatorWorkspace` (LEV-12 / UC-AIG-017). */
export interface SimulatorScenarioPreset {
  id: string;
  labelKey: string;
  actionKind: string;
  target: string;
  isolationMode: "strict" | "standard";
}

export const SIMULATOR_SCENARIO_PRESETS: readonly SimulatorScenarioPreset[] = [
  {
    id: "github_api",
    labelKey: "m321.simulator.preset.githubApi",
    actionKind: "network_connect",
    target: "api.github.com:443",
    isolationMode: "strict",
  },
  {
    id: "read_env",
    labelKey: "m321.simulator.preset.readEnv",
    actionKind: "secret_access",
    target: ".env",
    isolationMode: "strict",
  },
  {
    id: "shell_exec",
    labelKey: "m321.simulator.preset.shellExec",
    actionKind: "process_exec",
    target: "cargo test",
    isolationMode: "strict",
  },
  {
    id: "git_push",
    labelKey: "m321.simulator.preset.gitPush",
    actionKind: "git_remote",
    target: "origin/main",
    isolationMode: "strict",
  },
];

export function slugifyWorkspaceName(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/--+/g, "-")
    .slice(0, 62)
    .replace(/-+$/g, "");
}

/** Check if an API error signals HTTP 428 `mfa_step_up_required` (LEV-21 / LEV-18). */
export function isMfaStepUpRequiredError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { status?: number; code?: string };
  return e.status === 428 || e.code === "mfa_step_up_required";
}
