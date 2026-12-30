import { translateMessage } from "./i18n/locales/index.ts";
/** Public, descriptive build identity. It conveys no readiness or permission. */
export interface BuildMetadata { id: string | null; revision: string | null }
export interface FrontendIdentity { version: string; release?: string; build: BuildMetadata }
export type ServiceComponent = "dashboard" | "gateway";
export type StatusDeploymentMode = "local_compose" | "enterprise" | "kubernetes";
export interface BuildStatus extends FrontendIdentity {
  schema_version: 1;
  product: "ai-guard";
  component: ServiceComponent;
  deployment_mode?: StatusDeploymentMode;
}
export interface ProductVersion {
  product: "ai-guard";
  release: string;
  version: string;
  revision: string;
}
export type IdentityReading = { kind: "loading" } | { kind: "available"; identity: BuildStatus } |
  { kind: "unavailable"; reason: "unsupported" | "invalid" | "timeout" | "network" | "http" };
export interface ServiceIdentities {
  dashboard: IdentityReading;
  gateway: IdentityReading;
  /** ISO-8601 timestamp recorded strictly when a refresh completes (AUI-4409 / AUI-4790). */
  checkedAt?: string | null;
}

const MAX_BYTES = 4096;
const TIMEOUT_MS = 4000;
const paths: Record<ServiceComponent, string> = {
  dashboard: "/api/v1/status", gateway: "/api/v1/gateway/status",
};
const buildId = (value: unknown): value is string => typeof value === "string" &&
  value.length >= 1 && value.length <= 64 && !/[^A-Za-z0-9._+-]/.test(value);
const revision = (value: unknown): value is string => typeof value === "string" &&
  (value.length === 40 || value.length === 64) && !/[^A-Fa-f0-9]/.test(value);
