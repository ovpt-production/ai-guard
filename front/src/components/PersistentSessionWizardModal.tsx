import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, CheckCircle2, Cpu, GlobeLock, Lock, Play, ShieldCheck } from "lucide-react";
import type { HumanApiClient } from "../human-api.ts";
import type { HumanCapabilitiesV1 } from "../capabilities-model.ts";
import {
  DEFAULT_PERSISTENT_HARDENING,
  persistentImageRefProblem,
  type PersistentImageRefProblem,
  type PersistentSessionRecordV1,
} from "../persistent-sessions-model.ts";
import { humanPersistentSessionState } from "../human-display.ts";
import { translateControlError, formatControlErrorForLocale } from "../human-messages.ts";
import { useI18n } from "../i18n/index.tsx";
import { NativeDialog } from "../ui/Dialog.tsx";
import { Combobox, type ComboboxOption } from "../ui/Combobox.tsx";
import { RadixSelect } from "../ui/RadixPrimitives.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { useToast } from "../ui/Toast.tsx";
import { cn } from "../ui/cn.ts";
import { getLocaleDefinition, pickLocalizedValue, translateMessage } from "../i18n/locales/index.ts";

const DEFAULT_FALLBACK_IMAGE = "agentsandbox-unleash-worker:latest";

function imageProblemText(problem: PersistentImageRefProblem, locale: "fr" | "en"): string {
  switch (problem) {
    case "empty":
      return translateMessage(locale, "PersistentSessionWizardModal.enter_a_worker_image_2b858e");
    case "too_long":
      return translateMessage(locale, "PersistentSessionWizardModal.image_reference_exceeds_256_a8a763");
    case "leading_dash":
      return translateMessage(locale, "PersistentSessionWizardModal.image_reference_cannot_start_c6fe31");
    case "whitespace_or_control":
      return translateMessage(locale, "PersistentSessionWizardModal.image_reference_cannot_conta_6477fe");
  }
}

