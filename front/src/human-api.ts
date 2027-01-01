import { parseJournalTrends, trendsUrl, type TrendWindow } from "./journal-trends-model.ts";
import { createSseParser } from "./sse.ts";
import { registrySearchUrl, OWNED_WORKER_PROFILE, HumanContractError, boundedText, humanWorkersUrl, humanRecentEventsUrl, humanUrl, object, opaque, parseHumanWorkerPage, parseHumanEventPage, parseHumanIdentity, parseHumanRecentEventPage, parseResourcePage, uuid } from "./human-model.ts";
import type { HumanContext, HumanEventPage, HumanIdentity, HumanOperation, HumanRecentEventPage, HumanSelection, Principal, ReadReceipt, ResourceRef } from "./human-model.ts";
import { humanOwnedBrokersUrl, parseHumanOwnedBrokerPage } from "./human-owned-brokers.ts";
import { SUMMARY_PAGE_BYTES, humanSummaryUrl, parseHumanSummary, type HumanSummary, type SummaryWindow } from "./summary-model.ts";
import { ADMIN_PAGE_BYTES, adminUrls, grantChangeBody, membershipChangeBody, parseGrantChangeReceipt, parseHumanConfiguration, parseHumanGrant, parseHumanIntegrity, parseHumanQuota,
  parseMembershipChangeReceipt, parseMembershipPage, parseUsagePage, type GrantChange, type GrantChangeReceipt, type HumanAuditIntegrity, type HumanConfiguration, type HumanGrant,
  type HumanQuota, type MembershipChange, type MembershipChangeReceipt, type MembershipPage, type UsagePage, type UsagePageSize } from "./admin-model.ts";
import { OPERATION_FACTS, access, availabilityText } from "./access-model.ts";
import { exactTargetRevision, parseSessionLaunchReceipt, parseSessionPrepareReceipt, parseSessionTargets, sessionLaunchBody, sessionLaunchUrls, sessionPrepareBody,
  type SessionLaunchReceipt, type SessionLaunchRequest, type SessionPrepareReceipt, type SessionPrepareRequest } from "./session-launch-model.ts";
import { parseSessionConversation, parseSessionMessageReceipt, sessionMessageAvailable, sessionMessageBody, sessionMessageUrls,
  type SessionConversationViewV1, type SessionMessageReceipt, type SessionMessageRequest } from "./session-message-model.ts";
import { parseSessionStopReceipt, sessionStopBody, sessionStopUrl, type SessionStopReceipt } from "./session-stop-model.ts";
import {
  approvalDecisionBody,
  approvalUrls,
  isValidApprovalId,
  egressInspectBody,
  egressReplaceBody,
  egressRevokeBody,
  egressUrls,
  guardTelemetryUrl,
  parseApprovalDecisionReceipt,
  parseEgressPolicies,
  parseEgressPolicyInspection,
  parseEgressPolicyReceipt,
  parseGuardTelemetry,
  parsePendingApprovals,
  type ApprovalDecisionAction,
  type ApprovalDecisionReceipt,
  type EgressPolicyInspectionV1,
  type EgressPolicyPage,
  type EgressPolicyReceiptV1,
  type EgressPolicySelectorV1,
  type EgressReplacePolicyRequestV1,
  type EgressRevokePolicyRequestV1,
  type GuardTelemetry,
  type GuardTelemetryWindow,
  type PendingApprovalPage,
} from "./guard-telemetry-model.ts";
import {
  egressKeepDeniedBody,
  egressKeepDeniedUrl,
  egressSimulateBody,
  humanEgressUrls,
  parseEgressAttempts,
  parseEgressCoverage,
  parseEgressGrants,
  parseEgressKeepDeniedReceipt,
  parseEgressSimulateResult,
  parseEgressSummary,
  type EgressAttemptsPageV1,
  type EgressAttemptsQueryV1,
  type EgressCoverageV1,
  type EgressGrantsPageV1,
  type EgressGrantsQueryV1,
  type EgressKeepDeniedReceiptV1,
  type EgressSimulateRequestV1,
  type EgressSimulateResultV1,
  type EgressSummaryV1,
} from "./egress-model.ts";
import {
  capabilitiesUrls,
  parseHumanCapabilities,
  parsePolicyExplanationResult,
  parsePolicySimulationResult,
  policyExplainBody,
  policySimulateBody,
  type HumanCapabilitiesV1,
  type PolicyExplainRequestV1,
  type PolicyExplanationResultV1,
  type PolicySimulateRequestV1,
  type PolicySimulationResultV1,
} from "./capabilities-model.ts";
import {
  parsePersistentSessionCheckpoint,
  parsePersistentSessionExecResult,
  parsePersistentSessionList,
  parsePersistentSessionPage,
  parsePersistentSessionRecord,
  parsePersistentSessionRevocationOutcome,
  persistentSessionCreateBody,
  persistentSessionExecBody,
  persistentSessionUrls,
  type PersistentSessionCheckpointReceiptV1,
  type PersistentSessionCreateInputV1,
  type PersistentSessionExecResultV1,
  type PersistentSessionPageQueryV2,
  type PersistentSessionPageResponseV2,
  type PersistentSessionRecordV1,
  type PersistentSessionRevocationOutcomeV1,
} from "./persistent-sessions-model.ts";
import {
  ephemeralSandboxUrls,
  parseEphemeralSandboxList,
  parseEphemeralSandboxView,
  type EphemeralSandboxListResponseV1,
  type EphemeralSandboxViewV1,
} from "./ephemeral-sandboxes-model.ts";
import {
  isSafeWorkspaceAuthPath,
  parseDataWorkspaceKillSwitchResponse,
  parsePersistentWorkspaceDeleteResponse,
  parsePersistentWorkspaceList,
  parsePersistentWorkspaceRecord,
  parsePersistentWorkspaceUiTicketResponse,
  persistentWorkspaceUrls,
  type DataWorkspaceKillSwitchResponseV1,
  type PersistentWorkspaceDeleteResponseV1,
  type PersistentWorkspaceRecordV1,
  type PersistentWorkspaceStateV1,
  type PersistentWorkspaceUiTicketResponseV1,
} from "./persistent-workspaces-model.ts";
import {
  M321_URLS,
  type BatchDecideInputV1,
  type BatchDecideResponseV1,
  type EmergencyContainInputV1,
  type EmergencyContainResponseV1,
  type IdpMappingPreviewResponseV1,
  type JournalServerSearchFilterV1,
  type MfaStepUpResponseV1,
  type PersonalEgressRequestInputV1,
  type PersonalEgressRequestResponseV1,
  type PersonalRequestsAndBlocksResponseV1,
  type SuiteApprovalsFeedResponseV1,
  type SuiteEmergencyRevokeInputV1,
  type SuiteEmergencyRevokeReceiptV1,
  type SuitePendingSummaryV1,
  type SuiteProvisionWorkspaceInputV1,
  type SuiteProvisionWorkspaceReceiptV1,
  type TogglePolicyModelInputV1,
  type TogglePolicyModelResponseV1,
  type UsageServerFilterV1,
} from "./m321-suite-model.ts";

export interface PersistentWorkspaceReadinessV1 {
  state: PersistentWorkspaceStateV1;
  ready: boolean;
  stage: string;
  /** True when workspace validity (expires_at) has passed and wake/start cannot succeed (AUI-3832). */
  expired?: boolean;
  /** True when a lifecycle transition (provisioning/start) is actively running (AUI-3564). */
  transition_active?: boolean;
}

export interface PersistentWorkspaceSkillsSyncResponseV1 {
  schema_version: string;
  workspace_id: string;
  status: string;
  aifm_skills_url: string;
  synced_at: string;
  audit_seq: number;
  audit_hash: string;
}

export interface PersistentWorkspaceUiTicketWithLaunchV1 extends PersistentWorkspaceUiTicketResponseV1 {
  launch_path?: string;
  data_workspace_id?: string;
  data_workspace_slug?: string;
}

export interface EnterpriseProviderRecordV1 {
  id: string;
  display_name: string;
  provider_kind: string;
  endpoint: string;
  placement_class: string;
  enabled: boolean;
  source: string;
  secret_status: string;
  secret_ref?: string;
  secret_fingerprint?: string;
  health: string;
  updated_at: string;
  updated_by?: string;
}

export interface EnterpriseProvidersListResponseV1 {
  version: number;
  tenant_id: string;
  can_manage: boolean;
  evaluated_at: string;
  items: EnterpriseProviderRecordV1[];
  read_receipt: ReadReceipt;
}

export interface CreateEnterpriseProviderInputV1 {
  id: string;
  display_name: string;
  provider_kind: string;
  endpoint: string;
  placement_class?: string;
  enabled?: boolean;
  source?: string;
  secret_ref?: string;
  api_key_write_only?: string;
}

export interface PatchEnterpriseProviderInputV1 {
  display_name?: string;
  provider_kind?: string;
  endpoint?: string;
  placement_class?: string;
  enabled?: boolean;
  source?: string;
  secret_ref?: string;
  api_key_write_only?: string;
  clear_secret?: boolean;
}

export interface EnterpriseProviderWriteResponseV1 {
  version: number;
  provider: EnterpriseProviderRecordV1;
  audit_event_id: string;
  audit_hash: string;
}

export interface EnterpriseModelItemV1 {
  id: string;
  display_name: string;
  provider: string;
  capabilities: string[];
  context_window: number;
  status: string;
  allowed_by_policy: boolean;
  is_default: boolean;
  /** Origin of this entry: "live_discovered" | "builtin_sovereign" (AUI-3571). */
  model_source?: string;
  /** Whether capabilities were explicitly declared by the upstream source vs defaulted (AUI-3572). */
  capabilities_declared?: boolean;
  /** Whether context_window was explicitly declared by the upstream source vs defaulted (AUI-3572). */
  context_window_declared?: boolean;
}

export interface EnterpriseModelsResponseV1 {
  version: number;
  source: string;
  fetched_at: string;
  default_model_id: string;
  policy_allowed_model_ids: string[];
  models: EnterpriseModelItemV1[];
  read_receipt: ReadReceipt;
  /** True when a live catalog also merged a built-in fallback entry not returned by the upstream source (AUI-3571). */
  mixed_with_builtin?: boolean;
  /** True when the upstream catalog exceeded the discovery limit (128) and was truncated (AUI-3573). */
  truncated?: boolean;
  discovery_limit?: number;
  total_discovered?: number;
}

export interface EnterpriseWorkspacePolicyV1 {
  instance_lifecycle_mode: "persistent" | "ephemeral";
  default_storage_mib: number;
  default_idle_sleep_secs: number;
  allowed_model_ids: string[];
  default_model_id: string;
  aifm_skills_auto_sync: boolean;
}

export interface EnterpriseWorkspacePolicyGetResponseV1 {
  version: number;
  tenant_id: string;
  can_manage: boolean;
  can_sync_skills?: boolean;
  policy: EnterpriseWorkspacePolicyV1;
  updated_at: string;
  updated_by?: string;
  /** True when no policy has been saved yet and built-in defaults are returned (AUI-3566). */
  is_default?: boolean;
  read_receipt: ReadReceipt;
}

export interface UpdateEnterpriseWorkspacePolicyInputV1 {
  instance_lifecycle_mode: "persistent" | "ephemeral";
  default_storage_mib: number;
  default_idle_sleep_secs: number;
  allowed_model_ids: string[];
  default_model_id: string;
  aifm_skills_auto_sync: boolean;
}

export interface EnterpriseWorkspacePolicyWriteResponseV1 {
  version: number;
  tenant_id: string;
  policy: EnterpriseWorkspacePolicyV1;
  updated_at: string;
  updated_by: string;
  audit_event_id: string;
  audit_hash: string;
}

export const PROVIDER_ID_MAX_LEN = 64;
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const WORKSPACE_STATES = new Set<PersistentWorkspaceStateV1>([
  "PROVISIONING",
  "RUNNING",
  "PAUSED",
  "STOPPED",
  "KILLED",
  "ERROR",
]);

export function validProviderId(id: string): boolean {
  return PROVIDER_ID_RE.test(id) && !id.includes("..");
}

function parseReadReceipt(value: unknown): ReadReceipt {
  if (!object(value) || typeof value.request_id !== "string" || typeof value.audit_event_id !== "string" || typeof value.received_at !== "string") {
    throw new HumanContractError();
  }
  return {
    request_id: value.request_id,
    audit_event_id: value.audit_event_id,
    received_at: value.received_at,
  };
}

function parseEnterpriseProvider(value: unknown): EnterpriseProviderRecordV1 {
  if (
    !object(value) ||
    typeof value.id !== "string" ||
    typeof value.display_name !== "string" ||
    typeof value.provider_kind !== "string" ||
    typeof value.endpoint !== "string" ||
    typeof value.placement_class !== "string" ||
    typeof value.enabled !== "boolean" ||
    typeof value.source !== "string" ||
    typeof value.secret_status !== "string" ||
    typeof value.health !== "string" ||
    typeof value.updated_at !== "string"
  ) {
    throw new HumanContractError();
  }
  return {
    id: value.id,
    display_name: value.display_name,
    provider_kind: value.provider_kind,
    endpoint: value.endpoint,
    placement_class: value.placement_class,
    enabled: value.enabled,
    source: value.source,
    secret_status: value.secret_status,
    secret_ref: typeof value.secret_ref === "string" ? value.secret_ref : undefined,
    secret_fingerprint: typeof value.secret_fingerprint === "string" ? value.secret_fingerprint : undefined,
    health: value.health,
    updated_at: value.updated_at,
    updated_by: typeof value.updated_by === "string" ? value.updated_by : undefined,
  };
}