function validCalverDate(yy: number, mm: number, dd: number): boolean {
  if (mm < 1 || mm > 12) return false;
  const year = 2000 + yy;
  const maxDay = mm === 4 || mm === 6 || mm === 9 || mm === 11
    ? 30
    : mm === 2
      ? ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28)
      : 31;
  return dd >= 1 && dd <= maxDay;
}
function validCalverVersion(value: string): boolean {
  const match = /^([0-9]{2})\.([0-9]{2})\.([0-9]{2})\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(value);
  if (!match) return false;
  if (!validCalverDate(Number(match[1]), Number(match[2]), Number(match[3]))) return false;
  return !match[5] || match[5].split(".").every((part) => !/^[0-9]+$/.test(part) || part === "0" || !part.startsWith("0"));
}
function version(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 64 || /[^\x21-\x7e]/.test(value)) return false;
  if (validCalverVersion(value)) return true;
  const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  return match !== null && (!match[4] || match[4].split(".").every((part) => !/^[0-9]+$/.test(part) || part === "0" || !part.startsWith("0")));
}
function releaseTag(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("v") && version(value.slice(1));
}
export function formatReleaseTag(ver: string | null | undefined, rel?: string | null): string | null {
  if (rel && releaseTag(rel)) return rel;
  if (!ver) return null;
  return ver.startsWith("v") ? ver : `v${ver}`;
}
export function shortRevisionTag(rev: string | null | undefined): string | null {
  if (typeof rev !== "string" || rev.length < 12 || rev.length > 64 || /[^A-Fa-f0-9]/.test(rev)) return null;
  return `sha-${rev.slice(0, 12).toLowerCase()}`;
}
const DEPLOYMENT_MODES: readonly StatusDeploymentMode[] = ["local_compose", "enterprise", "kubernetes"];
function record(value: unknown, keys: string[], optionalKeys: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid build identity");
  const object = value as Record<string, unknown>;
  const allowed = new Set([...keys, ...optionalKeys]);
  const actualKeys = Object.keys(object);
  if (!keys.every((key) => Object.hasOwn(object, key)) || !actualKeys.every((key) => allowed.has(key))) {
    throw new Error("Invalid build identity");
  }
  return object;
}
export function frontendIdentity(
  value: string,
  id?: unknown,
  rev?: unknown,
  expectedVersion?: string,
  releaseCandidate?: unknown,
): FrontendIdentity {
  if (!version(value)) throw new Error("Invalid frontend package version");
  if (expectedVersion !== undefined && expectedVersion !== "" && expectedVersion !== value) throw new Error("AI_GUARD_VERSION must match the frontend package version");
  let resolvedVersion = value;
  let resolvedRelease: string | undefined;
  if (typeof releaseCandidate === "string" && releaseCandidate.length > 0) {
    if (releaseTag(releaseCandidate)) {
      resolvedRelease = releaseCandidate;
      resolvedVersion = releaseCandidate.slice(1);
    } else if (version(releaseCandidate)) {
      resolvedRelease = `v${releaseCandidate}`;
      resolvedVersion = releaseCandidate;
    }
  }
  return {
    version: resolvedVersion,
    ...(resolvedRelease !== undefined ? { release: resolvedRelease } : {}),
    build: { id: buildId(id) ? id : null, revision: revision(rev) ? rev : null },
  };
}
export function parseBuildStatus(value: unknown, component: ServiceComponent): BuildStatus {
  const dto = record(value, ["schema_version", "product", "version", "component", "build"], ["deployment_mode", "release"]);
  const build = record(dto.build, ["id", "revision"]);
  if (dto.schema_version !== 1 || dto.product !== "ai-guard" || dto.component !== component || !version(dto.version) ||
      !(build.id === null || buildId(build.id)) || !(build.revision === null || revision(build.revision))) throw new Error("Invalid build identity");
  let release: string | undefined;
  if (dto.release !== undefined) {
    if (!releaseTag(dto.release) || dto.release.slice(1) !== dto.version) {
      throw new Error("Invalid build identity");
    }
    release = dto.release;
  }
  let deploymentMode: StatusDeploymentMode | undefined;
  if (dto.deployment_mode !== undefined) {
    if (typeof dto.deployment_mode !== "string" || !DEPLOYMENT_MODES.includes(dto.deployment_mode as StatusDeploymentMode)) {
      throw new Error("Invalid build identity");
    }
    deploymentMode = dto.deployment_mode as StatusDeploymentMode;
  }
  return {
    schema_version: 1,
    product: "ai-guard",
    version: dto.version,
    ...(release !== undefined ? { release } : {}),
    component,
    build: { id: build.id, revision: build.revision },
    ...(deploymentMode !== undefined ? { deployment_mode: deploymentMode } : {}),
  };
}
export function parseProductVersion(value: unknown): ProductVersion {
  const dto = record(value, ["product", "release", "version", "revision"]);
  const revValid = typeof dto.revision === "string" && (dto.revision === "unknown" || (/^[0-9a-f]{12}$/.test(dto.revision)));
  if (dto.product !== "ai-guard" || !version(dto.version) || !releaseTag(dto.release) ||
      dto.release.slice(1) !== dto.version || !revValid) {
    throw new Error("Invalid product version");
  }
  return {
    product: "ai-guard",
    release: dto.release,
    version: dto.version,
    revision: dto.revision as string,
  };
}

/** Called after the transport bounds. Validate grammar, then inspect original keys before trusting the result. */
export function parseBuildJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  const objects: Set<string>[] = [];
  for (let offset = 0; offset < text.length; offset++) {
    const character = text[offset];
    if (character === "{") { objects.push(new Set()); continue; }
    if (character === "}") { objects.pop(); continue; }
    if (character !== '"') continue;
    const start = offset;
    // Grammar is already validated. Skip escaped code units and the whole string token.
    for (offset++; offset < text.length; offset++) {
      if (text[offset] === "\\") { offset++; continue; }
      if (text[offset] === '"') break;
    }
    let next = offset + 1;
    while (next < text.length && /[ \t\r\n]/.test(text[next]!)) next++;
    if (text[next] !== ":") continue;
    const object = objects[objects.length - 1];
    const key: unknown = JSON.parse(text.slice(start, offset + 1));
    if (!object || typeof key !== "string" || object.has(key)) throw new Error("Duplicate build JSON key");
    object.add(key);
  }
  return value;
}

