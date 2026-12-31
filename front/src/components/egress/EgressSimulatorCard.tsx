import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { CheckCircle2, Play, Plus, ShieldAlert, ShieldCheck, XCircle } from "lucide-react";
import type { HumanApiClient } from "../../human-api.ts";
import { HumanSuperseded } from "../../human-api.ts";
import type { EgressSimulateResultV1 } from "../../egress-model.ts";
import { formatCount, humanEgressOutcome, humanEgressReason } from "../../human-display.ts";
import { validateEgressPortInput, validateEgressTargetInput } from "../../egress-input-validation.ts";
import { translateControlError, formatControlErrorForLocale } from "../../human-messages.ts";
import { useI18n } from "../../i18n/index.tsx";
import { Card } from "../../ui/Card.tsx";
import { Badge } from "../../ui/Badge.tsx";
import { Button } from "../../ui/Button.tsx";
import { RelativeTime } from "../../ui/RelativeTime.tsx";
import { TechDetailsButton } from "../../ui/TechDetailsDrawer.tsx";

export type EgressSessionsSourceStatus =
  | "idle"
  | "loading"
  | "ready"
  | "partial"
  | "error"
  | "stale"
  | "unavailable";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
// AUI-5156: Dedicated sentinel value so an invalid linked session is distinct from Organization scope ("").
export const INVALID_LINKED_SESSION_VALUE = "__invalid_linked_session__";

function readSimUrlDefaults(): {
  host: string;
  port: string;
  protocol: "https" | "http" | "tcp";
  sessionId: string;
  invalidLinkedSession: boolean;
} {
  if (typeof window === "undefined" || window.location.protocol === "about:") {
    return { host: "", port: "443", protocol: "https", sessionId: "", invalidLinkedSession: false };
  }
  const params = new URLSearchParams(window.location.search);
  const rawProto = params.get("sim_proto");
  const rawSession = params.get("sim_session")?.trim() ?? "";
  const validLinkedSession = rawSession.length > 0 && UUID_RE.test(rawSession) && rawSession !== NIL_UUID;
  const invalidLinkedSession = rawSession.length > 0 && !validLinkedSession;
  return {
    host: params.get("sim_host") ?? "",
    port: params.get("sim_port") || "443",
    protocol: rawProto === "http" || rawProto === "tcp" ? rawProto : "https",
    sessionId: validLinkedSession ? rawSession : invalidLinkedSession ? INVALID_LINKED_SESSION_VALUE : "",
    invalidLinkedSession,
  };
}

function writeSimUrlParams(
  host: string,
  port: string,
  protocol: "https" | "http" | "tcp",
  sessionId: string | null,
): void {
  if (typeof window === "undefined" || window.location.protocol === "about:") return;
  try {
    const params = new URLSearchParams(window.location.search);
    if (host.trim()) params.set("sim_host", host.trim());
    else params.delete("sim_host");
    if (port.trim() && port.trim() !== "443") params.set("sim_port", port.trim());
    else params.delete("sim_port");
    if (protocol !== "https") params.set("sim_proto", protocol);
    else params.delete("sim_proto");
    // AUI-3386: Preserve only the opaque authorized UUID reference (never private session names).
    if (sessionId && UUID_RE.test(sessionId) && sessionId !== NIL_UUID) {
      params.set("sim_session", sessionId);
    } else {
      params.delete("sim_session");
    }
    const qs = params.toString();
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
  } catch {
    // Ignore in opaque-origin harnesses
  }
}

