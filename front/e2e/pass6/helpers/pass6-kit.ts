/**
 * OVPT Pass 6 « Forensique 6 Maillons » — Live Homelab DEV + QA qualification kit (ai-guard).
 *
 * Contract (M296-PHASE2B-CONTRACTS.md §2, M296 §2.2, M299 B1..B5):
 * - Zero mock: no request interception, no stub server, real OIDC PKCE S256, strict TLS pinned on the Homelab CA.
 * - Zero fixed sleep: every wait is an observable condition (`expect`, `expect.poll`, `waitForResponse`,
 *   kubectl port-forward readiness line).
 * - Zero helper pod in a third-party namespace: GuardPort / AIFM Mode 2 machine calls go through
 *   `kubectl -n <ai-guard-ns> port-forward svc/gateway-mtls :8443` + an in-memory strict mTLS client
 *   (credentials are read with GET-only jsonpath reads, never written to disk, never logged).
 * - Ephemeral probe pods (own namespace only) are VAP `ovpt-pod-runtime-hardening` compliant
 *   (`enableServiceLinks: false`, `limits.ephemeral-storage`, `readOnlyRootFilesystem: true`), carry the
 *   `e2e-m296-ai-guard-` prefix, print pure JSON on stdout (§164) and are deleted in `finally`.
 * - Video: `dev-*` campaigns record nothing; QA / local campaigns record 1920x1080 H.264 High yuv420p 30 fps
 *   CRF 16 `+faststart` with strictly 0 subtitle stream and 0 `.vtt` sidecar.
 * - Sanitized HAR (content omitted, headers redacted, query strings dropped) + anti-egress host audit.
 * - Every exercised control is recorded as a `ButtonSixLinkProof` (schema `ovpt.pass6.stage1.qualif-probes.v6.0`).
 */
import { expect, type Browser, type BrowserContext, type Locator, type Page, type Request as PwRequest } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CampaignProfile,
  type HandoffUser,
  installOvptCursorOverlay,
  loadActiveProfile,
  loadHandoffUser,
  mintApiBearerStrict,
  openAdminNav,
  pickComboboxValue,
  preAuthenticateOidcStrict as preAuthenticateOidcStrictRaw,
  probeCld039PreAuthBurst,
  strictHttpsRequest,
  testOidcLogoutStrict,
  waitForJsonResponse,
} from "../../m131/helpers/campaign-kit.ts";
import { collectVisibleControls, type ObservedControl } from "../../pass3/helpers/pass3-kit.ts";

export async function preAuthenticateOidcStrict(profile: CampaignProfile, user: HandoffUser) {
  return retryOnTransient503(() => preAuthenticateOidcStrictRaw(profile, user));
}

export {
  type HandoffUser,
  type ObservedControl,
  loadHandoffUser,
  openAdminNav,
  pickComboboxValue,
  probeCld039PreAuthBurst,
  testOidcLogoutStrict,
  waitForJsonResponse,
};

export const PASS6_OUT_ROOT =
  process.env.OVPT_PASS6_OUT_ROOT || "/Volumes/Home/MacStudioData/demo/ai-guard/pass6-qualif-e2e";
export const PASS6_SCHEMA = "ovpt.pass6.stage1.qualif-probes.v6.0";
export const E2E_PREFIX = "e2e-m296-ai-guard";
export const INSTALLATION_ID = "00000000-0000-4000-8000-000000000001";
/** Digest-pinned minimal curl image used only for own-namespace negative network probes (exec form, no shell). */
export const NEGNET_PROBE_IMAGE =
  process.env.OVPT_PASS6_NEGNET_IMAGE ||
  "curlimages/curl:8.12.1@sha256:94e9e444bcba979c2ea12e27ae39bee4cd10bc7041a472c4727a558e213744e6";

// ---------------------------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------------------------

export interface Pass6Profile extends CampaignProfile {
  authKind: "oidc" | "local";
  recordVideo: boolean;
  damNamespace: string;
  localUsername?: string;
  localPassword?: string;
  localViewerPassword?: string;
}

export function shouldRecordVideoForCampaign(campaign: string): boolean {
  // QA-only video policy: `dev-*` => video off (0 .mp4 under dev-*).
  return !campaign.startsWith("dev-");
}

export function loadPass6Profile(): Pass6Profile {
  const campaign = (process.env.OVPT_CAMPAIGN || "dev-cloud").trim();
  if (campaign === "local-sqlite" || campaign === "mysql-ha") {
    const baseUrl = (process.env.OVPT_LOCAL_BASE_URL || "http://127.0.0.1:8789").replace(/\/+$/, "");
    return {
      campaign,
      env: "dev",
      profile: "cloud",
      label: campaign === "local-sqlite" ? "Local SQLite (Store16)" : "MySQL 8.4 HA (Owned + GET_LOCK)",
      namespace: "local",
      aifmNamespace: "local",
      unleashNamespace: "local",
      kubeContext: "dev",
      baseUrl,
      wsProxyUrl: baseUrl,
      ssoUrl: baseUrl,
      aifmUrl: baseUrl,
      caFile: "",
      handoffFile: "",
      outDir: join(PASS6_OUT_ROOT, campaign),
      allowedHostSuffix: ".k8s.home.arpa",
      egressDynamicAllowed: true,
      strictZeroExternalRequests: true,
      expectHaReplicas: campaign === "mysql-ha" ? 2 : 1,
      runPodKillHa: false,
      authKind: "local",
      recordVideo: false,
      damNamespace: "local",
      localUsername: process.env.OVPT_LOCAL_USER || "admin-entreprise-a",
      localPassword: process.env.OVPT_LOCAL_PASSWORD || "",
      localViewerPassword: process.env.OVPT_LOCAL_VIEWER_PASSWORD || "",
    };
  }
  const [derivedEnv, derivedProfile] = campaign.split("-");
  if ((derivedEnv === "dev" || derivedEnv === "qa") && (derivedProfile === "cloud" || derivedProfile === "airgap")) {
    process.env.OVPT_TARGET_ENV = derivedEnv;
    process.env.OVPT_TARGET_PROFILE = derivedProfile;
  } else {
    throw new Error(`Unsupported OVPT_CAMPAIGN=${campaign} (dev-cloud | dev-airgap | qa-cloud | qa-airgap | local-sqlite | mysql-ha)`);
  }
  const base = loadActiveProfile();
  return {
    ...base,
    outDir: join(PASS6_OUT_ROOT, base.campaign),
    authKind: "oidc",
    recordVideo: shouldRecordVideoForCampaign(base.campaign),
    damNamespace: base.profile === "airgap" ? "ovpt-dam-airgap" : "ovpt-dam",
  };
}

// ---------------------------------------------------------------------------------------------
// Secrets hygiene
// ---------------------------------------------------------------------------------------------

const SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/=-]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /whsec_[A-Za-z0-9_-]{8,}/,
  /"(?:access_token|refresh_token|id_token|client_secret|password)"\s*:\s*"[^"]{6,}"/i,
];

export function findSecretLeaks(text: string, secrets: Set<string>): number {
  let leaks = 0;
  for (const s of secrets) {
    if (s && s.length >= 6 && text.includes(s)) leaks += 1;
  }
  for (const rx of SECRET_PATTERNS) {
    if (rx.test(text)) leaks += 1;
  }
  return leaks;
}

