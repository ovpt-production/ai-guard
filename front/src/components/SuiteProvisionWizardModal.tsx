import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Layers } from "lucide-react";
import { NativeDialog } from "../ui/Dialog.tsx";
import { Button } from "../ui/Button.tsx";
import { Badge } from "../ui/Badge.tsx";
import { Combobox } from "../ui/Combobox.tsx";
import { ToggleSwitch } from "../ui/RadixPrimitives.tsx";
import { useI18n } from "../i18n/index.tsx";
import type { HumanApiClient } from "../human-api.ts";
import {
  slugifyWorkspaceName,
  type SuiteProvisionWorkspaceInputV1,
  type SuiteProvisionWorkspaceReceiptV1,
} from "../m321-suite-model.ts";

const ALL_APPS: readonly SuiteProvisionWorkspaceInputV1["apps"][number][] = [
  "ai-guard",
  "aifm",
  "dam",
  "hector",
  "unleash",
];

function makeIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function SuiteProvisionWizardModal({
  open,
  onClose,
  api,
  onProvisioned,
}: {
  open: boolean;
  onClose: () => void;
  api: HumanApiClient;
  onProvisioned?: (receipt: SuiteProvisionWorkspaceReceiptV1) => void;
}) {
  const { t } = useI18n();
  const [displayName, setDisplayName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [idpGroup, setIdpGroup] = useState("");
  const [groupTouched, setGroupTouched] = useState(false);
  const [securityProfile, setSecurityProfile] =
    useState<SuiteProvisionWorkspaceInputV1["security_profile"]>("strict");
  const [apps, setApps] = useState<SuiteProvisionWorkspaceInputV1["apps"]>([...ALL_APPS]);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(makeIdempotencyKey);
  const lastSubmittedRef = useRef<{ fingerprint: string; key: string; succeeded: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<SuiteProvisionWorkspaceReceiptV1 | null>(null);

  function resetDraft() {
    setDisplayName("");
    setSlug("");
    setSlugTouched(false);
    setIdpGroup("");
    setGroupTouched(false);
    setSecurityProfile("strict");
    setApps([...ALL_APPS]);
    setError(null);
    setReceipt(null);
    const freshKey = makeIdempotencyKey();
    setIdempotencyKey(freshKey);
    lastSubmittedRef.current = null;
  }

  useEffect(() => {
    resetDraft();
  }, [open]);

  function handleCancel() {
    resetDraft();
    onClose();
  }

  function handleNameChange(value: string) {
    setDisplayName(value);
    const derived = slugifyWorkspaceName(value);
    if (!slugTouched) setSlug(derived);
    if (!groupTouched) setIdpGroup(derived ? `/ovpt/ws/${derived}/member` : "");
  }

  function setAppSelected(app: SuiteProvisionWorkspaceInputV1["apps"][number], selected: boolean) {
    setApps((prev) =>
      selected
        ? prev.includes(app)
          ? prev
          : [...prev, app]
        : prev.filter((item) => item !== app),
    );
  }

  const canSubmit =
    displayName.trim().length >= 2 &&
    slug.trim().length >= 2 &&
    idpGroup.trim().length >= 2 &&
    apps.length > 0 &&
    !busy;

  async function handleSubmit() {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    const payloadCore = {
      slug: slug.trim(),
      display_name: displayName.trim(),
      idp_group: idpGroup.trim(),
      security_profile: securityProfile,
      apps,
    };
    const fingerprint = JSON.stringify({ ...payloadCore, apps: [...apps].sort() });
    const prev = lastSubmittedRef.current;
    const effectiveKey =
      prev && !prev.succeeded && prev.fingerprint === fingerprint
        ? prev.key
        : prev === null
          ? idempotencyKey
          : makeIdempotencyKey();
    setIdempotencyKey(effectiveKey);
    lastSubmittedRef.current = { fingerprint, key: effectiveKey, succeeded: false };
    try {
      const res = await api.suiteProvisionWorkspace({
        ...payloadCore,
        idempotency_key: effectiveKey,
      });
      lastSubmittedRef.current = { fingerprint, key: effectiveKey, succeeded: true };
      setIdempotencyKey(makeIdempotencyKey());
      setReceipt(res);
      onProvisioned?.(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function formatProvisionStatus(status: string): string {
    if (status === "created") return t("m321.lev18.statusCreated");
    if (status === "already_exists") return t("m321.lev18.statusAlreadyExists");
    if (status === "provisioned") return t("m321.lev18.statusProvisioned");
    if (status === "active") return t("m321.lev18.statusActive");
    if (status === "ready") return t("m321.lev18.statusReady");
    if (status === "failed" || status === "error") return t("m321.lev18.statusFailed");
    return t("m321.lev18.statusUnknown");
  }

  return (
    <NativeDialog
      open={open}
      onClose={handleCancel}
      variant="modal"
      busy={busy}
      title={t("m321.lev18.provisionTitle")}
      subtitle={t("m321.lev18.provisionSubtitle")}
      dataTestId="m321-suite-provision-modal"
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button data-testid="suite-provision-wizard-btn-cancel" variant="secondary" onClick={handleCancel} disabled={busy}>
            {t("cancel")}
          </Button>
          <Button
            variant="accent"
            loading={busy}
            disabled={!canSubmit}
            data-testid="m321-suite-provision-submit"
            onClick={() => void handleSubmit()}
          >
            <Layers className="h-4 w-4" aria-hidden="true" />
            {t("m321.lev18.provisionSubmit")}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {receipt ? (
          <div
            role="status"
            data-testid="m321-suite-provision-receipt"
            className="rounded-xl border border-[var(--emerald-border)] bg-[var(--emerald-bg)] p-4 text-xs text-[var(--emerald-ink)] space-y-2"
          >
            <div className="flex items-center justify-between gap-2 font-semibold">
              <span className="flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                {t("m321.lev18.provisionReceiptTitle", { slug: receipt.slug })}
              </span>
              {receipt.replayed ? <Badge data-testid="suite-provision-wizard-badge-provision-replayed" tone="amber">{t("m321.lev18.provisionReplayed")}</Badge> : null}
            </div>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {receipt.results.map((r, itemIdx) => (
                <div
                  key={r.app}
                  className="flex items-center justify-between rounded-lg border border-[var(--emerald-border)] bg-[var(--ovpt-surface)] px-2.5 py-1.5 text-[var(--ovpt-text-primary)]"
                >
                  <span className="font-medium uppercase">{r.app}</span>
                  <Badge
                    data-testid={`suite-provision-wizard-badge-item-${itemIdx}`}
                    tone={
                      r.status === "created" ||
                      r.status === "already_exists" ||
                      r.status === "provisioned" ||
                      r.status === "active" ||
                      r.status === "ready"
                        ? "emerald"
                        : r.status === "failed" || r.status === "error"
                          ? "rose"
                          : "neutral"
                    }
                  >
                    {formatProvisionStatus(r.status)}
                  </Badge>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {error ? (
          <div data-testid="suite-provision-wizard-alert"
            role="alert"
            className="rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] p-3 text-xs text-[var(--rose-ink)]"
          >
            {error}
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block space-y-1 text-xs">
            <span className="font-semibold text-[var(--ovpt-text-primary)]">
              {t("m321.lev18.displayNameLabel")}
            </span>
            <input
              type="text"
              value={displayName}
              onChange={(e) => handleNameChange(e.target.value)}
              placeholder={t("m321.lev18.displayNamePlaceholder")}
              data-testid="m321-provision-name"
              data-dialog-focus="true"
              className="w-full rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 py-2 text-sm text-[var(--ovpt-text-primary)]"
            />
          </label>

          <label className="block space-y-1 text-xs">
            <span className="font-semibold text-[var(--ovpt-text-primary)]">
              {t("m321.lev18.slugLabel")}
            </span>
            <input
              type="text"
              value={slug}
              onChange={(e) => {
                setSlugTouched(true);
                const nextSlug = slugifyWorkspaceName(e.target.value);
                setSlug(nextSlug);
                if (!groupTouched) setIdpGroup(nextSlug ? `/ovpt/ws/${nextSlug}/member` : "");
              }}
              data-testid="m321-provision-slug"
              className="w-full rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 py-2 font-mono text-sm text-[var(--ovpt-text-primary)]"
            />
          </label>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block space-y-1 text-xs">
            <span className="font-semibold text-[var(--ovpt-text-primary)]">
              {t("m321.lev18.idpGroupLabel")}
            </span>
            <input
              type="text"
              value={idpGroup}
              onChange={(e) => {
                setGroupTouched(true);
                setIdpGroup(e.target.value);
              }}
              data-testid="m321-provision-idp-group"
              className="w-full rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 py-2 font-mono text-sm text-[var(--ovpt-text-primary)]"
            />
          </label>

          <div className="block space-y-1 text-xs">
            <span className="font-semibold text-[var(--ovpt-text-primary)]">
              {t("m321.lev18.profileLabel")}
            </span>
            <Combobox
              value={securityProfile}
              onChange={(nextValue) => {
                const raw =
                  typeof nextValue === "string"
                    ? nextValue
                    : ((nextValue as unknown as { target?: { value?: string } })?.target?.value ?? "");
                if (raw === "standard" || raw === "strict" || raw === "airgap") {
                  setSecurityProfile(raw);
                }
              }}
              options={[
                { value: "standard", label: t("m321.lev18.profileStandard") },
                { value: "strict", label: t("m321.lev18.profileStrict") },
                { value: "airgap", label: t("m321.lev18.profileAirgap") },
              ]}
              placeholder={t("m321.lev18.profileLabel")}
              ariaLabel={t("m321.lev18.profileLabel")}
              dataTestId="m321-provision-profile"
              disabled={busy}
            />
          </div>
        </div>

        <div
          role="group"
          aria-label={t("m321.lev18.appsLabel")}
          data-testid="suite-provision-wizard-apps-group"
          className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5"
        >
          <p className="px-1 text-xs font-semibold text-[var(--ovpt-text-primary)]">
            {t("m321.lev18.appsLabel")}
          </p>
          <div className="flex flex-wrap gap-3 pt-2">
            {ALL_APPS.map((app, itemIdx) => (
              <div key={app} className="flex items-center gap-2 text-xs font-medium text-[var(--ovpt-text-primary)]">
                <ToggleSwitch
                  data-testid={`suite-provision-wizard-input-checkbox-item-${itemIdx}`}
                  checked={apps.includes(app)}
                  onCheckedChange={(checked) => setAppSelected(app, checked)}
                  onChange={(e) => setAppSelected(app, Boolean(e?.target?.checked))}
                  disabled={busy}
                  aria-label={app}
                />
                <span className="uppercase">{app}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </NativeDialog>
  );
}