function cancel(body: ReadableStream<Uint8Array> | null) {
  if (body) void body.cancel().catch(() => {});
}
async function readBody(response: Response, signal: AbortSignal): Promise<unknown> {
  const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const length = response.headers.get("content-length");
  if (contentType !== "application/json" || length !== null && (!/^[0-9]+$/.test(length) || Number(length) > MAX_BYTES) || !response.body) {
    cancel(response.body); throw new Error("Invalid build response");
  }
  const reader = response.body.getReader();
  // Never wait for cancellation of a broken source to settle.
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (signal.aborted) { abort(); throw new Error("Aborted build response"); }
    while (true) {
      const { value, done } = await reader.read();
      if (signal.aborted) throw new Error("Aborted build response");
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES || chunks.length >= 128) { abort(); throw new Error("Oversized build response"); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return parseBuildJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } finally { signal.removeEventListener("abort", abort); reader.releaseLock(); }
}
export async function readBuildStatus(component: ServiceComponent, request: typeof fetch = fetch, timeoutMs = TIMEOUT_MS,
  parentSignal?: AbortSignal): Promise<IdentityReading> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const abort = () => controller.abort();
  parentSignal?.addEventListener("abort", abort, { once: true });
  if (parentSignal?.aborted) controller.abort();
  const operation = async (): Promise<IdentityReading> => {
    let response: Response;
    try {
      response = await request(paths[component], { method: "GET", credentials: "same-origin", cache: "no-store", redirect: "error",
        referrerPolicy: "no-referrer", headers: { Accept: "application/json" }, signal: controller.signal });
    } catch { return { kind: "unavailable", reason: expired ? "timeout" : "network" }; }
    if (controller.signal.aborted) { cancel(response.body); return { kind: "unavailable", reason: expired ? "timeout" : "network" }; }
    if (response.status !== 200 || response.redirected) {
      cancel(response.body);
      return { kind: "unavailable", reason: response.status === 404 ? "unsupported" : "http" };
    }
    try { return { kind: "available", identity: parseBuildStatus(await readBody(response, controller.signal), component) }; }
    catch { return { kind: "unavailable", reason: expired ? "timeout" : "invalid" }; }
  };
  const deadline = new Promise<IdentityReading>((resolve) => {
    timer = setTimeout(() => { expired = true; controller.abort(); resolve({ kind: "unavailable", reason: "timeout" }); },
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, TIMEOUT_MS) : TIMEOUT_MS);
  });
  try { return await Promise.race([operation(), deadline]); }
  finally { clearTimeout(timer); parentSignal?.removeEventListener("abort", abort); }
}

export async function readProductVersion(
  request: typeof fetch = fetch,
  timeoutMs = TIMEOUT_MS,
  parentSignal?: AbortSignal,
): Promise<ProductVersion | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = () => controller.abort();
  parentSignal?.addEventListener("abort", abort, { once: true });
  if (parentSignal?.aborted) controller.abort();
  const operation = async (): Promise<ProductVersion | null> => {
    let response: Response;
    try {
      response = await request("/api/version", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
    } catch { return null; }
    if (controller.signal.aborted || response.status !== 200 || response.redirected) {
      cancel(response.body);
      return null;
    }
    try { return parseProductVersion(await readBody(response, controller.signal)); }
    catch { return null; }
  };
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve(null); },
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, TIMEOUT_MS) : TIMEOUT_MS);
  });
  try { return await Promise.race([operation(), deadline]); }
  finally { clearTimeout(timer); parentSignal?.removeEventListener("abort", abort); }
}