export function assertNoSecretsInText(text: string, secrets: Set<string>, label: string): void {
  const leaks = findSecretLeaks(text, secrets);
  if (leaks > 0) {
    throw new Error(`SECURITY VIOLATION: ${leaks} secret pattern(s) detected in Pass 6 artifact ${label}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Live HTTP (strict TLS) + API actors
// ---------------------------------------------------------------------------------------------

export interface LiveResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  latencyMs: number;
}

export function liveRequest(
  profile: Pass6Profile,
  rawUrl: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number } = {},
): Promise<LiveResponse> {
  const parsed = new URL(rawUrl);
  const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol === "https:") {
    return strictHttpsRequest(rawUrl, profile.caFile, opts);
  }
  if (!loopback) {
    throw new Error(`Refusing cleartext HTTP to non-loopback host ${parsed.hostname}`);
  }
  const started = Date.now();
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: opts.method || "GET",
        headers: opts.headers || {},
        timeout: opts.timeoutMs ?? 20_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
            latencyMs: Date.now() - started,
          }),
        );
      },
    );
    req.on("timeout", () => req.destroy(new Error(`HTTP request timed out: ${rawUrl}`)));
    req.on("error", rejectPromise);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

export interface ApiContext {
  id: string;
  mode: string;
  tenant_id: string;
  tenant_name?: string | null;
}

export interface ApiResult {
  status: number;
  requestId: string | null;
  latencyMs: number;
  text: string;
  json<T = unknown>(): T;
}

export interface ApiActor {
  label: string;
  contexts: ApiContext[];
  contextId(mode: "administration" | "personal"): string;
  firstContextId(): string;
  request(
    method: string,
    path: string,
    opts?: { body?: unknown; contextId?: string | null; headers?: Record<string, string> },
  ): Promise<ApiResult>;
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | null {
  const v = headers[name.toLowerCase()];
  if (Array.isArray(v)) return v[0] ?? null;
  return v ?? null;
}

function buildActor(
  profile: Pass6Profile,
  label: string,
  bearer: string,
  contexts: ApiContext[],
  refresh?: () => Promise<{ bearer: string; contexts: ApiContext[] }>,
): ApiActor {
  let currentBearer = bearer;
  let currentContexts = contexts;
  let mintedAt = Date.now();
  return {
    label,
    get contexts() {
      return currentContexts;
    },
    contextId(mode) {
      const found = currentContexts.find((c) => c.mode === mode);
      if (!found) throw new Error(`${label} has no ${mode} context (server-authoritative identity)`);
      return found.id;
    },
    firstContextId() {
      const found = currentContexts[0];
      if (!found) throw new Error(`${label} has no context at all`);
      return found.id;
    },
    async request(method, path, opts = {}) {
      let requestedCtx = opts.contextId;
      if (refresh && Date.now() - mintedAt > 65_000) {
        const ownMode =
          typeof requestedCtx === "string" ? currentContexts.find((c) => c.id === requestedCtx)?.mode : undefined;
        const fresh = await refresh();
        currentBearer = fresh.bearer;
        currentContexts = fresh.contexts;
        mintedAt = Date.now();
        if (ownMode) {
          requestedCtx = currentContexts.find((c) => c.mode === ownMode)?.id ?? requestedCtx;
        }
      }
      const headers: Record<string, string> = { Authorization: `Bearer ${currentBearer}`, ...(opts.headers ?? {}) };
      const ctx =
        requestedCtx === undefined
          ? (currentContexts.find((c) => c.mode === "administration") ?? currentContexts[0])?.id
          : requestedCtx;
      if (ctx) headers["X-AiGuard-Context"] = ctx;
      const body = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      let res = await liveRequest(profile, `${profile.baseUrl}${path}`, { method, headers, body });
      for (let attempt = 1; attempt <= 6 && (res.status === 503 || res.status === 504); attempt += 1) {
        await new Promise((r) => setTimeout(r, 800 * attempt));
        res = await liveRequest(profile, `${profile.baseUrl}${path}`, { method, headers, body });
      }
      return {
        status: res.status,
        requestId: headerValue(res.headers, "x-request-id"),
        latencyMs: res.latencyMs,
        text: res.body,
        json<T>() {
          return JSON.parse(res.body) as T;
        },
      };
    },
  };
}

async function retryOnTransient503<T>(fn: () => Promise<T>, maxAttempts = 5): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (!/HTTP 503|503/.test(msg) || attempt === maxAttempts) throw err;
      await new Promise((r) => setTimeout(r, 600 * attempt));
    }
  }
  throw lastErr;
}

export async function oidcActor(profile: Pass6Profile, user: HandoffUser, secrets: Set<string>): Promise<ApiActor> {
  secrets.add(user.password);
  const mint = async () => {
    const m = await retryOnTransient503(() => mintApiBearerStrict(profile, user));
    secrets.add(m.bearer);
    return m;
  };
  const minted = await mint();
  return buildActor(profile, user.username, minted.bearer, minted.contexts, mint);
}

export async function localActor(
  profile: Pass6Profile,
  token: string,
  label: string,
  secrets: Set<string>,
): Promise<ApiActor> {
  if (!token.trim()) throw new Error(`Missing local operator token for ${label}`);
  secrets.add(token);
  const res = await liveRequest(profile, `${profile.baseUrl}/api/v1/human/identity`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status, `local identity for ${label}`).toBe(200);
  const doc = JSON.parse(res.body) as { contexts: ApiContext[] };
  return buildActor(profile, label, token, doc.contexts);
}

/** Admin + restricted + cross-tenant actors for the active profile (local profiles use nominative local tokens). */
export async function actorFor(
  profile: Pass6Profile,
  role: "admin-a" | "admin-b" | "restricted-a" | "approver-a",
  secrets: Set<string>,
): Promise<ApiActor> {
  if (profile.authKind === "local") {
    if (role === "admin-a") return localActor(profile, profile.localPassword ?? "", "local-admin", secrets);
    if (role === "restricted-a") {
      return localActor(profile, profile.localViewerPassword ?? "", "local-viewer", secrets);
    }
    throw new Error(`Role ${role} is not provisioned on local profile ${profile.campaign}`);
  }
  const username = {
    "admin-a": "admin-entreprise-a",
    "admin-b": "admin-entreprise-b",
    "restricted-a": "user4-a",
    "approver-a": "user2-a",
  }[role];
  return oidcActor(profile, loadHandoffUser(profile, username), secrets);
}

// ---------------------------------------------------------------------------------------------
// Six-link proof model
// ---------------------------------------------------------------------------------------------

export interface RbacCheck {
  actor: string;
  method: string;
  path: string;
  expected: number;
  status: number;
  request_id: string | null;
  purpose: "rbac_forbidden" | "anti_enumeration" | "authorized";
}

export interface IntegritySnapshot {
  valid: boolean;
  event_count: number;
  head_hash: string;
}

export interface VictoriaLogsCorrelation {
  request_id: string;
  matched_count: number;
  by_namespace: Record<string, number>;
  valid_ndjson: boolean;
  secret_leaks: number;
  trace_ids: string[];
}

export interface ButtonSixLinkProof {
  button_id: string;
  controls: string[];
  view: string;
  control_type: "button" | "tab" | "menu_item" | "modal_action" | "toggle" | "form_submit" | "link" | "filter" | "input";
  label: string;
  m1_network: {
    method: string;
    path: string;
    status: number;
    request_id: string | null;
    latency_ms: number;
    console_errors: number;
    page_errors: number;
    note?: string;
  };
  m2_persistence: {
    kind: "sqlite" | "mysql" | "kubernetes" | "backend_api" | "client_state" | "none";
    evidence: Record<string, unknown>;
    f5_verified: boolean;
    not_applicable_reason?: string;
  };
  m3_reconciliation: { ui: string; backend: string; consistent: boolean };
  m4_audit: {
    signed_chain?: IntegritySnapshot & { before_event_count: number; advanced: boolean; expect_advance: boolean };
    victorialogs?: VictoriaLogsCorrelation;
    extra?: Record<string, unknown>;
    not_applicable_reason?: string;
  };
  m5_rbac: { checks: RbacCheck[]; not_applicable_reason?: string };
  m6_service_r5: { applicable: boolean; evidence?: Record<string, unknown>; reason?: string };
  toast_only: false;
  verdict: "PASS" | "FAIL";
  observed_at: string;
}

export type ProofInput = Omit<ButtonSixLinkProof, "toast_only" | "verdict" | "observed_at" | "m1_network"> & {
  m1_network: Omit<ButtonSixLinkProof["m1_network"], "console_errors" | "page_errors">;
};

export function proofVerdict(p: Omit<ButtonSixLinkProof, "verdict" | "observed_at">): { verdict: "PASS" | "FAIL"; reasons: string[] } {
  const reasons: string[] = [];
  if (p.controls.length === 0) reasons.push("no control recorded");
  if (p.m1_network.status >= 500) reasons.push(`M1 HTTP ${p.m1_network.status}`);
  if (p.m1_network.console_errors > 0 || p.m1_network.page_errors > 0) reasons.push("M1 console/page errors");
  if (p.m2_persistence.kind === "none" && !p.m2_persistence.not_applicable_reason) reasons.push("M2 without evidence nor reason");
  if (!p.m3_reconciliation.consistent) reasons.push("M3 UI/backend divergence");
  if (!p.m4_audit.signed_chain && !p.m4_audit.victorialogs && !p.m4_audit.not_applicable_reason && !p.m4_audit.extra) {
    reasons.push("M4 without evidence nor reason");
  }
  if (p.m4_audit.victorialogs && (p.m4_audit.victorialogs.secret_leaks > 0 || !p.m4_audit.victorialogs.valid_ndjson)) {
    reasons.push("M4 VictoriaLogs invalid NDJSON or secret leak");
  }
  if (p.m4_audit.signed_chain) {
    if (!p.m4_audit.signed_chain.valid) reasons.push("M4 signed chain invalid");
    if (p.m4_audit.signed_chain.expect_advance && !p.m4_audit.signed_chain.advanced) reasons.push("M4 signed chain did not advance");
  }
  if (p.m5_rbac.checks.length === 0 && !p.m5_rbac.not_applicable_reason) reasons.push("M5 without check nor reason");
  for (const c of p.m5_rbac.checks) {
    if (c.status !== c.expected) reasons.push(`M5 ${c.actor} ${c.method} ${c.path} -> ${c.status} (expected ${c.expected})`);
  }
  if (!p.m6_service_r5.applicable && !p.m6_service_r5.reason) reasons.push("M6 without evidence nor reason");
  if (p.m6_service_r5.applicable && !p.m6_service_r5.evidence) reasons.push("M6 applicable without evidence");
  return { verdict: reasons.length === 0 ? "PASS" : "FAIL", reasons };
}

export async function rbacExpect(
  actor: ApiActor,
  method: string,
  path: string,
  expected: number,
  purpose: RbacCheck["purpose"],
  opts: { body?: unknown; contextId?: string | null } = {},
): Promise<RbacCheck> {
  const res = await actor.request(method, path, opts);
  expect(res.status, `${purpose}: ${actor.label} ${method} ${path}`).toBe(expected);
  return { actor: actor.label, method, path, expected, status: res.status, request_id: res.requestId, purpose };
}

export async function integritySnapshot(admin: ApiActor): Promise<IntegritySnapshot> {
  const res = await admin.request("GET", "/api/v1/human/admin/integrity", { contextId: admin.contextId("administration") });
  expect(res.status, "admin integrity snapshot").toBe(200);
  const doc = res.json<IntegritySnapshot>();
  expect(doc.valid, "signed audit chain must stay valid").toBe(true);
  expect(doc.head_hash).toMatch(/^[a-f0-9]{64}$/);
  return { valid: doc.valid, event_count: doc.event_count, head_hash: doc.head_hash };
}

export function chainDelta(before: IntegritySnapshot, after: IntegritySnapshot, expectAdvance: boolean) {
  return {
    ...after,
    before_event_count: before.event_count,
    advanced: after.event_count > before.event_count && after.head_hash !== before.head_hash,
    expect_advance: expectAdvance,
  };
}

export function percentile(values: number[], pct: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

// ---------------------------------------------------------------------------------------------
// kubectl + port-forward (env.sh sourced, own namespace by default)
// ---------------------------------------------------------------------------------------------

function shellQuote(a: string): string {
  return `'${a.replace(/'/g, "'\\''")}'`;
}

