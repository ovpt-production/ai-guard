import { useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowLeft, CheckCircle2, Loader2, RefreshCw } from "lucide-react";
import type { HumanApiClient } from "../human-api.ts";
import { HumanSuperseded } from "../human-api.ts";
import { translateControlError } from "../human-messages.ts";
import { BrandMark } from "../components/BrandMark.tsx";
import { Button } from "../ui/Button.tsx";
import { Card } from "../ui/Card.tsx";
import { useI18n } from "../i18n/index.tsx";
import { isLoopbackHostname } from "../router.ts";
import { cn } from "../ui/cn.ts";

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
  return new Date(ms).toLocaleTimeString(locale === "fr" ? "fr-FR" : "en-US", {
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
    return locale === "fr"
      ? `étape ${stepNum} (préparation de votre espace personnel)`
      : `step ${stepNum} (preparing your personal workspace)`;
  }
  if (step === "prepare") {
    return locale === "fr"
      ? `étape ${stepNum} (vérification et démarrage)`
      : `step ${stepNum} (verifying and starting)`;
  }
  if (step === "ticket") {
    return locale === "fr"
      ? `étape ${stepNum} (émission du jeton)`
      : `step ${stepNum} (issuing access ticket)`;
  }
  return locale === "fr"
    ? `étape ${stepNum} (ouverture d’Unleash)`
    : `step ${stepNum} (opening Unleash)`;
}

function translateDetailStatus(
  code: LaunchDetailCode,
  step: LaunchStep,
  failedAtIso: string | null,
  locale: "fr" | "en",
  autoResolveMode: boolean,
): string {
  const clock = formatFailureClock(failedAtIso, locale);
  const atSuffix = clock ? (locale === "fr" ? ` à ${clock}` : ` at ${clock}`) : "";
  const stepText = stepShortLabel(step, locale, autoResolveMode);
  switch (code) {
    case "resolving_personal":
      return locale === "fr"
        ? "Recherche de votre espace personnel confiné…"
        : "Locating your confined personal workspace…";
    case "provisioning_personal":
      return locale === "fr"
        ? "Création de votre espace personnel Unleash…"
        : "Provisioning your personal Unleash workspace…";
    case "checking":
      return locale === "fr"
        ? "Vérification et réveil de votre espace…"
        : "Checking and waking your workspace…";
    case "waking":
      return locale === "fr"
        ? "Réveil de votre espace en veille…"
        : "Waking your sleeping workspace…";
    case "first_starting":
      return locale === "fr"
        ? "Activation initiale de l’espace provisionné…"
        : "Starting newly provisioned workspace for the first time…";
    case "provisioning_active":
      return locale === "fr"
        ? "Démarrage déjà engagé — attente de disponibilité…"
        : "Startup already in progress — waiting for readiness…";
    case "workspace_mounting":
      return locale === "fr"
        ? "Montage du volume persistant et des compétences…"
        : "Mounting persistent storage and skills…";
    case "ui_booting":
      return locale === "fr"
        ? "Démarrage de l’interface Unleash…"
        : "Booting Unleash interface…";
    case "ready":
      return locale === "fr" ? "Espace prêt" : "Workspace ready";
    case "issuing_ticket":
      return locale === "fr"
        ? "Émission d’un jeton d’accès à usage unique…"
        : "Issuing a single-use access ticket…";
    case "redirecting":
      return locale === "fr"
        ? "Ouverture sécurisée de votre espace Unleash…"
        : "Opening your Unleash workspace securely…";
    case "timeout":
      return locale === "fr"
        ? `Délai d’attente dépassé à l’${stepText}${atSuffix}.`
        : `Wait timed out at ${stepText}${atSuffix}.`;
    case "killed":
      return locale === "fr"
        ? `Ouverture impossible (${stepText}${atSuffix}) : espace fermé définitivement.`
        : `Cannot open (${stepText}${atSuffix}): workspace permanently closed.`;
    case "expired":
      return locale === "fr"
        ? `Ouverture impossible (${stepText}${atSuffix}) : espace expiré.`
        : `Cannot open (${stepText}${atSuffix}): workspace expired.`;
    case "error":
      return locale === "fr"
        ? `Échec à l’${stepText}${atSuffix}.`
        : `Failed at ${stepText}${atSuffix}.`;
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
      return locale === "fr"
        ? "Cet espace a été arrêté définitivement et ne peut plus être ouvert."
        : "This workspace was permanently closed and can no longer be opened.";
    case "expired":
      return locale === "fr"
        ? "Espace expiré : sa durée de validité est dépassée et il ne peut plus être réveillé."
        : "Workspace expired: its validity deadline has passed and it can no longer be woken.";
    case "timeout":
      return locale === "fr"
        ? "Le délai d’attente de 60 s a expiré avant que l’espace ne soit confirmé prêt. Aucun jeton d’accès n’a été émis."
        : "The 60-second wait expired before the workspace was confirmed ready. No access ticket was issued.";
    case "invalid_origin":
      return locale === "fr"
        ? "Origine d’espace invalide."
        : "Invalid workspace origin.";
    case "api":
      return locale === "fr"
        ? translateControlError(errorInfo.err)
        : errorInfo.err instanceof Error
          ? errorInfo.err.message
          : unavailableLabel;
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
              locale === "fr"
                ? "Préparation de votre espace personnel"
                : "Preparing your personal workspace",
          },
        ]
      : []),
    {
      id: "prepare",
      label:
        locale === "fr"
          ? "Vérification et démarrage de l’espace"
          : "Verifying and starting workspace",
    },
    {
      id: "ticket",
      label:
        locale === "fr"
          ? "Émission du jeton d’accès sécurisé"
          : "Issuing secure access ticket",
    },
    {
      id: "redirect",
      label: locale === "fr" ? "Ouverture d’Unleash" : "Opening Unleash",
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
              : locale === "fr"
                ? "Ouverture de votre espace Unleash"
                : "Opening your Unleash space"}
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
                locale === "fr"
                  ? done
                    ? " — Terminée"
                    : failed
                      ? " — En échec"
                      : active
                        ? " — En cours"
                        : " — À venir"
                  : done
                    ? " — Completed"
                    : failed
                      ? " — Failed"
                      : active
                        ? " — In progress"
                        : " — Pending";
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
              <span>{locale === "fr" ? "Retour aux espaces" : "Back to workspaces"}</span>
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
