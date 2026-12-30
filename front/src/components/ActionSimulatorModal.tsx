import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Cpu,
  Play,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  XCircle,
} from "lucide-react";
import type { HumanApiClient } from "../human-api.ts";
import { HumanApiError } from "../human-api.ts";
import type {
  ActionKindOptionV1,
  HumanCapabilitiesV1,
  PolicyExplanationResultV1,
  PolicySimulationResultV1,
} from "../capabilities-model.ts";
import { humanHostCategoryLabel, humanSimulationLayerLabel } from "../human-display.ts";
import { translateControlError, formatControlErrorForLocale } from "../human-messages.ts";
import { useI18n } from "../i18n/index.tsx";
import { NativeDialog } from "../ui/Dialog.tsx";
import { Combobox, type ComboboxOption } from "../ui/Combobox.tsx";
import { Badge, type BadgeTone } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card } from "../ui/Card.tsx";
import { RadixSelect } from "../ui/RadixPrimitives.tsx";
import { cn } from "../ui/cn.ts";
import { pickLocalizedValue } from "../i18n/locales/index.ts";
import { SIMULATOR_SCENARIO_PRESETS } from "../m321-suite-model.ts";

function parseNetworkTargetForEgress(raw: string): { host: string; port: number; protocol: "https" | "http" | "tcp" } | null {
  const clean = raw.trim().replace(/^https?:\/\//i, "").split("/")[0]?.trim() ?? "";
  if (!clean) return null;
  const lastColon = clean.lastIndexOf(":");
  if (lastColon > 0 && /^\d+$/.test(clean.slice(lastColon + 1))) {
    const port = Number(clean.slice(lastColon + 1));
    const host = clean.slice(0, lastColon);
    if (!host || port < 1 || port > 65535) return null;
    return { host, port, protocol: port === 80 ? "http" : port === 443 ? "https" : "tcp" };
  }
  return { host: clean, port: 443, protocol: "https" };
}

const FALLBACK_ACTION_KINDS: readonly ActionKindOptionV1[] = [
  {
    id: "network_connect",
    aliases: ["network_egress"],
    label_fr: "Connexion réseau sortante",
    label_en: "Outbound network connection",
    target_kind: "host_port",
    example_target: "api.github.com:443",
  },
  {
    id: "local_read",
    aliases: ["file_read"],
    label_fr: "Lecture de fichier",
    label_en: "File read",
    target_kind: "path",
    example_target: "/workspace/README.md",
  },
  {
    id: "local_write",
    aliases: ["file_write"],
    label_fr: "Écriture de fichier",
    label_en: "File write",
    target_kind: "path",
    example_target: "/workspace/src/app.ts",
  },
  {
    id: "process_exec",
    aliases: ["shell_exec"],
    label_fr: "Exécution de commande",
    label_en: "Command execution",
    target_kind: "command",
    example_target: "cargo test",
  },
  {
    id: "git_remote",
    aliases: ["git_push"],
    label_fr: "Push / opération Git distante",
    label_en: "Remote Git push / fetch",
    target_kind: "git_ref",
    example_target: "origin/main",
  },
  {
    id: "secret_access",
    aliases: [],
    label_fr: "Accès à un secret",
    label_en: "Secret access",
    target_kind: "path",
    example_target: ".env",
  },
];

function verdictTone(verdict: PolicySimulationResultV1["verdict"]): BadgeTone {
  if (verdict === "allow") return "emerald";
  if (verdict === "require_approval") return "amber";
  return "rose";
}

function checkTone(outcome: PolicySimulationResultV1["checks"][number]["outcome"]): BadgeTone {
  if (outcome === "pass") return "emerald";
  if (outcome === "deny") return "rose";
  if (outcome === "require_approval" || outcome === "warn") return "amber";
  return "neutral";
}

function readInitialSimulatorParams(syncUrl: boolean): {
  actionKind: string;
  target: string;
  isolationMode: "strict" | "standard";
} {
  if (!syncUrl || typeof window === "undefined") {
    return { actionKind: "network_connect", target: "api.github.com:443", isolationMode: "strict" };
  }
  const params = new URLSearchParams(window.location.search);
  const action = params.get("action")?.trim() || "network_connect";
  const matched = FALLBACK_ACTION_KINDS.find((a) => a.id === action);
  const modeRaw = params.get("mode")?.trim();
  const isolationMode = modeRaw === "standard" ? "standard" : "strict";
  // AUI-1523: Never serialize or restore user-entered target inputs through URL history.
  return {
    actionKind: action,
    target: matched?.example_target ?? "api.github.com:443",
    isolationMode,
  };
}

function syncSimulatorParamsToUrl(actionKind: string, isolationMode: "strict" | "standard") {
  if (typeof window === "undefined" || !window.history?.replaceState) return;
  try {
    const params = new URLSearchParams(window.location.search);
    if (actionKind) params.set("action", actionKind);
    else params.delete("action");
    params.delete("target");
    params.set("mode", isolationMode);
    const qs = params.toString();
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${qs ? `?${qs}` : ""}`,
    );
  } catch {
    // Ignore history restrictions in sandboxed environments
  }
}

interface EvaluatedFormSnapshot {
  formVersion: number;
  actionKind: string;
  target: string;
  isolationMode: "strict" | "standard";
}

export interface PolicySimulatorWorkspaceProps {
  api: HumanApiClient;
  capabilities: HumanCapabilitiesV1 | null;
  syncUrl?: boolean;
  standalone?: boolean;
  initialTarget?: string | null;
  onAfterApply?: () => void;
  onSimulated?: () => void;
  onOpenEgressWithHosts?: (hosts: { host: string; port: number; protocol: "https" | "http" | "tcp" }[]) => void;
  renderFooterActions?: (ctx: { running: boolean; run: () => void }) => void;
}

/**
 * UX-24 / UX-30: Standalone Policy Simulator workspace rendered directly on `/simulator`
 * (and reused cleanly inside `ActionSimulatorModal`).
 * Uses native `<select>` and Top-Layer `[popover]` Combobox with opaque OVPT v2 WCAG AA surfaces.
 */
export function PolicySimulatorWorkspace({
  api,
  capabilities,
  syncUrl = false,
  standalone = true,
  initialTarget = null,
  onAfterApply,
  onSimulated,
  onOpenEgressWithHosts,
  externalRunTrigger,
  onRunningChange,
}: PolicySimulatorWorkspaceProps & {
  externalRunTrigger?: number;
  onRunningChange?: (running: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const actionKinds = useMemo(
    () => (capabilities?.catalog.action_kinds.length ? capabilities.catalog.action_kinds : FALLBACK_ACTION_KINDS),
    [capabilities],
  );
  const knownHosts = useMemo(() => capabilities?.catalog.known_hosts ?? [], [capabilities]);

  const initial = useMemo(() => readInitialSimulatorParams(syncUrl), [syncUrl]);
  const [actionKind, setActionKind] = useState(initial.actionKind);
  const [target, setTarget] = useState(() => initialTarget?.trim() || initial.target);
  const [isolationMode, setIsolationMode] = useState<"strict" | "standard">(initial.isolationMode);
  const [history, setHistory] = useState<
    Array<{ id: string; actionKind: string; target: string; isolationMode: "strict" | "standard"; verdict: PolicySimulationResultV1["verdict"] }>
  >([]);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<PolicySimulationResultV1 | null>(null);
  const [evaluatedSnapshot, setEvaluatedSnapshot] = useState<EvaluatedFormSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [explaining, setExplaining] = useState(false);
  const [explanation, setExplanation] = useState<PolicyExplanationResultV1 | null>(null);
  const [explainError, setExplainError] = useState<string | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const runningRef = useRef(false);
  const explainingRef = useRef(false);
  const mountedRef = useRef(true);
  const formVersionRef = useRef(0);
  const simSeqRef = useRef(0);
  const explainSeqRef = useRef(0);
  const lastTriggerRef = useRef(externalRunTrigger ?? 0);
  const resultSummaryRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      simSeqRef.current += 1;
      explainSeqRef.current += 1;
      runningRef.current = false;
      explainingRef.current = false;
    };
  }, []);

  const invalidateFormState = () => {
    formVersionRef.current += 1;
    simSeqRef.current += 1;
    explainSeqRef.current += 1;
    runningRef.current = false;
    explainingRef.current = false;
    setRunning(false);
    setExplaining(false);
    setResult(null);
    setEvaluatedSnapshot(null);
    setExplanation(null);
    setError(null);
    setExplainError(null);
    setLiveAnnouncement("");
  };

  // AUI-1520: Reset simulation state if the underlying API client (context/session) changes.
  const prevApiRef = useRef(api);
  useEffect(() => {
    if (prevApiRef.current !== api) {
      prevApiRef.current = api;
      invalidateFormState();
      const reset = readInitialSimulatorParams(syncUrl);
      setActionKind(reset.actionKind);
      setTarget(reset.target);
      setIsolationMode(reset.isolationMode);
    }
  }, [api, syncUrl]);

  useEffect(() => {
    if (initialTarget && initialTarget.trim()) {
      setActionKind("network_connect");
      setTarget(initialTarget.trim());
    }
  }, [initialTarget]);

  useEffect(() => {
    onRunningChange?.(running);
  }, [running, onRunningChange]);

  useEffect(() => {
    if (!syncUrl) return;
    syncSimulatorParamsToUrl(actionKind, isolationMode);
  }, [syncUrl, actionKind, isolationMode]);

  const actionOptions = useMemo<ComboboxOption[]>(
    () =>
      actionKinds.map((ak) => ({
        value: ak.id,
        label: pickLocalizedValue(locale, { fr: ak.label_fr, en: ak.label_en }),
        hint: ak.example_target,
        keywords: ak.aliases.join(" "),
      })),
    [actionKinds, locale],
  );

  const selectedActionDef = useMemo(
    () => actionKinds.find((a) => a.id === actionKind) ?? null,
    [actionKind, actionKinds],
  );
  const unknownAction = Boolean(actionKind) && selectedActionDef === null;

  const isNetworkAction =
    selectedActionDef !== null &&
    (selectedActionDef.target_kind === "host_port" ||
      actionKind === "network_connect" ||
      actionKind === "network_egress");

  const hostOptions = useMemo<ComboboxOption[]>(
    () =>
      knownHosts.map((h) => ({
        value: `${h.host}:${h.port}`,
        label: `${h.host}:${h.port}`,
        hint: pickLocalizedValue(locale, { fr: h.label_fr, en: h.label_en }),
        badge: humanHostCategoryLabel(h.category, locale),
        keywords: `${h.host} ${h.category}`,
      })),
    [knownHosts, locale],
  );

  const handleActionChange = (nextId: string) => {
    // AUI-4611: Re-selecting the exact same action kind must preserve the entered target and current result.
    if (nextId === actionKind) return;
    const prevDef = actionKinds.find((a) => a.id === actionKind) ?? null;
    const matched = actionKinds.find((a) => a.id === nextId) ?? null;
    setActionKind(nextId);
    if (matched) {
      const sameTargetKind = prevDef !== null && prevDef.target_kind === matched.target_kind;
      const isCustomTarget =
        target.trim().length > 0 &&
        prevDef !== null &&
        target.trim() !== prevDef.example_target;
      if (!sameTargetKind || !isCustomTarget) {
        setTarget(matched.example_target);
      }
    }
    invalidateFormState();
  };

  const handleIsolationChange = (nextMode: "strict" | "standard") => {
    if (nextMode === isolationMode) return;
    setIsolationMode(nextMode);
    invalidateFormState();
  };

  const handleTargetChange = (nextTarget: string) => {
    if (nextTarget === target) return;
    setTarget(nextTarget);
    invalidateFormState();
  };

  const handleSimulate = async () => {
    if (running || runningRef.current) return;
    if (unknownAction) {
      setError(
        t("ActionSimulatorModal.action_type_is_not_in_the_cu_6fbc46", { v0: actionKind }),
      );
      return;
    }
    const cleanTarget = target.trim();
    if (!cleanTarget) {
      setError(
        t("ActionSimulatorModal.select_or_enter_a_target_bef_be7b72"),
      );
      return;
    }
    const formVersion = formVersionRef.current;
    const snapshot: EvaluatedFormSnapshot = {
      formVersion,
      actionKind,
      target: cleanTarget,
      isolationMode,
    };
    const seq = ++simSeqRef.current;
    explainSeqRef.current += 1;
    explainingRef.current = false;
    setExplaining(false);
    runningRef.current = true;
    setRunning(true);
    setResult(null);
    setEvaluatedSnapshot(null);
    setError(null);
    setExplanation(null);
    setExplainError(null);
    setLiveAnnouncement("");
    try {
      const sim = await api.simulatePolicy({
        kind: "action",
        action_kind: snapshot.actionKind,
        target: snapshot.target,
        isolation_mode: snapshot.isolationMode,
      });
      // AUI-1521: Discard stale or superseded simulation replies cleanly.
      if (!mountedRef.current || simSeqRef.current !== seq || formVersionRef.current !== formVersion) {
        return;
      }
      setResult(sim);
      setEvaluatedSnapshot(snapshot);
      setHistory((prev) => [
        {
          id: `${snapshot.actionKind}-${snapshot.target}-${Date.now()}`,
          actionKind: snapshot.actionKind,
          target: snapshot.target,
          isolationMode: snapshot.isolationMode,
          verdict: sim.verdict,
        },
        ...prev.filter((h) => !(h.actionKind === snapshot.actionKind && h.target === snapshot.target)).slice(0, 5),
      ]);
      const verdictText =
        sim.verdict === "allow"
          ? t("ActionSimulatorModal.action_allowed_4966ce")
          : sim.verdict === "require_approval"
            ? t("requireApproval")
            : t("ActionSimulatorModal.action_denied_3739a6");
      setLiveAnnouncement(
        t("ActionSimulatorModal.simulation_complete_4a9efa", { v0: verdictText }),
      );
      queueMicrotask(() => {
        resultSummaryRef.current?.focus();
      });
      onSimulated?.();
    } catch (err) {
      if (!mountedRef.current || simSeqRef.current !== seq || formVersionRef.current !== formVersion) {
        return;
      }
      setResult(null);
      setEvaluatedSnapshot(null);
      if (err instanceof HumanApiError && err.code === "secret_rejected") {
        // AUI-1522: Actually clear the entered sensitive target so UI matches the zero-secret message.
        formVersionRef.current += 1;
        setTarget("");
        setError(
          t("ActionSimulatorModal.secret_or_token_detected_the_3071bf"),
        );
      } else {
        setError(formatControlErrorForLocale(err, locale, t("unavailable")));
      }
    } finally {
      if (mountedRef.current && simSeqRef.current === seq) {
        runningRef.current = false;
        setRunning(false);
      }
    }
  };

  useEffect(() => {
    if (externalRunTrigger !== undefined && externalRunTrigger !== lastTriggerRef.current) {
      lastTriggerRef.current = externalRunTrigger;
      void handleSimulate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalRunTrigger]);

  const handleOptInExplain = async () => {
    if (
      !result ||
      !evaluatedSnapshot ||
      evaluatedSnapshot.formVersion !== formVersionRef.current ||
      explaining ||
      explainingRef.current
    ) {
      return;
    }
    const snap = evaluatedSnapshot;
    const seq = ++explainSeqRef.current;
    explainingRef.current = true;
    setExplaining(true);
    setExplainError(null);
    try {
      const res = await api.explainPolicy({
        locale,
        mode: "action_denial",
        error_code: result.reason_code,
        error_message: pickLocalizedValue(locale, { fr: result.summary_fr, en: result.summary_en }),
        action_kind: snap.actionKind,
        target: snap.target,
      });
      // AUI-1521: Bind explanation strictly to the immutable evaluated form version.
      if (!mountedRef.current || explainSeqRef.current !== seq || formVersionRef.current !== snap.formVersion) {
        return;
      }
      setExplanation(res);
      setLiveAnnouncement(
        t("ActionSimulatorModal.decision_explanation_is_read_839bdf"),
      );
    } catch (err) {
      if (!mountedRef.current || explainSeqRef.current !== seq || formVersionRef.current !== snap.formVersion) {
        return;
      }
      setExplainError(formatControlErrorForLocale(err, locale, t("unavailable")));
    } finally {
      if (mountedRef.current && explainSeqRef.current === seq) {
        explainingRef.current = false;
        setExplaining(false);
      }
    }
  };

  const formContent = (
    <div className="space-y-4">
      {/* M321 (LEV-12 / UC-AIG-017): Replayable scenario presets */}
      <div className="space-y-1.5" data-testid="m321-simulator-presets">
        <span className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
          {t("m321.simulator.presetsTitle")}
        </span>
        <div className="flex flex-wrap gap-1.5">
          {SIMULATOR_SCENARIO_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              data-testid={`m321-sim-preset-${preset.id}`}
              onClick={() => {
                setActionKind(preset.actionKind);
                setTarget(preset.target);
                setIsolationMode(preset.isolationMode);
                invalidateFormState();
              }}
              className="rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--ovpt-text-primary)] hover:border-[var(--ovpt-control-border-hover)] cursor-pointer"
            >
              {t(preset.labelKey)}
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <label htmlFor="simulator-action-kind-trigger" className="block text-xs font-semibold text-[var(--ovpt-text-primary)]">
            {t("ActionSimulatorModal.action_type_5961de")}
          </label>
          <Combobox
            id="simulator-action-kind-trigger"
            value={actionKind}
            onChange={handleActionChange}
            options={actionOptions}
            placeholder={t("ActionSimulatorModal.select_an_action_31d74e")}
            ariaLabel={t("ActionSimulatorModal.action_type_5961de")}
            dataTestId="simulator-action-kind"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="simulator-isolation-select" className="block text-xs font-semibold text-[var(--ovpt-text-primary)]">
            {t("ActionSimulatorModal.isolation_level_1b650c")}
          </label>
          <RadixSelect
            id="simulator-isolation-select"
            value={isolationMode}
            onValueChange={(v) => handleIsolationChange(v as "strict" | "standard")}
            placeholder="Strict"
            ariaLabel={t("ActionSimulatorModal.isolation_level_1b650c")}
            className="w-full"
            dataTestId="simulator-isolation-select"
            options={[
              { value: "strict", label: t("ActionSimulatorModal.strict_recommended_f0ddf7") },
              { value: "standard", label: "Standard" },
            ]}
          />
        </div>
      </div>

      {unknownAction ? (
        <div
          role="alert"
          data-testid="simulator-unknown-action-warning"
          className="flex items-start gap-2.5 rounded-xl border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] px-4 py-3 text-xs text-[var(--ovpt-warn-ink)]"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>
            {t("ActionSimulatorModal.action_type_is_no_longer_in_a26618", { v0: actionKind })}
          </span>
        </div>
      ) : null}

      <div className="space-y-1.5">
        <label htmlFor="simulator-target-input" className="block text-xs font-semibold text-[var(--ovpt-text-primary)]">
          {t("ActionSimulatorModal.target_to_verify_a0f592")}
        </label>
        {isNetworkAction && hostOptions.length > 0 ? (
          <Combobox
            id="simulator-target-input"
            value={target}
            onChange={handleTargetChange}
            options={hostOptions}
            allowCustom
            placeholder="api.github.com:443"
            searchPlaceholder={
              t("ActionSimulatorModal.pick_a_known_host_or_type_a_d2aae8")
            }
            ariaLabel={t("ActionSimulatorModal.network_target_to_verify_38fb46")}
            dataTestId="simulator-target-combobox"
          />
        ) : (
          <input
            id="simulator-target-input"
            type="text"
            value={target}
            onChange={(e) => handleTargetChange(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            data-testid="simulator-target-input"
            placeholder={
              selectedActionDef?.example_target ??
              (t("ActionSimulatorModal.select_an_action_type_first_3eb2fd"))
            }
            className="ovpt-input h-11 min-h-[44px] rounded-xl text-sm"
          />
        )}
      </div>

      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="simulator-live-status"
        className="sr-only"
      >
        {liveAnnouncement}
      </div>

      {standalone ? (
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <Button
            variant="primary"
            loading={running}
            disabled={unknownAction}
            onClick={() => void handleSimulate()}
            data-testid="simulator-run-btn"
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("simulateRun")}</span>
          </Button>
        </div>
      ) : null}

      {error ? (
        <div
          role="alert"
          data-testid="simulator-error"
          className="flex items-start gap-2.5 rounded-xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] px-4 py-3 text-xs text-[var(--ovpt-danger-ink)]"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : null}

      {result ? (
        <div className="space-y-4" data-testid="simulator-result">
          <div
            ref={resultSummaryRef}
            tabIndex={-1}
            data-testid="simulator-result-summary"
            className={cn(
              "rounded-2xl border p-4 space-y-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ovpt-focus)]",
              result.verdict === "allow"
                ? "border-[var(--ovpt-ok-border)] bg-[var(--ovpt-ok-bg)] text-[var(--ovpt-ok-ink)]"
                : result.verdict === "require_approval"
                  ? "border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] text-[var(--ovpt-warn-ink)]"
                  : "border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] text-[var(--ovpt-danger-ink)]",
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2 text-sm font-semibold">
                {result.verdict === "allow" ? (
                  <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
                ) : result.verdict === "require_approval" ? (
                  <ShieldAlert className="h-5 w-5" aria-hidden="true" />
                ) : (
                  <XCircle className="h-5 w-5" aria-hidden="true" />
                )}
                <span>
                  {result.verdict === "allow"
                    ? t("ActionSimulatorModal.action_allowed_4966ce")
                    : result.verdict === "require_approval"
                      ? t("requireApproval")
                      : t("ActionSimulatorModal.action_denied_3739a6")}
                </span>
              </span>
              <Badge tone={verdictTone(result.verdict)}>
                {t("ActionSimulatorModal.dry_run_no_effect_d361ba")}
              </Badge>
            </div>
            <p className="text-xs leading-relaxed">
              {pickLocalizedValue(locale, { fr: result.summary_fr, en: result.summary_en })}
            </p>
          </div>

          {result.checks.length > 0 ? (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-[var(--ovpt-text-secondary)]">
                {t("ActionSimulatorModal.evaluated_controls_c0eb53")}
              </p>
              <ul className="divide-y divide-[var(--ovpt-border)] rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)]">
                {result.checks.map((chk, idx) => (
                  <li key={`${chk.layer}-${idx}`} className="flex items-start justify-between gap-3 px-3.5 py-2.5 text-xs">
                    <div className="min-w-0">
                      <p className="font-semibold text-[var(--ovpt-text-primary)]">
                        {humanSimulationLayerLabel(chk.layer, locale)}
                      </p>
                      <p className="text-[var(--ovpt-text-secondary)]">
                        {pickLocalizedValue(locale, { fr: chk.message_fr, en: chk.message_en })}
                      </p>
                    </div>
                    <Badge tone={checkTone(chk.outcome)} className="shrink-0">
                      {chk.outcome === "pass"
                        ? "OK"
                        : chk.outcome === "deny"
                          ? t("verdictDenySingle")
                          : chk.outcome === "require_approval"
                            ? t("requireApproval")
                            : chk.outcome === "warn"
                              ? t("ActionSimulatorModal.warning_6c5b89")
                              : "—"}
                    </Badge>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {result.verdict !== "allow" ? (
            <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--ovpt-text-secondary)]">
                  {t("ActionSimulatorModal.need_help_understanding_this_213e50")}
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  {isNetworkAction && onOpenEgressWithHosts && (() => {
                    const parsed = parseNetworkTargetForEgress(evaluatedSnapshot?.target ?? target);
                    return parsed ? (
                      <Button
                        variant="accent"
                        size="sm"
                        data-testid="m321-simulator-allow-host-btn"
                        onClick={() => {
                          onAfterApply?.();
                          onOpenEgressWithHosts([parsed]);
                        }}
                      >
                        <span>{t("m321.bridge.allowHostInEgress")}</span>
                      </Button>
                    ) : null;
                  })()}
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={explaining}
                    onClick={() => void handleOptInExplain()}
                    data-testid="simulator-ai-explain-btn"
                  >
                    <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t("aiExplainCta")}</span>
                  </Button>
                </div>
              </div>

              {explainError ? (
                <p role="alert" className="text-xs text-[var(--ovpt-danger-ink)]">
                  {explainError}
                </p>
              ) : null}

              {explanation ? (
                <div
                  data-testid="simulator-ai-result"
                  className="rounded-xl border border-[var(--ovpt-border-strong)] bg-[var(--ovpt-surface)] p-4 space-y-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Badge tone={explanation.source === "ai_assistant" ? "indigo" : "neutral"}>
                      {explanation.source === "ai_assistant" ? (
                        <Bot className="h-3 w-3" aria-hidden="true" />
                      ) : (
                        <Cpu className="h-3 w-3" aria-hidden="true" />
                      )}
                      <span>
                        {explanation.source === "ai_assistant"
                          ? `${t("aiSourceAssistant")}${explanation.provider_label ? ` · ${explanation.provider_label}` : ""}`
                          : t("aiSourceDeterministic")}
                      </span>
                    </Badge>
                    <Badge tone={explanation.server_validation.valid ? "emerald" : "amber"} dot>
                      <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                      <span>
                        {explanation.server_validation.valid ? t("aiServerValidated") : t("aiServerInvalid")}
                      </span>
                    </Badge>
                  </div>

                  <p className="text-[var(--ovpt-text-primary)] leading-relaxed">
                    {pickLocalizedValue(locale, { fr: explanation.explanation_fr, en: explanation.explanation_en })}
                  </p>

                  {explanation.root_causes.length > 0 ? (
                    <ul className="list-disc pl-4 space-y-1 text-[var(--ovpt-text-secondary)]">
                      {explanation.root_causes.map((rc, i) => (
                        <li key={`${rc.code}-${i}`}>{pickLocalizedValue(locale, { fr: rc.message_fr, en: rc.message_en })}</li>
                      ))}
                    </ul>
                  ) : null}

                  {explanation.server_validation.errors.length > 0 ? (
                    <div
                      role="alert"
                      data-testid="simulator-validation-errors"
                      className="rounded-lg border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] p-3 space-y-1 text-[var(--ovpt-danger-ink)]"
                    >
                      <p className="font-semibold">
                        {t("ActionSimulatorModal.validation_errors_5c081d")}
                      </p>
                      <ul className="list-disc pl-4 space-y-1">
                        {explanation.server_validation.errors.map((ve, i) => (
                          <li key={`${ve.code}-${ve.field}-${i}`}>
                            {ve.field ? <span className="font-mono font-semibold">{ve.field}: </span> : null}
                            <span>{pickLocalizedValue(locale, { fr: ve.message_fr, en: ve.message_en })}</span>
                            {ve.suggested_fix ? (
                              <span className="block opacity-90">
                                {t("ActionSimulatorModal.suggested_fix_f8e1de")}
                                {ve.suggested_fix}
                              </span>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {explanation.server_validation.warnings.length > 0 ? (
                    <div
                      role="status"
                      data-testid="simulator-validation-warnings"
                      className="rounded-lg border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] p-3 space-y-1 text-[var(--ovpt-warn-ink)]"
                    >
                      <p className="font-semibold">
                        {t("ActionSimulatorModal.validation_warnings_9a19df")}
                      </p>
                      <ul className="list-disc pl-4 space-y-1">
                        {explanation.server_validation.warnings.map((vw, i) => (
                          <li key={`${vw.code}-${vw.field}-${i}`}>
                            {vw.field ? <span className="font-mono font-semibold">{vw.field}: </span> : null}
                            <span>{pickLocalizedValue(locale, { fr: vw.message_fr, en: vw.message_en })}</span>
                            {vw.suggested_fix ? (
                              <span className="block opacity-90">
                                {t("ActionSimulatorModal.suggestion_b55ec0")}
                                {vw.suggested_fix}
                              </span>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {explanation.proposed_destinations.length > 0 &&
                  explanation.server_validation.valid &&
                  onOpenEgressWithHosts ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--ovpt-border)] pt-3">
                      <span className="text-[11px] text-[var(--ovpt-text-secondary)]">{t("aiNoAutoApplyNote")}</span>
                      <Button
                        variant="primary"
                        size="sm"
                        data-testid="simulator-apply-to-egress-btn"
                        onClick={() => {
                          onAfterApply?.();
                          onOpenEgressWithHosts(explanation.proposed_destinations);
                        }}
                      >
                        {t("aiApplyProposal")}
                      </Button>
                    </div>
                  ) : (
                    <p className="text-[11px] text-[var(--ovpt-text-secondary)]">{t("aiNoAutoApplyNote")}</p>
                  )}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {history.length > 0 ? (
        <div
          data-testid="m321-simulator-history"
          className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3 space-y-2 text-xs"
        >
          <p className="font-semibold text-[var(--ovpt-text-secondary)]">
            {t("m321.simulator.historyTitle", { count: String(history.length) })}
          </p>
          <ul className="space-y-1.5">
            {history.map((item) => (
              <li
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-2.5 py-1.5"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <Badge tone={verdictTone(item.verdict)}>{item.verdict}</Badge>
                  <span className="font-mono text-[var(--ovpt-text-primary)] truncate">{item.target}</span>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  data-testid={`m321-sim-replay-${item.id}`}
                  onClick={() => {
                    setActionKind(item.actionKind);
                    setTarget(item.target);
                    setIsolationMode(item.isolationMode);
                    invalidateFormState();
                  }}
                >
                  {t("m321.simulator.replay")}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );

  if (!standalone) {
    return formContent;
  }

  return (
    <div className="space-y-6" data-testid="policy-simulator-workspace">
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight text-[var(--ovpt-text-primary)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]">
          {t("simulateActionTitle")}
        </h1>
        <p className="text-sm text-[var(--ovpt-text-secondary)]">{t("simulateActionSub")}</p>
      </div>
      <Card className="w-full p-5 sm:p-6">{formContent}</Card>
    </div>
  );
}

export function ActionSimulatorModal({
  open,
  onClose,
  api,
  capabilities,
  initialTarget = null,
  onOpenEgressWithHosts,
  onSimulated,
}: {
  open: boolean;
  onClose: () => void;
  api: HumanApiClient;
  capabilities: HumanCapabilitiesV1 | null;
  initialTarget?: string | null;
  onOpenEgressWithHosts?: (hosts: { host: string; port: number; protocol: "https" | "http" | "tcp" }[]) => void;
  onSimulated?: () => void;
}) {
  const { t } = useI18n();
  const [running, setRunning] = useState(false);
  const [runTrigger, setRunTrigger] = useState(0);
  const [openSessionId, setOpenSessionId] = useState(0);

  // AUI-1520: Reset modal trigger/running state and mount a fresh workspace on every open transition.
  useEffect(() => {
    if (open) {
      setOpenSessionId((n) => n + 1);
      setRunning(false);
      setRunTrigger(0);
    } else {
      setRunning(false);
    }
  }, [open]);

  return (
    <NativeDialog
      open={open}
      onClose={onClose}
      title={t("simulateActionTitle")}
      subtitle={t("simulateActionSub")}
      className="max-w-2xl"
      dataTestId="action-simulator-modal"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={running}>
            {t("close")}
          </Button>
          <Button
            variant="primary"
            loading={running}
            onClick={() => setRunTrigger((n) => n + 1)}
            data-testid="simulator-run-btn"
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t("simulateRun")}</span>
          </Button>
        </>
      }
    >
      {open ? (
        <PolicySimulatorWorkspace
          key={openSessionId}
          api={api}
          capabilities={capabilities}
          standalone={false}
          syncUrl={false}
          initialTarget={initialTarget}
          externalRunTrigger={runTrigger}
          onRunningChange={setRunning}
          onAfterApply={onClose}
          onSimulated={onSimulated}
          onOpenEgressWithHosts={onOpenEgressWithHosts}
        />
      ) : null}
    </NativeDialog>
  );
}