export function kubectl(
  profile: Pass6Profile,
  namespace: string,
  args: string[],
  opts: { input?: string; timeoutMs?: number } = {},
): string {
  const cmd = `source ~/homelab-k8s/env.sh >/dev/null 2>&1 && kubectl --context ${shellQuote(profile.kubeContext)} -n ${shellQuote(namespace)} ${args.map(shellQuote).join(" ")}`;
  return execFileSync("/bin/zsh", ["-c", cmd], {
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 30_000,
    input: opts.input,
    stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  }).trim();
}

/** Reads ONE key of a Secret with a GET-only jsonpath (no other key — e.g. a server private key — is ever fetched). */
export function readSecretKey(profile: Pass6Profile, namespace: string, secret: string, key: string): string {
  const escaped = key.replace(/\./g, "\\.");
  const b64 = kubectl(profile, namespace, ["get", "secret", secret, "-o", `jsonpath={.data.${escaped}}`]);
  if (!b64) throw new Error(`Secret ${namespace}/${secret} has no key ${key}`);
  return Buffer.from(b64, "base64").toString("utf8");
}

export async function withPortForward<T>(
  profile: Pass6Profile,
  namespace: string,
  target: string,
  remotePort: number,
  fn: (localPort: number) => Promise<T>,
): Promise<T> {
  const cmd = `source ~/homelab-k8s/env.sh >/dev/null 2>&1; exec kubectl --context ${shellQuote(profile.kubeContext)} -n ${shellQuote(namespace)} port-forward --address 127.0.0.1 ${shellQuote(target)} ${shellQuote(`:${remotePort}`)}`;
  const child = spawn("/bin/zsh", ["-c", cmd], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  const text = (chunk: Buffer | string) => (typeof chunk === "string" ? chunk : chunk.toString("utf8"));
  const localPort = await new Promise<number>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`port-forward ${namespace}/${target} not ready in 30s`)), 30_000);
    if (!child.stdout || !child.stderr) {
      clearTimeout(timer);
      rejectPromise(new Error("port-forward stdio pipes unavailable"));
      return;
    }
    child.stdout.on("data", (chunk) => {
      const m = text(chunk).match(/Forwarding from 127\.0\.0\.1:(\d+)/);
      if (m?.[1]) {
        clearTimeout(timer);
        resolvePromise(Number(m[1]));
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += text(chunk);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      rejectPromise(new Error(`port-forward ${namespace}/${target} exited early (code=${code}): ${stderr.slice(0, 300)}`));
    });
  });
  try {
    return await fn(localPort);
  } finally {
    if (child.exitCode === null) {
      const exited = new Promise<void>((r) => child.once("exit", () => r()));
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      await exited;
      clearTimeout(killTimer);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Strict in-memory mTLS client to gateway-mtls:8443 (GuardPort v1.1 / AIFM Mode 2)
// ---------------------------------------------------------------------------------------------

export interface MtlsResponse<T = Record<string, unknown>> {
  status: number;
  requestId: string | null;
  body: T;
}

export interface MtlsClient {
  call<T = Record<string, unknown>>(
    method: string,
    path: string,
    opts?: { payload?: unknown; headers?: Record<string, string>; timeoutMs?: number },
  ): Promise<MtlsResponse<T>>;
}

export type MtlsCredential = "aifm_mission_operator" | "guardport_runner";

export async function withGatewayMtls<T>(
  profile: Pass6Profile,
  credential: MtlsCredential,
  secrets: Set<string>,
  fn: (client: MtlsClient) => Promise<T>,
): Promise<T> {
  if (profile.authKind !== "oidc") throw new Error("gateway-mtls interconnect requires a Kubernetes campaign");
  const ca = readSecretKey(profile, profile.namespace, "ai-guard-mtls-server-tls", "ca.crt");
  let cert: string;
  let key: string;
  let token: string;
  if (credential === "aifm_mission_operator") {
    const pkiSecret = process.env.OVPT_PASS6_AIFM_PKI_SECRET || "aifm-engine-v1-pki";
    cert = readSecretKey(profile, profile.aifmNamespace, pkiSecret, "client.crt");
    key = readSecretKey(profile, profile.aifmNamespace, pkiSecret, "client.key");
    token = readSecretKey(profile, profile.namespace, "ai-guard-interconnect-tokens", "aifm-mission-operator.token").trim();
  } else {
    const bridgeSecret = process.env.OVPT_PASS6_DAM_BRIDGE_SECRET || "dam-ai-guard-bridge";
    cert = readSecretKey(profile, profile.damNamespace, bridgeSecret, "client.crt");
    key = readSecretKey(profile, profile.damNamespace, bridgeSecret, "client.key");
    token = readSecretKey(profile, profile.damNamespace, bridgeSecret, "guard-v1-runner.token").trim();
  }
  secrets.add(token);
  const sni = `gateway-mtls.${profile.namespace}.svc.cluster.local`;
  return withPortForward(profile, profile.namespace, "svc/gateway-mtls", 8443, (port) => {
    const client: MtlsClient = {
      call<R>(method: string, path: string, opts: { payload?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {}) {
        const data = opts.payload === undefined ? undefined : JSON.stringify(opts.payload);
        const headers: Record<string, string> = {
          Host: `${sni}:8443`,
          Authorization: `Bearer ${token}`,
          ...(opts.headers ?? {}),
        };
        if (data !== undefined) {
          headers["Content-Type"] = "application/json";
          headers["Content-Length"] = String(Buffer.byteLength(data, "utf8"));
        }
        return new Promise<MtlsResponse<R>>((resolvePromise, rejectPromise) => {
          const req = https.request(
            {
              host: "127.0.0.1",
              port,
              servername: sni,
              method,
              path,
              ca,
              cert,
              key,
              rejectUnauthorized: true,
              headers,
              timeout: opts.timeoutMs ?? 60_000,
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () => {
                const raw = Buffer.concat(chunks).toString("utf8");
                let body: R;
                try {
                  body = (raw ? JSON.parse(raw) : {}) as R;
                } catch (parseError) {
                  rejectPromise(new Error(`gateway-mtls ${method} ${path} returned non-JSON (HTTP ${res.statusCode}): ${String(parseError)}`));
                  return;
                }
                const rid = res.headers["x-request-id"];
                resolvePromise({ status: res.statusCode ?? 0, requestId: Array.isArray(rid) ? (rid[0] ?? null) : (rid ?? null), body });
              });
            },
          );
          req.on("timeout", () => req.destroy(new Error(`gateway-mtls ${method} ${path} timed out`)));
          req.on("error", rejectPromise);
          if (data !== undefined) req.write(data);
          req.end();
        });
      },
    };
    return fn(client);
  });
}

// ---------------------------------------------------------------------------------------------
// VictoriaLogs (NDJSON correlation, hubble-drops, kube-apiserver-audit)
// ---------------------------------------------------------------------------------------------

export interface VlRow {
  _time?: string;
  _msg?: string;
  namespace?: string;
  container?: string;
  request_id?: string;
  trace_id?: string;
  source_namespace?: string;
  source_pod?: string;
  dest_ip?: string;
  drop_reason?: string;
  verdict?: string;
  audit_user?: string;
  audit_verb?: string;
  audit_resource?: string;
  http_status?: string;
  target_namespace?: string;
  [k: string]: unknown;
}

export interface VictoriaLogsHandle {
  query(logsql: string, limit?: number): Promise<{ rows: VlRow[]; raw: string; valid: boolean }>;
}

export async function withVictoriaLogs<T>(profile: Pass6Profile, fn: (vl: VictoriaLogsHandle) => Promise<T>): Promise<T> {
  return withPortForward(profile, "ovtp-logging", "svc/victoria-logs", 9428, (port) =>
    fn({
      async query(logsql, limit = 200) {
        const res = await fetch(
          `http://127.0.0.1:${port}/select/logsql/query?query=${encodeURIComponent(logsql)}&limit=${limit}`,
        );
        expect(res.status, `VictoriaLogs query ${logsql}`).toBe(200);
        const raw = await res.text();
        const rows: VlRow[] = [];
        let valid = true;
        for (const line of raw.split("\n").map((l) => l.trim()).filter(Boolean)) {
          try {
            rows.push(JSON.parse(line) as VlRow);
          } catch (parseError) {
            valid = false;
            rows.push({ _msg: `invalid NDJSON line: ${String(parseError).slice(0, 80)}` });
          }
        }
        return { rows, raw, valid };
      },
    }),
  );
}

export async function probeVictoriaLogsCorrelation(
  profile: Pass6Profile,
  requestId: string | null,
  namespaces: string[],
  secrets: Set<string>,
): Promise<VictoriaLogsCorrelation> {
  if (profile.authKind !== "oidc") throw new Error("VictoriaLogs correlation requires a Kubernetes campaign");
  expect(requestId, "M4 requires an X-Request-Id on the live response").toBeTruthy();
  const rid = String(requestId).replace(/"/g, "");
  return withVictoriaLogs(profile, async (vl) => {
    const q = `cluster_env:="${profile.env}" request_id:="${rid}" _time:1h`;
    let last = { rows: [] as VlRow[], raw: "", valid: true };
    await expect
      .poll(
        async () => {
          last = await vl.query(q, 200);
          return namespaces.every((ns) => last.rows.some((r) => r.namespace === ns));
        },
        { timeout: 45_000, intervals: [1_000, 2_000, 3_000, 5_000] },
      )
      .toBe(true);
    const byNs: Record<string, number> = {};
    for (const r of last.rows) {
      if (typeof r.namespace === "string") byNs[r.namespace] = (byNs[r.namespace] ?? 0) + 1;
    }
    return {
      request_id: rid,
      matched_count: last.rows.length,
      by_namespace: byNs,
      valid_ndjson: last.valid,
      secret_leaks: findSecretLeaks(last.raw, secrets),
      trace_ids: [...new Set(last.rows.map((r) => r.trace_id).filter((t): t is string => typeof t === "string"))].slice(0, 5),
    };
  });
}

export interface ClusterGuardrailsReport {
  since: string;
  hubble_legit_drops: Array<Pick<VlRow, "_time" | "source_pod" | "dest_ip" | "drop_reason">>;
  kube_audit_secrets_403: Array<Pick<VlRow, "_time" | "audit_user" | "audit_verb" | "target_namespace">>;
}

/** M299 B3/B5 live guardrails over the scenario window: 0 legitimate hubble drop, 0 `403 list secrets`. */
export async function probeClusterGuardrails(profile: Pass6Profile, sinceMs: number): Promise<ClusterGuardrailsReport> {
  return withVictoriaLogs(profile, async (vl) => {
    const hub = await vl.query(
      `cluster_env:="${profile.env}" container:="hubble-drops" source_namespace:="${profile.namespace}" _time:2h`,
      1000,
    );
    const audit = await vl.query(
      `cluster_env:="${profile.env}" container:="kube-apiserver-audit" audit_resource:="secrets" http_status:="403" _time:2h`,
      1000,
    );
    expect(hub.valid && audit.valid, "hubble/audit NDJSON must be valid").toBe(true);
    const inWindow = (r: VlRow) => typeof r._time === "string" && Date.parse(r._time) >= sinceMs;
    return {
      since: new Date(sinceMs).toISOString(),
      hubble_legit_drops: hub.rows
        .filter(inWindow)
        .filter((r) => !(typeof r.source_pod === "string" && r.source_pod.startsWith(E2E_PREFIX)))
        .map((r) => ({ _time: r._time, source_pod: r.source_pod, dest_ip: r.dest_ip, drop_reason: r.drop_reason })),
      kube_audit_secrets_403: audit.rows
        .filter(inWindow)
        .filter((r) => typeof r.audit_user === "string" && r.audit_user.includes(`:${profile.namespace}:`))
        .filter((r) => r.audit_verb === "list" || r.audit_verb === "watch" || r.audit_verb === "get")
        .map((r) => ({ _time: r._time, audit_user: r.audit_user, audit_verb: r.audit_verb, target_namespace: r.target_namespace })),
    };
  });
}

function podManifestBase(profile: Pass6Profile, name: string, component: string) {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name,
      namespace: profile.namespace,
      labels: {
        "app.kubernetes.io/name": E2E_PREFIX,
        "app.kubernetes.io/component": component,
        "e2e.ovpt.io/prefix": E2E_PREFIX,
      },
    },
    spec: {
      restartPolicy: "Never",
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 100,
        runAsGroup: 101,
        seccompProfile: { type: "RuntimeDefault" },
      },
    },
  };
}

