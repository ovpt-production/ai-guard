import { useEffect, useState } from "react";
import { CheckCircle2, Layers } from "lucide-react";
import { NativeDialog } from "../ui/Dialog.tsx";
import { Button } from "../ui/Button.tsx";
import { Badge } from "../ui/Badge.tsx";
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
  return `m321-ws-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<SuiteProvisionWorkspaceReceiptV1 | null>(null);

  useEffect(() => {
    if (open) {
      setError(null);
      setReceipt(null);
      setIdempotencyKey(makeIdempotencyKey());
    }
  }, [open]);

  function handleNameChange(value: string) {
    setDisplayName(value);
    const derived = slugifyWorkspaceName(value);
    if (!slugTouched) setSlug(derived);
    if (!groupTouched && derived) setIdpGroup(`/ovpt/ws/${derived}/member`);
  }

  function toggleApp(app: SuiteProvisionWorkspaceInputV1["apps"][number]) {
    setApps((prev) =>
      prev.includes(app) ? prev.filter((item) => item !== app) : [...prev, app],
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
    try {
      const res = await api.suiteProvisionWorkspace({
        slug: slug.trim(),
        display_name: displayName.trim(),
        idp_group: idpGroup.trim(),
        security_profile: securityProfile,
        apps,
        idempotency_key: idempotencyKey,
      });
      setReceipt(res);
      onProvisioned?.(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <NativeDialog
      open={open}
      onClose={onClose}
      variant="modal"
      busy={busy}
      title={t("m321.lev18.provisionTitle")}
      subtitle={t("m321.lev18.provisionSubtitle")}
      dataTestId="m321-suite-provision-modal"
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button data-testid="suite-provision-wizard-btn-cancel" variant="secondary" onClick={onClose} disabled={busy}>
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
                  <Badge data-testid={`suite-provision-wizard-badge-item-${itemIdx}`} tone={r.status === "provisioned" || r.status === "active" || r.status === "ready" ? "emerald" : "neutral"}>
                    {r.status}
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
                setSlug(slugifyWorkspaceName(e.target.value));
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

          <label className="block space-y-1 text-xs">
            <span className="font-semibold text-[var(--ovpt-text-primary)]">
              {t("m321.lev18.profileLabel")}
            </span>
            <select
              value={securityProfile}
              onChange={(e) =>
                setSecurityProfile(e.target.value as SuiteProvisionWorkspaceInputV1["security_profile"])
              }
              data-testid="m321-provision-profile"
              className="w-full rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 py-2 text-sm text-[var(--ovpt-text-primary)]"
            >
              <option value="standard">{t("m321.lev18.profileStandard")}</option>
              <option value="strict">{t("m321.lev18.profileStrict")}</option>
              <option value="airgap">{t("m321.lev18.profileAirgap")}</option>
            </select>
          </label>
        </div>

        <fieldset className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5">
          <legend className="px-1 text-xs font-semibold text-[var(--ovpt-text-primary)]">
            {t("m321.lev18.appsLabel")}
          </legend>
          <div className="flex flex-wrap gap-3 pt-1">
            {ALL_APPS.map((app, itemIdx) => (
              <label key={app} className="flex items-center gap-2 text-xs font-medium text-[var(--ovpt-text-primary)] cursor-pointer">
                <input data-testid={`suite-provision-wizard-input-checkbox-item-${itemIdx}`}
                  type="checkbox"
                  checked={apps.includes(app)}
                  onChange={() => toggleApp(app)}
                  className="h-4 w-4 rounded"
                />
                <span className="uppercase">{app}</span>
              </label>
            ))}
          </div>
        </fieldset>
      </div>
    </NativeDialog>
  );
}
