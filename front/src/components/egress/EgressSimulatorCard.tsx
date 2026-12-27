import { useMemo, useState, type FormEvent } from "react";
import { CheckCircle2, Play, ShieldAlert, ShieldCheck, XCircle } from "lucide-react";
import type { HumanApiClient } from "../../human-api.ts";
import { HumanSuperseded } from "../../human-api.ts";
import type { EgressSimulateResultV1 } from "../../egress-model.ts";
import { humanEgressOutcome, humanEgressReason } from "../../human-display.ts";
import { validateEgressPortInput, validateEgressTargetInput } from "../../egress-input-validation.ts";
import { translateControlError } from "../../human-messages.ts";
import { useI18n } from "../../i18n/index.tsx";
import { Card } from "../../ui/Card.tsx";
import { Badge } from "../../ui/Badge.tsx";
import { Button } from "../../ui/Button.tsx";
import { TechDetailsButton } from "../../ui/TechDetailsDrawer.tsx";

function readSimUrlDefaults(): { host: string; port: string; protocol: "https" | "http" | "tcp" } {
  if (typeof window === "undefined" || window.location.protocol === "about:") {
    return { host: "", port: "443", protocol: "https" };
  }
  const params = new URLSearchParams(window.location.search);
  const rawProto = params.get("sim_proto");
  return {
    host: params.get("sim_host") ?? "",
    port: params.get("sim_port") || "443",
    protocol: rawProto === "http" || rawProto === "tcp" ? rawProto : "https",
  };
}

function writeSimUrlParams(host: string, port: string, protocol: "https" | "http" | "tcp"): void {
  if (typeof window === "undefined" || window.location.protocol === "about:") return;
  try {
    const params = new URLSearchParams(window.location.search);
    if (host.trim()) params.set("sim_host", host.trim());
    else params.delete("sim_host");
    if (port.trim() && port.trim() !== "443") params.set("sim_port", port.trim());
    else params.delete("sim_port");
    if (protocol !== "https") params.set("sim_proto", protocol);
    else params.delete("sim_proto");
    const qs = params.toString();
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
  } catch {
    // Ignore in opaque-origin harnesses
  }
}