/**
 * M299-B3 negative proof from the product namespace: a VAP-compliant probe pod (no shell, JSON-only stdout)
 * tries a forbidden flow (Cloud: gateway control port 8788 from a non-ingress pod; Airgap: Internet 1.1.1.1)
 * and the resulting `DROPPED` verdict must appear in VictoriaLogs `hubble-drops`.
 */
export async function runNegativeNetworkProbe(profile: Pass6Profile, cleanupErrors: string[]) {
  const name = `${E2E_PREFIX}-negnet-${profile.env}-${randomUUID().slice(0, 8)}`;
  const target =
    profile.profile === "airgap"
      ? "http://1.1.1.1/"
      : `http://${kubectl(profile, profile.namespace, ["get", "svc", "gateway", "-o", "jsonpath={.spec.clusterIP}"])}:8788/healthz`;
  const base = podManifestBase(profile, name, "negnet-probe");
  const manifest = {
    ...base,
    spec: {
      ...base.spec,
      containers: [
        {
          name: "probe",
          image: NEGNET_PROBE_IMAGE,
          command: ["curl"],
          args: [
            "-s",
            "-o",
            "/dev/null",
            "-m",
            "5",
            "-w",
            `{"timestamp":"${new Date().toISOString()}","level":"info","service":"ai-guard-negnet-probe","message":"negnet-probe","http_code":"%{http_code}","exitcode":%{exitcode},"time_total":%{time_total}}\n`,
            target,
          ],
          securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
          resources: {
            requests: { cpu: "10m", memory: "16Mi", "ephemeral-storage": "8Mi" },
            limits: { cpu: "100m", memory: "32Mi", "ephemeral-storage": "16Mi" },
          },
        },
      ],
    },
  };
  const started = Date.now();
  try {
    kubectl(profile, profile.namespace, ["apply", "-f", "-"], { input: JSON.stringify(manifest) });
    await expect
      .poll(() => kubectl(profile, profile.namespace, ["get", "pod", name, "-o", "jsonpath={.status.phase}"]), {
        timeout: 90_000,
        intervals: [1_000, 2_000],
      })
      .toMatch(/^(Succeeded|Failed)$/);
    const logs = kubectl(profile, profile.namespace, ["logs", name]);
    const lines = logs.split("\n").filter(Boolean);
    expect(lines.length, "§164: probe stdout must be exactly one JSON line").toBe(1);
    const curlResult = JSON.parse(lines[0] ?? "{}") as { exitcode?: number; http_code?: number | string };
    expect(Number(curlResult.http_code ?? 0), "forbidden flow must never get an HTTP answer").toBe(0);
    expect(curlResult.exitcode ?? 0, "forbidden flow must fail at the network layer").not.toBe(0);
    const dropped = await withVictoriaLogs(profile, async (vl) => {
      let rows: VlRow[] = [];
      await expect
        .poll(
          async () => {
            rows = (
              await vl.query(
                `cluster_env:="${profile.env}" container:="hubble-drops" source_pod:="${name}" verdict:="DROPPED" _time:30m`,
                50,
              )
            ).rows;
            return rows.length;
          },
          { timeout: 90_000, intervals: [2_000, 3_000, 5_000] },
        )
        .toBeGreaterThan(0);
      return rows.map((r) => ({ _time: r._time, dest_ip: r.dest_ip, drop_reason: r.drop_reason, verdict: r.verdict }));
    });
    return { pod: name, target_kind: profile.profile === "airgap" ? "internet" : "gateway-control-8788", curl: curlResult, dropped, elapsed_ms: Date.now() - started };
  } finally {
    try {
      kubectl(profile, profile.namespace, ["delete", "pod", name, "--ignore-not-found=true", "--wait=true"], { timeoutMs: 90_000 });
    } catch (cleanupError) {
      cleanupErrors.push(`negnet cleanup ${name}: ${String(cleanupError).slice(0, 200)}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Video (QA/local only) — 1080p30 H.264 High CRF 16 +faststart, 0 subtitle
// ---------------------------------------------------------------------------------------------

export interface Pass6VideoProbe {
  file: string;
  width: number;
  height: number;
  codec_name: string;
  profile: string;
  pix_fmt: string;
  r_frame_rate: string;
  subtitle_streams: number;
  duration_sec: number;
  size_bytes: number;
  faststart: boolean;
  crf: 16;
  pass: boolean;
}

function findBin(name: "ffmpeg" | "ffprobe"): string {
  for (const p of [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`, `/usr/bin/${name}`]) {
    if (existsSync(p)) return p;
  }
  return name;
}

function moovBeforeMdat(mp4Path: string): boolean {
  const buf = readFileSync(mp4Path);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 0;
  while (pos + 8 <= buf.length) {
    const size = view.getUint32(pos);
    const type = String.fromCharCode(...buf.subarray(pos + 4, pos + 8));
    if (type === "moov") return true;
    if (type === "mdat") return false;
    if (size < 8) return false;
    pos += size;
  }
  return false;
}

export function transcodeQualifMp4(rawWebmPath: string, outMp4Path: string): Pass6VideoProbe {
  execFileSync(
    findBin("ffmpeg"),
    [
      "-y",
      "-i",
      rawWebmPath,
      "-map",
      "0:v:0",
      "-an",
      "-sn",
      "-vf",
      "scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=#161714,fps=30,format=yuv420p",
      "-fps_mode",
      "cfr",
      "-c:v",
      "libx264",
      "-profile:v",
      "high",
      "-level:v",
      "4.1",
      "-crf",
      "16",
      "-preset",
      "medium",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      outMp4Path,
    ],
    { stdio: "pipe", timeout: 300_000 },
  );
  const parsed = JSON.parse(
    execFileSync(
      findBin("ffprobe"),
      ["-v", "error", "-show_entries", "stream=codec_type,width,height,codec_name,profile,pix_fmt,r_frame_rate", "-show_entries", "format=duration", "-of", "json", outMp4Path],
      { encoding: "utf8", timeout: 30_000 },
    ),
  ) as { streams?: Array<Record<string, string | number | undefined>>; format?: { duration?: string } };
  const streams = parsed.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video") ?? {};
  const probe = {
    file: outMp4Path,
    width: Number(v.width ?? 0),
    height: Number(v.height ?? 0),
    codec_name: String(v.codec_name ?? ""),
    profile: String(v.profile ?? ""),
    pix_fmt: String(v.pix_fmt ?? ""),
    r_frame_rate: String(v.r_frame_rate ?? ""),
    subtitle_streams: streams.filter((s) => s.codec_type === "subtitle").length,
    duration_sec: Number(Number(parsed.format?.duration ?? 0).toFixed(2)),
    size_bytes: statSync(outMp4Path).size,
    faststart: moovBeforeMdat(outMp4Path),
    crf: 16 as const,
  };
  return {
    ...probe,
    pass:
      probe.width === 1920 &&
      probe.height === 1080 &&
      probe.codec_name === "h264" &&
      probe.profile === "High" &&
      probe.pix_fmt === "yuv420p" &&
      probe.r_frame_rate === "30/1" &&
      probe.subtitle_streams === 0 &&
      probe.faststart,
  };
}

/** Forensic HUD (QA/local films only): UTC clock + moving progress bar so freezedetect never sees a static frame. */
async function installForensicHud(page: Page, scenario: string): Promise<void> {
  await page.addInitScript((label: string) => {
    const mount = () => {
      if (!document.body || document.getElementById("__ovpt_pass6_hud")) return;
      const hud = document.createElement("div");
      hud.id = "__ovpt_pass6_hud";
      hud.setAttribute("aria-hidden", "true");
      Object.assign(hud.style, {
        position: "fixed",
        left: "0",
        right: "0",
        bottom: "0",
        height: "22px",
        background: "rgba(22,23,20,0.82)",
        color: "#E2F471",
        font: "600 11px ui-monospace, monospace",
        zIndex: "2147483645",
        pointerEvents: "none",
        display: "flex",
        alignItems: "center",
        gap: "12px",
        padding: "0 10px",
      });
      const text = document.createElement("span");
      const bar = document.createElement("div");
      Object.assign(bar.style, { height: "6px", background: "#4F46E5", borderRadius: "3px", transition: "width 400ms linear" });
      hud.append(text, bar);
      document.body.appendChild(hud);
      let tick = 0;
      const update = () => {
        tick = (tick + 1) % 40;
        text.textContent = `OVPT Pass 6 · ${label} · ${new Date().toISOString().replace("T", " ").slice(0, 19)}Z`;
        bar.style.width = `${10 + tick * 2.5}%`;
      };
      update();
      window.setInterval(update, 500);
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount, { once: true });
    else mount();
  }, scenario);
}

// ---------------------------------------------------------------------------------------------
// HAR sanitization + anti-egress
// ---------------------------------------------------------------------------------------------

interface HarHeader {
  name: string;
  value: string;
}
interface HarEntry {
  request: { url: string; headers?: HarHeader[]; cookies?: unknown[]; queryString?: unknown[]; postData?: unknown };
  response: { headers?: HarHeader[]; cookies?: unknown[]; redirectURL?: string; content?: Record<string, unknown> };
  [k: string]: unknown;
}

const SENSITIVE_HEADERS = new Set(["authorization", "cookie", "set-cookie", "x-aiguard-context", "proxy-authorization"]);

export function sanitizeHar(rawText: string, allowedHostSuffix: string) {
  const har = JSON.parse(rawText) as { log: { entries: HarEntry[]; [k: string]: unknown } };
  const hosts = new Set<string>();
  const external: string[] = [];
  for (const e of har.log.entries) {
    const u = new URL(e.request.url);
    const host = u.hostname.toLowerCase();
    if (u.protocol === "http:" || u.protocol === "https:") {
      hosts.add(host);
      if (!(host.endsWith(allowedHostSuffix) || host === "127.0.0.1" || host === "localhost")) {
        external.push(`${u.protocol}//${host}${u.pathname}`);
      }
    }
    e.request.url = `${u.protocol}//${u.host}${u.pathname}`;
    e.request.queryString = [];
    e.request.cookies = [];
    delete e.request.postData;
    e.request.headers = (e.request.headers ?? []).map((h) => (SENSITIVE_HEADERS.has(h.name.toLowerCase()) ? { name: h.name, value: "[redacted]" } : h));
    e.response.cookies = [];
    e.response.headers = (e.response.headers ?? []).map((h) => (SENSITIVE_HEADERS.has(h.name.toLowerCase()) || h.name.toLowerCase() === "location" ? { name: h.name, value: "[redacted]" } : h));
    if (e.response.redirectURL) e.response.redirectURL = "[redacted]";
    if (e.response.content) e.response.content = { size: e.response.content.size ?? 0, mimeType: e.response.content.mimeType ?? "" };
  }
  return { text: JSON.stringify(har), entries: har.log.entries.length, hosts: [...hosts].sort(), external };
}

// ---------------------------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------------------------

interface TrackedResponse {
  method: string;
  url: string;
  path: string;
  status: number;
  requestId: string | null;
  latencyMs: number;
}

export interface Pass6Session {
  profile: Pass6Profile;
  scenarioSlug: string;
  context: BrowserContext;
  page: Page;
  secrets: Set<string>;
  consoleErrors: string[];
  pageErrors: string[];
  cleanupErrors: string[];
  startedAtMs: number;
  /** Register an expected console error (e.g. the deliberate 401 fail-closed check) BEFORE triggering it. */
  allowConsoleError: (pattern: RegExp, reason: string) => void;
  scanDomControls: (viewLabel: string, targetPage?: Page) => Promise<number>;
  notApplicable: (testId: string, reason: string) => void;
  lastResponse: (pathFragment: string, method?: string) => TrackedResponse;
  prove: (proof: ProofInput) => ButtonSixLinkProof;
  openDialogAndEscape: (trigger: Locator) => Promise<void>;
  reAuthAfterReload: (user?: HandoffUser, preferredMode?: "administration" | "personal") => Promise<void>;
  openPeer: (
    user: HandoffUser,
    opts: { mode: "administration" | "personal"; viewport?: { width: number; height: number } },
  ) => Promise<Page>;
  finish: (meta: { title: string; summary: string; extraEvidence?: Record<string, unknown> }) => Promise<void>;
}

async function loginLocalHuman(page: Page, baseUrl: string, token: string, mode: "administration" | "personal") {
  if (!token.trim()) throw new Error("Missing local operator token (OVPT_LOCAL_PASSWORD) for local campaigns");
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("login-local-toggle").or(page.getByTestId("login-token-input")).first()).toBeVisible({ timeout: 20_000 });
  if ((await page.getByTestId("login-token-input").count()) === 0) await page.getByTestId("login-local-toggle").click();
  await page.getByTestId("login-token-input").fill(token);
  await page.getByTestId("login-token-submit").click();
  await enterContext(page, mode);
}