function parseEnterprisePolicy(value: unknown): EnterpriseWorkspacePolicyV1 {
  if (
    !object(value) ||
    (value.instance_lifecycle_mode !== "persistent" && value.instance_lifecycle_mode !== "ephemeral") ||
    typeof value.default_storage_mib !== "number" ||
    typeof value.default_idle_sleep_secs !== "number" ||
    !Array.isArray(value.allowed_model_ids) ||
    typeof value.default_model_id !== "string" ||
    typeof value.aifm_skills_auto_sync !== "boolean"
  ) {
    throw new HumanContractError();
  }
  return {
    instance_lifecycle_mode: value.instance_lifecycle_mode,
    default_storage_mib: value.default_storage_mib,
    default_idle_sleep_secs: value.default_idle_sleep_secs,
    allowed_model_ids: value.allowed_model_ids.filter((id): id is string => typeof id === "string"),
    default_model_id: value.default_model_id,
    aifm_skills_auto_sync: value.aifm_skills_auto_sync,
  };
}

export class HumanSuperseded extends Error { constructor() { super("Lecture abandonnée après changement de contexte."); } }
export class HumanApiError extends Error {
  status: number; code: string; retryAction: string;
  constructor(status: number, code: string, message: string, retryAction = "retry") {
    super(message); this.status = status; this.code = code; this.retryAction = retryAction;
  }
}
export const HUMAN_EXPORT_LIMITS = Object.freeze({ pages: 25, bytes: 4 * 1024 * 1024, milliseconds: 60000 });
interface Snapshot { generation: number; context: HumanContext | null; operatorRetry?: boolean; operatorRetryEpoch?: number }
interface Handlers {
  onAuthentication: (error: HumanApiError) => void;
  onContextInvalidated: (error: HumanApiError, identity?: HumanIdentity) => void;
  onReadBudgetExhausted?: (error: HumanApiError) => void;
}
const codes = new Set(["authentication_required", "credential_invalid", "credential_expired", "identity_revoked", "context_required",
  "context_invalid", "context_expired", "context_revoked", "permission_denied", "not_found", "invalid_request", "invalid_target", "invalid_cursor",
  "capacity_exhausted", "stream_admission_unavailable", "audit_read_budget_exhausted", "identity_unavailable", "audit_unavailable", "conflict", "archived_selection",
  "conversation_unavailable", "conversation_incompatible",
  "secret_rejected", "request_timeout", "result_unknown", "payload_too_large",
  // Distinct SendSessionMessage control-plane refusals: unsupported channel, STOP, changed/expired binding, retained
  // delivery uncertainty, and a masking refusal before enqueue. Each stays named, never collapsed into a generic refusal.
  "channel_not_admitted", "session_closed", "binding_changed", "binding_expired", "delivery_unknown", "content_requires_redaction",
  "storage_capability_unavailable",
  "mfa_step_up_required", "mfa_step_up_invalid", "confirm_subject_mismatch"]);
const actions = new Set(["authenticate", "select_context", "review_permissions", "reduce_page", "retry", "contact_operator", "close_unused_streams", "reread", "remove_secrets", "none"]);

/** Maps a validated SSE terminal `event: error` payload to its contract HTTP status; malformed frames fail closed to 403. */
function sseErrorStatus(value: unknown): number {
  if (!object(value) || !object(value.error) || typeof value.error.code !== "string" || !codes.has(value.error.code) ||
    !boundedText(value.error.message, 1024) || typeof value.error.retry_action !== "string" || !actions.has(value.error.retry_action)) {
    return 403;
  }
  const code = value.error.code;
  if (["authentication_required", "credential_invalid", "credential_expired", "identity_revoked"].includes(code)) return 401;
  if (code === "audit_read_budget_exhausted" || code === "capacity_exhausted") return 429;
  if (code === "identity_unavailable" || code === "audit_unavailable" || code === "stream_admission_unavailable") return 503;
  if (code === "not_found") return 404;
  if (code === "invalid_request" || code === "invalid_cursor") return 400;
  if (code === "conflict") return 409;
  return 403;
}