/**
 * FB-03: Read runtime `OVPT_RELEASE_TAG` injected into served `index.html` as
 * `<meta name="ovpt-release-tag" content="vYY.MM.DD.FIX">` by the dashboard server.
 */
export function readRuntimeReleaseTagFromDocument(): string | null {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") {
    return null;
  }
  const meta = document.querySelector('meta[name="ovpt-release-tag"]');
  const content = meta?.getAttribute("content")?.trim();
  if (!content) return null;
  if (releaseTag(content)) return content;
  if (version(content)) return `v${content}`;
  return null;
}

/**
 * Resolve the effective frontend release for an immutable SPA bundle served by the
 * same-origin dashboard container (OVPT-VERSION-1 / FB-03).
 *
 * Comparison prioritizes Git revision SHA & build ID provenance first:
 * - When the dashboard injects a runtime CalVer tag (`OVPT_RELEASE_TAG=vYY.MM.DD.FIX`)
 *   into `index.html` (`<meta name="ovpt-release-tag">`) and `/api/v1/status` without
 *   rebuilding the immutable image, a browser bundle built from the EXACT same commit SHA
 *   or build ID adopts the runtime release tag (even if Vite baked an earlier tag at build
 *   time, e.g. `v26.12.29` -> `v26.12.30.0`).
 * - Stale cached bundles with a conflicting revision SHA or build ID NEVER adopt the runtime
 *   tag and remain strictly flagged as divergent.
 */
export function resolveEffectiveFrontend(
  frontend: FrontendIdentity,
  state: ServiceIdentities,
  runtimeMetaRelease?: string | null,
): FrontendIdentity {
  const rawMeta = runtimeMetaRelease === undefined ? readRuntimeReleaseTagFromDocument() : runtimeMetaRelease;
  const normalizedMeta =
    typeof rawMeta === "string" && rawMeta.trim().length > 0
      ? releaseTag(rawMeta.trim())
        ? rawMeta.trim()
        : version(rawMeta.trim())
          ? `v${rawMeta.trim()}`
          : null
      : null;

  const dash = state.dashboard.kind === "available" ? state.dashboard.identity : null;
  const idConflict = Boolean(dash && frontend.build.id && dash.build.id && frontend.build.id !== dash.build.id);
  const revConflict = Boolean(
    dash &&
      frontend.build.revision &&
      dash.build.revision &&
      frontend.build.revision.toLowerCase() !== dash.build.revision.toLowerCase(),
  );
  if (idConflict || revConflict) {
    return frontend;
  }

  if (dash && dash.release) {
    const sameCommit = Boolean(
      frontend.build.revision &&
        dash.build.revision &&
        frontend.build.revision.toLowerCase() === dash.build.revision.toLowerCase(),
    );
    const sameBuildId = Boolean(frontend.build.id && dash.build.id && frontend.build.id === dash.build.id);
    const calverRefinement =
      !frontend.release && (dash.version === frontend.version || dash.version.startsWith(`${frontend.version}.`));
    if (sameCommit || sameBuildId || calverRefinement) {
      return { ...frontend, version: dash.version, release: dash.release };
    }
  }

  if (normalizedMeta) {
    return { ...frontend, version: normalizedMeta.slice(1), release: normalizedMeta };
  }

  return frontend;
}

export function formatCopyableIdentity(frontend: FrontendIdentity, state: ServiceIdentities): string {
  const effective = resolveEffectiveFrontend(frontend, state);
  const release = formatReleaseTag(effective.version, effective.release) ?? effective.version;
  const rawRevision =
    effective.build.revision ??
    (state.dashboard.kind === "available" ? state.dashboard.identity.build.revision : null) ??
    (state.gateway.kind === "available" ? state.gateway.identity.build.revision : null);
  const revTag = shortRevisionTag(rawRevision);
  return revTag ? `OVPT · AI-Guard ${release} (${revTag})` : `OVPT · AI-Guard ${release}`;
}