export function PersistentSessionWizardModal({
  open,
  onClose,
  api,
  capabilities,
  onLaunched,
}: {
  open: boolean;
  onClose: () => void;
  api: HumanApiClient;
  capabilities: HumanCapabilitiesV1 | null;
  onLaunched: (record: PersistentSessionRecordV1) => void;
}) {
  const { t, locale } = useI18n();
  const toast = useToast();

  const imageOptions = useMemo<ComboboxOption[]>(() => {
    const fromServer = capabilities?.catalog.worker_images ?? [];
    if (fromServer.length > 0) {
      return fromServer.map((w) => ({
        value: w.image,
        label: w.label,
        hint: w.image,
        badge:
          w.source === "configured"
            ? t("PersistentSessionWizardModal.configured_94cbde")
            : t("PersistentSessionWizardModal.default_8753df"),
      }));
    }
    return [
      {
        value: DEFAULT_FALLBACK_IMAGE,
        label: t("PersistentSessionWizardModal.unleash_isolated_worker_40391b"),
        hint: DEFAULT_FALLBACK_IMAGE,
        badge: t("PersistentSessionWizardModal.default_8753df"),
      },
      {
        value: "agentsandbox-worker:local",
        label: t("PersistentSessionWizardModal.standard_local_worker_357be8"),
        hint: "agentsandbox-worker:local",
      },
    ];
  }, [capabilities, locale]);

  const providerOptions = useMemo<ComboboxOption[]>(() => {
    const fromServer = capabilities?.catalog.ai_providers ?? [];
    return fromServer.map((p) => ({
      value: p.id,
      label: pickLocalizedValue(locale, { fr: p.label_fr, en: p.label_en }),
      hint: p.models.length > 0 ? p.models.join(", ") : undefined,
      badge: p.auth_mode === "subscription" ? (t("PersistentSessionWizardModal.subscription_37d190")) : p.auth_mode === "api_key" ? "API" : "Local",
    }));
  }, [capabilities, locale]);

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [imageRef, setImageRef] = useState(imageOptions[0]?.value ?? DEFAULT_FALLBACK_IMAGE);
  const [ttlSecs, setTtlSecs] = useState("3600");
  const [idleSecs, setIdleSecs] = useState("900");
  const [memoryMb, setMemoryMb] = useState("512");
  const [cpuMillis, setCpuMillis] = useState("1000");
  const [pidsLimit, setPidsLimit] = useState("128");
  const [launching, setLaunching] = useState(false);
  const launchingRef = useRef(false);
  const [created, setCreated] = useState<PersistentSessionRecordV1 | null>(null);
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const stepHeadingRef = useRef<HTMLHeadingElement>(null);
  const prevStepRef = useRef<1 | 2 | 3>(1);

  const imageProblem = useMemo(() => persistentImageRefProblem(imageRef), [imageRef]);

  const imageRefRef = useRef(imageRef);
  imageRefRef.current = imageRef;
  const createdRef = useRef(created);
  createdRef.current = created;
  const openEpochRef = useRef(0);
  const mountedRef = useRef(true);
  const prevCatalogValuesRef = useRef<Set<string>>(new Set());
  const wasOpenRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      openEpochRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      if (wasOpenRef.current) {
        openEpochRef.current += 1;
      }
      wasOpenRef.current = false;
      prevCatalogValuesRef.current = new Set();
      prevStepRef.current = 1;
      launchingRef.current = false;
      setLaunching(false);
      return;
    }
    const availableValues = new Set(imageOptions.map((option) => option.value));
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      openEpochRef.current += 1;
      prevCatalogValuesRef.current = availableValues;
      launchingRef.current = false;
      setLaunching(false);
      prevStepRef.current = 1;
      setStep(1);
      setCreated(null);
      setError(null);
      setImageRef(imageOptions[0]?.value ?? DEFAULT_FALLBACK_IMAGE);
      // AUI-1527: Reset all duration & hardening parameters on reopen so cancelled drafts never leak.
      setTtlSecs("3600");
      setIdleSecs("900");
      setMemoryMb("512");
      setCpuMillis("1000");
      setPidsLimit("128");
      return;
    }
    // Keep confirmed creation receipts immutable when the image catalog updates afterward.
    if (createdRef.current !== null) {
      prevCatalogValuesRef.current = availableValues;
      return;
    }
    // M338-AIG-D018 + FIAB-716: Keep draft when adding/reordering catalog options if current choice remains valid;
    // reset to step 1 if the selected catalog image was removed from the catalog.
    const currentImage = imageRefRef.current;
    if (prevCatalogValuesRef.current.has(currentImage) && !availableValues.has(currentImage)) {
      launchingRef.current = false;
      prevStepRef.current = 1;
      setStep(1);
      setCreated(null);
      setError(null);
      setImageRef(imageOptions[0]?.value ?? DEFAULT_FALLBACK_IMAGE);
      setTtlSecs("3600");
      setIdleSecs("900");
      setMemoryMb("512");
      setCpuMillis("1000");
      setPidsLimit("128");
    } else if (!currentImage.trim()) {
      setImageRef(imageOptions[0]?.value ?? DEFAULT_FALLBACK_IMAGE);
    }
    prevCatalogValuesRef.current = availableValues;
  }, [imageOptions, open, providerOptions]);

  useEffect(() => {
    if (open && error) {
      errorRef.current?.focus();
    }
  }, [open, error]);

  // AUI-1529: Move keyboard focus to the newly displayed step heading on step transitions.
  useEffect(() => {
    if (!open) return;
    if (prevStepRef.current !== step) {
      prevStepRef.current = step;
      stepHeadingRef.current?.focus();
    }
  }, [open, step]);

  const handleLaunch = async () => {
    if (launchingRef.current || launching || imageProblem !== null) return;
    const launchEpoch = openEpochRef.current;
    launchingRef.current = true;
    setLaunching(true);
    setError(null);
    try {
      const ttl = Number(ttlSecs);
      const idle = Math.min(Number(idleSecs), ttl);
      const record = await api.createPersistentSession({
        image_ref: imageRef.trim(),
        hardening: {
          ...DEFAULT_PERSISTENT_HARDENING,
          memory_mb: Number(memoryMb),
          cpus_millicores: Number(cpuMillis),
          pids_limit: Number(pidsLimit),
        },
        egress: { mode: "none" },
        absolute_ttl_secs: ttl,
        idle_timeout_secs: idle,
      });
      if (openEpochRef.current !== launchEpoch) {
        toast.success(
          t("PersistentSessionWizardModal.isolated_session_launched_an_f938a3"),
        );
        onLaunched(record);
        return;
      }
      setCreated(record);
      setStep(3);
      toast.success(
        t("PersistentSessionWizardModal.isolated_session_launched_an_f938a3"),
      );
      onLaunched(record);
    } catch (err) {
      if (openEpochRef.current !== launchEpoch || !mountedRef.current) return;
      const msg =
        formatControlErrorForLocale(err, locale, t("unavailable"));
      // UX-17/UX-18: Surface localized modal errors inline via role="alert" inside <dialog>.
      setError(msg);
    } finally {
      if (openEpochRef.current === launchEpoch && mountedRef.current) {
        launchingRef.current = false;
        setLaunching(false);
      }
    }
  };

  return (
    <NativeDialog
      open={open}
      onClose={onClose}
      busy={launching}
      title={t("newPersistentSession")}
      subtitle={
        t("PersistentSessionWizardModal.zero_secret_confined_contain_683122")
      }
      className="max-w-xl"
      dataTestId="persistent-session-wizard"
      footer={
        <>
          <Button data-testid="persistent-session-wizard-btn-close" variant="secondary" onClick={onClose} disabled={launching}>
            {created ? t("close") : t("cancel")}
          </Button>
          {step === 2 && !created ? (
            <Button data-testid="persistent-session-wizard-btn-back" variant="secondary" onClick={() => setStep(1)} disabled={launching}>
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("back")}</span>
            </Button>
          ) : null}
          {step === 1 ? (
            <>
              <Button
                variant="secondary"
                loading={launching}
                disabled={imageProblem !== null || launching}
                onClick={() => void handleLaunch()}
                data-testid="m321-ps-wizard-quick-launch"
                title={t("m321.quick.sessionFastLaunchHint")}
              >
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("m321.quick.sessionFastLaunch")}</span>
              </Button>
              <Button
                variant="primary"
                disabled={imageProblem !== null || launching}
                onClick={() => setStep(2)}
                data-testid="ps-wizard-next-btn"
              >
                <span>{t("next")}</span>
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </>
          ) : step === 2 && !created ? (
            <Button
              variant="primary"
              loading={launching}
              disabled={imageProblem !== null}
              onClick={() => void handleLaunch()}
              data-testid="ps-wizard-launch-btn"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("PersistentSessionWizardModal.launch_isolated_session_980d88")}</span>
            </Button>
          ) : null}
        </>
      }
    >
      <div className="space-y-5">
        <p
          role="status"
          aria-live="polite"
          data-testid="ps-wizard-step-status"
          className="sr-only"
        >
          {step === 1
            ? t("PersistentSessionWizardModal.step_1_of_3_image_and_profil_dab8ee")
            : step === 2
              ? t("PersistentSessionWizardModal.step_2_of_3_hardening_and_qu_8e2a9a")
              : t("PersistentSessionWizardModal.step_3_of_3_isolated_session_6ec468")}
        </p>
        {/* Stepper */}
        <ol className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {[
            { num: 1, label: t("PersistentSessionWizardModal.1_image_profile_f21e91") },
            { num: 2, label: t("PersistentSessionWizardModal.2_hardening_546782") },
            { num: 3, label: t("PersistentSessionWizardModal.3_running_b2cd94") },
          ].map((st) => (
            <li
              key={st.num}
              aria-current={step === st.num ? "step" : undefined}
              className={cn(
                "rounded-xl border px-3 py-2 text-center text-xs font-medium",
                step === st.num
                  ? "border-transparent bg-[var(--primary)] text-[var(--primary-ink)] font-semibold"
                  : st.num < step
                    ? "border-[var(--emerald-border)] bg-[var(--emerald-bg)] text-[var(--emerald-ink)]"
                    : "border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] text-[var(--ovpt-text-secondary)]",
              )}
            >
              {st.label}
            </li>
          ))}
        </ol>

        {step === 1 ? (
          <div className="space-y-4" data-testid="ps-wizard-step-1">
            <h2
              ref={stepHeadingRef}
              tabIndex={-1}
              data-testid="ps-wizard-step-heading"
              className="text-sm font-semibold text-[var(--ovpt-text-primary)] focus:outline-none"
            >
              {t("PersistentSessionWizardModal.1_image_and_session_duration_a27dd3")}
            </h2>
            <div className="space-y-1.5">
              <span className="block text-xs font-semibold text-[var(--ovpt-text-primary)]">
                {t("PersistentSessionWizardModal.worker_image_0164d8")}
              </span>
              <Combobox
                value={imageRef}
                onChange={setImageRef}
                options={imageOptions}
                allowCustom
                placeholder={t("PersistentSessionWizardModal.select_an_image_32371b")}
                ariaLabel={t("PersistentSessionWizardModal.worker_image_0164d8")}
                dataTestId="ps-wizard-image-combobox"
              />
              {imageRef.length > 0 && imageProblem !== null ? (
                <p
                  role="alert"
                  data-testid="ps-wizard-image-error"
                  className="text-xs font-medium text-[var(--rose-ink)]"
                >
                  {imageProblemText(imageProblem, locale)}
                </p>
              ) : null}
            </div>

            {providerOptions.length > 0 ? (
              <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3.5 py-2.5 text-xs text-[var(--ovpt-text-secondary)]">
                <p className="font-semibold text-[var(--ovpt-text-primary)]">
                  {t("PersistentSessionWizardModal.zero_secret_confinement_acti_1ff844")}
                </p>
                <p className="mt-0.5 text-[var(--ovpt-text-secondary)]">
                  {t("PersistentSessionWizardModal.no_provider_credentials_are_970e66")}
                </p>
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <span className="block text-xs font-semibold text-[var(--ovpt-text-primary)]">
                  {t("PersistentSessionWizardModal.maximum_duration_0ebeac")}
                </span>
                <RadixSelect
                  value={ttlSecs}
                  onValueChange={setTtlSecs}
                  placeholder={t("PersistentSessionWizardModal.1_hour_febe73")}
                  ariaLabel={t("PersistentSessionWizardModal.maximum_duration_0ebeac")}
                  dataTestId="ps-wizard-ttl-select"
                  className="w-full"
                  options={[
                    { value: "1800", label: "30 minutes" },
                    { value: "3600", label: t("PersistentSessionWizardModal.1_hour_febe73") },
                    { value: "14400", label: t("PersistentSessionWizardModal.4_hours_5167a0") },
                  ]}
                />
              </div>
              <div className="space-y-1.5">
                <span className="block text-xs font-semibold text-[var(--ovpt-text-primary)]">
                  {t("PersistentSessionWizardModal.idle_timeout_c4fe3a")}
                </span>
                <RadixSelect
                  value={idleSecs}
                  onValueChange={setIdleSecs}
                  placeholder="15 min"
                  ariaLabel={t("PersistentSessionWizardModal.idle_timeout_c4fe3a")}
                  dataTestId="ps-wizard-idle-select"
                  className="w-full"
                  options={[
                    { value: "600", label: "10 min" },
                    { value: "900", label: "15 min" },
                    { value: "1800", label: "30 min" },
                  ]}
                />
              </div>
            </div>
          </div>
        ) : null}

        {step === 2 ? (
          <div className="space-y-4" data-testid="ps-wizard-step-2">
            <h2
              ref={stepHeadingRef}
              tabIndex={-1}
              data-testid="ps-wizard-step-heading"
              className="text-sm font-semibold text-[var(--ovpt-text-primary)] focus:outline-none"
            >
              {t("PersistentSessionWizardModal.2_hardening_and_resource_cei_03218d")}
            </h2>
            {/* Non-negotiable Confinement Summary */}
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 text-xs">
              <div className="flex items-start gap-2.5 rounded-xl border border-[var(--emerald-border)] bg-[var(--emerald-bg)] p-3">
                <ShieldCheck className="h-4 w-4 text-[var(--emerald-solid)] shrink-0 mt-0.5" aria-hidden="true" />
                <div>
                  <p className="font-semibold text-[var(--ovpt-text-primary)]">
                    {t("PersistentSessionWizardModal.zero_secrets_exposed_0683ed")}
                  </p>
                  <p className="text-[var(--ovpt-text-secondary)]">
                    {t("PersistentSessionWizardModal.no_human_token_or_control_se_b4013b")}
                  </p>
                </div>
              </div>
              <div className="flex items-start gap-2.5 rounded-xl border border-[var(--emerald-border)] bg-[var(--emerald-bg)] p-3">
                <Lock className="h-4 w-4 text-[var(--emerald-solid)] shrink-0 mt-0.5" aria-hidden="true" />
                <div>
                  <p className="font-semibold text-[var(--ovpt-text-primary)]">
                    {t("PersistentSessionWizardModal.read_only_system_7946cc")}
                  </p>
                  <p className="text-[var(--ovpt-text-secondary)]">
                    {t("PersistentSessionWizardModal.unprivileged_execution_all_s_6434fe")}
                  </p>
                </div>
              </div>
              <div className="flex items-start gap-2.5 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3 sm:col-span-2">
                <GlobeLock className="h-4 w-4 text-[var(--indigo-solid)] shrink-0 mt-0.5" aria-hidden="true" />
                <div>
                  <p className="font-semibold text-[var(--ovpt-text-primary)]">
                    {t("PersistentSessionWizardModal.network_isolated_by_default_a9b6c2")}
                  </p>
                  <p className="text-[var(--ovpt-text-secondary)]">
                    {t("PersistentSessionWizardModal.no_direct_internet_access_ou_ba70f4")}
                  </p>
                </div>
              </div>
            </div>

            {/* Bounded Quotas (native Top-Layer-safe RadixSelect inside <dialog>) */}
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <div className="space-y-1">
                <span className="flex items-center gap-1 text-[11px] font-semibold text-[var(--ovpt-text-secondary)]">
                  <Cpu className="h-3 w-3" aria-hidden="true" /> {t("PersistentSessionWizardModal.cpu_1cb860")}
                </span>
                <RadixSelect
                  value={cpuMillis}
                  onValueChange={setCpuMillis}
                  placeholder="1 vCPU"
                  ariaLabel="CPU"
                  dataTestId="ps-wizard-cpu-select"
                  className="w-full"
                  options={[
                    { value: "500", label: t("PersistentSessionWizardModal.0_5_vcpu_384300") },
                    { value: "1000", label: "1 vCPU" },
                    { value: "2000", label: "2 vCPU" },
                  ]}
                />
              </div>
              <div className="space-y-1">
                <span className="block text-[11px] font-semibold text-[var(--ovpt-text-secondary)]">
                  {t("memory")}
                </span>
                <RadixSelect
                  value={memoryMb}
                  onValueChange={setMemoryMb}
                  placeholder={t("PersistentSessionWizardModal.512_mib_931230")}
                  ariaLabel="RAM"
                  dataTestId="ps-wizard-ram-select"
                  className="w-full"
                  options={[
                    { value: "256", label: t("PersistentSessionWizardModal.256_mib_1881fd") },
                    { value: "512", label: t("PersistentSessionWizardModal.512_mib_931230") },
                    { value: "1024", label: t("PersistentSessionWizardModal.1_gib_c4b0dd") },
                  ]}
                />
              </div>
              <div className="space-y-1">
                <span className="block text-[11px] font-semibold text-[var(--ovpt-text-secondary)]">
                  {t("PersistentSessionWizardModal.process_limit_a68efe")}
                </span>
                <RadixSelect
                  value={pidsLimit}
                  onValueChange={setPidsLimit}
                  placeholder="128"
                  ariaLabel={t("PersistentSessionWizardModal.simultaneous_process_limit_a11475")}
                  dataTestId="ps-wizard-pids-select"
                  className="w-full"
                  options={[
                    { value: "64", label: "64" },
                    { value: "128", label: "128" },
                    { value: "256", label: "256" },
                  ]}
                />
              </div>
            </div>

            <div
              data-testid="ps-wizard-quotas-help"
              className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3.5 py-2.5 text-xs text-[var(--ovpt-text-secondary)] space-y-1"
            >
              <p className="font-semibold text-[var(--ovpt-text-primary)]">
                {t("PersistentSessionWizardModal.effect_of_resource_ceilings_4c1292")}
              </p>
              <p>
                {t("PersistentSessionWizardModal.cpu_caps_shared_compute_capa_180896")}
              </p>
            </div>
          </div>
        ) : null}

        {step !== 3 && error ? (
          <div
            ref={errorRef}
            tabIndex={-1}
            role="alert"
            data-testid="ps-wizard-inline-error"
            className="rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] px-3.5 py-2.5 text-xs text-[var(--rose-ink)] focus:outline-none"
          >
            {error}
          </div>
        ) : null}

        {step === 3 && created ? (
          <div
            data-testid="ps-wizard-step-3"
            className="rounded-2xl border border-[var(--emerald-border)] bg-[var(--emerald-bg)] p-4 space-y-2.5 text-xs text-[var(--emerald-ink)]"
          >
            <div className="flex items-center justify-between gap-2">
              <h2
                ref={stepHeadingRef}
                tabIndex={-1}
                data-testid="ps-wizard-step-heading"
                className="inline-flex items-center gap-2 text-sm font-semibold m-0 focus:outline-none"
              >
                <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                <span>{t("PersistentSessionWizardModal.isolated_session_ready_8f3886")}</span>
              </h2>
              <Badge data-testid="persistent-session-wizard-badge" tone="emerald" dot>
                {humanPersistentSessionState(created.state, locale)}
              </Badge>
            </div>
            <p className="text-[var(--ovpt-text-secondary)]">
              {created.image_ref} ·{" "}
              {(created.hardening.cpus_millicores / 1000).toLocaleString(getLocaleDefinition(locale).intlTag, {
                maximumFractionDigits: 2,
              })}{" "}
              vCPU · {created.hardening.memory_mb} {t("PersistentSessionWizardModal.mib_d9e091")} RAM
            </p>
          </div>
        ) : null}
      </div>
    </NativeDialog>
  );
}