/** Native owned-source human API client. */
export class HumanApiClient {
  // Backend per-tenant `Lane::Read` semaphore caps concurrent in-flight store reads at 4
  // (and aborted requests can still hold a slot briefly while SQLite unwinds). Keeping at
  // most 2 concurrent non-streaming client requests guarantees 0 × 429 even during Overview
  // mount + rapid period switches without weakening backend DoS protection.
  static readonly #maxConcurrentRequests = 2;
  // UX-15 / M131: Backend `Lane::Read` (cap 4) never cancels a running SQLite `spawn_blocking`
  // task immediately on client disconnect (`src/api/store_io.rs:1`). Holding an aborted
  // request's client slot for an adaptive unwind grace (bounded 800ms..4000ms based on
  // observed completed or aborted GET latency) and applying bounded backoff retries strictly
  // on transient `429 capacity_exhausted` (`retry_action: "retry"`) GET reads prevents rapid
  // tab switches on K8s from flashing spurious HTTP 429 banners.
  static readonly #abortUnwindGraceMs = 300;
  static readonly #maxAbortUnwindGraceMs = 4000;
  static readonly #transientCapacityRetryDelaysMs = [400, 900] as const;
  static readonly #transientBusyRetryDelaysMs = [400, 1200, 2500] as const;
  static readonly #transientGatewayRetryDelaysMs = [400, 400] as const;
  #token: string;
  #fetcher: typeof fetch;
  #handlers: Handlers;
  #lifetime = new AbortController();
  #scope = new AbortController();
  #generation = 0;
  #identityRequest = 0;
  #identity: HumanIdentity | null = null;
  #context: HumanContext | null = null;
  #expiry: ReturnType<typeof setTimeout> | undefined;
  #credentialExpiry: ReturnType<typeof setTimeout> | undefined;
  #readBudgetStopped = false;
  #readBudgetEpoch = 0;
  #operatorReadAllowed = false;
  #inFlightRequests = 0;
  #requestWaiters: { wake: () => void }[] = [];
  #abortTimers = new Set<ReturnType<typeof setTimeout>>();
  #observedReadMs = 0;
  constructor(token: string, handlers: Handlers, fetcher: typeof fetch = fetch) {
    this.#token = token; this.#handlers = handlers; this.#fetcher = fetcher;
  }
  get context() { return this.#context ? structuredClone(this.#context) : null; }
  get readProfiles() { return this.#identity ? structuredClone(this.#identity.read_profiles) : undefined; }
  get readBudgetStopped() { return this.#readBudgetStopped; }
  /** One attempt after the user confirms an operator intervention; no server budget is reset. */
  allowReadAfterOperatorAction() { if (this.#readBudgetStopped) this.#operatorReadAllowed = true; }
  close() {
    this.#token = ""; this.#identity = null;
    for (const timer of this.#abortTimers) clearTimeout(timer);
    this.#abortTimers.clear();
    this.clearContext(); this.#lifetime.abort(); clearTimeout(this.#credentialExpiry);
  }
  clearContext() {
    this.#generation++; this.#scope.abort(); this.#scope = new AbortController();
    this.#context = null; clearTimeout(this.#expiry);
  }
  #snapshot(contextRequired: boolean): Snapshot {
    if (!this.#token || this.#lifetime.signal.aborted) throw new HumanSuperseded();
    if (contextRequired && !this.#context) throw new HumanApiError(403, "context_required", "Choisissez un contexte autorisé.", "select_context");
    if (this.#context && Date.parse(this.#context.expires_at) <= Date.now())
      this.#reject(new HumanApiError(403, "context_expired", "Le contexte a expiré. Choisissez un nouveau contexte.", "select_context"));
    return { generation: this.#generation, context: this.#context };
  }
  #current(snapshot: Snapshot) {
    return !!this.#token && !this.#lifetime.signal.aborted && snapshot.generation === this.#generation && snapshot.context?.id === this.#context?.id;
  }
  #assert(snapshot: Snapshot) { if (!this.#current(snapshot)) throw new HumanSuperseded(); }
  #reject(error: HumanApiError, withdrawOffers = false): never {
    if (error.status === 429 && error.code === "audit_read_budget_exhausted" && error.retryAction === "contact_operator") {
      this.#readBudgetStopped = true; this.#readBudgetEpoch += 1; this.#operatorReadAllowed = false; this.#handlers.onReadBudgetExhausted?.(error);
    }
    if (error.status === 401) { this.close(); this.#handlers.onAuthentication(error); }
    else if (withdrawOffers || ["context_required", "context_invalid", "context_expired", "context_revoked"].includes(error.code)) {
      let clearedIdentity: HumanIdentity | undefined;
      if (withdrawOffers) {
        if (this.#identity) {
          this.#identity = { ...this.#identity, contexts: [] };
          clearedIdentity = structuredClone(this.#identity);
        }
        this.#operatorReadAllowed = false;
      }
      this.clearContext(); this.#handlers.onContextInvalidated(error, clearedIdentity);
    }
    throw error;
  }
  #parseError(value: unknown, status: number): HumanApiError {
    if (object(value) && object(value.error) && typeof value.error.code === "string" && codes.has(value.error.code) &&
      boundedText(value.error.message, 1024)) {
      if (typeof value.error.retry_action === "string" && actions.has(value.error.retry_action)) {
        return new HumanApiError(status, value.error.code, value.error.message, value.error.retry_action);
      }
      if (value.error.code === "storage_capability_unavailable") {
        return new HumanApiError(status, value.error.code, value.error.message, "contact_operator");
      }
    }
    if (object(value) && object(value.error) && typeof value.error.code === "string" && value.error.code.startsWith("egress_policy_")) {
      const code = value.error.code;
      const msg =
        code === "egress_policy_conflict"
          ? "Conflit de révision de la politique réseau : rechargez puis réessayez."
          : code === "egress_policy_invalid_request"
            ? "Requête de politique réseau refusée par le contrôle (champs ou plafond tenant invalides)."
            : code === "egress_policy_forbidden"
              ? "Action réseau refusée par le contrôle (droit ApproveEgress requis en administration)."
              : code === "egress_policy_busy" || code === "egress_policy_unavailable"
                ? "Le contrôle des sorties réseau ou son audit obligatoire est temporairement indisponible."
                : `Politique réseau refusée (${code}).`;
      const action = status === 401 ? "authenticate" : status === 403 ? "review_permissions" : "retry";
      return new HumanApiError(status, code, msg, action);
    }
    if (status === 428) {
      return new HumanApiError(428, "mfa_step_up_required", "Ré-authentification MFA récente requise pour cette action critique.", "authenticate");
    }
    // A refusal that does not follow the error contract, as an intermediary may answer, is still a refusal:
    // it is never offered another attempt as an unavailable control is.
    return new HumanApiError(status, status === 401 ? "authentication_required" : status === 403 ? "permission_denied" : "identity_unavailable",
      status === 401 ? "Jeton d’accès personnel refusé ou expiré. Reconnectez-vous." :
        status === 403 ? "Consultation refusée pour cette ressource. Faites vérifier vos permissions." : `Lecture humaine indisponible (HTTP ${status}). Réessayez ou contactez l’opérateur.`,
      status === 401 ? "authenticate" : status === 403 ? "review_permissions" : "retry");
  }
  #parseText(text: string, preserveTargetRevision = false): unknown {
    // Defense in depth against an echo of this request's bearer, before any UI/export persistence.
    for (const secret of [this.#token, encodeURIComponent(this.#token)]) {
      if (secret) text = text.split(JSON.stringify(secret).slice(1, -1)).join("[REDACTED]");
    }
    try { return JSON.parse(text, preserveTargetRevision ? exactTargetRevision : undefined); } catch { throw new HumanContractError(); }
  }
  async #json(response: Response, snapshot: Snapshot, maxBytes = 256 * 1024, preserveTargetRevision = false): Promise<{ value: unknown; bytes: number }> {
    if (!response.body) throw new HumanContractError();
    const reader = response.body.getReader(); const decoder = new TextDecoder();
    let bytes = 0; let text = "";
    try {
      for (;;) {
        const chunk = await reader.read(); this.#assert(snapshot);
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > maxBytes) throw new Error("Réponse trop volumineuse. Réduisez la sélection ou contactez l’opérateur.");
        text += decoder.decode(chunk.value, { stream: true });
      }
      text += decoder.decode();
      return { value: this.#parseText(text, preserveTargetRevision), bytes };
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  #waitForRequestSlot(combinedSignal: AbortSignal, snapshot: Snapshot, priority: boolean): Promise<void> {
    if (this.#inFlightRequests < HumanApiClient.#maxConcurrentRequests) {
      this.#inFlightRequests += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const abortReason = () =>
        !this.#current(snapshot) || this.#lifetime.signal.aborted
          ? new HumanSuperseded()
          : (combinedSignal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      if (combinedSignal.aborted) {
        reject(abortReason());
        return;
      }
      const waiter = {
        wake: () => {
          combinedSignal.removeEventListener("abort", onAbort);
          this.#inFlightRequests += 1;
          resolve();
        },
      };
      const onAbort = () => {
        const idx = this.#requestWaiters.indexOf(waiter);
        if (idx !== -1) this.#requestWaiters.splice(idx, 1);
        reject(abortReason());
      };
      combinedSignal.addEventListener("abort", onAbort, { once: true });
      if (priority) this.#requestWaiters.unshift(waiter);
      else this.#requestWaiters.push(waiter);
    });
  }
  #releaseRequestSlot() {
    this.#inFlightRequests = Math.max(0, this.#inFlightRequests - 1);
    while (this.#inFlightRequests < HumanApiClient.#maxConcurrentRequests && this.#requestWaiters.length > 0) {
      const next = this.#requestWaiters.shift();
      next?.wake();
    }
  }
  #sleepAbortable(ms: number, signal: AbortSignal, snapshot: Snapshot): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const abortReason = () =>
        !this.#current(snapshot) || this.#lifetime.signal.aborted
          ? new HumanSuperseded()
          : (signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      if (signal.aborted) {
        reject(abortReason());
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        this.#abortTimers.delete(timer);
        reject(abortReason());
      };
      const timer = setTimeout(() => {
        this.#abortTimers.delete(timer);
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      (timer as { unref?: () => void }).unref?.();
      this.#abortTimers.add(timer);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
  /** `body` makes the request a write (`POST`/`PATCH`/`PUT`) of that JSON text: never a read. */
  async #request(
    path: string,
    snapshot: Snapshot,
    signal?: AbortSignal,
    stream = false,
    body?: string,
    methodOverride?: "GET" | "POST" | "PATCH" | "PUT",
    timeoutMs = 15000,
    extraHeaders?: Record<string, string>,
  ): Promise<Response> {
    this.#assert(snapshot);
    const httpMethod = methodOverride ?? (body === undefined ? "GET" : "POST");
    if (!/^\/api\/v1\/human\/(identity|resources|events|export|stream|workers|summary)(?:\/[0-9a-f-]{36})?(?:\?[^#]*)?$/.test(path) &&
      !(body === undefined && /^\/api\/v1\/human\/journal\/trends\?window=(?:1h|6h|24h|7d)$/.test(path)) &&
      !/^\/api\/v1\/human\/events\/recent(?:\?[^#]*)?$/.test(path) &&
      !/^\/api\/v1\/human\/owned\/brokers(?:\?[^#]*)?$/.test(path) &&
      !/^\/api\/v1\/human\/admin\/(memberships|quota|usage|configuration|grants)(?:\?[^#]*)?$/.test(path) &&
      !(body === undefined && /^\/api\/v1\/human\/admin\/(?:integrity|providers|models|workspace-policy)$/.test(path)) &&
      !(body !== undefined && httpMethod === "POST" && /^\/api\/v1\/human\/admin\/providers$/.test(path)) &&
      !(body !== undefined && httpMethod === "PATCH" && /^\/api\/v1\/human\/admin\/providers\/[a-z0-9][a-z0-9._-]{0,63}$/.test(path) && !path.includes("..")) &&
      !(body !== undefined && httpMethod === "PUT" && /^\/api\/v1\/human\/admin\/workspace-policy$/.test(path)) &&
      !(body !== undefined && /^\/api\/v1\/human\/admin\/memberships\/[0-9a-fA-F-]{36}$/.test(path)) &&
      !(body !== undefined && /^\/api\/v1\/human\/owned\/sessions\/(prepare|launch)$/.test(path)) &&
      !(body === undefined && /^\/api\/v1\/human\/owned\/sessions\/targets(?:\?[^#]*)?$/.test(path)) &&
      !(body !== undefined && /^\/api\/v1\/human\/owned\/sessions\/[0-9a-f-]{36}\/stop$/.test(path)) &&
      !(body !== undefined && /^\/api\/v1\/human\/owned\/sessions\/messages$/.test(path)) &&
      !(body === undefined && /^\/api\/v1\/human\/owned\/sessions\/preparations\/[0-9a-f-]{36}$/.test(path)) &&
      !(body === undefined && /^\/api\/v1\/human\/owned\/sessions\/[0-9a-f-]{36}\/conversation$/.test(path)) &&
      !(body === undefined && /^\/api\/v1\/human\/owned\/sessions\/messages\/[0-9a-f-]{36}$/.test(path)) &&
      !(body === undefined && /^\/api\/v1\/human\/guard\/telemetry\?window=(?:1h|6h|24h|7d)$/.test(path)) &&
      !(body === undefined && /^\/api\/v1\/human\/approvals(?:\?data_workspace_id=[0-9a-f-]{36})?$/.test(path)) &&
      !(body !== undefined && (() => {
        const m = /^\/api\/v1\/human\/approvals\/([^/#?]+)\/decide$/.exec(path);
        if (!m || !m[1]) return false;
        try { return isValidApprovalId(decodeURIComponent(m[1])); } catch { return false; }
      })()) &&
      !(body === undefined && /^\/api\/v1\/human\/egress\/policies$/.test(path)) &&
      !(body === undefined && /^\/api\/v1\/human\/egress\/(?:attempts|grants)(?:\?[^#]*)?$/.test(path)) &&
      !(body !== undefined && /^\/api\/v1\/human\/egress\/attempts\/[^/#?]+\/keep-denied$/.test(path)) &&
      !(body === undefined && /^\/api\/v1\/human\/egress\/(?:coverage|summary)$/.test(path)) &&
      !(body !== undefined && /^\/api\/v1\/human\/egress\/simulate$/.test(path)) &&
      !(body !== undefined && /^\/api\/v1\/egress\/policies\/(?:inspect|replace|revoke)$/.test(path)) &&
      !(body === undefined && /^\/api\/v1\/human\/capabilities$/.test(path)) &&
      !(body !== undefined && /^\/api\/v1\/human\/policy\/(?:simulate|explain)$/.test(path)) &&
      !(body === undefined && /^\/api\/v1\/human\/ephemeral-sandboxes(?:\?data_workspace_id=[0-9a-f-]{36})?$/.test(path)) &&
      !(body !== undefined && /^\/api\/v1\/human\/ephemeral-sandboxes\/[0-9a-f-]{36}\/kill$/.test(path)) &&
      !(body === undefined && /^\/api\/v1\/human\/persistent-workspaces(?:\?data_workspace_id=[0-9a-f-]{36})?$/.test(path)) &&
      !(body !== undefined && httpMethod === "POST" && /^\/api\/v1\/human\/persistent-workspaces$/.test(path)) &&
      !(body !== undefined && httpMethod === "POST" && /^\/api\/v1\/human\/contexts\/personal$/.test(path)) &&
      !(body === undefined && /^\/api\/v1\/human\/persistent-workspaces\/[0-9a-f-]{36}\/readiness$/.test(path)) &&
      !(body !== undefined && /^\/api\/v1\/human\/persistent-workspaces\/[0-9a-f-]{36}\/(?:start|pause|kill|ui-ticket|sync-skills)$/.test(path)) &&
      !(body !== undefined && /^\/api\/v1\/human\/data-workspaces\/[0-9a-f-]{36}\/kill-switch$/.test(path)) &&
      !/^\/api\/v1\/human\/persistent-sessions$/.test(path) &&
      !(body === undefined && /^\/api\/v1\/human\/persistent-sessions\/pages(?:\?[^#]*)?$/.test(path)) &&
      !(body === undefined && /^\/api\/v1\/human\/persistent-sessions\/[0-9a-f-]{36}$/.test(path)) &&
      !(body !== undefined && /^\/api\/v1\/human\/persistent-sessions\/[0-9a-f-]{36}\/(?:exec|checkpoint|detach|attach|stop|revoke)$/.test(path)) &&
      !(body !== undefined && httpMethod === "POST" && /^\/api\/v1\/human\/auth\/step-up$/.test(path)) &&
      !(body !== undefined && httpMethod === "POST" && /^\/api\/v1\/human\/approvals\/batch-decide$/.test(path)) &&
      !(body === undefined && /^\/api\/v1\/human\/suite\/(?:pending-summary|approvals-feed)$/.test(path)) &&
      !(body === undefined && /^\/api\/v1\/human\/suite\/idp-mapping-preview(?:\?[^#]*)?$/.test(path)) &&
      !(body !== undefined && httpMethod === "POST" && /^\/api\/v1\/human\/suite\/(?:provision-workspace|emergency-revoke)$/.test(path)) &&
      !(body !== undefined && httpMethod === "POST" && /^\/api\/v1\/human\/policies\/models\/toggle$/.test(path)) &&
      !(body === undefined && /^\/api\/v1\/human\/me\/requests-and-blocks$/.test(path)) &&
      !(body !== undefined && httpMethod === "POST" && /^\/api\/v1\/human\/me\/egress-request$/.test(path)) &&
      !(body !== undefined && httpMethod === "POST" && /^\/api\/v1\/human\/emergency\/contain$/.test(path)) &&
      !(body === undefined && /^\/api\/v1\/human\/admin\/usage\/export(?:\?[^#]*)?$/.test(path))) throw new HumanContractError();
    // The durable read budget bounds reads; a change is not a read and keeps its own refusals.
    if (this.#readBudgetStopped && body === undefined) {
      if (!this.#operatorReadAllowed || stream) throw new HumanApiError(429, "audit_read_budget_exhausted", "Lecture automatique suspendue : budget durable de lecture atteint. Contactez l’opérateur.", "contact_operator");
      this.#operatorReadAllowed = false; snapshot.operatorRetry = true; snapshot.operatorRetryEpoch = this.#readBudgetEpoch;
    }
    const hasNonEmptyBody = body !== undefined && body.length > 0;
    const baseSignals = [this.#lifetime.signal, this.#scope.signal];
    if (signal) baseSignals.push(signal);
    const queueSignal = AbortSignal.any(baseSignals);
    const fetcher = this.#fetcher;
    const isRetryableRead = !stream && body === undefined;
    let attempt = 0;
    for (;;) {
      let response: Response;
      if (!stream) {
        // Acquire synchronously when below concurrency limit (no extra microtask); queue when saturated.
        if (this.#inFlightRequests < HumanApiClient.#maxConcurrentRequests) {
          this.#inFlightRequests += 1;
        } else {
          await this.#waitForRequestSlot(queueSignal, snapshot, body !== undefined || path === "/api/v1/human/capabilities");
        }
        // Start the per-route network timeout AFTER acquiring a slot so queueing behind heavy reads never starves a request.
        const combinedSignal = AbortSignal.any([...baseSignals, AbortSignal.timeout(timeoutMs)]);
        let abortedDuringFetch = false;
        const fetchStartedAt = Date.now();
        try {
          this.#assert(snapshot);
          if (this.#readBudgetStopped && body === undefined && !snapshot.operatorRetry) {
            throw new HumanApiError(429, "audit_read_budget_exhausted", "Lecture automatique suspendue : budget durable de lecture atteint. Contactez l’opérateur.", "contact_operator");
          }
          const headers: Record<string, string> = { Authorization: `Bearer ${this.#token}`, Accept: "application/json",
            ...(hasNonEmptyBody ? { "Content-Type": "application/json" } : {}),
            ...(extraHeaders ?? {}) };
          if (snapshot.context) headers["X-AiGuard-Context"] = snapshot.context.id;
          response = await fetcher(path, { method: httpMethod, headers, ...(hasNonEmptyBody ? { body } : {}),
            credentials: "same-origin", cache: "no-store", redirect: "error", signal: combinedSignal });
          if (body === undefined && response.ok) {
            const elapsed = Math.max(0, Date.now() - fetchStartedAt);
            this.#observedReadMs = this.#observedReadMs === 0
              ? elapsed
              : Math.round(this.#observedReadMs * 0.5 + elapsed * 0.5);
          }
        } catch (err) {
          if (combinedSignal.aborted) {
            abortedDuringFetch = true;
            const elapsed = Math.max(0, Date.now() - fetchStartedAt);
            if (body === undefined && elapsed > this.#observedReadMs) {
              this.#observedReadMs = Math.min(HumanApiClient.#maxAbortUnwindGraceMs, elapsed);
            }
          }
          throw err;
        } finally {
          if (abortedDuringFetch && !this.#lifetime.signal.aborted) {
            const expectedTotalMs = Math.max(HumanApiClient.#abortUnwindGraceMs, Math.round(this.#observedReadMs * 1.15));
            const remainingMs = Math.max(HumanApiClient.#abortUnwindGraceMs, expectedTotalMs - Math.max(0, Date.now() - fetchStartedAt));
            const graceMs = Math.min(HumanApiClient.#maxAbortUnwindGraceMs, remainingMs);
            const timer = setTimeout(() => {
              this.#abortTimers.delete(timer);
              this.#releaseRequestSlot();
            }, graceMs);
            (timer as { unref?: () => void }).unref?.();
            this.#abortTimers.add(timer);
          } else {
            this.#releaseRequestSlot();
          }
        }
      } else {
        const headers: Record<string, string> = { Authorization: `Bearer ${this.#token}`, Accept: "text/event-stream",
          ...(hasNonEmptyBody ? { "Content-Type": "application/json" } : {}) };
        if (snapshot.context) headers["X-AiGuard-Context"] = snapshot.context.id;
        response = await fetcher(path, { method: httpMethod, headers, ...(hasNonEmptyBody ? { body } : {}),
          credentials: "same-origin", cache: "no-store", redirect: "error", signal: queueSignal });
      }
      if (!this.#token || this.#lifetime.signal.aborted) {
        void response.body?.cancel().catch(() => {}); throw new HumanSuperseded();
      }
      // Credential refusal applies to this client even when its context changed during the request.
      // Purge before touching the body; neither its bytes nor its cancellation may delay logout.
      if (response.status === 401) {
        const error = new HumanApiError(401, "authentication_required", "Jeton d’accès personnel refusé ou expiré. Reconnectez-vous.", "authenticate");
        this.close(); this.#handlers.onAuthentication(error);
        void response.body?.cancel().catch(() => {}); throw error;
      }
      if (!this.#current(snapshot)) { void response.body?.cancel().catch(() => {}); throw new HumanSuperseded(); }
      const profiles = this.#identity?.read_profiles;
      const ownedWorkers = profiles?.worker_registry === OWNED_WORKER_PROFILE && path.startsWith("/api/v1/human/workers?");
      const journalTrends = path.startsWith("/api/v1/human/journal/trends?");
      const exportOrContent = path.startsWith("/api/v1/human/export?") ||
        (path.startsWith("/api/v1/human/events") && new URLSearchParams(path.split("?")[1]).get("view") === "content");
      const ownedQuotaUsage = body === undefined && /^\/api\/v1\/human\/admin\/(?:quota|usage)(?:\?|$)/.test(path);
      const messageReceipt = body === undefined && /^\/api\/v1\/human\/owned\/sessions\/messages\/[0-9a-f-]{36}$/.test(path);
      const registrySearch = body === undefined && /[?&]q=/.test(path) &&
        /^\/api\/v1\/human\/(?:resources|workers|owned\/brokers|admin\/memberships)\?/.test(path);
      const guardHumanReads = body === undefined && (
        /^\/api\/v1\/human\/guard\/telemetry(?:\?|$)/.test(path) ||
        path === "/api/v1/human/approvals" ||
        path === "/api/v1/human/egress/policies" ||
        /^\/api\/v1\/human\/egress\/(?:attempts|grants)(?:\?|$)/.test(path) ||
        path === "/api/v1/human/egress/coverage" ||
        path === "/api/v1/human/egress/summary" ||
        path === "/api/v1/human/capabilities" ||
        path === "/api/v1/human/persistent-sessions" ||
        /^\/api\/v1\/human\/persistent-sessions\/pages(?:\?|$)/.test(path) ||
        path === persistentWorkspaceUrls.list()
      );
      if (response.status === 403 && (messageReceipt || journalTrends || exportOrContent || registrySearch || ownedWorkers || ownedQuotaUsage || guardHumanReads || path === "/api/v1/human/identity" ||
          /^\/api\/v1\/human\/owned\/brokers(?:\?|$)/.test(path))) {
        // These reads must retire displayed data as soon as refusal headers arrive.
        // No error body or cancellation acknowledgement may delay that refusal.
        // Other routes keep their existing structured context and stream errors.
        const error = new HumanApiError(403, "permission_denied",
          "Consultation refusée par le contrôle (HTTP 403). Le motif détaillé n’a pas été lu. Relisez vos accès ou faites vérifier vos permissions.", "review_permissions");
        void response.body?.cancel().catch(() => {}); this.#reject(error, messageReceipt || journalTrends || exportOrContent || ownedQuotaUsage || registrySearch || guardHumanReads);
      }
      if (!response.ok) {
        let value: unknown = null;
        try { value = (await this.#json(response, snapshot)).value; } catch { this.#assert(snapshot); }
        const parsedError = this.#parseError(value, response.status);
        const retryDelayMs =
          parsedError.status === 429 &&
          parsedError.code === "capacity_exhausted" &&
          parsedError.retryAction === "retry"
            ? HumanApiClient.#transientCapacityRetryDelaysMs[attempt]
            : parsedError.status === 503 &&
                parsedError.code === "identity_unavailable" &&
                parsedError.retryAction === "retry"
              ? HumanApiClient.#transientBusyRetryDelaysMs[attempt]
              : (parsedError.status === 502 || parsedError.status === 504) &&
                  parsedError.code !== "audit_unavailable" &&
                  parsedError.retryAction === "retry"
                ? HumanApiClient.#transientGatewayRetryDelaysMs[attempt]
                : undefined;
        if (isRetryableRead && retryDelayMs !== undefined) {
          attempt += 1;
          const retryAfterHdr = response.headers.get("retry-after");
          const retryAfterSec = retryAfterHdr && /^\d+$/.test(retryAfterHdr.trim()) ? Number(retryAfterHdr.trim()) : 0;
          const effectiveDelayMs =
            retryAfterSec > 0 ? Math.min(5000, Math.max(retryDelayMs, retryAfterSec * 1000)) : retryDelayMs;
          await this.#sleepAbortable(effectiveDelayMs, queueSignal, snapshot);
          continue;
        }
        this.#reject(parsedError);
      }
      return response;
    }
  }
  #validatePage<T extends { context_id: string; authorization_version: string }>(page: T, snapshot: Snapshot): T {
    this.#assert(snapshot);
    const context = snapshot.context;
    if (!context || page.context_id !== context.id || page.authorization_version !== context.authorization_version)
      this.#reject(new HumanApiError(403, "context_revoked", "Les autorisations ont changé. Les données du contexte ont été retirées.", "select_context"));
    return page;
  }
  #validateEventPage<T extends HumanEventPage>(page: T, snapshot: Snapshot, selection: HumanSelection): T {
    this.#validatePage(page, snapshot);
    const ref = selection.resource;
    if (page.view !== selection.view || ref && page.items.some((item) =>
      item.metadata.resource.kind !== ref.kind || item.metadata.resource.resource_id !== ref.resource_id)) throw new HumanContractError();
    return page;
  }
  #finishSessionAction<T extends { session_id: string } | PersistentSessionRevocationOutcomeV1>(
    sessionId: string, receipt: T, snapshot: Snapshot, signal?: AbortSignal,
  ): T {
    const receivedId = "record" in receipt ? receipt.record.session_id : receipt.session_id;
    if (receivedId.toLowerCase() !== sessionId.toLowerCase()) throw new HumanContractError();
    return this.#finishRead(receipt, snapshot, signal);
  }
  #finishRead<T>(value: T, snapshot: Snapshot, signal?: AbortSignal): T {
    this.#assert(snapshot);
    if (signal?.aborted) throw new HumanSuperseded();
    // Recovery commits only after the endpoint has validated the complete requested selection
    // and no newer exhaustion signal arrived while the probe was in flight (M338-AIG-B016).
    if (snapshot.operatorRetry && snapshot.operatorRetryEpoch === this.#readBudgetEpoch) this.#readBudgetStopped = false;
    return value;
  }
  async identity(): Promise<HumanIdentity> {
    const snapshot = this.#snapshot(false); const request = ++this.#identityRequest;
    const body = await this.#json(await this.#request("/api/v1/human/identity", snapshot), snapshot);
    this.#assert(snapshot); if (request !== this.#identityRequest) throw new HumanSuperseded();
    const identity = parseHumanIdentity(body.value);
    const profilesChanged = this.#identity !== null && JSON.stringify(this.#identity.read_profiles) !== JSON.stringify(identity.read_profiles);
    this.#identity = structuredClone(identity);
    clearTimeout(this.#credentialExpiry);
    const expires = identity.authentication.expires_at;
    if (expires && Date.parse(expires) <= Date.now())
      this.#reject(new HumanApiError(401, "credential_expired", "Votre jeton d’accès personnel a expiré. Reconnectez-vous.", "authenticate"));
    const checkExpiry = () => {
      if (!this.#token || !expires) return;
      const remaining = Date.parse(expires) - Date.now();
      if (remaining <= 0) {
        const error = new HumanApiError(401, "credential_expired", "Votre jeton d’accès personnel a expiré. Reconnectez-vous.", "authenticate");
        this.close(); this.#handlers.onAuthentication(error);
      } else this.#credentialExpiry = setTimeout(checkExpiry, Math.min(remaining, 2147483647));
    };
    if (expires) checkExpiry();
    if (!this.#token) throw new HumanSuperseded();
    const selected = this.#context;
    const current = selected && identity.contexts.find((context) => context.id === selected.id);
    if (selected && (profilesChanged || !current || current.authorization_version !== selected.authorization_version ||
      current.membership_revision !== selected.membership_revision || current.tenant_id !== selected.tenant_id ||
      current.organization_scope !== selected.organization_scope || current.mode !== selected.mode ||
      [...current.capabilities].sort().join(",") !== [...selected.capabilities].sort().join(",") ||
      JSON.stringify(current.operations) !== JSON.stringify(selected.operations) || Date.parse(current.expires_at) <= Date.now())) {
      const error = new HumanApiError(403, "context_revoked", "Les accès ont changé. Choisissez à nouveau un contexte autorisé.", "select_context");
      this.clearContext(); this.#handlers.onContextInvalidated(error, identity);
    }
    if (snapshot.operatorRetry && snapshot.operatorRetryEpoch === this.#readBudgetEpoch) this.#readBudgetStopped = false;
    return identity;
  }
  /** M311: Bootstrap a strictly personal-only context at t=0 (zero administration capabilities, audited before effect). */
  async bootstrapPersonalContext(signal?: AbortSignal): Promise<HumanIdentity> {
    const snapshot = this.#snapshot(false);
    const request = ++this.#identityRequest;
    const response = await this.#request(
      "/api/v1/human/contexts/personal",
      snapshot,
      signal,
      false,
      "{}",
      "POST",
    );
    const body = await this.#json(response, snapshot);
    this.#assert(snapshot);
    if (request !== this.#identityRequest) throw new HumanSuperseded();
    const identity = parseHumanIdentity(body.value);
    this.#identity = structuredClone(identity);
    return identity;
  }
  selectContext(id: string): HumanContext {
    const selected = this.#identity?.contexts.find((context) => context.id === id);
    if (!selected) throw new HumanApiError(403, "context_invalid", "Ce contexte n’a pas été proposé par le contrôle.", "select_context");
    if (Date.parse(selected.expires_at) <= Date.now())
      throw new HumanApiError(403, "context_expired", "Ce contexte a expiré. Relisez vos accès.", "select_context");
    this.clearContext(); this.#context = structuredClone(selected);
    const checkExpiry = () => {
      if (this.#context?.id !== selected.id) return;
      const remaining = Date.parse(selected.expires_at) - Date.now();
      if (remaining > 0) this.#expiry = setTimeout(checkExpiry, Math.min(remaining, 2147483647));
      else {
        const error = new HumanApiError(403, "context_expired", "Le contexte a expiré. Relisez vos accès pour continuer.", "select_context");
        this.clearContext(); this.#handlers.onContextInvalidated(error);
      }
    };
    checkExpiry();
    return structuredClone(selected);
  }
  async resources(cursor: string | null = null, signal?: AbortSignal, limit?: number, query = "") {
    const snapshot = this.#snapshot(true);
    const body = await this.#json(await this.#request(registrySearchUrl(humanUrl("resources", { view: "metadata", cursor, limit }), query), snapshot, signal), snapshot);
    return this.#finishRead(this.#validatePage(parseResourcePage(body.value, !!query), snapshot), snapshot, signal);
  }
  async brokers(cursor: string | null = null, signal?: AbortSignal, limit?: number, query = "") {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "brokers_read");
    const body = await this.#json(await this.#request(registrySearchUrl(humanOwnedBrokersUrl(cursor, limit), query), snapshot, signal), snapshot);
    return this.#finishRead(this.#validatePage(parseHumanOwnedBrokerPage(body.value), snapshot), snapshot, signal);
  }
  /**
   * A read the selected context's catalogue announces as not served (source profile or build) is refused here,
   * before any request, whatever its permission: no historical route is substituted. A permission is never
   * decided here; a served read goes to the control, which authorizes it.
   */
  #served(snapshot: Snapshot, operation: HumanOperation) {
    const entry = access(snapshot.context, operation);
    if (!entry || entry.availability === "available") return;
    const code = entry.availability === "profile_unavailable" ? "read_profile_unavailable" : entry.availability;
    throw new HumanApiError(503, code, `${OPERATION_FACTS[operation].label} : ${availabilityText[entry.availability]}`, "contact_operator");
  }
  #anchors(snapshot: Snapshot) {
    const context = snapshot.context;
    if (!context) throw new HumanSuperseded();
    return { contextId: context.id, authorizationVersion: context.authorization_version };
  }
  async workers(cursor: string | null = null, signal?: AbortSignal, limit?: number, query = "") {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "workers_read");
    const body = await this.#json(await this.#request(registrySearchUrl(humanWorkersUrl(cursor, limit), query), snapshot, signal), snapshot);
    return this.#finishRead(this.#validatePage(parseHumanWorkerPage(body.value, !!query), snapshot), snapshot, signal);
  }
  /** One summary of the selected context; its sections follow the control's decision for this context. */
  async summary(window: SummaryWindow, signal?: AbortSignal): Promise<HumanSummary> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "summary_read");
    const body = await this.#json(await this.#request(humanSummaryUrl(window), snapshot, signal), snapshot, SUMMARY_PAGE_BYTES);
    return this.#finishRead(parseHumanSummary(body.value, this.#anchors(snapshot)), snapshot, signal);
  }
  /** Memberships of the administered organization, one page; the control decides what each entry discloses. */
  async memberships(cursor: string | null = null, signal?: AbortSignal, query = ""): Promise<MembershipPage> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "memberships_read");
    const body = await this.#json(await this.#request(registrySearchUrl(adminUrls.memberships(cursor), query), snapshot, signal), snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseMembershipPage(body.value, this.#anchors(snapshot), !!query), snapshot, signal);
  }
  /** The tenant quota policy and its durable reservations. */
  async quota(signal?: AbortSignal): Promise<HumanQuota> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "quota_read");
    const body = await this.#json(await this.#request(adminUrls.quota(), snapshot, signal), snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseHumanQuota(body.value, this.#anchors(snapshot)), snapshot, signal);
  }
  /** Terminal allocations observed, method 1, never billable (M321: optional server filters). */
  async usage(cursor: string | null = null, signal?: AbortSignal, limit: UsagePageSize = 50, filter?: UsageServerFilterV1): Promise<UsagePage> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "usage_read");
    const body = await this.#json(await this.#request(adminUrls.usage(cursor, limit, filter), snapshot, signal), snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseUsagePage(body.value, this.#anchors(snapshot), limit), snapshot, signal);
  }
  /** One resource of the organization with its shares, for the administrator who may change them. */
  async grant(resource: ResourceRef, signal?: AbortSignal): Promise<HumanGrant> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "grants_manage");
    const body = await this.#json(await this.#request(adminUrls.grant(resource), snapshot, signal), snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseHumanGrant(body.value, { ...this.#anchors(snapshot), resource }), snapshot, signal);
  }
  /**
   * A delegated change of one membership. The caller keeps `operation_id` across retries until a definitive answer;
   * a 200 means a new authorization revision, so the selected context is refused afterwards and must be chosen again.
   */
  async changeMembership(membershipId: string, change: MembershipChange, signal?: AbortSignal): Promise<MembershipChangeReceipt> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "memberships_manage");
    const text = membershipChangeBody(change);
    const body = await this.#json(await this.#request(adminUrls.membershipChange(membershipId), snapshot, signal, false, text), snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseMembershipChangeReceipt(body.value, { operationId: change.operation_id, membershipId }), snapshot, signal);
  }
  /** A delegated replacement of the shares of one bound resource. `owner` lets the body refuse a share to the owner. */
  async changeGrant(change: GrantChange, owner?: Principal, signal?: AbortSignal): Promise<GrantChangeReceipt> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "grants_manage");
    const text = grantChangeBody(change, owner);
    const body = await this.#json(await this.#request(adminUrls.grantChange(), snapshot, signal, false, text), snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseGrantChangeReceipt(body.value, { operationId: change.operation_id, resource: change.resource }), snapshot, signal);
  }
  /** Effective configuration, types and modes only. */
  async configuration(signal?: AbortSignal): Promise<HumanConfiguration> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "configuration_read");
    const body = await this.#json(await this.#request(adminUrls.configuration(), snapshot, signal), snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseHumanConfiguration(body.value, this.#anchors(snapshot)), snapshot, signal);
  }
  /** On-demand audit chain integrity verification (Administration context + ReadTenantMetadata). */
  async adminIntegrity(signal?: AbortSignal): Promise<HumanAuditIntegrity> {
    const snapshot = this.#snapshot(true);
    const context = snapshot.context;
    if (!context || context.mode !== "administration") {
      throw new HumanApiError(403, "permission_denied", "La vérification d’intégrité exige un contexte d’administration.", "review_permissions");
    }
    const body = await this.#json(await this.#request(adminUrls.integrity(), snapshot, signal), snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseHumanIntegrity(body.value, { tenantId: context.tenant_id }), snapshot, signal);
  }
  /**
   * Retain one nominative launch preparation on the caller's own owned source. The control revalidates the personal
   * launch context and commits the mandatory audit before the receipt; prepare creates no grant, reservation or start
   * claim. The caller keeps `operation_id` across retries: an exact replay returns the retained receipt, a divergent
   * intent under the same operation is a conflict.
   */
  async sessionPrepare(request: SessionPrepareRequest, signal?: AbortSignal): Promise<SessionPrepareReceipt> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "session_launch_prepare");
    const text = sessionPrepareBody(request);
    const response = await this.#request(sessionLaunchUrls.prepare(), snapshot, signal, false, text);
    try {
      const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES, true);
      return this.#finishRead(parseSessionPrepareReceipt(body.value, { operationId: request.operation_id,
        launchTargetId: request.launch_target_id, targetRevision: request.expected_target_revision, conversation: request.conversation ?? null }), snapshot, signal);
    } catch (error) {
      if (!(error instanceof HumanContractError)) throw error;
      throw new HumanApiError(502, "prepare_receipt_unavailable", "Le reçu de préparation ne peut pas être vérifié.", "retry");
    }
  }
  /**
   * Commit one retained preparation as a real nominative session launch. The control commits the launch audit, the
   * nominative grant and the retained conversation binding together before the receipt. Accepted launch is not a
   * running worker: the supervised admission and the runtime-observed start remain the broker's separate effect.
   */
  async sessionLaunch(request: SessionLaunchRequest, signal?: AbortSignal): Promise<SessionLaunchReceipt> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "session_launch");
    const text = sessionLaunchBody(request);
    const response = await this.#request(sessionLaunchUrls.launch(), snapshot, signal, false, text);
    try {
      const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES, true);
      return this.#finishRead(parseSessionLaunchReceipt(body.value, { operationId: request.operation_id, launchTargetId: request.launch_target_id, targetRevision: request.expected_target_revision }), snapshot, signal);
    } catch (error) {
      if (!(error instanceof HumanContractError)) throw error;
      throw new HumanApiError(502, "launch_receipt_unavailable", "Le reçu de lancement ne peut pas être vérifié.", "retry");
    }
  }
  async sessionTargets(cursor: string | null = null, signal?: AbortSignal, limit?: number) {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "session_launch_prepare");
    const body = await this.#json(await this.#request(sessionLaunchUrls.targets(cursor, limit), snapshot, signal), snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(this.#validatePage(parseSessionTargets(body.value), snapshot), snapshot, signal);
  }
  /** Read one retained preparation receipt for a still-authorized caller; revocation closes the read. */
  async sessionPreparation(operationId: string, signal?: AbortSignal): Promise<SessionPrepareReceipt> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "session_launch_prepare");
    const body = await this.#json(await this.#request(sessionLaunchUrls.preparation(operationId), snapshot, signal), snapshot, ADMIN_PAGE_BYTES, true);
    return this.#finishRead(parseSessionPrepareReceipt(body.value, { operationId }), snapshot, signal);
  }
  /**
   * Durably request the single STOP of a session (`POST /api/v1/human/owned/sessions/{session_id}/stop`).
   * The control revalidates the personal context, grant ownership or `stop_session` metadata share, and
   * mandatory audit before returning the receipt; a later call returns the committed first STOP.
   */
  async sessionStop(sessionId: string, operationId: string, signal?: AbortSignal): Promise<SessionStopReceipt> {
    const snapshot = this.#snapshot(true);
    const text = sessionStopBody({ version: 1, operation_id: operationId });
    const body = await this.#json(await this.#request(sessionStopUrl(sessionId), snapshot, signal, false, text), snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseSessionStopReceipt(body.value, { operationId, sessionId }), snapshot, signal);
  }
  /** Read the current conversation channel facts from the owned source. */
  async sessionConversation(sessionId: string, signal?: AbortSignal): Promise<SessionConversationViewV1> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "session_message_send");
    const context = snapshot.context;
    if (!context || !sessionMessageAvailable(context))
      throw new HumanApiError(403, "permission_denied", "Ce contexte personnel ne permet pas de consulter le canal.", "review_permissions");
    const body = await this.#json(await this.#request(sessionMessageUrls.conversation(sessionId), snapshot, signal), snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseSessionConversation(body.value, sessionId, context.tenant_id), snapshot, signal);
  }
  /**
   * Durably enqueue one short instruction to an existing session on the caller's own owned source. The control
   * revalidates the distinct personal SendSessionMessage context, the session's owner ACL, the retained binding and the
   * masking policy, and commits the mandatory audit before the receipt. The caller keeps `operation_id` across retries:
   * an exact replay returns the retained result, divergent content under the same operation is a conflict. The body is
   * tenant business data, never duplicated into the audit. queued/transmitted/acknowledged/unknown stay distinct.
   */
  async sessionMessageSend(request: SessionMessageRequest, signal?: AbortSignal): Promise<SessionMessageReceipt> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "session_message_send");
    const text = sessionMessageBody(request);
    const expected = {
      operationId: request.operation_id, sessionId: request.session_id, inputEpoch: request.expected_input_epoch,
    };
    const response = await this.#request(sessionMessageUrls.send(), snapshot, signal, false, text);
    try {
      const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
      return this.#finishRead(parseSessionMessageReceipt(body.value, expected), snapshot, signal);
    } catch (error) {
      if (!(error instanceof HumanContractError)) throw error;
      throw new HumanApiError(502, "message_receipt_unavailable", "Le reçu de la consigne ne peut pas être vérifié.", "retry");
    }
  }
  /** Read one retained message receipt (metadata and delivery status only, never the body); revocation closes the read. */
  async sessionMessageReceipt(operationId: string, signal?: AbortSignal): Promise<SessionMessageReceipt> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "session_message_send");
    const body = await this.#json(await this.#request(sessionMessageUrls.receipt(operationId), snapshot, signal), snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseSessionMessageReceipt(body.value, { operationId }), snapshot, signal);
  }
  async events(selection: HumanSelection, signal?: AbortSignal): Promise<HumanEventPage> {
    const snapshot = this.#snapshot(true);
    const body = await this.#json(await this.#request(humanUrl("events", selection), snapshot, signal), snapshot);
    const page = this.#validateEventPage(parseHumanEventPage(body.value), snapshot, selection);
    return this.#finishRead(page, snapshot, signal);
  }
  async journalTrends(window: TrendWindow, signal?: AbortSignal) {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "journal_trends_read");
    const response = await this.#request(trendsUrl(window), snapshot, signal);
    const body = await this.#json(response, snapshot, 32 * 1024);
    return this.#finishRead(this.#validatePage(parseJournalTrends(body.value, window), snapshot), snapshot, signal);
  }
  /** GuardPort v1.1 telemetry (verdicts, /v1/evaluate latency trend, kill-switches, egress blocks). */
  async guardTelemetry(window: GuardTelemetryWindow, signal?: AbortSignal): Promise<GuardTelemetry> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(guardTelemetryUrl(window), snapshot, signal);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseGuardTelemetry(body.value, window), snapshot, signal);
  }
  /** Pending human approvals (require_approval / LaunchApprove) authorized for this context. */
  async pendingApprovals(signal?: AbortSignal): Promise<PendingApprovalPage> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(approvalUrls.list(), snapshot, signal);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parsePendingApprovals(body.value), snapshot, signal);
  }
  /** Commit an explicit approve/deny decision with mandatory durable audit before effect. */
  async decideApproval(
    approvalId: string,
    request: { operation_id: string; decision: ApprovalDecisionAction; reason?: string },
    signal?: AbortSignal,
  ): Promise<ApprovalDecisionReceipt> {
    const snapshot = this.#snapshot(true);
    const text = approvalDecisionBody(request);
    const response = await this.#request(approvalUrls.decide(approvalId), snapshot, signal, false, text);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseApprovalDecisionReceipt(body.value, approvalId), snapshot, signal);
  }
  /** Tenant-scoped egress policies authorized for this context. */
  async egressPolicies(signal?: AbortSignal): Promise<EgressPolicyPage> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "egress_policies_read");
    const response = await this.#request(egressUrls.list(), snapshot, signal);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseEgressPolicies(body.value), snapshot, signal);
  }
  /** Paginated correlated egress decisions, connections, and direct-attempt drops. */
  async egressAttempts(query: EgressAttemptsQueryV1 = {}, signal?: AbortSignal): Promise<EgressAttemptsPageV1> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "egress_attempts_read");
    const response = await this.#request(humanEgressUrls.attempts(query), snapshot, signal);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseEgressAttempts(body.value), snapshot, signal);
  }
  /** Active, pending, expired, revoking, and revoked bounded egress grants and policy scopes. */
  async egressGrants(query: EgressGrantsQueryV1 = {}, signal?: AbortSignal): Promise<EgressGrantsPageV1> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "egress_grants_read");
    const response = await this.#request(humanEgressUrls.grants(query), snapshot, signal);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseEgressGrants(body.value), snapshot, signal);
  }
  /** Honest egress mediation, direct-attempt sensor, TLS, and remote-tool coverage. */
  async egressCoverage(signal?: AbortSignal): Promise<EgressCoverageV1> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "egress_coverage_read");
    const response = await this.#request(humanEgressUrls.coverage(), snapshot, signal);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseEgressCoverage(body.value), snapshot, signal);
  }
  /** Bounded egress KPI summary computed by the control plane. */
  async egressSummary(signal?: AbortSignal): Promise<EgressSummaryV1> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "egress_summary_read");
    const response = await this.#request(humanEgressUrls.summary(), snapshot, signal);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseEgressSummary(body.value), snapshot, signal);
  }
  /** Pure read-only live evaluation of a destination against active egress policies (zero mutation). */
  async egressSimulate(request: EgressSimulateRequestV1, signal?: AbortSignal): Promise<EgressSimulateResultV1> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "egress_policies_read");
    const text = egressSimulateBody(request);
    const response = await this.#request(humanEgressUrls.simulate(), snapshot, signal, false, text);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseEgressSimulateResult(body.value), snapshot, signal);
  }
  /** Inspect current CAS scope/head/ceiling metadata for an E1 egress selector. */
  async inspectEgressPolicy(selector: EgressPolicySelectorV1, signal?: AbortSignal): Promise<EgressPolicyInspectionV1> {
    const snapshot = this.#snapshot(true);
    const text = egressInspectBody(selector);
    const response = await this.#request(egressUrls.inspect(), snapshot, signal, false, text);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseEgressPolicyInspection(body.value), snapshot, signal);
  }
  /** Replace an E1 egress policy with exact CAS revision/epoch and mandatory durable audit. */
  async replaceEgressPolicy(
    request: EgressReplacePolicyRequestV1,
    signal?: AbortSignal,
  ): Promise<EgressPolicyReceiptV1> {
    const snapshot = this.#snapshot(true);
    const text = egressReplaceBody(request);
    const response = await this.#request(egressUrls.replace(), snapshot, signal, false, text);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseEgressPolicyReceipt(body.value, "replace", request.operation_id), snapshot, signal);
  }
  /** Revoke an E1 egress policy with exact CAS revision/epoch and mandatory durable audit. */
  async revokeEgressPolicy(
    request: EgressRevokePolicyRequestV1,
    signal?: AbortSignal,
  ): Promise<EgressPolicyReceiptV1> {
    const snapshot = this.#snapshot(true);
    const text = egressRevokeBody(request);
    const response = await this.#request(egressUrls.revoke(), snapshot, signal, false, text);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseEgressPolicyReceipt(body.value, "revoke", request.operation_id), snapshot, signal);
  }
  /** Server-derived adaptive deployment capabilities and dynamic UI catalog. */
  async capabilities(signal?: AbortSignal): Promise<HumanCapabilitiesV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(capabilitiesUrls.get(), snapshot, signal);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseHumanCapabilities(body.value), snapshot, signal);
  }
  /** Dry-run action or egress policy simulation (zero side effects, durable audit receipt). */
  async simulatePolicy(
    request: PolicySimulateRequestV1,
    signal?: AbortSignal,
  ): Promise<PolicySimulationResultV1> {
    const snapshot = this.#snapshot(true);
    const text = policySimulateBody(request);
    const response = await this.#request(capabilitiesUrls.simulate(), snapshot, signal, false, text);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parsePolicySimulationResult(body.value), snapshot, signal);
  }
  /** Opt-in safe AI / deterministic policy explanation & server-revalidated fix proposal (zero auto-apply). */
  async explainPolicy(
    request: PolicyExplainRequestV1,
    signal?: AbortSignal,
  ): Promise<PolicyExplanationResultV1> {
    const snapshot = this.#snapshot(true);
    const text = policyExplainBody(request);
    const response = await this.#request(capabilitiesUrls.explain(), snapshot, signal, false, text);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parsePolicyExplanationResult(body.value), snapshot, signal);
  }
  /** List managed persistent container sessions authorized for this tenant/principal (V1 compat). */
  async persistentSessions(signal?: AbortSignal): Promise<PersistentSessionRecordV1[]> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(persistentSessionUrls.list(), snapshot, signal);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parsePersistentSessionList(body.value), snapshot, signal);
  }
  /** Keyset-paginated V2 read of active & history persistent sessions bounded to <= 256 KiB UTF-8 (FIAB-046). */
  async persistentSessionPages(
    query?: PersistentSessionPageQueryV2,
    signal?: AbortSignal,
  ): Promise<PersistentSessionPageResponseV2> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(persistentSessionUrls.pages(query), snapshot, signal);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parsePersistentSessionPage(body.value), snapshot, signal);
  }
  /** Launch a hardened persistent container session (requires LaunchSession). */
  async createPersistentSession(
    input: PersistentSessionCreateInputV1,
    signal?: AbortSignal,
  ): Promise<PersistentSessionRecordV1> {
    const snapshot = this.#snapshot(true);
    const text = persistentSessionCreateBody(input);
    const response = await this.#request(persistentSessionUrls.create(), snapshot, signal, false, text, undefined, 90_000);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parsePersistentSessionRecord(body.value), snapshot, signal);
  }
  /** Execute a structured argv inside an active persistent session (no host shell). */
  async execPersistentSession(
    sessionId: string,
    argv: string[],
    options?: { workdir?: string; timeoutSecs?: number },
    signal?: AbortSignal,
  ): Promise<PersistentSessionExecResultV1> {
    const snapshot = this.#snapshot(true);
    const timeoutSecs = options?.timeoutSecs ?? 60;
    const text = persistentSessionExecBody(argv, options?.workdir ?? "/workspace", timeoutSecs);
    const timeoutMs = Math.max(15_000, Math.min(630_000, (timeoutSecs + 30) * 1000));
    const response = await this.#request(persistentSessionUrls.action(sessionId, "exec"), snapshot, signal, false, text, undefined, timeoutMs);
    // Rust caps each stream at 256 KiB. JSON escaping can take up to six bytes per control char.
    const execReplyBytes = 2 * 256 * 1024 * 6 + 1024;
    const body = await this.#json(response, snapshot, execReplyBytes);
    return this.#finishSessionAction(sessionId, parsePersistentSessionExecResult(body.value), snapshot, signal);
  }
  /** Create a verified workspace checkpoint inside a persistent session (empty POST body per Rust contract). */
  async checkpointPersistentSession(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<PersistentSessionCheckpointReceiptV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(persistentSessionUrls.action(sessionId, "checkpoint"), snapshot, signal, false, "", undefined, 90_000);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishSessionAction(sessionId, parsePersistentSessionCheckpoint(body.value), snapshot, signal);
  }
  /** Detach a persistent session cleanly while keeping its confined container alive (empty POST body per Rust contract). */
  async detachPersistentSession(sessionId: string, signal?: AbortSignal): Promise<PersistentSessionRecordV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(persistentSessionUrls.action(sessionId, "detach"), snapshot, signal, false, "");
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishSessionAction(sessionId, parsePersistentSessionRecord(body.value), snapshot, signal);
  }
  /** Re-attach a detached persistent session (empty POST body per Rust contract). */
  async attachPersistentSession(sessionId: string, signal?: AbortSignal): Promise<PersistentSessionRecordV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(persistentSessionUrls.action(sessionId, "attach"), snapshot, signal, false, "");
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishSessionAction(sessionId, parsePersistentSessionRecord(body.value), snapshot, signal);
  }
  /** Stop a persistent session cleanly. */
  async stopPersistentSession(
    sessionId: string,
    removeWorkspaceVolume = false,
    signal?: AbortSignal,
  ): Promise<PersistentSessionRecordV1> {
    const snapshot = this.#snapshot(true);
    const text = JSON.stringify({ remove_workspace_volume: removeWorkspaceVolume });
    const response = await this.#request(persistentSessionUrls.action(sessionId, "stop"), snapshot, signal, false, text);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishSessionAction(sessionId, parsePersistentSessionRecord(body.value), snapshot, signal);
  }
  /** Emergency stop & immediate revocation of a persistent session (preserves `audit: "durable" | "unavailable"` status). */
  async revokePersistentSession(
    sessionId: string,
    reason: string,
    removeWorkspaceVolume = true,
    signal?: AbortSignal,
  ): Promise<PersistentSessionRevocationOutcomeV1> {
    const snapshot = this.#snapshot(true);
    const cleanReason = reason.trim() || "Emergency stop requested from dashboard";
    const text = JSON.stringify({ reason: cleanReason, remove_workspace_volume: removeWorkspaceVolume });
    const response = await this.#request(persistentSessionUrls.action(sessionId, "revoke"), snapshot, signal, false, text);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishSessionAction(sessionId, parsePersistentSessionRevocationOutcome(body.value), snapshot, signal);
  }
  /** List Mode 2 Persistent Unleash Workspaces visible in the current tenant/principal scope. */
  async listPersistentWorkspaces(
    signal?: AbortSignal,
  ): Promise<(PersistentWorkspaceRecordV1 & { storage_mib?: number })[] & {
    can_sync_skills?: boolean;
    can_start?: boolean;
  }> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(persistentWorkspaceUrls.list(), snapshot, signal);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    const parsed = parsePersistentWorkspaceList(body.value);
    const rawItems = object(body.value) && Array.isArray(body.value.items) ? body.value.items : [];
    const enriched: (PersistentWorkspaceRecordV1 & { storage_mib?: number })[] & {
      can_sync_skills?: boolean;
      can_start?: boolean;
    } = parsed.map((rec, idx) => {
      const raw = rawItems[idx];
      const storageMib =
        object(raw) && object(raw.resources) && typeof raw.resources.storage_mib === "number"
          ? raw.resources.storage_mib
          : undefined;
      return storageMib !== undefined ? { ...rec, storage_mib: storageMib } : rec;
    });
    if (object(body.value) && typeof body.value.can_sync_skills === "boolean") {
      enriched.can_sync_skills = body.value.can_sync_skills;
    }
    if (object(body.value) && typeof body.value.can_start === "boolean") {
      enriched.can_start = body.value.can_start;
    }
    return this.#finishRead(enriched, snapshot, signal);
  }
  /** M311: Idempotently provision or return the caller's personal Mode 2 Unleash workspace. */
  async ensurePersonalWorkspace(
    label?: string,
    signal?: AbortSignal,
  ): Promise<PersistentWorkspaceRecordV1> {
    const snapshot = this.#snapshot(true);
    const payload = label !== undefined ? JSON.stringify({ label: label.trim() }) : "{}";
    const response = await this.#request(
      persistentWorkspaceUrls.ensurePersonal(),
      snapshot,
      signal,
      false,
      payload,
      "POST",
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parsePersistentWorkspaceRecord(body.value), snapshot, signal);
  }
  /** UX-23: Poll non-sensitive readiness of a persistent Unleash workspace. */
  async persistentWorkspaceReadiness(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<PersistentWorkspaceReadinessV1> {
    if (!uuid(workspaceId)) throw new HumanContractError();
    const snapshot = this.#snapshot(true);
    const response = await this.#request(
      `/api/v1/human/persistent-workspaces/${workspaceId}/readiness`,
      snapshot,
      signal,
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    const val = body.value;
    if (
      !object(val) ||
      typeof val.state !== "string" ||
      !WORKSPACE_STATES.has(val.state as PersistentWorkspaceStateV1) ||
      typeof val.ready !== "boolean" ||
      typeof val.stage !== "string"
    ) {
      throw new HumanContractError();
    }
    return this.#finishRead(
      {
        state: val.state as PersistentWorkspaceStateV1,
        ready: val.ready,
        stage: val.stage,
        ...(typeof val.expired === "boolean" ? { expired: val.expired } : {}),
        ...(typeof val.transition_active === "boolean" ? { transition_active: val.transition_active } : {}),
      },
      snapshot,
      signal,
    );
  }
  /** UX-23: Wake or start a PAUSED/STOPPED persistent Unleash workspace. */
  async startPersistentWorkspace(
    workspaceId: string,
    reason?: string,
    signal?: AbortSignal,
  ): Promise<PersistentWorkspaceRecordV1> {
    if (!uuid(workspaceId)) throw new HumanContractError();
    const snapshot = this.#snapshot(true);
    const text = JSON.stringify({ reason: reason?.trim() || "dashboard_start" });
    const response = await this.#request(
      `/api/v1/human/persistent-workspaces/${workspaceId}/start`,
      snapshot,
      signal,
      false,
      text,
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    const receipt = this.#finishRead(parsePersistentWorkspaceRecord(body.value), snapshot, signal);
    if (receipt.workspace_id !== workspaceId) throw new HumanContractError();
    return receipt;
  }
  /** UX-27: Trigger an audited AIFM published skills synchronization for a persistent workspace. */
  async syncPersistentWorkspaceSkills(
    workspaceId: string,
    reason?: string,
    signal?: AbortSignal,
  ): Promise<PersistentWorkspaceSkillsSyncResponseV1> {
    if (!uuid(workspaceId)) throw new HumanContractError();
    const snapshot = this.#snapshot(true);
    const text = JSON.stringify({ reason: reason?.trim() || "dashboard_sync_skills" });
    const response = await this.#request(
      `/api/v1/human/persistent-workspaces/${workspaceId}/sync-skills`,
      snapshot,
      signal,
      false,
      text,
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    const val = body.value;
    if (
      !object(val) ||
      typeof val.schema_version !== "string" ||
      typeof val.workspace_id !== "string" ||
      val.workspace_id !== workspaceId ||
      typeof val.status !== "string" ||
      typeof val.aifm_skills_url !== "string" ||
      typeof val.synced_at !== "string" ||
      typeof val.audit_seq !== "number" ||
      typeof val.audit_hash !== "string"
    ) {
      throw new HumanContractError();
    }
    return this.#finishRead(
      {
        schema_version: val.schema_version,
        workspace_id: val.workspace_id,
        status: val.status,
        aifm_skills_url: val.aifm_skills_url,
        synced_at: val.synced_at,
        audit_seq: val.audit_seq,
        audit_hash: val.audit_hash,
      },
      snapshot,
      signal,
    );
  }
  /** Put a persistent Unleash workspace to sleep (stops container/Pod while preserving /workspace). */
  async pausePersistentWorkspace(
    workspaceId: string,
    reason?: string,
    signal?: AbortSignal,
  ): Promise<PersistentWorkspaceRecordV1> {
    const snapshot = this.#snapshot(true);
    const text = JSON.stringify({ reason: reason?.trim() || "dashboard_pause" });
    const response = await this.#request(
      persistentWorkspaceUrls.action(workspaceId, "pause"),
      snapshot,
      signal,
      false,
      text,
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    const receipt = this.#finishRead(parsePersistentWorkspaceRecord(body.value), snapshot, signal);
    if (receipt.workspace_id !== workspaceId) throw new HumanContractError();
    return receipt;
  }
  /** Trigger an immediate Kill-Switch on a persistent Unleash workspace (revokes UI sessions & destroys workload). */
  async killPersistentWorkspace(
    workspaceId: string,
    reason: string,
    removeVolume = false,
    signal?: AbortSignal,
  ): Promise<PersistentWorkspaceDeleteResponseV1> {
    const snapshot = this.#snapshot(true);
    const text = JSON.stringify({
      reason: reason.trim() || "dashboard_kill_switch",
      remove_volume: removeVolume,
    });
    const response = await this.#request(
      persistentWorkspaceUrls.action(workspaceId, "kill"),
      snapshot,
      signal,
      false,
      text,
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    const receipt = this.#finishRead(parsePersistentWorkspaceDeleteResponse(body.value), snapshot, signal);
    // CLD-087: when removeVolume=true on a Retain/archive StorageClass, the gateway honestly
    // reports volume_removed=false ONLY with volume_erasure_status="retained_or_purge_pending";
    // any silent volume_removed mismatch or !removeVolume && volume_removed=true is a contract error.
    const honestRetained = removeVolume && !receipt.volume_removed
      && receipt.volume_erasure_status === "retained_or_purge_pending";
    if (
      receipt.workspace_id !== workspaceId
      || receipt.state !== "KILLED"
      || (receipt.volume_removed !== removeVolume && !honestRetained)
    ) {
      throw new HumanContractError();
    }
    return receipt;
  }
  /** Trigger an immediate Kill-Switch scoped to one business/data workspace (ovpt.workspaces.v1). */
  async killDataWorkspace(
    dataWorkspaceId: string,
    reason: string,
    removeVolumes = false,
    signal?: AbortSignal,
  ): Promise<DataWorkspaceKillSwitchResponseV1> {
    const snapshot = this.#snapshot(true);
    const text = JSON.stringify({
      reason: reason.trim() || "dashboard_data_workspace_kill_switch",
      remove_volumes: removeVolumes,
    });
    const response = await this.#request(
      persistentWorkspaceUrls.killDataWorkspace(dataWorkspaceId),
      snapshot,
      signal,
      false,
      text,
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    const receipt = this.#finishRead(parseDataWorkspaceKillSwitchResponse(body.value), snapshot, signal);
    if (receipt.data_workspace_id !== dataWorkspaceId) throw new HumanContractError();
    return receipt;
  }
  /** AUD-P5-AIGUARD-015 / UX-23: Issue a short-lived single-use UI Proxy ticket before opening workspace UI. */
  async issuePersistentWorkspaceUiTicket(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<PersistentWorkspaceUiTicketWithLaunchV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(
      persistentWorkspaceUrls.action(workspaceId, "ui-ticket"),
      snapshot,
      signal,
      false,
      "{}",
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    const base = this.#finishRead(parsePersistentWorkspaceUiTicketResponse(body.value), snapshot, signal);
    if (base.workspace_id !== workspaceId) throw new HumanContractError();
    const raw = object(body.value) ? body.value : {};
    if (
      raw.launch_path !== undefined &&
      raw.launch_path !== null &&
      !isSafeWorkspaceAuthPath(raw.launch_path, "/_auth/launch")
    ) {
      throw new HumanContractError();
    }
    const launchPath =
      typeof raw.launch_path === "string" ? raw.launch_path : undefined;
    const dwsId =
      typeof raw.data_workspace_id === "string" && uuid(raw.data_workspace_id)
        ? raw.data_workspace_id
        : undefined;
    const dwsSlug = typeof raw.data_workspace_slug === "string" ? raw.data_workspace_slug : undefined;
    return {
      ...base,
      ...(launchPath ? { launch_path: launchPath } : {}),
      ...(dwsId ? { data_workspace_id: dwsId } : {}),
      ...(dwsSlug ? { data_workspace_slug: dwsSlug } : {}),
    };
  }
  /** UX-26: List configured enterprise AI providers (Administration read, zero plaintext secrets). */
  async enterpriseProviders(signal?: AbortSignal): Promise<EnterpriseProvidersListResponseV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request("/api/v1/human/admin/providers", snapshot, signal);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    const val = body.value;
    if (
      !object(val) ||
      typeof val.version !== "number" ||
      typeof val.tenant_id !== "string" ||
      typeof val.can_manage !== "boolean" ||
      typeof val.evaluated_at !== "string" ||
      !Array.isArray(val.items)
    ) {
      throw new HumanContractError();
    }
    return this.#finishRead(
      {
        version: val.version,
        tenant_id: val.tenant_id,
        can_manage: val.can_manage,
        evaluated_at: val.evaluated_at,
        items: val.items.map(parseEnterpriseProvider),
        read_receipt: parseReadReceipt(val.read_receipt),
      },
      snapshot,
      signal,
    );
  }
  /** UX-26: Create an enterprise AI provider configuration (org-admin write, audited before effect). */
  async createEnterpriseProvider(
    input: CreateEnterpriseProviderInputV1,
    signal?: AbortSignal,
  ): Promise<EnterpriseProviderWriteResponseV1> {
    if (!validProviderId(input.id.trim())) throw new HumanContractError();
    const snapshot = this.#snapshot(true);
    const response = await this.#request(
      "/api/v1/human/admin/providers",
      snapshot,
      signal,
      false,
      JSON.stringify(input),
      "POST",
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    const val = body.value;
    if (
      !object(val) ||
      typeof val.version !== "number" ||
      typeof val.audit_event_id !== "string" ||
      typeof val.audit_hash !== "string"
    ) {
      throw new HumanContractError();
    }
    return this.#finishRead(
      {
        version: val.version,
        provider: parseEnterpriseProvider(val.provider),
        audit_event_id: val.audit_event_id,
        audit_hash: val.audit_hash,
      },
      snapshot,
      signal,
    );
  }
  /** UX-26: Update an enterprise AI provider configuration (org-admin write, audited before effect). */
  async patchEnterpriseProvider(
    providerId: string,
    input: PatchEnterpriseProviderInputV1,
    signal?: AbortSignal,
  ): Promise<EnterpriseProviderWriteResponseV1> {
    const cleanId = providerId.trim();
    if (!validProviderId(cleanId)) throw new HumanContractError();
    const snapshot = this.#snapshot(true);
    const response = await this.#request(
      `/api/v1/human/admin/providers/${cleanId}`,
      snapshot,
      signal,
      false,
      JSON.stringify(input),
      "PATCH",
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    const val = body.value;
    if (
      !object(val) ||
      typeof val.version !== "number" ||
      typeof val.audit_event_id !== "string" ||
      typeof val.audit_hash !== "string"
    ) {
      throw new HumanContractError();
    }
    return this.#finishRead(
      {
        version: val.version,
        provider: parseEnterpriseProvider(val.provider),
        audit_event_id: val.audit_event_id,
        audit_hash: val.audit_hash,
      },
      snapshot,
      signal,
    );
  }
  /** UX-26: Dynamically discover active enterprise models (c14-gateway live / Astra 6.3). */
  async enterpriseModels(signal?: AbortSignal): Promise<EnterpriseModelsResponseV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request("/api/v1/human/admin/models", snapshot, signal);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    const val = body.value;
    if (
      !object(val) ||
      typeof val.version !== "number" ||
      typeof val.source !== "string" ||
      typeof val.fetched_at !== "string" ||
      typeof val.default_model_id !== "string" ||
      !Array.isArray(val.policy_allowed_model_ids) ||
      !Array.isArray(val.models)
    ) {
      throw new HumanContractError();
    }
    const models: EnterpriseModelItemV1[] = val.models.map((item) => {
      if (
        !object(item) ||
        typeof item.id !== "string" ||
        typeof item.display_name !== "string" ||
        typeof item.provider !== "string" ||
        !Array.isArray(item.capabilities) ||
        typeof item.context_window !== "number" ||
        typeof item.status !== "string" ||
        typeof item.allowed_by_policy !== "boolean" ||
        typeof item.is_default !== "boolean"
      ) {
        throw new HumanContractError();
      }
      return {
        id: item.id,
        display_name: item.display_name,
        provider: item.provider,
        capabilities: item.capabilities.filter((c): c is string => typeof c === "string"),
        context_window: item.context_window,
        status: item.status,
        allowed_by_policy: item.allowed_by_policy,
        is_default: item.is_default,
        ...(typeof item.model_source === "string" ? { model_source: item.model_source } : {}),
        ...(typeof item.capabilities_declared === "boolean" ? { capabilities_declared: item.capabilities_declared } : {}),
        ...(typeof item.context_window_declared === "boolean" ? { context_window_declared: item.context_window_declared } : {}),
      };
    });
    return this.#finishRead(
      {
        version: val.version,
        source: val.source,
        fetched_at: val.fetched_at,
        default_model_id: val.default_model_id,
        policy_allowed_model_ids: val.policy_allowed_model_ids.filter((id): id is string => typeof id === "string"),
        models,
        read_receipt: parseReadReceipt(val.read_receipt),
        ...(typeof val.mixed_with_builtin === "boolean" ? { mixed_with_builtin: val.mixed_with_builtin } : {}),
        ...(typeof val.truncated === "boolean" ? { truncated: val.truncated } : {}),
        ...(typeof val.discovery_limit === "number" ? { discovery_limit: val.discovery_limit } : {}),
        ...(typeof val.total_discovered === "number" ? { total_discovered: val.total_discovered } : {}),
      },
      snapshot,
      signal,
    );
  }
  /** UX-26/27: Read tenant enterprise workspace & PVC policy. */
  async enterpriseWorkspacePolicy(signal?: AbortSignal): Promise<EnterpriseWorkspacePolicyGetResponseV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request("/api/v1/human/admin/workspace-policy", snapshot, signal);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    const val = body.value;
    if (
      !object(val) ||
      typeof val.version !== "number" ||
      typeof val.tenant_id !== "string" ||
      typeof val.can_manage !== "boolean" ||
      typeof val.updated_at !== "string"
    ) {
      throw new HumanContractError();
    }
    return this.#finishRead(
      {
        version: val.version,
        tenant_id: val.tenant_id,
        can_manage: val.can_manage,
        ...(typeof val.can_sync_skills === "boolean" ? { can_sync_skills: val.can_sync_skills } : {}),
        policy: parseEnterprisePolicy(val.policy),
        updated_at: val.updated_at,
        updated_by: typeof val.updated_by === "string" ? val.updated_by : undefined,
        ...(typeof val.is_default === "boolean" ? { is_default: val.is_default } : {}),
        read_receipt: parseReadReceipt(val.read_receipt),
      },
      snapshot,
      signal,
    );
  }
  /** UX-26/27: Update tenant enterprise workspace & PVC policy (org-admin write, audited before effect). */
  async updateEnterpriseWorkspacePolicy(
    input: UpdateEnterpriseWorkspacePolicyInputV1,
    signal?: AbortSignal,
  ): Promise<EnterpriseWorkspacePolicyWriteResponseV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(
      "/api/v1/human/admin/workspace-policy",
      snapshot,
      signal,
      false,
      JSON.stringify(input),
      "PUT",
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    const val = body.value;
    if (
      !object(val) ||
      typeof val.version !== "number" ||
      typeof val.tenant_id !== "string" ||
      typeof val.updated_at !== "string" ||
      typeof val.updated_by !== "string" ||
      typeof val.audit_event_id !== "string" ||
      typeof val.audit_hash !== "string"
    ) {
      throw new HumanContractError();
    }
    return this.#finishRead(
      {
        version: val.version,
        tenant_id: val.tenant_id,
        policy: parseEnterprisePolicy(val.policy),
        updated_at: val.updated_at,
        updated_by: val.updated_by,
        audit_event_id: val.audit_event_id,
        audit_hash: val.audit_hash,
      },
      snapshot,
      signal,
    );
  }
  /** AUD-P5-AIGUARD-016: Record a durable audited decision keeping a pending egress attempt denied. */
  async keepEgressAttemptDenied(
    attemptId: string,
    operationId: string,
    reason?: string,
    signal?: AbortSignal,
  ): Promise<EgressKeepDeniedReceiptV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(
      egressKeepDeniedUrl(attemptId),
      snapshot,
      signal,
      false,
      egressKeepDeniedBody(operationId, reason),
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseEgressKeepDeniedReceipt(body.value), snapshot, signal);
  }
  /** List Mode 2 ephemeral sandboxes & real-time isolation proofs for the authenticated tenant. */
  async listEphemeralSandboxes(signal?: AbortSignal): Promise<EphemeralSandboxListResponseV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(ephemeralSandboxUrls.list(), snapshot, signal);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    return this.#finishRead(parseEphemeralSandboxList(body.value), snapshot, signal);
  }
  /** Trigger an immediate emergency kill on an active Mode 2 ephemeral sandbox (destroys Job/Pod & revokes permits). */
  async killEphemeralSandbox(
    operationId: string,
    reason: string,
    signal?: AbortSignal,
  ): Promise<EphemeralSandboxViewV1> {
    const snapshot = this.#snapshot(true);
    const text = JSON.stringify({
      reason: reason.trim() || "dashboard_emergency_kill",
    });
    const response = await this.#request(
      ephemeralSandboxUrls.kill(operationId),
      snapshot,
      signal,
      false,
      text,
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    const receipt = this.#finishRead(parseEphemeralSandboxView(body.value), snapshot, signal);
    if (receipt.operation_id !== operationId) throw new HumanContractError();
    return receipt;
  }
  /** Newest authorized events first. The first page carries the sealed `live_cursor` from which `listen` continues without replay. */
  async recentEvents(selection: HumanSelection, signal?: AbortSignal): Promise<HumanRecentEventPage> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(humanRecentEventsUrl(selection), snapshot, signal);
    const body = await this.#json(response, snapshot);
    const page = this.#validateEventPage(parseHumanRecentEventPage(body.value, selection.cursor == null), snapshot, selection);
    return this.#finishRead(page, snapshot, signal);
  }
  async event(id: string, view: HumanSelection["view"], signal?: AbortSignal) {
    if (!uuid(id)) throw new HumanContractError();
    const snapshot = this.#snapshot(true);
    const body = await this.#json(await this.#request(`/api/v1/human/events/${id}?view=${view}`, snapshot, signal), snapshot);
    const page = this.#validatePage(parseHumanEventPage(body.value), snapshot);
    if (page.view !== view || page.items.length !== 1 || page.has_more || page.items[0]?.metadata.id !== id) throw new HumanContractError();
    return this.#finishRead(page, snapshot, signal);
  }
  async exportSelection(selection: { view: HumanSelection["view"]; resource: ResourceRef } & JournalServerSearchFilterV1, signal: AbortSignal,
    onProgress: (pages: number, bytes: number) => void): Promise<Blob> {
    const snapshot = this.#snapshot(true);
    const timeout = AbortSignal.timeout(HUMAN_EXPORT_LIMITS.milliseconds);
    const cancel = AbortSignal.any([signal, timeout]);
    const pages: { items: HumanEventPage["items"]; read_receipt: HumanEventPage["read_receipt"] }[] = [];
    const cursors = new Set<string>(); let cursor: string | null = null; let bytes = 0;
    for (let index = 0; index < HUMAN_EXPORT_LIMITS.pages; index++) {
      cancel.throwIfAborted(); this.#assert(snapshot);
      const body = await this.#json(await this.#request(humanUrl("export", { ...selection, cursor }), snapshot, cancel), snapshot);
      const page = this.#validatePage(parseHumanEventPage(body.value, true), snapshot);
      if (page.archived_through_seq !== undefined) {
        throw new Error(`Export arrêté. Le journal vivant commence après l’événement archivé n° ${page.archived_through_seq}. Demandez les archives à l’opérateur.`);
      }
      if (page.view !== selection.view || page.items.some((item) => item.metadata.resource.kind !== selection.resource.kind ||
        item.metadata.resource.resource_id !== selection.resource.resource_id)) throw new HumanContractError();
      bytes += body.bytes;
      if (bytes > HUMAN_EXPORT_LIMITS.bytes) throw new Error("Export arrêté à 4 Mio. Aucune sélection partielle n’a été téléchargée.");
      pages.push({ items: page.items, read_receipt: page.read_receipt }); onProgress(pages.length, bytes);
      cancel.throwIfAborted(); this.#assert(snapshot);
      if (page.selection_complete) {
        const blob = new Blob([JSON.stringify({ format: "ai-guard-human-export-v1", selection: { ...selection,
          tenant_id: snapshot.context?.tenant_id, organization_scope: snapshot.context?.organization_scope, mode: snapshot.context?.mode },
          authorization_version: page.authorization_version, coverage: "authorized_selection", selection_complete: true, pages })], { type: "application/json" });
        if (blob.size > HUMAN_EXPORT_LIMITS.bytes) throw new Error("Export arrêté à 4 Mio. Réduisez la sélection.");
        return this.#finishRead(blob, snapshot, cancel);
      }
      cursor = page.next_cursor;
      if (!cursor || cursors.has(cursor)) throw new HumanContractError(); cursors.add(cursor);
    }
    throw new Error("Export arrêté après 25 pages. Aucune sélection partielle n’a été téléchargée. Choisissez une ressource plus précise.");
  }
  /** M321 (LEV-21 / LEV-18): Acquire a short-lived server-verified MFA step-up token. */
  async mfaStepUp(
    input: { confirm_credential?: string; operation?: string } = {},
    signal?: AbortSignal,
  ): Promise<MfaStepUpResponseV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(
      M321_URLS.mfaStepUp(),
      snapshot,
      signal,
      false,
      JSON.stringify(input),
      "POST",
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    if (!object(body.value) || typeof body.value.step_up_token !== "string") throw new HumanContractError();
    return this.#finishRead(body.value as unknown as MfaStepUpResponseV1, snapshot, signal);
  }

  /** M321 (LEV-04): Audited batch approve/reject up to 50 items with mandatory shared reason and optional TTL. */
  async approvalsBatchDecide(
    input: BatchDecideInputV1,
    signal?: AbortSignal,
  ): Promise<BatchDecideResponseV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(
      M321_URLS.batchDecide(),
      snapshot,
      signal,
      false,
      JSON.stringify(input),
      "POST",
      30_000,
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    if (!object(body.value) || typeof body.value.batch_id !== "string") throw new HumanContractError();
    return this.#finishRead(body.value as unknown as BatchDecideResponseV1, snapshot, signal);
  }

  /** M321 (LEV-04): Canonical SuitePendingSummary for AI-Guard. */
  async suitePendingSummary(signal?: AbortSignal): Promise<SuitePendingSummaryV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(M321_URLS.suitePendingSummary(), snapshot, signal);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    if (!object(body.value) || typeof body.value.total_pending !== "number") throw new HumanContractError();
    return this.#finishRead(body.value as unknown as SuitePendingSummaryV1, snapshot, signal);
  }

  /** M321 (LEV-04): BFF-aggregated Suite Approvals Inbox feed across same-lane peers (graceful degradation). */
  async suiteApprovalsFeed(signal?: AbortSignal): Promise<SuiteApprovalsFeedResponseV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(M321_URLS.suiteApprovalsFeed(), snapshot, signal, false, undefined, "GET", 10_000);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    if (!object(body.value) || !Array.isArray(body.value.items)) throw new HumanContractError();
    return this.#finishRead(body.value as unknown as SuiteApprovalsFeedResponseV1, snapshot, signal);
  }

  /** M321 (LEV-09 / LEV-18): Inline policy allow/deny/default toggle directly from Providers catalog. */
  async togglePolicyModel(
    input: TogglePolicyModelInputV1,
    signal?: AbortSignal,
  ): Promise<TogglePolicyModelResponseV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(
      M321_URLS.togglePolicyModel(),
      snapshot,
      signal,
      false,
      JSON.stringify(input),
      "POST",
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    if (!object(body.value) || typeof body.value.audit_event_id !== "string") throw new HumanContractError();
    return this.#finishRead(body.value as unknown as TogglePolicyModelResponseV1, snapshot, signal);
  }

  /** M321 (LEV-21): Strictly caller-scoped Personal Mode blocks & unlock requests. */
  async meRequestsAndBlocks(signal?: AbortSignal): Promise<PersonalRequestsAndBlocksResponseV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(M321_URLS.meRequestsAndBlocks(), snapshot, signal);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    if (!object(body.value) || !Array.isArray(body.value.blocks) || !Array.isArray(body.value.requests)) {
      throw new HumanContractError();
    }
    return this.#finishRead(body.value as unknown as PersonalRequestsAndBlocksResponseV1, snapshot, signal);
  }

  /** M321 (LEV-21): 1-click unlock request from Personal Mode (strictly audited & caller-owned). */
  async createPersonalEgressRequest(
    input: PersonalEgressRequestInputV1,
    signal?: AbortSignal,
  ): Promise<PersonalEgressRequestResponseV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(
      M321_URLS.meEgressRequest(),
      snapshot,
      signal,
      false,
      JSON.stringify(input),
      "POST",
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    if (!object(body.value) || typeof body.value.request_id !== "string") throw new HumanContractError();
    return this.#finishRead(body.value as unknown as PersonalEgressRequestResponseV1, snapshot, signal);
  }

  /** M321 (LEV-21): Atomic Emergency Containment Center (server-enforced MFA step-up + audit log). */
  async emergencyContain(
    input: EmergencyContainInputV1,
    stepUpToken?: string,
    signal?: AbortSignal,
  ): Promise<EmergencyContainResponseV1> {
    const snapshot = this.#snapshot(true);
    const extraHeaders: Record<string, string> = {};
    if (stepUpToken?.trim()) extraHeaders["X-AIGuard-Step-Up"] = stepUpToken.trim();
    const response = await this.#request(
      M321_URLS.emergencyContain(),
      snapshot,
      signal,
      false,
      JSON.stringify(input),
      "POST",
      30_000,
      extraHeaders,
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    if (!object(body.value) || typeof body.value.containment_id !== "string") throw new HumanContractError();
    return this.#finishRead(body.value as unknown as EmergencyContainResponseV1, snapshot, signal);
  }

  /** M321 (LEV-18): Idempotent OVPT Suite workspace provisioning wizard + consolidated receipt. */
  async suiteProvisionWorkspace(
    input: SuiteProvisionWorkspaceInputV1,
    signal?: AbortSignal,
  ): Promise<SuiteProvisionWorkspaceReceiptV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(
      M321_URLS.suiteProvisionWorkspace(),
      snapshot,
      signal,
      false,
      JSON.stringify(input),
      "POST",
      30_000,
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    const val = body.value;
    if (
      !object(val) ||
      typeof val.receipt_id !== "string" ||
      val.receipt_id.trim().length === 0 ||
      typeof val.slug !== "string" ||
      val.slug !== input.slug ||
      typeof val.idempotency_key !== "string" ||
      val.idempotency_key !== input.idempotency_key ||
      !Array.isArray(val.results) ||
      !val.results.every((entry) => object(entry) && typeof entry.app === "string" && typeof entry.status === "string")
    ) {
      throw new HumanContractError();
    }
    return this.#finishRead(val as unknown as SuiteProvisionWorkspaceReceiptV1, snapshot, signal);
  }

  /** M321 (LEV-18): IdP group -> role & cross-suite permissions preview. */
  async suiteIdpMappingPreview(
    params?: { group?: string; role?: string },
    signal?: AbortSignal,
  ): Promise<IdpMappingPreviewResponseV1> {
    const snapshot = this.#snapshot(true);
    const response = await this.#request(M321_URLS.suiteIdpMappingPreview(params), snapshot, signal);
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    if (!object(body.value) || !Array.isArray(body.value.suite_projections)) throw new HumanContractError();
    return this.#finishRead(body.value as unknown as IdpMappingPreviewResponseV1, snapshot, signal);
  }

  /** M321 (LEV-18): Multi-app emergency revocation (Admin + MFA step-up + exact confirm_subject + audit receipt). */
  async suiteEmergencyRevoke(
    input: SuiteEmergencyRevokeInputV1,
    stepUpToken?: string,
    signal?: AbortSignal,
  ): Promise<SuiteEmergencyRevokeReceiptV1> {
    const snapshot = this.#snapshot(true);
    const extraHeaders: Record<string, string> = {};
    if (stepUpToken?.trim()) extraHeaders["X-AIGuard-Step-Up"] = stepUpToken.trim();
    const response = await this.#request(
      M321_URLS.suiteEmergencyRevoke(),
      snapshot,
      signal,
      false,
      JSON.stringify(input),
      "POST",
      30_000,
      extraHeaders,
    );
    const body = await this.#json(response, snapshot, ADMIN_PAGE_BYTES);
    if (!object(body.value) || typeof body.value.revocation_receipt_id !== "string") throw new HumanContractError();
    return this.#finishRead(body.value as unknown as SuiteEmergencyRevokeReceiptV1, snapshot, signal);
  }

  /** M321 (LEV-21 / LEV-07): Standardized server-filtered Usage export (JSON or CSV). */
  async usageExport(
    params?: {
      period?: "7d" | "30d" | "90d" | "custom";
      from_ts?: string;
      to_ts?: string;
      ws?: string;
      trace?: string;
      format?: "json" | "csv";
    },
    signal?: AbortSignal,
  ): Promise<Blob> {
    const snapshot = this.#snapshot(true);
    this.#served(snapshot, "usage_read");
    const fmt = params?.format ?? "json";
    const response = await this.#request(
      M321_URLS.usageExport({ ...params, format: fmt }),
      snapshot,
      signal,
      false,
      undefined,
      "GET",
      30_000,
      fmt === "csv" ? { Accept: "text/csv, application/json" } : undefined,
    );
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/html") || contentType.includes("application/xhtml")) {
      throw new HumanContractError();
    }
    if (fmt === "json" && contentType && !contentType.includes("application/json") && !contentType.includes("+json")) {
      throw new HumanContractError();
    }
    if (fmt === "csv" && contentType && !contentType.includes("text/csv") && !contentType.includes("text/plain")) {
      throw new HumanContractError();
    }
    const text = await response.text();
    this.#assert(snapshot);
    const trimmedText = text.trim();
    if (!trimmedText || /^<(?:!doctype|html)\b/i.test(trimmedText)) {
      throw new HumanContractError();
    }
    if (fmt === "json") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmedText);
      } catch {
        throw new HumanContractError();
      }
      if (!object(parsed)) {
        throw new HumanContractError();
      }
    }
    return this.#finishRead(
      new Blob([text], { type: fmt === "csv" ? "text/csv;charset=utf-8" : "application/json" }),
      snapshot,
      signal,
    );
  }

  /** `onPage` also receives the position after its batch: a caller whose stream was refused for a while can restart exactly there. */
  async listen(selection: HumanSelection, signal: AbortSignal, onPage: (page: HumanEventPage, position: string) => void,
    onStatus: (status: "connecting" | "live" | "retrying" | "closed") => void): Promise<void> {
    const snapshot = this.#snapshot(true); let cursor: string | null = selection.cursor ?? null; let attempt = 0;
    const cancel = AbortSignal.any([this.#lifetime.signal, this.#scope.signal, signal]);
    while (!cancel.aborted && this.#current(snapshot)) {
      if (attempt === 0) onStatus("connecting");
      try {
        const response = await this.#request(humanUrl("stream", { ...selection, cursor }), snapshot, cancel, true);
        if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw new HumanContractError();
        onStatus("live");
        const reader = response.body.getReader(); const decoder = new TextDecoder();
        const parser = createSseParser((message) => {
          this.#assert(snapshot);
          if (new TextEncoder().encode(message.data).byteLength > 256 * 1024) throw new HumanContractError();
          if (message.event === "error") {
            const value = this.#parseText(message.data);
            this.#reject(this.#parseError(value, sseErrorStatus(value)));
          }
          if (message.event !== "human_audit") return;
          const page = this.#validateEventPage(parseHumanEventPage(this.#parseText(message.data), false, "stream"), snapshot, selection);
          if (!opaque(message.id)) throw new HumanContractError();
          cursor = message.id; onPage(page, message.id); attempt = 0;
        }, 256 * 1024);
        try {
          for (;;) {
            const chunk = await reader.read(); this.#assert(snapshot);
            if (chunk.done) { parser.feed(decoder.decode()); break; }
            parser.feed(decoder.decode(chunk.value, { stream: true }));
          }
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      } catch (error) {
        if (cancel.aborted || !this.#current(snapshot)) return;
        if (error instanceof HumanApiError || error instanceof HumanContractError) throw error;
      }
      if (cancel.aborted || !this.#current(snapshot)) return;
      onStatus("retrying"); attempt++;
      if (cancel.aborted || !this.#current(snapshot)) return;
      await new Promise<void>((resolve) => {
        const finish = () => { clearTimeout(timer); cancel.removeEventListener("abort", finish); resolve(); };
        const timer = setTimeout(finish, Math.min(30000, 1000 * 2 ** Math.min(attempt - 1, 5)));
        cancel.addEventListener("abort", finish, { once: true });
      });
    }
  }
}