export function EgressSimulatorCard({
  api,
  sessions,
  sessionsStatus = "ready",
  sessionsHasMore = false,
  sessionsLoadingMore = false,
  sessionsError = null,
  sessionsLoadedAt = null,
  onLoadMoreSessions,
  onRetrySessions,
  result,
  onResult,
  onAllowSimulatedHost,
}: {
  api: HumanApiClient;
  sessions: { id: string; label: string }[];
  sessionsStatus?: EgressSessionsSourceStatus;
  sessionsHasMore?: boolean;
  sessionsLoadingMore?: boolean;
  sessionsError?: string | null;
  sessionsLoadedAt?: string | null;
  onLoadMoreSessions?: () => void;
  onRetrySessions?: () => void;
  result: EgressSimulateResultV1 | null;
  onResult: (next: EgressSimulateResultV1 | null) => void;
  onAllowSimulatedHost?: (target: {
    host: string;
    port: number;
    protocol: "https" | "http" | "tcp";
    sessionId: string | null;
  }) => void;
}) {
  const { t, locale } = useI18n();
  const initialSim = useMemo(readSimUrlDefaults, []);
  const [host, setHost] = useState(initialSim.host);
  const [port, setPort] = useState(initialSim.port);
  const [protocol, setProtocol] = useState<"https" | "http" | "tcp">(initialSim.protocol);
  const [sessionId, setSessionId] = useState(initialSim.sessionId);
  const [linkedSessionInvalid, setLinkedSessionInvalid] = useState(initialSim.invalidLinkedSession);
  const [running, setRunning] = useState(false);
  // Store validation flags (recomputed on locale change for AUI-2656) instead of frozen translated strings.
  const [hostInvalid, setHostInvalid] = useState(false);
  const [portInvalid, setPortInvalid] = useState(false);
  const [submitErrorRaw, setSubmitErrorRaw] = useState<unknown>(null);
  const [evaluatedSessionLabel, setEvaluatedSessionLabel] = useState<string | null>(null);

  const simSeqRef = useRef(0);
  const simAbortRef = useRef<AbortController | null>(null);
  const lastKnownSessionLabelRef = useRef<string | null>(null);

  const hasRealSessionId = Boolean(sessionId && sessionId !== INVALID_LINKED_SESSION_VALUE);

  const linkedSessionAwaitingLoad = Boolean(
    hasRealSessionId && (sessionsStatus === "loading" || sessionsStatus === "idle"),
  );

  const sessionDisappeared = Boolean(
    linkedSessionInvalid ||
      (hasRealSessionId &&
        sessionsStatus !== "loading" &&
        sessionsStatus !== "idle" &&
        !sessions.some((s) => s.id === sessionId)),
  );

  useEffect(() => {
    if (!hasRealSessionId) return;
    const found = sessions.find((s) => s.id === sessionId);
    if (found) lastKnownSessionLabelRef.current = found.label;
  }, [hasRealSessionId, sessionId, sessions]);

  useEffect(() => {
    if (!sessionDisappeared) return;
    simSeqRef.current += 1;
    simAbortRef.current?.abort();
    setRunning(false);
    onResult(null);
  }, [onResult, sessionDisappeared]);

  useEffect(() => {
    return () => {
      simSeqRef.current += 1;
      simAbortRef.current?.abort();
    };
  }, []);

  const invalidateInFlightAndResult = () => {
    simSeqRef.current += 1;
    simAbortRef.current?.abort();
    if (running) setRunning(false);
    if (result !== null) onResult(null);
  };

  const hostError = useMemo(() => {
    if (!hostInvalid) return null;
    const res = validateEgressTargetInput(host, locale);
    return res.valid ? null : res.message;
  }, [host, hostInvalid, locale]);

  const portError = useMemo(() => {
    if (!portInvalid) return null;
    const res = validateEgressPortInput(port, locale);
    return res.valid ? null : res.message;
  }, [locale, port, portInvalid]);

  const sessionError = useMemo(() => {
    if (!sessionDisappeared) return null;
    if (linkedSessionInvalid) {
      return t("egress.EgressSimulatorCard.the_simulation_link_targeted_80c636");
    }
    const prior = lastKnownSessionLabelRef.current;
    return (prior ? t("egress.EgressSimulatorCard.session_is_no_longer_present_43be6d", { v0: prior }) : t("egress.EgressSimulatorCard.the_selected_session_is_no_l_49bed7"));
  }, [linkedSessionInvalid, locale, sessionDisappeared]);

  const submitError = useMemo(() => {
    if (submitErrorRaw === null) return null;
    return formatControlErrorForLocale(submitErrorRaw, locale, t("unavailable"));
  }, [locale, submitErrorRaw, t]);

  const hasAnyError = hostError !== null || portError !== null || sessionError !== null || submitError !== null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (running || linkedSessionAwaitingLoad) return;
    if (sessionDisappeared) {
      onResult(null);
      return;
    }
    const hostCheck = validateEgressTargetInput(host, locale);
    const portCheck = validateEgressPortInput(port, locale);
    setHostInvalid(!hostCheck.valid);
    setPortInvalid(!portCheck.valid);
    setSubmitErrorRaw(null);
    if (!hostCheck.valid || !portCheck.valid) {
      onResult(null);
      return;
    }

    const submittedSessionId = hasRealSessionId ? sessionId : null;
    writeSimUrlParams(hostCheck.normalized, String(portCheck.port), protocol, submittedSessionId);
    simAbortRef.current?.abort();
    const controller = new AbortController();
    simAbortRef.current = controller;
    const seq = ++simSeqRef.current;
    const submittedLabel = submittedSessionId
      ? (sessions.find((s) => s.id === submittedSessionId)?.label ?? null)
      : null;

    setRunning(true);
    try {
      const res = await api.egressSimulate(
        {
          host: hostCheck.normalized,
          port: portCheck.port,
          protocol,
          session_id: submittedSessionId,
        },
        controller.signal,
      );
      if (controller.signal.aborted || seq !== simSeqRef.current) return;
      setEvaluatedSessionLabel(submittedLabel);
      onResult(res);
    } catch (err) {
      if (controller.signal.aborted || seq !== simSeqRef.current || err instanceof HumanSuperseded) return;
      onResult(null);
      setSubmitErrorRaw(err);
    } finally {
      if (!controller.signal.aborted && seq === simSeqRef.current) {
        setRunning(false);
      }
    }
  };

  const verdictTone =
    result?.verdict === "allow" ? "emerald" : result?.verdict === "review" ? "amber" : "rose";

  const compactRef = (id: string): string => {
    const clean = id.trim();
    return clean.length <= 12 ? clean : `${clean.slice(0, 4)}…${clean.slice(-4)}`;
  };

  const sessionLabelCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of sessions) {
      counts.set(s.label, (counts.get(s.label) ?? 0) + 1);
    }
    return counts;
  }, [sessions]);

  const resultScopeDisplay = useMemo(() => {
    if (!result) return null;
    if (!result.session_id) {
      return t("egressSimAllSessions");
    }
    const found = sessions.find((s) => s.id === result.session_id)?.label ?? evaluatedSessionLabel;
    const shortRef = compactRef(result.session_id);
    if (found) {
      return t("EgressPolicyWizardModal.ref_411cc6", { v0: found, v1: shortRef });
    }
    return t("egress.EgressSimulatorCard.targeted_session_ref_7209f9", { v0: shortRef });
  }, [evaluatedSessionLabel, locale, result, sessions, t]);

  return (
    <Card className="p-5 space-y-4 scroll-mt-20 sm:scroll-mt-24" data-testid="egress-live-simulator">
      <div className="flex flex-wrap items-start justify-between gap-2 scroll-mt-20 sm:scroll-mt-24">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-[var(--ink)]">{t("egressSimTitle")}</h2>
            <Badge data-testid="egress-simulator-badge-read-only" tone="neutral">{t("readOnly")}</Badge>
          </div>
          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">{t("egressSimSub")}</p>
        </div>
      </div>

      <form
        onSubmit={(e) => void handleSubmit(e)}
        noValidate
        className="grid grid-cols-1 gap-3 sm:grid-cols-12"
        data-testid="egress-sim-form"
      >
        <label className="sm:col-span-6 space-y-1">
          <span className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
            {t("hostLabel")}
          </span>
          <input
            type="text"
            value={host}
            onChange={(e) => {
              setHost(e.target.value);
              if (hostInvalid) setHostInvalid(false);
              if (submitErrorRaw !== null) setSubmitErrorRaw(null);
              invalidateInFlightAndResult();
            }}
            aria-invalid={hostError !== null}
            aria-describedby={hostError ? "egress-sim-host-error" : undefined}
            data-testid="egress-sim-host-input"
            placeholder={t("egressSimHostPlaceholder")}
            className="h-9 w-full rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 text-xs text-[var(--ovpt-text-primary)] placeholder:text-[var(--ovpt-text-muted)]"
          />
        </label>

        <label className="sm:col-span-2 space-y-1">
          <span className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
            {t("portLabel")}
          </span>
          <input
            type="text"
            inputMode="numeric"
            value={port}
            onChange={(e) => {
              setPort(e.target.value);
              if (portInvalid) setPortInvalid(false);
              if (submitErrorRaw !== null) setSubmitErrorRaw(null);
              invalidateInFlightAndResult();
            }}
            aria-invalid={portError !== null}
            aria-describedby={portError ? "egress-sim-port-error" : undefined}
            data-testid="egress-sim-port-input"
            className="h-9 w-full rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-2.5 text-xs text-[var(--ovpt-text-primary)] tabular-nums"
          />
        </label>

        <label className="sm:col-span-4 space-y-1">
          <span className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
            {t("protocolLabel")}
          </span>
          <select
            value={protocol}
            onChange={(e) => {
              setProtocol(e.target.value as "https" | "http" | "tcp");
              if (submitErrorRaw !== null) setSubmitErrorRaw(null);
              invalidateInFlightAndResult();
            }}
            data-testid="egress-sim-protocol-select"
            className="h-9 w-full rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-2.5 py-1.5 text-xs leading-tight text-[var(--ovpt-text-primary)]"
          >
            <option value="https">HTTPS</option>
            <option value="http">HTTP</option>
            <option value="tcp">TCP</option>
          </select>
        </label>

        <div className="sm:col-span-8 space-y-1">
          <label className="block space-y-1">
            <span className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
              {t("sessionIdLabel")}
            </span>
            <select
              value={sessionId}
              onChange={(e) => {
                const nextVal = e.target.value;
                setSessionId(nextVal);
                if (linkedSessionInvalid && nextVal !== INVALID_LINKED_SESSION_VALUE) {
                  setLinkedSessionInvalid(false);
                }
                if (submitErrorRaw !== null) setSubmitErrorRaw(null);
                invalidateInFlightAndResult();
              }}
              aria-invalid={sessionError !== null}
              aria-describedby={sessionError ? "egress-sim-session-error" : undefined}
              title={
                linkedSessionInvalid
                  ? t("egress.EgressSimulatorCard.invalid_session_reference_se_501fff")
                  : hasRealSessionId
                    ? (sessions.find((s) => s.id === sessionId)?.label ??
                      lastKnownSessionLabelRef.current ??
                      compactRef(sessionId))
                    : t("egressSimAllSessions")
              }
              data-testid="egress-sim-session-select"
              className="h-9 w-full rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-2.5 py-1.5 text-xs leading-tight text-[var(--ovpt-text-primary)]"
            >
              {linkedSessionInvalid ? (
                <option value={INVALID_LINKED_SESSION_VALUE} disabled>
                  {t("egress.EgressSimulatorCard.invalid_session_reference_se_501fff")}
                </option>
              ) : null}
              <option value="">{t("egressSimAllSessions")}</option>
              {sessionDisappeared && !linkedSessionInvalid && hasRealSessionId ? (
                <option value={sessionId} disabled>
                  {t("egress.EgressSimulatorCard.missing_from_refreshed_list_d52ba9", { v0: lastKnownSessionLabelRef.current ?? `Session (${compactRef(sessionId)})` })}
                </option>
              ) : null}
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {(sessionLabelCounts.get(s.label) ?? 0) > 1
                    ? t("EgressPolicyWizardModal.ref_7eb74a", { v0: s.label, v1: compactRef(s.id) })
                    : s.label}
                </option>
              ))}
            </select>
          </label>

          {sessionsStatus === "partial" ||
          sessionsStatus === "error" ||
          sessionsStatus === "stale" ||
          sessionsStatus === "unavailable" ? (
            <div
              data-testid="egress-sim-sessions-source-status"
              className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--ovpt-text-secondary)]"
            >
              {sessionsStatus === "partial" ? (
                <>
                  <span>
                    {t("egress.EgressSimulatorCard.partial_list_additional_reso_6ca1fe", { v0: formatCount(sessions.length, locale, { fr: ["session chargée", "sessions chargées"], en: ["session loaded", "sessions loaded"] }) })}
                  </span>
                  {sessionsHasMore && onLoadMoreSessions ? (
                    <button
                      type="button"
                      disabled={sessionsLoadingMore}
                      onClick={onLoadMoreSessions}
                      data-testid="egress-sim-load-more-sessions"
                      className="font-semibold text-[var(--primary)] underline-offset-2 hover:underline cursor-pointer disabled:opacity-50"
                    >
                      {sessionsLoadingMore
                        ? t("loading")
                        : t("EgressPolicyWizardModal.load_more_sessions_68994f")}
                    </button>
                  ) : null}
                </>
              ) : sessionsStatus === "error" ? (
                <>
                  <span className="text-[var(--rose-ink)]">
                    {t("egress.EgressSimulatorCard.sessions_list_unavailable_c5a98d", { v0: sessionsError ? ` (${sessionsError})` : "" })}
                  </span>
                  {onRetrySessions ? (
                    <button
                      type="button"
                      onClick={onRetrySessions}
                      data-testid="egress-sim-retry-sessions"
                      className="font-semibold text-[var(--primary)] underline-offset-2 hover:underline cursor-pointer"
                    >
                      {t("retry")}
                    </button>
                  ) : null}
                </>
              ) : sessionsStatus === "stale" ? (
                <>
                  <span className="text-[var(--amber-ink)]">
                    {t("EgressPolicyWizardModal.sessions_list_stale_a58646")}
                    {sessionsLoadedAt ? (
                      <>
                        {" "}
                        (<RelativeTime iso={sessionsLoadedAt} />)
                      </>
                    ) : null}
                    .
                  </span>
                  {onRetrySessions ? (
                    <button
                      type="button"
                      onClick={onRetrySessions}
                      data-testid="egress-sim-retry-sessions"
                      className="font-semibold text-[var(--primary)] underline-offset-2 hover:underline cursor-pointer"
                    >
                      {t("retry")}
                    </button>
                  ) : null}
                </>
              ) : (
                <span>
                  {t("egress.EgressSimulatorCard.session_inventory_unavailabl_d5c895")}
                </span>
              )}
            </div>
          ) : null}
        </div>

        <div className="sm:col-span-4 flex items-end sm:self-start sm:pt-[20px]">
          <Button
            type="submit"
            variant="primary"
            size="sm"
            loading={running}
            disabled={sessionDisappeared || linkedSessionAwaitingLoad}
            data-testid="egress-sim-submit-btn"
            className="h-9 w-full"
          >
            <Play className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{t("egressSimRunBtn")}</span>
          </Button>
        </div>
      </form>

      {hasAnyError ? (
        <div
          role="alert"
          data-testid="egress-sim-error"
          className="space-y-1 rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-3.5 py-2.5 text-xs text-[var(--rose-ink)]"
        >
          {hostError ? (
            <p id="egress-sim-host-error" data-testid="egress-sim-host-error">
              {hostError}
            </p>
          ) : null}
          {portError ? (
            <p id="egress-sim-port-error" data-testid="egress-sim-port-error">
              {portError}
            </p>
          ) : null}
          {sessionError ? (
            <div
              data-testid="egress-sim-session-stale"
              className="flex flex-wrap items-center justify-between gap-2"
            >
              <p id="egress-sim-session-error">{sessionError}</p>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="egress-sim-select-org-scope-btn"
                onClick={() => {
                  setSessionId("");
                  setLinkedSessionInvalid(false);
                  if (submitErrorRaw !== null) setSubmitErrorRaw(null);
                  invalidateInFlightAndResult();
                }}
              >
                {t("egress.EgressSimulatorCard.select_organization_scope_65d07d")}
              </Button>
            </div>
          ) : null}
          {submitError ? (
            <p id="egress-sim-submit-error" data-testid="egress-sim-submit-error">
              {submitError}
            </p>
          ) : null}
        </div>
      ) : null}

      {result ? (
        <div
          aria-live="polite"
          data-testid="egress-sim-result"
          className="flex flex-col gap-3 rounded-xl border border-[var(--border)] bg-[var(--bg-subtle)] p-4 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              {result.verdict === "allow" ? (
                <CheckCircle2 className="h-4 w-4 text-[var(--emerald-solid)] shrink-0" aria-hidden="true" />
              ) : result.ssrf_blocked ? (
                <ShieldAlert className="h-4 w-4 text-[var(--rose-solid)] shrink-0" aria-hidden="true" />
              ) : (
                <XCircle className="h-4 w-4 text-[var(--rose-solid)] shrink-0" aria-hidden="true" />
              )}
              <Badge tone={verdictTone} dot data-testid="egress-sim-verdict-badge">
                {humanEgressOutcome(result.verdict, locale)}
              </Badge>
              <span className="text-sm font-semibold text-[var(--ink)] break-all">
                {result.host}:{result.port}
              </span>
              <Badge data-testid="egress-simulator-badge" tone="neutral">{result.protocol.toUpperCase()}</Badge>
              <Badge tone="indigo" data-testid="egress-sim-evaluated-scope">
                {resultScopeDisplay}
              </Badge>
              {result.ssrf_blocked ? (
                <Badge tone="rose" data-testid="egress-sim-ssrf-badge">
                  SSRF
                </Badge>
              ) : null}
            </div>
            <p className="text-xs text-[var(--ink-secondary)]" data-testid="egress-sim-reason">
              {humanEgressReason(result.reason_code, locale)} ·{" "}
              <RelativeTime iso={result.evaluated_at} />
            </p>
            <p className="inline-flex items-center gap-1.5 text-[11px] text-[var(--ink-secondary)]">
              <ShieldCheck className="h-3.5 w-3.5 text-[var(--emerald-solid)] shrink-0" aria-hidden="true" />
              <span>{t("egressSimNoMutation")}</span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {result.verdict !== "allow" && !result.ssrf_blocked && onAllowSimulatedHost ? (
              <Button
                variant="accent"
                size="sm"
                data-testid="m321-egress-sim-allow-host-btn"
                onClick={() =>
                  onAllowSimulatedHost({
                    host: result.host,
                    port: result.port,
                    protocol:
                      result.protocol === "http" || result.protocol === "tcp"
                        ? result.protocol
                        : "https",
                    sessionId: result.session_id ?? null,
                  })
                }
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("m321.bridge.allowHostInEgress")}</span>
              </Button>
            ) : null}
            <TechDetailsButton data-testid="egress-simulator-btn-technical-proof-network"
              label={t("techDetailsShort")}
              title={
                t("egress.EgressSimulatorCard.technical_proof_network_simu_7df44c")
              }
              entries={[
                {
                  label: t("egress.EgressSimulatorCard.evaluated_scope_1f32ed"),
                  value: result.session_id ?? (t("egress.EgressSimulatorCard.organization_global_d9f84e")),
                },
                {
                  label: t("egress.EgressSimulatorCard.reason_code_8bb2cb"),
                  value: result.reason_code,
                },
                {
                  label: t("egress.EgressSimulatorCard.matched_policy_ab7848"),
                  value: result.matched_policy_id ?? (t("verdictEmptyLabel")),
                },
                {
                  label: t("egress.EgressSimulatorCard.matched_grant_5ac78d"),
                  value: result.matched_grant_id ?? (t("verdictEmptyLabel")),
                },
                {
                  label: t("egress.EgressSimulatorCard.mutated_04286e"),
                  value: t(result.mutated ? "common.boolTrue" : "common.boolFalse"),
                },
                {
                  label: t("egress.EgressCoveragePanel.read_receipt_id_40f7cb"),
                  value: result.read_receipt.request_id,
                },
                {
                  label: t("egress.EgressCoveragePanel.audit_event_id_0e1cb5"),
                  value: result.read_receipt.audit_event_id,
                },
              ]}
            />
          </div>
        </div>
      ) : null}
    </Card>
  );
}