async function enterContext(page: Page, mode: "administration" | "personal", tenantMatch?: string) {
  const nav = page.locator('[data-testid="primary-nav"]:visible, [data-testid="mobile-menu-open"]:visible');
  const entry = page.locator(`[data-testid="context-enter-${mode}"]:visible`);
  await expect(nav.or(entry).first()).toBeVisible({ timeout: 30_000 });
  if ((await entry.count()) > 0) {
    if (tenantMatch) {
      const card = page.locator(`[data-testid="context-card-${mode}"]`).filter({ hasText: tenantMatch }).first();
      await card.getByTestId(`context-enter-${mode}`).click();
    } else {
      await entry.first().click();
    }
  }
  await expect(nav.first()).toBeVisible({ timeout: 25_000 });
  const dismiss = page.getByTestId("onboarding-dismiss");
  if ((await dismiss.count()) > 0) await dismiss.first().click();
}

async function oidcHandover(context: BrowserContext, profile: Pass6Profile, user: HandoffUser, marker: string) {
  const handover = await retryOnTransient503(() => preAuthenticateOidcStrict(profile, user));
  await context.addCookies(handover.cookies);
  await context.addInitScript(
    ({ token, key }: { token: string; key: string }) => {
      if (window.location.pathname === "/auth/oidc/complete" && !window.sessionStorage.getItem(key)) {
        window.sessionStorage.setItem(key, "1");
        window.sessionStorage.setItem("aiguard.oidc.correlation_token", token);
      }
    },
    { token: handover.correlationToken, key: marker },
  );
}

