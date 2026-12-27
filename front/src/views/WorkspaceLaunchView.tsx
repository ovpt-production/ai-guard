import { useEffect, useState } from "react";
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

type LaunchStep = "prepare" | "ticket" | "redirect" | "error";

function validateWorkspaceOrigin(rawOrigin: string | undefined): string {
  if (!rawOrigin) {
    return typeof window !== "undefined" ? window.location.origin : "";
  }
  const parsed = new URL(rawOrigin);
  const protocolOk =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname));
  if (!protocolOk || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Origine d’espace invalide.");
  }
  return parsed.origin;
}

function stageLabel(stage: string, locale: "fr" | "en"): string {
  if (stage === "workspace_mounting") {
    return locale === "fr"
      ? "Montage du volume persistant et des compétences…"
      : "Mounting persistent storage and skills…";
  }
  if (stage === "ui_booting") {
    return locale === "fr"
      ? "Démarrage de l’interface Unleash…"
      : "Booting Unleash interface…";
  }
  if (stage === "ready") {
    return locale === "fr" ? "Espace prêt" : "Workspace ready";
  }
  return locale === "fr"
    ? "Vérification et réveil de votre espace…"
    : "Checking and waking your workspace…";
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
 * 1. Checks readiness & wakes PAUSED/STOPPED workspaces automatically (`POST /start`).
 * 2. Issues single-use UI ticket (`POST /ui-ticket`).
 * 3. Hands off via RFC 3986 fragment (`#ticket=...`) to same-origin `ws_origin/_auth/launch`
 *    (100% PISTE-GUARD-04 compliant: zero GET to `_auth/exchange`, zero cross-origin POST).
 */
export function WorkspaceLaunchView({
  api,
  workspaceId,
  onBack,
}: {
  api: HumanApiClient;
  workspaceId: string;
  onBack: () => void;
}) {
  const { locale, t } = useI18n();
  const [step, setStep] = useState<LaunchStep>("prepare");
  const [detail, setDetail] = useState<string>(() => stageLabel("pod_starting", locale));
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;

    async function launchSequence() {
      setStep("prepare");
      setErrorMsg(null);
      setDetail(stageLabel("pod_starting", locale));

      let startRequested = false;
      const startedAt = Date.now();
      const maxWaitMs = 60_000;
      let pollDelayMs = 750;

      try {
        while (Date.now() - startedAt < maxWaitMs) {
          if (signal.aborted) return;
          const readiness = await api.persistentWorkspaceReadiness(workspaceId, signal);
          if (signal.aborted) return;

          if (readiness.state === "KILLED") {
            setStep("error");
            setErrorMsg(
              locale === "fr"
                ? "Cet espace a été arrêté définitivement et ne peut plus être ouvert."
                : "This workspace was permanently closed and can no longer be opened.",
            );
            return;
          }

          if (readiness.ready) {
            setDetail(stageLabel("ready", locale));
            break;
          }

          if (
            !startRequested &&
            (readiness.state === "PAUSED" || readiness.state === "STOPPED" || readiness.state === "ERROR")
          ) {
            startRequested = true;
            setDetail(
              locale === "fr"
                ? "Réveil de votre espace en veille…"
                : "Waking your sleeping workspace…",
            );
            await api.startPersistentWorkspace(workspaceId, "dashboard_interstitial_launch", signal);
          } else {
            setDetail(stageLabel(readiness.stage, locale));
          }

          const remaining = maxWaitMs - (Date.now() - startedAt);
          if (remaining <= 0) break;
          await sleepAbortable(Math.min(pollDelayMs, remaining), signal);
          pollDelayMs = Math.min(Math.round(pollDelayMs * 1.4), 2000);
        }

        if (signal.aborted) return;
        setStep("ticket");
        setDetail(
          locale === "fr"
            ? "Émission d’un jeton d’accès à usage unique…"
            : "Issuing a single-use access ticket…",
        );

        const ticketRes = await api.issuePersistentWorkspaceUiTicket(workspaceId, signal);
        if (signal.aborted) return;

        const targetOrigin = validateWorkspaceOrigin(ticketRes.ui_origin);
        const launchPath =
          ticketRes.launch_path &&
          ticketRes.launch_path.startsWith("/ui-proxy/workspaces/") &&
          ticketRes.launch_path.endsWith("/_auth/launch") &&
          !/[?#\\]/.test(ticketRes.launch_path) &&
          !ticketRes.launch_path.includes("..")
            ? ticketRes.launch_path
            : `/ui-proxy/workspaces/${encodeURIComponent(workspaceId)}/_auth/launch`;

        const fragmentParts = [`ticket=${encodeURIComponent(ticketRes.ticket)}`];
        if (ticketRes.data_workspace_id) {
          fragmentParts.push(`dws=${encodeURIComponent(ticketRes.data_workspace_id)}`);
        }

        setStep("redirect");
        setDetail(
          locale === "fr"
            ? "Ouverture sécurisée de votre espace Unleash…"
            : "Opening your Unleash workspace securely…",
        );
        window.location.assign(`${targetOrigin}${launchPath}#${fragmentParts.join("&")}`);
      } catch (err) {
        if (signal.aborted || err instanceof HumanSuperseded) return;
        setStep("error");
        setErrorMsg(
          locale === "fr"
            ? translateControlError(err)
            : err instanceof Error
              ? err.message
              : t("unavailable"),
        );
      }
    }

    void launchSequence();
    return () => controller.abort();
  }, [api, workspaceId, locale, t, attempt]);

  const steps: { id: Exclude<LaunchStep, "error">; label: string }[] = [
    {
      id: "prepare",
      label:
        locale === "fr"
          ? "1. Vérification et démarrage de l’espace"
          : "1. Verifying and starting workspace",
    },
    {
      id: "ticket",
      label:
        locale === "fr"
          ? "2. Émission du jeton d’accès sécurisé"
          : "2. Issuing secure access ticket",
    },
    {
      id: "redirect",
      label:
        locale === "fr"
          ? "3. Ouverture d’Unleash"
          : "3. Opening Unleash",
    },
  ];

  const activeIdx = step === "prepare" ? 0 : step === "ticket" ? 1 : step === "redirect" ? 2 : -1;

  return (
    <div className="mx-auto flex min-h-[65vh] max-w-xl items-center justify-center py-8" data-testid="workspace-launch-view">
      <Card className="w-full overflow-hidden border-[var(--ovpt-border-control)] shadow-[var(--ovpt-shadow-lg)]">
        <div className="h-1.5 w-full bg-[var(--ovpt-accent)]" aria-hidden="true" />
        <div className="flex flex-col items-center text-center space-y-3 border-b border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] px-6 py-6 sm:px-8">
          <BrandMark size="md" />
          <h1 className="text-xl font-semibold tracking-tight text-[var(--ovpt-text-primary)]">
            {locale === "fr" ? "Ouverture de votre espace Unleash" : "Opening your Unleash space"}
          </h1>
          <p className="text-sm font-medium text-[var(--ovpt-text-secondary)]" role="status" aria-live="polite">
            {detail}
          </p>
        </div>

        <div className="p-6 sm:p-8 space-y-6">
          <ol className="space-y-2.5">
            {steps.map((item, idx) => {
              const done = activeIdx > idx;
              const active = activeIdx === idx;
              return (
                <li
                  key={item.id}
                  className={cn(
                    "flex items-center gap-3 rounded-xl border px-4 py-3 text-sm",
                    done
                      ? "border-[var(--ovpt-ok-border)] bg-[var(--ovpt-ok-bg)] text-[var(--ovpt-ok-ink)] font-medium"
                      : active
                        ? "border-[var(--ovpt-accent)] bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)] font-semibold"
                        : "border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] text-[var(--ovpt-text-primary)]",
                  )}
                >
                  {done ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--ovpt-ok-solid)]" aria-hidden="true" />
                  ) : active ? (
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  ) : (
                    <span className="h-2.5 w-2.5 rounded-full bg-[var(--ovpt-border-control)] shrink-0 ml-0.5" aria-hidden="true" />
                  )}
                  <span>{item.label}</span>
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
            {step === "error" ? (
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