const unavailableLabels = {
  fr: {
    unsupported: "Indisponible · route absente (version ancienne possible)",
    invalid: "Indisponible · réponse incompatible",
    timeout: "Indisponible · délai dépassé",
    network: "Indisponible · connexion impossible",
    http: "Indisponible · service en erreur",
  },
  en: {
    unsupported: "Unavailable · route missing (older version possible)",
    invalid: "Unavailable · incompatible response",
    timeout: "Unavailable · request timed out",
    network: "Unavailable · connection failed",
    http: "Unavailable · service error",
  },
};
export function identityRows(frontend: FrontendIdentity, state: ServiceIdentities, locale: "fr" | "en" = "fr") {
  const effective = resolveEffectiveFrontend(frontend, state);
  const rows: {
    label: string;
    component: "frontend" | ServiceComponent;
    version: string | null;
    release: string | null;
    build: BuildMetadata | null;
    message: string;
  }[] = [
    {
      label: translateMessage(locale, "build.identity.frontend_a2360b"),
      component: "frontend",
      version: effective.version,
      release: formatReleaseTag(effective.version, effective.release),
      build: effective.build,
      message: translateMessage(locale, "build.identity.bundle_loaded_in_this_browse_46aa7b"),
    },
  ];
  for (const component of ["dashboard", "gateway"] as const) {
    const reading = state[component];
    rows.push({
      label:
        component === "dashboard"
          ? translateMessage(locale, "build.identity.dashboard_00927c")
          : translateMessage(locale, "build.identity.gateway_fba14f"),
      component,
      version: reading.kind === "available" ? reading.identity.version : null,
      release: reading.kind === "available" ? formatReleaseTag(reading.identity.version, reading.identity.release) : null,
      build: reading.kind === "available" ? reading.identity.build : null,
      message:
        reading.kind === "available"
          ? translateMessage(locale, "build.identity.identity_declared_by_service_5d5f5e")
          : reading.kind === "loading"
            ? translateMessage(locale, "build.identity.reading_440c76")
            : unavailableLabels[locale][reading.reason],
    });
  }
  return rows;
}
export function identitySummary(frontend: FrontendIdentity, state: ServiceIdentities, locale: "fr" | "en" = "fr") {
  const effective = resolveEffectiveFrontend(frontend, state);
  const readings = [state.dashboard, state.gateway];
  const identities = [effective, ...readings.flatMap((reading) => reading.kind === "available" ? [reading.identity] : [])];
  const versionMismatch = identities.some((identity) => identity.version !== effective.version);
  const buildMismatch = (["id", "revision"] as const).some((field) =>
    new Set(identities.flatMap((identity) => {
      const value = identity.build[field];
      return value === null ? [] : [field === "revision" ? value.toLowerCase() : value];
    })).size > 1);
  const mismatch = versionMismatch || buildMismatch;
  const complete = readings.every((reading) => reading.kind === "available");
  const missingBuild = identities.some((identity) => identity.build.id === null);
  const message =
    (versionMismatch ? translateMessage(locale, "build.identity.version_mismatch_f66f3e") : (buildMismatch ? translateMessage(locale, "build.identity.build_mismatch_514d22") : (readings.some((reading) => reading.kind === "loading") ? translateMessage(locale, "build.identity.reading_identities_b34e69") : (complete ? (missingBuild ? translateMessage(locale, "build.identity.matching_version_unknown_bui_4d0ae8") : translateMessage(locale, "buildConcordant")) : translateMessage(locale, "build.identity.incomplete_service_identity_2bac70")))));
  return { mismatch, complete, message };
}