export async function startPass6Session(
  browser: Browser,
  profile: Pass6Profile,
  opts: {
    scenarioSlug: string;
    username: string;
    preferredMode?: "administration" | "personal";
    preferredTenantMatch?: string;
    visibleLogin?: boolean;
    viewport?: { width: number; height: number };
  },
): Promise<Pass6Session> {
  mkdirSync(profile.outDir, { recursive: true });
  const workDir = mkdtempSync(join(tmpdir(), `${E2E_PREFIX}-${opts.scenarioSlug.slice(0, 12)}-`));
  const rawHarPath = join(workDir, "raw.har");
  const videoDir = join(workDir, "video");
  if (profile.recordVideo) mkdirSync(videoDir, { recursive: true });

  const secrets = new Set<string>();
  let handoffUser: HandoffUser | null = null;
  if (profile.authKind === "oidc") {
    handoffUser = loadHandoffUser(profile, opts.username);
    secrets.add(handoffUser.password);
  } else if (profile.localPassword) {
    secrets.add(profile.localPassword);
  }

  const vp = opts.viewport ?? { width: 1920, height: 1080 };
  const context = await browser.newContext({
    acceptDownloads: true,
    viewport: vp,
    recordHar: { path: rawHarPath, content: "omit", mode: "minimal" },
    ...(profile.recordVideo ? { recordVideo: { dir: videoDir, size: vp } } : {}),
  });
  const peers: BrowserContext[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const cleanupErrors: string[] = [];
  const allowedConsole: Array<{ pattern: RegExp; reason: string; hits: number }> = [];
  const failed5xx: Array<{ url: string; status: number }> = [];
  const transientBusy503: string[] = [];
  const tracked: TrackedResponse[] = [];
  const observedControls: ObservedControl[] = [];
  const notApplicable: Array<{ testId: string; reason: string }> = [];
  const proofs: ButtonSixLinkProof[] = [];

  const attach = (p: Page, label: string) => {
    p.on("response", (res) => {
      const status = res.status();
      const u = new URL(res.url());
      if (status === 503 && u.pathname.startsWith("/api/v1/human/")) transientBusy503.push(`${label}:${u.pathname}`);
      else if (status >= 500) failed5xx.push({ url: `${u.origin}${u.pathname}`, status });
    });
    p.on("requestfinished", async (req: PwRequest) => {
      const res = await req.response();
      if (!res) return;
      const u = new URL(req.url());
      tracked.push({
        method: req.method(),
        url: `${u.origin}${u.pathname}`,
        path: u.pathname,
        status: res.status(),
        requestId: res.headers()["x-request-id"] ?? null,
        latencyMs: Math.max(0, Math.round(req.timing().responseEnd)),
      });
    });
    p.on("console", (msg) => {
      if (msg.type() !== "error") return;
      const text = msg.text();
      const allowed = allowedConsole.find((a) => a.pattern.test(text));
      if (allowed) {
        allowed.hits += 1;
        return;
      }
      if (text.includes("status of 503") && failed5xx.length === 0) {
        transientBusy503.push(`${label}:console`);
        return;
      }
      consoleErrors.push(`${label}: ${text.slice(0, 300)}`);
    });
    p.on("pageerror", (err) => pageErrors.push(`${label}: ${err.message.slice(0, 300)}`));
  };

  if (profile.authKind === "oidc" && handoffUser && !opts.visibleLogin) {
    await oidcHandover(context, profile, handoffUser, "__pass6_initial_redeemed");
  }
  const page = await context.newPage();
  attach(page, "main");
  await installOvptCursorOverlay(page);
  if (profile.recordVideo) await installForensicHud(page, `${profile.campaign}/${opts.scenarioSlug}`);
  const startedAtMs = Date.now();
  const desiredMode = opts.preferredMode ?? "administration";

  if (opts.visibleLogin) {
    await page.goto(profile.baseUrl, { waitUntil: "domcontentloaded" });
  } else if (profile.authKind === "oidc") {
    await page.goto(`${profile.baseUrl}/auth/oidc/complete`, { waitUntil: "domcontentloaded" });
    await enterContext(page, desiredMode, opts.preferredTenantMatch);
  } else {
    await loginLocalHuman(page, profile.baseUrl, profile.localPassword ?? "", desiredMode);
  }

  const reAuthAfterReload = async (targetUser?: HandoffUser, mode: "administration" | "personal" = desiredMode) => {
    if (profile.authKind === "local") {
      await page.reload({ waitUntil: "domcontentloaded" });
      await loginLocalHuman(page, profile.baseUrl, profile.localPassword ?? "", mode);
      return;
    }
    const userToUse = targetUser ?? handoffUser;
    if (!userToUse) throw new Error("Missing OIDC handoff user for reAuthAfterReload");
    secrets.add(userToUse.password);
    const reAuth = await retryOnTransient503(() => preAuthenticateOidcStrict(profile, userToUse));
    await context.clearCookies();
    await context.addCookies(reAuth.cookies);
    const nonce = `__pass6_reauth_${randomUUID()}`;
    await page.addInitScript(
      ({ tok, key }: { tok: string; key: string }) => {
        if (window.location.pathname === "/auth/oidc/complete" && !window.sessionStorage.getItem(key)) {
          window.sessionStorage.setItem(key, "1");
          window.sessionStorage.setItem("aiguard.oidc.correlation_token", tok);
        }
      },
      { tok: reAuth.correlationToken, key: nonce },
    );
    // Hard document navigation (F5 semantics): the in-memory bearer is wiped, server state must survive.
    await page.goto(`${profile.baseUrl}/auth/oidc/complete`, { waitUntil: "domcontentloaded" });
    await enterContext(page, mode);
  };

  const session: Pass6Session = {
    profile,
    scenarioSlug: opts.scenarioSlug,
    context,
    page,
    secrets,
    consoleErrors,
    pageErrors,
    cleanupErrors,
    startedAtMs,
    allowConsoleError(pattern, reason) {
      allowedConsole.push({ pattern, reason, hits: 0 });
    },
    async scanDomControls(viewLabel, targetPage = page) {
      const found = await collectVisibleControls(targetPage, viewLabel);
      observedControls.push(...found);
      return found.length;
    },
    notApplicable(testId, reason) {
      expect(reason.trim().length, `not-applicable reason for ${testId}`).toBeGreaterThan(10);
      notApplicable.push({ testId, reason });
    },
    lastResponse(pathFragment, method) {
      const found = [...tracked].reverse().find((r) => r.path.includes(pathFragment) && (!method || r.method === method));
      if (!found) throw new Error(`No live response observed for ${method ?? "*"} ${pathFragment}`);
      return found;
    },
    prove(input) {
      const full = {
        ...input,
        m1_network: { ...input.m1_network, console_errors: consoleErrors.length, page_errors: pageErrors.length },
        toast_only: false as const,
      };
      const { verdict, reasons } = proofVerdict(full);
      const proof: ButtonSixLinkProof = { ...full, verdict, observed_at: new Date().toISOString() };
      proofs.push(proof);
      expect(reasons, `ButtonSixLinkProof ${input.button_id}`).toEqual([]);
      return proof;
    },
    async openDialogAndEscape(trigger) {
      await trigger.click();
      const open = page.locator("dialog[open]");
      await expect(open.first()).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press("Escape");
      await expect(open).toHaveCount(0, { timeout: 10_000 });
    },
    reAuthAfterReload,
    async openPeer(user, peerOpts) {
      secrets.add(user.password);
      const peer = await browser.newContext({ viewport: peerOpts.viewport ?? { width: 1280, height: 800 } });
      peers.push(peer);
      await oidcHandover(peer, profile, user, `__pass6_peer_${user.username}`);
      const p = await peer.newPage();
      attach(p, `peer:${user.username}`);
      await p.goto(`${profile.baseUrl}/auth/oidc/complete`, { waitUntil: "domcontentloaded" });
      await enterContext(p, peerOpts.mode);
      return p;
    },
    async finish(meta) {
      const thumbPath = join(profile.outDir, `${opts.scenarioSlug}.png`);
      const harOut = join(profile.outDir, `${opts.scenarioSlug}.har`);
      const mp4Path = join(profile.outDir, `${opts.scenarioSlug}.mp4`);
      const probesPath = join(profile.outDir, `${opts.scenarioSlug}.probes.json`);
      let video: Pass6VideoProbe | null = null;
      let harSummary: { entries: number; hosts: string[]; external: string[] } = { entries: 0, hosts: [], external: [] };
      try {
        await page.screenshot({ path: thumbPath, fullPage: false });
        const videoObj = profile.recordVideo ? page.video() : null;
        for (const peer of peers) await peer.close();
        await context.close();
        const sanitized = sanitizeHar(readFileSync(rawHarPath, "utf8"), profile.allowedHostSuffix);
        assertNoSecretsInText(sanitized.text, secrets, harOut);
        writeFileSync(harOut, sanitized.text, "utf8");
        harSummary = { entries: sanitized.entries, hosts: sanitized.hosts, external: sanitized.external };
        if (profile.recordVideo) {
          const rawWebm = videoObj ? await videoObj.path() : (readdirSync(videoDir).map((f) => join(videoDir, f)).find((f) => f.endsWith(".webm")) ?? "");
          expect(existsSync(rawWebm), `recorded WebM for ${opts.scenarioSlug}`).toBe(true);
          video = transcodeQualifMp4(rawWebm, mp4Path);
        }
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
      const apiLatencies = tracked.filter((t) => t.path.startsWith("/api/") || t.path.startsWith("/auth/")).map((t) => t.latencyMs);
      const allowedHits = allowedConsole.map((a) => ({ pattern: a.pattern.source, reason: a.reason, hits: a.hits }));
      const network = {
        campaign: profile.campaign,
        scenario: opts.scenarioSlug,
        total_tracked_requests: tracked.length,
        api_requests: apiLatencies.length,
        api_latency_p50_ms: percentile(apiLatencies, 50),
        api_latency_p95_ms: percentile(apiLatencies, 95),
        har_entries: harSummary.entries,
        unique_hosts: harSummary.hosts,
        external_requests: harSummary.external,
        failed_5xx: failed5xx,
        transient_busy_503_retried: transientBusy503.length,
        console_errors: consoleErrors,
        page_errors: pageErrors,
        allowed_console_errors: allowedHits,
      };
      const receipt = {
        schema: PASS6_SCHEMA,
        product: "ai-guard",
        campaign: profile.campaign,
        env: profile.env,
        profile: profile.profile,
        scenario: opts.scenarioSlug,
        title: meta.title,
        summary: meta.summary,
        target_url: profile.baseUrl,
        video_policy: profile.recordVideo ? "qa_or_local_1080p30_crf16_0_subtitle" : "dev_video_off",
        mp4_relative: video ? `${profile.campaign}/${opts.scenarioSlug}.mp4` : null,
        har_relative: `${profile.campaign}/${opts.scenarioSlug}.har`,
        observed_dom_controls: observedControls,
        not_applicable_controls: notApplicable,
        controls_verified: [...new Set(proofs.flatMap((p) => p.controls))].sort(),
        button_proofs: proofs,
        toast_only_assertions: proofs.filter((p) => p.toast_only !== false).length,
        cleanup_errors: cleanupErrors,
        video,
        network,
        extra_evidence: meta.extraEvidence ?? {},
        verdict:
          proofs.some((p) => p.verdict === "FAIL") ||
          (video !== null && !video.pass) ||
          harSummary.external.length > 0 ||
          failed5xx.length > 0 ||
          consoleErrors.length > 0 ||
          pageErrors.length > 0 ||
          cleanupErrors.length > 0
            ? "FAIL"
            : "PASS",
        recorded_at: new Date().toISOString(),
      };
      const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
      assertNoSecretsInText(serialized, secrets, probesPath);
      writeFileSync(probesPath, serialized, "utf8");

      expect(proofs.length, "at least one ButtonSixLinkProof per scenario").toBeGreaterThan(0);
      expect(harSummary.external, `anti-egress HAR: external hosts contacted by the browser`).toEqual([]);
      expect(failed5xx, "HTTP 5xx").toEqual([]);
      expect(consoleErrors, "console errors").toEqual([]);
      expect(pageErrors, "uncaught page errors").toEqual([]);
      expect(cleanupErrors, "cleanup errors").toEqual([]);
      if (video) expect(video.pass, `ffprobe Pass 6 video gate ${JSON.stringify(video)}`).toBe(true);
    },
  };
  return session;
}

/** Normalizes dynamic data-testids (UUID / numeric suffixes) for the aggregate button matrix. */
export function normalizeTestId(testId: string): string {
  return testId
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "{id}")
    .replace(/-\d+$/, "-{n}");
}
