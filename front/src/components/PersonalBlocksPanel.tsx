import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw, Send, ShieldAlert, Unlock } from "lucide-react";
import { Card, CardHeader } from "../ui/Card.tsx";
import { Button } from "../ui/Button.tsx";
import { Badge } from "../ui/Badge.tsx";
import { useI18n } from "../i18n/index.tsx";
import { formatRelativeTime } from "../human-display.ts";
import type { HumanApiClient } from "../human-api.ts";
import type {
  PersonalBlockItemV1,
  PersonalRequestsAndBlocksResponseV1,
} from "../m321-suite-model.ts";

export function PersonalBlocksPanel({
  api,
  onNotify,
}: {
  api: HumanApiClient;
  onNotify?: (message: string) => void;
}) {
  const { t, locale } = useI18n();
  const [data, setData] = useState<PersonalRequestsAndBlocksResponseV1 | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [requestTarget, setRequestTarget] = useState<{
    host: string;
    port: number;
    protocol: "https" | "http" | "tcp";
    workspaceId?: string;
  } | null>(null);
  const [manualHost, setManualHost] = useState("");
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const loadSeqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.meRequestsAndBlocks();
      if (loadSeqRef.current !== seq) return;
      setData(res);
    } catch (err) {
      if (loadSeqRef.current !== seq) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (loadSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [api]);

  useEffect(() => {
    void load();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [load]);

  function startRequestFromBlock(block: PersonalBlockItemV1) {
    const rawHost = block.host || block.destination.split(":")[0] || "";
    const proto = block.protocol === "http" || block.protocol === "tcp" ? block.protocol : "https";
    setRequestTarget({
      host: rawHost,
      port: block.port ?? 443,
      protocol: proto,
      workspaceId: block.workspace_id,
    });
    setManualHost(rawHost);
    setReason("");
  }

  async function submitUnlockRequest() {
    const host = (requestTarget?.host || manualHost).trim();
    if (!host || reason.trim().length < 3 || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.createPersonalEgressRequest({
        host,
        port: requestTarget?.port ?? 443,
        protocol: requestTarget?.protocol ?? "https",
        workspace_id: requestTarget?.workspaceId,
        reason: reason.trim(),
      });
      onNotify?.(t("m321.personal.requestSent", { host: res.host, requestId: res.request_id }));
      setRequestTarget(null);
      setManualHost("");
      setReason("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Card data-testid="m321-personal-blocks-panel">
      <CardHeader
        title={t("m321.personal.title")}
        subtitle={t("m321.personal.subtitle")}
        icon={<ShieldAlert className="h-4 w-4" aria-hidden="true" />}
        action={
          <div className="flex flex-wrap items-center gap-2">
            {data ? (
              <>
                <Badge data-testid="personal-blocks-badge-blocked-count" tone="rose">
                  {t("m321.personal.blockedCount", { count: String(data.summary.blocked_count) })}
                </Badge>
                <Badge data-testid="personal-blocks-badge-pending-count" tone="amber">
                  {t("m321.personal.pendingCount", { count: String(data.summary.pending_requests_count) })}
                </Badge>
                <Badge data-testid="personal-blocks-badge-resolved-count" tone="emerald">
                  {t("m321.personal.resolvedCount", { count: String(data.summary.resolved_count) })}
                </Badge>
              </>
            ) : null}
            <Button data-testid="personal-blocks-btn-refresh" size="sm" variant="secondary" loading={loading} onClick={() => void load()}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              {t("m321.personal.refresh")}
            </Button>
          </div>
        }
      />

      <div className="px-5 pb-5 space-y-5">
        {error ? (
          <div data-testid="personal-blocks-alert"
            role="alert"
            className="rounded-xl border border-[var(--rose-border)] bg-[var(--rose-bg)] p-3 text-xs text-[var(--rose-ink)]"
          >
            {error}
          </div>
        ) : null}

        {/* 1-click inline unlock request composer */}
        <div className="rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] p-3.5 space-y-2.5">
          <div className="text-xs font-semibold text-[var(--ovpt-text-primary)]">
            {t("m321.personal.newManualRequest")}
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <input
              type="text"
              value={requestTarget ? requestTarget.host : manualHost}
              onChange={(e) => {
                setRequestTarget(null);
                setManualHost(e.target.value);
              }}
              placeholder={t("m321.personal.hostPlaceholder")}
              data-testid="m321-personal-request-host"
              className="rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 py-2 font-mono text-xs text-[var(--ovpt-text-primary)]"
            />
            <input
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={t("m321.personal.requestReasonPlaceholder")}
              data-testid="m321-personal-request-reason"
              className="rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-3 py-2 text-xs text-[var(--ovpt-text-primary)]"
            />
            <Button
              size="sm"
              variant="accent"
              loading={submitting}
              disabled={!(requestTarget?.host || manualHost).trim() || reason.trim().length < 3}
              data-testid="m321-personal-request-submit"
              onClick={() => void submitUnlockRequest()}
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              {t("m321.personal.requestSubmit")}
            </Button>
          </div>
        </div>

        {/* Blocked destinations list */}
        <div className="space-y-2">
          {data && data.blocks.length > 0 ? (
            data.blocks.map((block) => (
              <div
                key={block.id}
                data-testid={`m321-personal-block-${block.id}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-3.5 py-2.5 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-2 font-semibold text-[var(--ovpt-text-primary)]">
                    <span className="font-mono">{block.destination}</span>
                    <Badge data-testid={`personal-blocks-badge-item-${block.id}`} tone="rose">{block.reason_code}</Badge>
                  </div>
                  <div className="text-[var(--ovpt-text-secondary)]">
                    {block.workspace_label || block.workspace_id || block.kind} ·{" "}
                    {(() => {
                      const formatted = formatRelativeTime(block.observed_at, locale);
                      return (
                        <time
                          dateTime={block.observed_at}
                          title={formatted.exact}
                          className="tabular-nums"
                        >
                          {formatted.exact}
                        </time>
                      );
                    })()}
                  </div>
                </div>
                {block.can_request_open ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    data-testid={`m321-personal-request-open-${block.id}`}
                    onClick={() => startRequestFromBlock(block)}
                  >
                    <Unlock className="h-3.5 w-3.5" aria-hidden="true" />
                    {t("m321.personal.requestOpen")}
                  </Button>
                ) : null}
              </div>
            ))
          ) : (
            <p className="text-xs text-[var(--ovpt-text-secondary)]">{t("m321.personal.emptyBlocks")}</p>
          )}
        </div>

        {/* Personal unlock requests history */}
        <div className="space-y-2">
          {data && data.requests.length > 0 ? (
            data.requests.map((req) => (
              <div
                key={req.request_id}
                data-testid={`m321-personal-req-${req.request_id}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3.5 py-2.5 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="font-mono font-semibold text-[var(--ovpt-text-primary)]">
                    {req.protocol}://{req.host}:{req.port}
                  </div>
                  <div className="text-[var(--ovpt-text-secondary)]">{req.reason}</div>
                </div>
                <Badge data-testid={`personal-blocks-badge-status-approved-item-${req.request_id}`}
                  tone={
                    req.status === "approved"
                      ? "emerald"
                      : req.status === "denied"
                        ? "rose"
                        : "amber"
                  }
                >
                  {req.status === "approved"
                    ? t("m321.personal.statusApproved")
                    : req.status === "denied"
                      ? t("m321.personal.statusDenied")
                      : t("m321.personal.statusPending")}
                </Badge>
              </div>
            ))
          ) : (
            <p className="text-xs text-[var(--ovpt-text-secondary)]">{t("m321.personal.emptyRequests")}</p>
          )}
        </div>
      </div>
    </Card>
  );
}
