import { useEffect, useState } from "react";
import { AlertOctagon, CheckCircle2, KeyRound, ShieldAlert } from "lucide-react";
import { NativeDialog } from "../ui/Dialog.tsx";
import { Button } from "../ui/Button.tsx";
import { Badge } from "../ui/Badge.tsx";
import { useI18n } from "../i18n/index.tsx";
import type { HumanApiClient } from "../human-api.ts";
import {
  isMfaStepUpRequiredError,
  type EmergencyContainInputV1,
  type EmergencyContainResponseV1,
} from "../m321-suite-model.ts";

export function EmergencyContainDrawer({
  open,
  onClose,
  api,
  initialTargetKind = "workspace",
  initialTargetId = "",
  onContained,
}: {
  open: boolean;
  onClose: () => void;
  api: HumanApiClient;
  initialTargetKind?: EmergencyContainInputV1["target_kind"];
  initialTargetId?: string;
  onContained?: (receipt: EmergencyContainResponseV1) => void;
}) {
  const { t } = useI18n();
  const [targetKind, setTargetKind] = useState<EmergencyContainInputV1["target_kind"]>(initialTargetKind);
  const [targetId, setTargetId] = useState(initialTargetId);
  const [cutWorkspace, setCutWorkspace] = useState(true);
  const [cutSessions, setCutSessions] = useState(true);
  const [revokeEgress, setRevokeEgress] = useState(true);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mfaRequired, setMfaRequired] = useState(false);
  const [mfaCredential, setMfaCredential] = useState("");
  const [receipt, setReceipt] = useState<EmergencyContainResponseV1 | null>(null);

  function resetForm() {
    setTargetKind(initialTargetKind);
    setTargetId(initialTargetId);
    setCutWorkspace(true);
    setCutSessions(true);
    setRevokeEgress(true);
    setReason("");
    setError(null);
    setReceipt(null);
    setMfaRequired(false);
    setMfaCredential("");
  }

  useEffect(() => {
    resetForm();
  }, [open, initialTargetKind, initialTargetId]);

  function handleCancel() {
    resetForm();
    onClose();
  }

  const canSubmit =
    targetId.trim().length > 0 &&
    reason.trim().length >= 5 &&
    (cutWorkspace || cutSessions || revokeEgress) &&
    !busy;

  async function executeContainment(stepUpToken?: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await api.emergencyContain(
        {
          target_kind: targetKind,
          target_id: targetId.trim(),
          reason: reason.trim(),
          cut_workspace: cutWorkspace,
          cut_sessions: cutSessions,
          revoke_egress: revokeEgress,
        },
        stepUpToken,
      );
      setReceipt(res);
      setMfaRequired(false);
      setMfaCredential("");
      onContained?.(res);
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
        operation: "emergency_contain",
      });
      await executeContainment(stepUp.step_up_token);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <NativeDialog
      open={open}
      onClose={handleCancel}
      variant="drawer"
      busy={busy}
      title={t("m321.emergency.title")}
      subtitle={t("m321.emergency.subtitle")}
      dataTestId="m321-emergency-contain-drawer"
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button data-testid="emergency-contain-btn-cancel" variant="secondary" onClick={handleCancel} disabled={busy}>
            {t("cancel")}
          </Button>
          {mfaRequired ? (
            <Button
              variant="danger"
              loading={busy}
              disabled={!canSubmit}
              data-testid="m321-emergency-mfa-submit"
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
              data-testid="m321-emergency-contain-submit"
              onClick={() => void executeContainment()}
            >
              <AlertOctagon className="h-4 w-4" aria-hidden="true" />
              {t("m321.emergency.submitButton")}
            </Button>
          )}
        </div>
      }
    >
      <div className="space-y-4">
        {receipt ? (
          <div
            role="status"
            data-testid="m321-emergency-contain-receipt"
            className="rounded-xl border border-[var(--emerald-border)] bg-[var(--emerald-bg)] p-4 text-xs text-[var(--emerald-ink)] space-y-1.5"
          >
            <div className="flex items-center gap-2 font-semibold">
              <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{t("m321.emergency.receiptTitle")}</span>
            </div>
            <p>
              {t("m321.emergency.receiptDetail", {
                id: receipt.containment_id,
                sessions: String(receipt.revoked_session_count),
                permits: String(receipt.revoked_permit_count),
                auditId: receipt.audit_event_id,
              })}
            </p>
          </div>
        ) : null}

        {error ? (
          <div data-testid="emergency-contain-alert"
            role="alert"
            className="rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] p-3 text-xs text-[var(--rose-ink)]"
          >
            {error}
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block space-y-1 text-xs">
            <span className="font-semibold text-[var(--ovpt-text-primary)]">
              {t("m321.emergency.targetKindLabel")}
            </span>
            <select
              value={targetKind}
              onChange={(e) => setTargetKind(e.target.value as EmergencyContainInputV1["target_kind"])}
              data-testid="m321-emergency-target-kind"
              className="w-full rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 py-2 text-sm text-[var(--ovpt-text-primary)]"
            >
              <option value="workspace">{t("m321.emergency.targetKindWorkspace")}</option>
              <option value="data_workspace">{t("m321.emergency.targetKindDataWorkspace")}</option>
              <option value="session">{t("m321.emergency.targetKindSession")}</option>
              <option value="user">{t("m321.emergency.targetKindUser")}</option>
              <option value="tenant">{t("m321.emergency.targetKindTenant")}</option>
            </select>
          </label>

          <label className="block space-y-1 text-xs">
            <span className="font-semibold text-[var(--ovpt-text-primary)]">
              {t("m321.emergency.targetIdLabel")}
            </span>
            <input
              type="text"
              value={targetId}
              onChange={(e) => setTargetId(e.target.value)}
              placeholder={t("m321.emergency.targetIdPlaceholder")}
              data-testid="m321-emergency-target-id"
              data-dialog-focus="true"
              className="w-full rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 py-2 text-sm text-[var(--ovpt-text-primary)]"
            />
          </label>
        </div>

        <fieldset className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5 space-y-2.5">
          <legend className="px-1 text-xs font-semibold text-[var(--ovpt-text-primary)]">
            {t("m321.emergency.scopeLegend")}
          </legend>
          <label className="flex items-center gap-2.5 text-sm text-[var(--ovpt-text-primary)] cursor-pointer">
            <input
              type="checkbox"
              checked={cutWorkspace}
              onChange={(e) => setCutWorkspace(e.target.checked)}
              data-testid="m321-emergency-cut-workspace"
              className="h-4 w-4 rounded"
            />
            <span>{t("m321.emergency.cutWorkspace")}</span>
          </label>
          <label className="flex items-center gap-2.5 text-sm text-[var(--ovpt-text-primary)] cursor-pointer">
            <input
              type="checkbox"
              checked={cutSessions}
              onChange={(e) => setCutSessions(e.target.checked)}
              data-testid="m321-emergency-cut-sessions"
              className="h-4 w-4 rounded"
            />
            <span>{t("m321.emergency.cutSessions")}</span>
          </label>
          <label className="flex items-center gap-2.5 text-sm text-[var(--ovpt-text-primary)] cursor-pointer">
            <input
              type="checkbox"
              checked={revokeEgress}
              onChange={(e) => setRevokeEgress(e.target.checked)}
              data-testid="m321-emergency-revoke-egress"
              className="h-4 w-4 rounded"
            />
            <span>{t("m321.emergency.revokeEgress")}</span>
          </label>
        </fieldset>

        <label className="block space-y-1 text-xs">
          <span className="font-semibold text-[var(--ovpt-text-primary)]">
            {t("m321.emergency.reasonLabel")}
          </span>
          <textarea
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={t("m321.emergency.reasonPlaceholder")}
            data-testid="m321-emergency-reason"
            className="w-full rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 py-2 text-sm text-[var(--ovpt-text-primary)]"
          />
        </label>

        {mfaRequired ? (
          <div
            role="alert"
            data-testid="m321-emergency-mfa-box"
            className="rounded-xl border border-[var(--amber-border)] bg-[var(--amber-bg)] p-4 space-y-3 text-xs text-[var(--amber-ink)]"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-2 font-semibold">
                <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
                {t("m321.emergency.mfaRequiredTitle")}
              </span>
              <Badge data-testid="emergency-contain-badge-mfa" tone="amber">MFA</Badge>
            </div>
            <p>{t("m321.emergency.mfaRequiredDesc")}</p>
            <label className="block space-y-1">
              <span className="font-semibold">{t("m321.emergency.mfaCredentialLabel")}</span>
              <input
                type="password"
                autoComplete="off"
                value={mfaCredential}
                onChange={(e) => setMfaCredential(e.target.value)}
                data-testid="m321-emergency-mfa-input"
                className="w-full rounded-lg border border-[var(--amber-border)] bg-[var(--ovpt-surface)] px-3 py-2 text-sm text-[var(--ovpt-text-primary)]"
              />
            </label>
          </div>
        ) : null}
      </div>
    </NativeDialog>
  );
}
