import { useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowLeft, CheckCircle2, Loader2, RefreshCw } from "lucide-react";
import type { HumanApiClient } from "../human-api.ts";
import { HumanSuperseded } from "../human-api.ts";
import { translateControlError, formatControlErrorForLocale } from "../human-messages.ts";
import { BrandMark } from "../components/BrandMark.tsx";
import { Button } from "../ui/Button.tsx";
import { Card } from "../ui/Card.tsx";
import { useI18n } from "../i18n/index.tsx";
import { isLoopbackHostname } from "../router.ts";
import { cn } from "../ui/cn.ts";
import { getLocaleDefinition, translateMessage } from "../i18n/locales/index.ts";

type LaunchStep = "resolve" | "prepare" | "ticket" | "redirect";
type LaunchOutcome = "in_progress" | "timeout" | "killed" | "expired" | "error";
type LaunchDetailCode =
  | "resolving_personal"
  | "provisioning_personal"
  | "checking"
  | "waking"
  | "first_starting"
  | "provisioning_active"
  | "workspace_mounting"
  | "ui_booting"
  | "ready"
  | "issuing_ticket"
  | "redirecting"
  | "timeout"
  | "killed"
  | "expired"
  | "error";

type LaunchErrorInfo =
  | { kind: "killed" }
  | { kind: "expired" }
  | { kind: "timeout" }
  | { kind: "invalid_origin" }
  | { kind: "api"; err: unknown };

class InvalidWorkspaceOriginError extends Error {
  constructor() {
    super("invalid_workspace_origin");
  }
}

export function validateWorkspaceOrigin(rawOrigin: string | undefined): string {
  if (!rawOrigin) {
    return typeof window !== "undefined" ? window.location.origin : "";
  }
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new InvalidWorkspaceOriginError();
  }
  const protocolOk =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname));
  if (!protocolOk || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new InvalidWorkspaceOriginError();
  }
  return parsed.origin;
}

function detailCodeForReadinessStage(stage: string, provisioningActive: boolean): LaunchDetailCode {
  if (stage === "workspace_mounting") return "workspace_mounting";
  if (stage === "ui_booting") return "ui_booting";
  if (stage === "ready") return "ready";
  return provisioningActive ? "provisioning_active" : "checking";
}

