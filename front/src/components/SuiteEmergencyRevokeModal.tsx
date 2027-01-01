import { useEffect, useState } from "react";
import { CheckCircle2, KeyRound, ShieldAlert, UserX } from "lucide-react";
import { NativeDialog } from "../ui/Dialog.tsx";
import { Button } from "../ui/Button.tsx";
import { Badge } from "../ui/Badge.tsx";
import { useI18n } from "../i18n/index.tsx";
import type { HumanApiClient } from "../human-api.ts";
import {
  isMfaStepUpRequiredError,
  type SuiteEmergencyRevokeReceiptV1,
} from "../m321-suite-model.ts";

export function SuiteEmergencyRevokeModal({
  open,
  onClose,
  api,
  initialSubject = "",
  onRevoked,
}: {
  open: boolean;
  onClose: () => void;
  api: HumanApiClient;
  initialSubject?: string;
  onRevoked?: (receipt: SuiteEmergencyRevokeReceiptV1) => void;
}) {
  const { t } = useI18n();
  const [targetSubject, setTargetSubject] = useState(initialSubject);
  const [confirmSubject, setConfirmSubject] = useState("");
  const [reason, setReason] = useState("");
  const [revokeSessions, setRevokeSessions] = useState(true);
  const [killWorkspaces, setKillWorkspaces] = useState(true);
  const [revokeEgress, setRevokeEgress] = useState(true);
  const [keycloakBackchannel, setKeycloakBackchannel] = useState(true);
  const [mfaRequired, setMfaRequired] = useState(false);
  const [mfaCredential, setMfaCredential] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<SuiteEmergencyRevokeReceiptV1 | null>(null);

  function resetForm() {
    setTargetSubject(initialSubject);
    setConfirmSubject("");
    setReason("");
    setRevokeSessions(true);
    setKillWorkspaces(true);
    setRevokeEgress(true);
    setKeycloakBackchannel(true);
    setError(null);
    setReceipt(null);
    setMfaRequired(false);
    setMfaCredential("");
  }

  useEffect(() => {
    resetForm();
  }, [open, initialSubject]);

  function handleCancel() {
    resetForm();
    onClose();
  }

  const subjectTrim = targetSubject.trim();
  const confirmMatches = subjectTrim.length > 0 && confirmSubject.trim() === subjectTrim;
  const canSubmit = confirmMatches && reason.trim().length >= 5 && !busy;

  async function executeRevoke(stepUpToken?: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await api.suiteEmergencyRevoke(
        {
          target_subject: subjectTrim,
          confirm_subject: confirmSubject.trim(),
          reason: reason.trim(),
          revoke_sessions: revokeSessions,
          kill_workspaces: killWorkspaces,
          revoke_egress: revokeEgress,
          keycloak_backchannel: keycloakBackchannel,
        },
        stepUpToken,
      );
      setReceipt(res);
      setMfaRequired(false);
      setMfaCredential("");
      onRevoked?.(res);
    } catch (err) {
      if (isMfaStepUpRequiredError(err)) {
        setMfaRequired(true);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleStepUpAndExecute() {
    setBusy(true);
    setError(null);
    try {
      const stepUp = await api.mfaStepUp({
        confirm_credential: mfaCredential.trim() || undefined,
        operation: "suite_emergency_revoke",
      });
      await executeRevoke(stepUp.step_up_token);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <NativeDialog
      open={open}
      onClose={handleCancel}
      variant="modal"
      busy={busy}
      title={t("m321.lev18.revokeTitle")}
      subtitle={t("m321.lev18.revokeSubtitle")}
      dataTestId="m321-suite-revoke-modal"
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button data-testid="suite-emergency-revoke-btn-cancel" variant="secondary" onClick={handleCancel} disabled={busy}>
            {t("cancel")}
          </Button>
          {mfaRequired ? (
            <Button
              variant="danger"
              loading={busy}
              disabled={!canSubmit}
              data-testid="m321-revoke-mfa-submit"
              onClick={() => void handleStepUpAndExecute()}
            >
              <KeyRound className="h-4 w-4" aria-hidden="true" />
              {t("m321.emergency.mfaVerifyButton")}
            </Button>
          ) : (
            <Button
              variant="danger"
              loading={busy}
              disabled={!canSubmit}
              data-testid="m321-revoke-submit"
              onClick={() => void executeRevoke()}
            >
              <UserX className="h-4 w-4" aria-hidden="true" />
              {t("m321.lev18.revokeSubmit")}
            </Button>
          )}
        </div>
      }
    >
      <div className="space-y-4">
        {receipt ? (
          <div
            role="status"
            data-testid="m321-revoke-receipt"
            className="rounded-xl border border-[var(--emerald-border)] bg-[var(--emerald-bg)] p-4 text-xs text-[var(--emerald-ink)] space-y-2"
          >
            <div className="flex items-center gap-2 font-semibold">
              <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{t("m321.lev18.revokeReceiptTitle")}</span>
            </div>
            <p>
              {t("m321.lev18.revokeReceiptSummary", {
                subject: receipt.target_subject,
                corrId: receipt.correlation_id,
                auditId: receipt.audit_event_id,
              })}
            </p>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {receipt.results.map((r, itemIdx) => (
                <div
                  key={r.app}
                  className="flex items-center justify-between rounded-lg border border-[var(--emerald-border)] bg-[var(--ovpt-surface)] px-2.5 py-1.5 text-[var(--ovpt-text-primary)]"
                >
                  <span className="font-medium uppercase">{r.app}</span>
                  <Badge data-testid={`suite-emergency-revoke-badge-item-${itemIdx}`} tone="neutral">{r.status}</Badge>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {error ? (
          <div data-testid="suite-emergency-revoke-alert"
            role="alert"
            className="rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] p-3 text-xs text-[var(--rose-ink)]"
          >
            {error}
          </div>
        ) : null}

        <label className="block space-y-1 text-xs">
          <span className="font-semibold text-[var(--ovpt-text-primary)]">
            {t("m321.lev18.revokeTargetLabel")}
          </span>
          <input
            type="text"
            value={targetSubject}
            onChange={(e) => setTargetSubject(e.target.value)}
            data-testid="m321-revoke-target"
            data-dialog-focus="true"
            className="w-full rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 py-2 font-mono text-sm text-[var(--ovpt-text-primary)]"
          />
        </label>

        <label className="block space-y-1 text-xs">
          <span className="font-semibold text-[var(--ovpt-text-primary)]">
            {t("m321.lev18.revokeConfirmLabel")}
          </span>
          <input
            type="text"
            value={confirmSubject}
            onChange={(e) => setConfirmSubject(e.target.value)}
            data-testid="m321-revoke-confirm"
            className="w-full rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 py-2 font-mono text-sm text-[var(--ovpt-text-primary)]"
          />
          {confirmSubject.length > 0 && !confirmMatches ? (
            <p className="text-[11px] font-medium text-[var(--rose-ink)]">
              {t("m321.lev18.revokeConfirmMismatch")}
            </p>
          ) : null}
        </label>

        <label className="block space-y-1 text-xs">
          <span className="font-semibold text-[var(--ovpt-text-primary)]">
            {t("m321.lev18.revokeReasonLabel")}
          </span>
          <textarea
            rows={2}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            data-testid="m321-revoke-reason"
            className="w-full rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 py-2 text-sm text-[var(--ovpt-text-primary)]"
          />
        </label>

        <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3 space-y-2 text-xs text-[var(--ovpt-text-primary)]">
          <label className="flex items-center gap-2 cursor-pointer">
            <input data-testid="suite-emergency-revoke-input-checkbox" type="checkbox" checked={revokeSessions} onChange={(e) => setRevokeSessions(e.target.checked)} className="h-4 w-4" />
            <span>{t("m321.lev18.revokeScopeSessions")}</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input data-testid="suite-emergency-revoke-input-checkbox-2" type="checkbox" checked={killWorkspaces} onChange={(e) => setKillWorkspaces(e.target.checked)} className="h-4 w-4" />
            <span>{t("m321.lev18.revokeScopeWorkspaces")}</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input data-testid="suite-emergency-revoke-input-checkbox-3" type="checkbox" checked={revokeEgress} onChange={(e) => setRevokeEgress(e.target.checked)} className="h-4 w-4" />
            <span>{t("m321.lev18.revokeScopeEgress")}</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input data-testid="suite-emergency-revoke-input-checkbox-4" type="checkbox" checked={keycloakBackchannel} onChange={(e) => setKeycloakBackchannel(e.target.checked)} className="h-4 w-4" />
            <span>{t("m321.lev18.revokeScopeKeycloak")}</span>
          </label>
        </div>

        {mfaRequired ? (
          <div
            role="alert"
            data-testid="m321-revoke-mfa-box"
            className="rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] p-4 space-y-3 text-xs text-[var(--amber-ink)]"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-2 font-semibold">
                <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
                {t("m321.emergency.mfaRequiredTitle")}
              </span>
              <Badge data-testid="suite-emergency-revoke-badge-mfa" tone="amber">MFA</Badge>
            </div>
            <p>{t("m321.emergency.mfaRequiredDesc")}</p>
            <label className="block space-y-1">
              <span className="font-semibold">{t("m321.emergency.mfaCredentialLabel")}</span>
              <input
                type="password"
                autoComplete="off"
                value={mfaCredential}
                onChange={(e) => setMfaCredential(e.target.value)}
                data-testid="m321-revoke-mfa-input"
                className="w-full rounded-lg border border-[var(--amber-border)] bg-[var(--ovpt-surface)] px-3 py-2 text-sm text-[var(--ovpt-text-primary)]"
              />
            </label>
          </div>
        ) : null}
      </div>
    </NativeDialog>
  );
}