export function EgressSimulatorCard({
  api,
  sessions,
  result,
  onResult,
}: {
  api: HumanApiClient;
  sessions: { id: string; label: string }[];
  result: EgressSimulateResultV1 | null;
  onResult: (next: EgressSimulateResultV1 | null) => void;
}) {
  const { t, locale } = useI18n();
  const initialSim = useMemo(readSimUrlDefaults, []);
  const [host, setHost] = useState(initialSim.host);
  const [port, setPort] = useState(initialSim.port);
  const [protocol, setProtocol] = useState<"https" | "http" | "tcp">(initialSim.protocol);
  const [sessionId, setSessionId] = useState("");
  const [running, setRunning] = useState(false);
  const [hostError, setHostError] = useState<string | null>(null);
  const [portError, setPortError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const displayedError = hostError ?? portError ?? submitError;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (running) return;
    const hostCheck = validateEgressTargetInput(host, locale);
    const portCheck = validateEgressPortInput(port, locale);
    setHostError(hostCheck.valid ? null : hostCheck.message);
    setPortError(portCheck.valid ? null : portCheck.message);
    setSubmitError(null);
    if (!hostCheck.valid || !portCheck.valid) {
      onResult(null);
      return;
    }

    writeSimUrlParams(hostCheck.normalized, String(portCheck.port), protocol);
    setRunning(true);
    try {
      const res = await api.egressSimulate({
        host: hostCheck.normalized,
        port: portCheck.port,
        protocol,
        session_id: sessionId || null,
      });
      onResult(res);
    } catch (err) {
      if (err instanceof HumanSuperseded) return;
      onResult(null);
      setSubmitError(
        locale === "fr"
          ? translateControlError(err)
          : err instanceof Error
            ? err.message
            : t("unavailable"),
      );
    } finally {
      setRunning(false);
    }
  };

  const verdictTone =
    result?.verdict === "allow" ? "emerald" : result?.verdict === "review" ? "amber" : "rose";

  return (
    <Card className="p-5 space-y-4" data-testid="egress-live-simulator">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-[var(--ink)]">{t("egressSimTitle")}</h2>
            <Badge tone="neutral">{t("readOnly")}</Badge>
          </div>
          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">{t("egressSimSub")}</p>
        </div>
      </div>

      <form onSubmit={(e) => void handleSubmit(e)} noValidate className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-12">
        <label className="sm:col-span-2 lg:col-span-3 space-y-1">
          <span className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
            {t("hostLabel")}
          </span>
          <input
            type="text"
            value={host}
            onChange={(e) => {
              setHost(e.target.value);
              if (hostError) setHostError(null);
              if (submitError) setSubmitError(null);
            }}
            aria-invalid={hostError !== null}
            aria-describedby={hostError ? "egress-sim-error-msg" : undefined}
            data-testid="egress-sim-host-input"
            placeholder={t("egressSimHostPlaceholder")}
            className="h-9 w-full rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 text-xs text-[var(--ovpt-text-primary)] placeholder:text-[var(--ovpt-text-muted)]"
          />
        </label>

        <label className="lg:col-span-1 space-y-1">
          <span className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
            {t("portLabel")}
          </span>
          <input
            type="text"
            inputMode="numeric"
            value={port}
            onChange={(e) => {
              setPort(e.target.value);
              if (portError) setPortError(null);
              if (submitError) setSubmitError(null);
            }}
            aria-invalid={portError !== null}
            aria-describedby={portError ? "egress-sim-error-msg" : undefined}
            data-testid="egress-sim-port-input"
            className="h-9 w-full rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-2.5 text-xs text-[var(--ovpt-text-primary)] tabular-nums"
          />
        </label>

        <label className="lg:col-span-2 space-y-1">
          <span className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
            {t("protocolLabel")}
          </span>
          <select
            value={protocol}
            onChange={(e) => setProtocol(e.target.value as "https" | "http" | "tcp")}
            data-testid="egress-sim-protocol-select"
            className="h-9 w-full rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-2.5 py-1.5 text-xs leading-tight text-[var(--ovpt-text-primary)]"
          >
            <option value="https">HTTPS</option>
            <option value="http">HTTP</option>
            <option value="tcp">TCP</option>
          </select>
        </label>

        <label className="sm:col-span-2 lg:col-span-3 space-y-1">
          <span className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
            {t("sessionIdLabel")}
          </span>
          <select
            value={sessionId}
            onChange={(e) => setSessionId(e.target.value)}
            title={
              sessionId
                ? (sessions.find((s) => s.id === sessionId)?.label ?? sessionId)
                : t("egressSimAllSessions")
            }
            data-testid="egress-sim-session-select"
            className="h-9 w-full rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-2.5 py-1.5 text-xs leading-tight text-[var(--ovpt-text-primary)]"
          >
            <option value="">{t("egressSimAllSessions")}</option>
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </label>

        <div className="sm:col-span-2 lg:col-span-3 flex items-end">
          <Button
            type="submit"
            variant="primary"
            size="sm"
            loading={running}
            data-testid="egress-sim-submit-btn"
            className="h-9 w-full"
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("egressSimRunBtn")}</span>
          </Button>
        </div>
      </form>

      {displayedError ? (
        <div
          id="egress-sim-error-msg"
          role="alert"
          data-testid="egress-sim-error"
          className="rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-3.5 py-2.5 text-xs text-[var(--rose-ink)]"
        >
          {displayedError}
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
              <Badge tone="neutral">{result.protocol.toUpperCase()}</Badge>
              {result.ssrf_blocked ? (
                <Badge tone="rose" data-testid="egress-sim-ssrf-badge">
                  SSRF
                </Badge>
              ) : null}
            </div>
            <p className="text-xs text-[var(--ink-secondary)]" data-testid="egress-sim-reason">
              {humanEgressReason(result.reason_code, locale)}
            </p>
            <p className="inline-flex items-center gap-1.5 text-[11px] text-[var(--ink-muted)]">
              <ShieldCheck className="h-3.5 w-3.5 text-[var(--emerald-solid)] shrink-0" aria-hidden="true" />
              <span>{t("egressSimNoMutation")}</span>
            </p>
          </div>

          <div className="shrink-0">
            <TechDetailsButton
              label={t("techDetailsShort")}
              entries={[
                {
                  label: locale === "fr" ? "Code motif" : "Reason Code",
                  value: result.reason_code,
                },
                {
                  label: locale === "fr" ? "Politique associée" : "Matched Policy",
                  value: result.matched_policy_id ?? (locale === "fr" ? "aucune" : "none"),
                },
                {
                  label: locale === "fr" ? "Autorisation associée" : "Matched Grant",
                  value: result.matched_grant_id ?? (locale === "fr" ? "aucune" : "none"),
                },
                {
                  label: locale === "fr" ? "Modifié" : "Mutated",
                  value: locale === "fr" ? (result.mutated ? "oui" : "non") : String(result.mutated),
                },
                {
                  label: locale === "fr" ? "Identifiant de reçu" : "Read Receipt ID",
                  value: result.read_receipt.request_id,
                },
                {
                  label: locale === "fr" ? "Identifiant d'événement d'audit" : "Audit Event ID",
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