/** Shared row divergence calculation used identically by HealthStatusPill and BuildIdentityPill (AUI-4410). */
export function identityRowDiverges(
  frontend: FrontendIdentity,
  rows: ReturnType<typeof identityRows>,
  row: ReturnType<typeof identityRows>[number],
): boolean {
  if (row.version === null) return false;
  if (row.version !== frontend.version) return true;
  if (frontend.build.id && row.build?.id && row.build.id !== frontend.build.id) return true;
  if (
    frontend.build.revision &&
    row.build?.revision &&
    row.build.revision.toLowerCase() !== frontend.build.revision.toLowerCase()
  ) {
    return true;
  }
  const peerIds = new Set(rows.flatMap((r) => (r.build?.id ? [r.build.id] : [])));
  const peerRevs = new Set(rows.flatMap((r) => (r.build?.revision ? [r.build.revision.toLowerCase()] : [])));
  if (row.component !== "frontend") {
    if (peerIds.size > 1 && row.build?.id && !frontend.build.id) return true;
    if (peerRevs.size > 1 && row.build?.revision && !frontend.build.revision) return true;
  }
  return false;
}

/** Tracks completed announcements, independently of intermediate visual updates. */
export class BuildIdentityAnnouncements {
  #frontend: FrontendIdentity;
  #publish: (message: string) => void;
  #lastAnnounced = "";
  constructor(frontend: FrontendIdentity, publish: (message: string) => void) {
    this.#frontend = frontend; this.#publish = publish;
  }
  update(state: ServiceIdentities, locale: "fr" | "en" = "fr") {
    if (state.dashboard.kind === "loading" || state.gateway.kind === "loading") return;
    const { message } = identitySummary(this.#frontend, state, locale);
    if (message === this.#lastAnnounced) return;
    this.#publish(message);
    this.#lastAnnounced = message;
  }
}

export class BuildIdentityStore {
  #request: typeof fetch;
  #state: ServiceIdentities = { dashboard: { kind: "loading" }, gateway: { kind: "loading" }, checkedAt: null };
  #listeners = new Set<(state: ServiceIdentities) => void>();
  #inFlight: Promise<void> | null = null;
  #closed = false;
  #abort = new AbortController();
  constructor(request: typeof fetch = fetch) { this.#request = request; }
  subscribe(listener: (state: ServiceIdentities) => void) {
    if (this.#closed) return () => {};
    this.#listeners.add(listener); listener(this.#state);
    return () => { this.#listeners.delete(listener); };
  }
  refresh(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (this.#inFlight) return this.#inFlight;
    const prevCheckedAt = this.#state.checkedAt ?? null;
    this.#state = { dashboard: { kind: "loading" }, gateway: { kind: "loading" }, checkedAt: prevCheckedAt };
    this.#publish();
    const request = this.#request;
    this.#inFlight = Promise.all((["dashboard", "gateway"] as const).map(async (component) => {
      const reading = await readBuildStatus(component, request, TIMEOUT_MS, this.#abort.signal);
      if (this.#closed) return;
      const next: ServiceIdentities = { ...this.#state, [component]: reading };
      if (next.dashboard.kind !== "loading" && next.gateway.kind !== "loading") {
        next.checkedAt = new Date().toISOString();
      }
      this.#state = next;
      this.#publish();
    })).then(() => {}).finally(() => { this.#inFlight = null; });
    return this.#inFlight;
  }
  #publish() { for (const listener of this.#listeners) listener(this.#state); }
  close() { this.#closed = true; this.#listeners.clear(); this.#abort.abort(); }
}

let sharedStore: BuildIdentityStore | null = null;
let sharedRefs = 0;

/** Shares one BuildIdentityStore across mounted diagnostic pills so services are read once and stay synchronized. */
export function acquireSharedBuildIdentityStore(request?: typeof fetch): {
  store: BuildIdentityStore;
  release: () => void;
} {
  if (!sharedStore) {
    sharedStore = new BuildIdentityStore(request);
    void sharedStore.refresh();
  }
  sharedRefs += 1;
  const instance = sharedStore;
  let released = false;
  return {
    store: instance,
    release: () => {
      if (released) return;
      released = true;
      sharedRefs -= 1;
      if (sharedRefs === 0 && sharedStore === instance) {
        instance.close();
        sharedStore = null;
      }
    },
  };
}