function formatFailureClock(iso: string | null, locale: "fr" | "en"): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleTimeString(getLocaleDefinition(locale).intlTag, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function stepShortLabel(step: LaunchStep, locale: "fr" | "en", autoResolveMode: boolean): string {
  const stepNum = autoResolveMode
    ? step === "resolve"
      ? 1
      : step === "prepare"
        ? 2
        : step === "ticket"
          ? 3
          : 4
    : step === "prepare"
      ? 1
      : step === "ticket"
        ? 2
        : step === "redirect"
          ? 3
          : 1;
  if (step === "resolve") {
    return translateMessage(locale, "WorkspaceLaunchView.step_preparing_your_personal_b29e1b", { v0: stepNum });
  }
  if (step === "prepare") {
    return translateMessage(locale, "WorkspaceLaunchView.step_verifying_and_starting_46050e", { v0: stepNum });
  }
  if (step === "ticket") {
    return translateMessage(locale, "WorkspaceLaunchView.step_issuing_access_ticket_26b276", { v0: stepNum });
  }
  return translateMessage(locale, "WorkspaceLaunchView.step_opening_unleash_253885", { v0: stepNum });
}

function translateDetailStatus(
  code: LaunchDetailCode,
  step: LaunchStep,
  failedAtIso: string | null,
  locale: "fr" | "en",
  autoResolveMode: boolean,
): string {
  const clock = formatFailureClock(failedAtIso, locale);
  const atSuffix = clock ? (translateMessage(locale, "WorkspaceLaunchView.at_c5a9ea", { v0: clock })) : "";
  const stepText = stepShortLabel(step, locale, autoResolveMode);
  switch (code) {
    case "resolving_personal":
      return translateMessage(locale, "WorkspaceLaunchView.locating_your_confined_perso_ead103");
    case "provisioning_personal":
      return translateMessage(locale, "WorkspaceLaunchView.provisioning_your_personal_u_90360f");
    case "checking":
      return translateMessage(locale, "WorkspaceLaunchView.checking_and_waking_your_wor_c351e9");
    case "waking":
      return translateMessage(locale, "WorkspaceLaunchView.waking_your_sleeping_workspa_b424df");
    case "first_starting":
      return translateMessage(locale, "WorkspaceLaunchView.starting_newly_provisioned_w_8bbabb");
    case "provisioning_active":
      return translateMessage(locale, "WorkspaceLaunchView.startup_already_in_progress_23efcf");
    case "workspace_mounting":
      return translateMessage(locale, "WorkspaceLaunchView.mounting_persistent_storage_bde059");
    case "ui_booting":
      return translateMessage(locale, "WorkspaceLaunchView.booting_unleash_interface_c87a4a");
    case "ready":
      return translateMessage(locale, "WorkspaceLaunchView.workspace_ready_6c761a");
    case "issuing_ticket":
      return translateMessage(locale, "WorkspaceLaunchView.issuing_a_single_use_access_725c45");
    case "redirecting":
      return translateMessage(locale, "WorkspaceLaunchView.opening_your_unleash_workspa_f2d24e");
    case "timeout":
      return translateMessage(locale, "WorkspaceLaunchView.wait_timed_out_at_0e60f1", { v0: stepText, v1: atSuffix });
    case "killed":
      return translateMessage(locale, "WorkspaceLaunchView.cannot_open_workspace_perman_c52202", { v0: stepText, v1: atSuffix });
    case "expired":
      return translateMessage(locale, "WorkspaceLaunchView.cannot_open_workspace_expire_5f8405", { v0: stepText, v1: atSuffix });
    case "error":
      return translateMessage(locale, "WorkspaceLaunchView.failed_at_e897ab", { v0: stepText, v1: atSuffix });
  }
}

function translateErrorInfo(
  errorInfo: LaunchErrorInfo | null,
  locale: "fr" | "en",
  unavailableLabel: string,
): string | null {
  if (!errorInfo) return null;
  switch (errorInfo.kind) {
    case "killed":
      return translateMessage(locale, "WorkspaceLaunchView.this_workspace_was_permanent_6880b1");
    case "expired":
      return translateMessage(locale, "WorkspaceLaunchView.workspace_expired_its_validi_5e5984");
    case "timeout":
      return translateMessage(locale, "WorkspaceLaunchView.the_60_second_wait_expired_b_d00557");
    case "invalid_origin":
      return translateMessage(locale, "WorkspaceLaunchView.invalid_workspace_origin_a549a3");
    case "api":
      return formatControlErrorForLocale(errorInfo.err, locale, unavailableLabel);
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * UX-23: Dedicated interstitial workspace launch route (`/workspaces/:id/launch`).
 * 1. Checks readiness & wakes PAUSED/STOPPED/ERROR or newly-created PROVISIONING (without active transition) workspaces once (`POST /start`).
 *    Distinguishes expired workspaces, permanently closed (KILLED) workspaces, and wait timeout (never advancing without observed readiness).
 * 2. Issues single-use UI ticket (`POST /ui-ticket`).
 * 3. Hands off via RFC 3986 fragment (`#ticket=...`) to same-origin `ws_origin/_auth/launch`
 *    (100% PISTE-GUARD-04 compliant: zero GET to `_auth/exchange`, zero cross-origin POST).
 */
export function WorkspaceLaunchView({
  api,
  workspaceId,
  directUnleash = false,
  hideBrandMark = false,
  onBack,
  maxWaitMs = 60_000,
  initialPollDelayMs = 750,
  onRedirect,
}: {
  api: HumanApiClient;
  workspaceId?: string;
  directUnleash?: boolean;
  hideBrandMark?: boolean;
  onBack: () => void;
  maxWaitMs?: number;
  initialPollDelayMs?: number;
  onRedirect?: (targetUrl: string) => void;
}) {
  const { locale, t } = useI18n();
  const autoResolveMode = !workspaceId;
  const isConfinedDirectHandoff = directUnleash || autoResolveMode;
  const [step, setStep] = useState<LaunchStep>(autoResolveMode ? "resolve" : "prepare");
  const [outcome, setOutcome] = useState<LaunchOutcome>("in_progress");
  const [detailCode, setDetailCode] = useState<LaunchDetailCode>(
    autoResolveMode ? "resolving_personal" : "checking",
  );
  const [errorInfo, setErrorInfo] = useState<LaunchErrorInfo | null>(null);
  const [failedAtIso, setFailedAtIso] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const onRedirectRef = useRef(onRedirect);
  onRedirectRef.current = onRedirect;

  // AUI-3211: Effect strictly excludes `locale` and `t` so switching UI language never restarts
  // the launch sequence or re-triggers POST /start. All visible labels are translated at render.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;

    async function launchSequence() {
      setStep(workspaceId ? "prepare" : "resolve");
      setOutcome("in_progress");
      setDetailCode(workspaceId ? "checking" : "resolving_personal");
      setErrorInfo(null);
      setFailedAtIso(null);

      try {
        let resolvedId = workspaceId;
        if (!resolvedId) {
          // Always resolve/provision strictly server-side for the caller's own principal_id
          // (`POST /api/v1/human/persistent-workspaces` is idempotent 200/201 and never returns
          // another tenant member's workspace, even if invoked under an administration context).
          setDetailCode("resolving_personal");
          const personal = await api.ensurePersonalWorkspace(undefined, signal);
          if (signal.aborted) return;
          resolvedId = personal.workspace_id;
          setStep("prepare");
          setDetailCode("checking");
        }

        let startRequested = false;
        let observedReady = false;
        const startedAt = Date.now();
        let pollDelayMs = Math.max(1, initialPollDelayMs);

        while (Date.now() - startedAt < maxWaitMs) {
          if (signal.aborted) return;
          const readiness = await api.persistentWorkspaceReadiness(resolvedId, signal);
          if (signal.aborted) return;
          if (Date.now() - startedAt >= maxWaitMs) {
            break;
          }

          if (readiness.state === "KILLED") {
            setOutcome("killed");
            setDetailCode("killed");
            setErrorInfo({ kind: "killed" });
            setFailedAtIso(new Date().toISOString());
            return;
          }

          // AUI-3832: Distinguish expired workspace from reversible sleep/stop — never wake or offer Retry.
          if (readiness.expired === true) {
            setOutcome("expired");
            setDetailCode("expired");
            setErrorInfo({ kind: "expired" });
            setFailedAtIso(new Date().toISOString());
            return;
          }

          if (readiness.ready === true) {
            observedReady = true;
            setDetailCode("ready");
            break;
          }

          // AUI-3564: Distinguish an active transition (`transition_active === true`) from a newly
          // created PROVISIONING workspace waiting for its first start (`transition_active !== true`).
          if (readiness.state === "PROVISIONING") {
            if (readiness.transition_active === true) {
              setDetailCode(detailCodeForReadinessStage(readiness.stage, true));
            } else if (!startRequested) {
              startRequested = true;
              setDetailCode("first_starting");
              await api.startPersistentWorkspace(
                resolvedId,
                "dashboard_interstitial_first_start",
                signal,
              );
            } else {
              setDetailCode(detailCodeForReadinessStage(readiness.stage, true));
            }
          } else if (
            !startRequested &&
            (readiness.state === "PAUSED" ||
              readiness.state === "STOPPED" ||
              readiness.state === "ERROR")
          ) {
            startRequested = true;
            setDetailCode("waking");
            await api.startPersistentWorkspace(
              resolvedId,
              "dashboard_interstitial_launch",
              signal,
            );
          } else {
            setDetailCode(detailCodeForReadinessStage(readiness.stage, startRequested));
          }

          const remaining = maxWaitMs - (Date.now() - startedAt);
          if (remaining <= 0) break;
          await sleepAbortable(Math.min(pollDelayMs, remaining), signal);
          pollDelayMs = Math.min(Math.round(pollDelayMs * 1.4), 2000);
        }

        if (signal.aborted) return;

        // AUI-3210: Never advance to ticket issuance when wait expires without observed readiness.
        if (!observedReady) {
          setOutcome("timeout");
          setDetailCode("timeout");
          setErrorInfo({ kind: "timeout" });
          setFailedAtIso(new Date().toISOString());
          return;
        }

        setStep("ticket");
        setDetailCode("issuing_ticket");

        const ticketRes = await api.issuePersistentWorkspaceUiTicket(resolvedId, signal);
        if (signal.aborted) return;

        const targetOrigin = validateWorkspaceOrigin(ticketRes.ui_origin);
        const launchPath =
          ticketRes.launch_path &&
          ticketRes.launch_path.startsWith("/ui-proxy/workspaces/") &&
          ticketRes.launch_path.endsWith("/_auth/launch") &&
          !/[?#\\]/.test(ticketRes.launch_path) &&
          !ticketRes.launch_path.includes("..")
            ? ticketRes.launch_path
            : `/ui-proxy/workspaces/${encodeURIComponent(resolvedId)}/_auth/launch`;

        const fragmentParts = [`ticket=${encodeURIComponent(ticketRes.ticket)}`];
        if (ticketRes.data_workspace_id) {
          fragmentParts.push(`dws=${encodeURIComponent(ticketRes.data_workspace_id)}`);
        }

        setStep("redirect");
        setDetailCode("redirecting");
        const targetUrl = `${targetOrigin}${launchPath}#${fragmentParts.join("&")}`;
        if (onRedirectRef.current) {
          onRedirectRef.current(targetUrl);
        } else {
          window.location.assign(targetUrl);
        }
      } catch (err) {
        if (signal.aborted || err instanceof HumanSuperseded) return;
        setOutcome("error");
        setDetailCode("error");
        setErrorInfo(
          err instanceof InvalidWorkspaceOriginError
            ? { kind: "invalid_origin" }
            : { kind: "api", err },
        );
        setFailedAtIso(new Date().toISOString());
      }
    }

    void launchSequence();
    return () => controller.abort();
  }, [api, workspaceId, attempt, maxWaitMs, initialPollDelayMs]);

  const rawSteps: { id: LaunchStep; label: string }[] = [
    ...(autoResolveMode
      ? [
          {
            id: "resolve" as const,
            label:
              t("WorkspaceLaunchView.preparing_your_personal_work_28da45"),
          },
        ]
      : []),
    {
      id: "prepare",
      label:
        t("WorkspaceLaunchView.verifying_and_starting_works_9da1c1"),
    },
    {
      id: "ticket",
      label:
        t("WorkspaceLaunchView.issuing_secure_access_ticket_a9ae43"),
    },
    {
      id: "redirect",
      label: t("WorkspaceLaunchView.opening_unleash_706a39"),
    },
  ];
  const steps = rawSteps.map((item, idx) => ({
    ...item,
    label: `${idx + 1}. ${item.label}`,
  }));

  // AUI-3212: Preserve reached step on failure/timeout/terminal state instead of resetting to -1.
  const reachedIdx = Math.max(
    0,
    steps.findIndex((item) => item.id === step),
  );
  const isFailureState = outcome !== "in_progress";
  const detailText = translateDetailStatus(detailCode, step, failedAtIso, locale, autoResolveMode);
  const errorMsg = translateErrorInfo(errorInfo, locale, t("unavailable"));
  // AUI-3213 & AUI-3832: Never show Retry for permanent closure (KILLED) or expired workspace.
  const canRetry = outcome === "error" || outcome === "timeout";

  return (
    <div
      className="mx-auto flex min-h-[65vh] max-w-2xl w-full items-center justify-center py-8"
      data-testid="workspace-launch-view"
      data-launch-outcome={outcome}
      data-launch-step={step}
    >
      <Card className="w-full overflow-hidden border-[var(--ovpt-border-control)] shadow-[var(--ovpt-shadow-lg)]">
        <div className="h-1.5 w-full bg-[var(--ovpt-volt)]" aria-hidden="true" />
        <div className="flex flex-col items-center text-center space-y-3 border-b border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] px-6 py-6 sm:px-8">
          {!hideBrandMark ? <BrandMark size="md" /> : null}
          <h1
            data-view-heading=""
            tabIndex={-1}
            className="text-xl font-semibold tracking-tight text-[var(--ovpt-text-primary)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
          >
            {isConfinedDirectHandoff
              ? t("openingConfinedUnleash")
              : t("WorkspaceLaunchView.opening_your_unleash_space_c93ebf")}
          </h1>
          <p
            className={cn(
              "text-sm font-medium",
              isFailureState
                ? "text-[var(--ovpt-danger-ink)]"
                : "text-[var(--ovpt-text-secondary)]",
            )}
            role="status"
            aria-live="polite"
            data-testid="workspace-launch-status"
          >
            {detailText}
          </p>
        </div>

        <div className="p-6 sm:p-8 space-y-6">
          <ol className="space-y-2.5">
            {steps.map((item, idx) => {
              const done = idx < reachedIdx;
              const failed = isFailureState && idx === reachedIdx;
              const active = !isFailureState && idx === reachedIdx;
              const stepState = done ? "done" : failed ? "failed" : active ? "active" : "pending";
              const srStateLabel =
                (done ? t("WorkspaceLaunchView.completed_ab5f8e") : (failed ? t("WorkspaceLaunchView.failed_e5d8e2") : (active ? t("WorkspaceLaunchView.in_progress_460140") : t("WorkspaceLaunchView.pending_bdb43d"))));
              return (
                <li
                  key={item.id}
                  aria-current={active ? "step" : undefined}
                  data-testid={`workspace-launch-step-${item.id}`}
                  data-step-state={stepState}
                  className={cn(
                    "flex items-center gap-3 rounded-xl border px-4 py-3 text-sm",
                    done
                      ? "border-[var(--ovpt-ok-border)] bg-[var(--ovpt-ok-bg)] text-[var(--ovpt-ok-ink)] font-medium"
                      : failed
                        ? "border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] text-[var(--ovpt-danger-ink)] font-semibold"
                        : active
                          ? "border-[var(--ovpt-accent)] bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)] font-semibold"
                          : "border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] text-[var(--ovpt-text-primary)]",
                  )}
                >
                  {done ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--ovpt-ok-solid)]" aria-hidden="true" />
                  ) : failed ? (
                    <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--ovpt-danger-ink)]" aria-hidden="true" />
                  ) : active ? (
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  ) : (
                    <span className="h-2.5 w-2.5 rounded-full bg-[var(--ovpt-border-control)] shrink-0 ml-0.5" aria-hidden="true" />
                  )}
                  <span>
                    {item.label}
                    <span className="sr-only">{srStateLabel}</span>
                  </span>
                </li>
              );
            })}
          </ol>

          {errorMsg ? (
            <div
              role="alert"
              data-testid="workspace-launch-error"
              className="flex items-start gap-2.5 rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] px-4 py-3 text-xs font-medium text-[var(--ovpt-danger-ink)]"
            >
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{errorMsg}</span>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-4 border-t border-[var(--ovpt-border-control)]">
            <Button variant="secondary" size="sm" onClick={onBack} data-testid="workspace-launch-back-btn">
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("WorkspaceLaunchView.back_to_workspaces_3bd129")}</span>
            </Button>
            {canRetry ? (
              <Button
                variant="primary"
                size="sm"
                onClick={() => setAttempt((n) => n + 1)}
                data-testid="workspace-launch-retry-btn"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("retry")}</span>
              </Button>
            ) : null}
          </div>
        </div>
      </Card>
    </div>
  );
}
