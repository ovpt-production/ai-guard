import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const FRONT_ROOT = fileURLToPath(new URL("../", import.meta.url));
const SRC_ROOT = join(FRONT_ROOT, "src");

// M328 Golden Rule: NEVER rename or delete any pre-existing data-testid.
// Snapshot frozen on origin/dev post-M321/M322/M316 (9bfcc4f5263d37a57c1de130be7535e9f37bcace):
// 913 unique static testids + 121 unique dynamic patterns (1043 total occurrences).
const FROZEN_STATIC_TESTIDS = [
  "action-simulator-modal",
  "activity-buckets-table",
  "activity-buckets-toggle",
  "admin-workspaces-empty",
  "admin-workspaces-empty-policies-btn",
  "admin-workspaces-empty-refresh-btn",
  "admin-workspaces-view",
  "approval-approve-btn",
  "approval-confirm-dialog",
  "approval-confirm-recap",
  "approval-deny-btn",
  "approval-dialog-error",
  "approval-history-expand-summary",
  "approval-history-inspect-btn",
  "approval-history-workspace-badge",
  "approval-inspect-btn",
  "approval-inspect-dismiss",
  "approval-inspect-load-more",
  "approval-inspect-lookup-notice",
  "approval-inspect-retry",
  "approval-inspection-drawer",
  "approval-pending-card",
  "approval-reason-input",
  "approval-reconcile-btn",
  "approval-reconcile-status",
  "approval-uncertain-notice",
  "approval-workspace-badge",
  "approvals-empty-egress-btn",
  "approvals-empty-sim-btn",
  "approvals-filter-empty-state",
  "approvals-filter-scope-note",
  "approvals-malformed-warning",
  "approvals-pending-badge",
  "approvals-pending-heading",
  "approvals-unreadable-state",
  "approvals-view",
  "approvals-workspace-filter-bar",
  "approvals-ws-filter-all",
  "brand-mark",
  "build-identity-announcement",
  "build-identity-copy-btn",
  "build-identity-pill",
  "build-identity-product-summary",
  "build-identity-release",
  "build-identity-table",
  "command-palette-modal",
  "config-capabilities-unknown-note",
  "config-enterprise-storage-unavailable",
  "config-entries-empty",
  "config-integrity-result",
  "config-integrity-scope-note",
  "config-integrity-unavailable",
  "config-link-policies",
  "config-link-providers",
  "config-verify-integrity-btn",
  "config-view",
  "context-open-unleash-personal",
  "context-refresh-btn",
  "contexts-create-unleash-btn",
  "contexts-empty-onboarding",
  "contexts-load-error",
  "contexts-loading",
  "contexts-refresh-btn",
  "contexts-retry-btn",
  "dialog-scroll-hint",
  "dws-kill-dialog",
  "dws-kill-reason-input",
  "dws-kill-remove-volumes",
  "dws-kill-submitted-summary",
  "egress-attempts-reset-filters-btn",
  "egress-breakdown-bar",
  "egress-breakdown-empty",
  "egress-breakdown-scope-note",
  "egress-coverage-breakdown",
  "egress-coverage-broker-card",
  "egress-coverage-evaluated-at",
  "egress-coverage-mediator-card",
  "egress-coverage-panel",
  "egress-coverage-sensor-card",
  "egress-coverage-tls-tools-card",
  "egress-coverage-unavailable",
  "egress-default-deny-badge",
  "egress-dest-pill",
  "egress-dest-search",
  "egress-direct-sensor-badge",
  "egress-direct-sensor-honesty",
  "egress-duplicate-btn",
  "egress-emergency-stop-badge",
  "egress-empty-open-wizard",
  "egress-empty-starters",
  "egress-enforcement-mode-badge",
  "egress-error-alert",
  "egress-export-btn",
  "egress-grant-dest-pill",
  "egress-grant-inspect-btn",
  "egress-grant-status-badge",
  "egress-grants-create-btn",
  "egress-grants-limit-notice",
  "egress-grants-readonly-notice",
  "egress-grants-reset-filter-btn",
  "egress-inline-simulator-disclosure",
  "egress-inspect-btn",
  "egress-inspection-drawer",
  "egress-journal-conn-filter",
  "egress-journal-scope-count",
  "egress-killswitch-recent-item",
  "egress-killswitch-recent-list",
  "egress-killswitch-recent-section",
  "egress-killswitch-recent-summary",
  "egress-killswitch-toggle-recent",
  "egress-kpi-active-grants",
  "egress-kpi-active-policies",
  "egress-kpi-denied-drops",
  "egress-kpi-pending-reviews",
  "egress-live-revoke-btn",
  "egress-live-simulator",
  "egress-mediator-latency",
  "egress-mediator-pinned-ip-badge",
  "egress-mediator-ssrf-badge",
  "egress-no-operations-available",
  "egress-open-full-simulator",
  "egress-open-wizard",
  "egress-panel-allowed-tile",
  "egress-panel-blocked-tile",
  "egress-panel-chart-caption",
  "egress-panel-coverage-notice",
  "egress-panel-grants-tile",
  "egress-panel-grants-unavailable",
  "egress-panel-grants-value",
  "egress-panel-killswitch-tile",
  "egress-panel-killswitch-unavailable",
  "egress-panel-killswitch-value",
  "egress-panel-tiles-grid",
  "egress-pending-approve-btn",
  "egress-pending-card",
  "egress-pending-inspect-btn",
  "egress-pending-keep-denied-btn",
  "egress-pending-load-more-btn",
  "egress-pending-panel",
  "egress-pending-row-busy",
  "egress-pending-row-error",
  "egress-pending-search",
  "egress-poles-nav",
  "egress-policy-actions-menu",
  "egress-policy-card",
  "egress-remote-tools-badges",
  "egress-revocation-stepper",
  "egress-revocations-read-unavailable",
  "egress-revoke-btn",
  "egress-revoke-destinations-unavailable",
  "egress-revoke-dialog",
  "egress-revoke-error",
  "egress-revoke-reload-destinations-btn",
  "egress-revoke-reload-failed-status",
  "egress-revoke-revision-changed",
  "egress-revoke-target-summary",
  "egress-revoke-uncertain-notice",
  "egress-sensor-last-observation",
  "egress-sim-error",
  "egress-sim-evaluated-scope",
  "egress-sim-form",
  "egress-sim-host-error",
  "egress-sim-host-input",
  "egress-sim-load-more-sessions",
  "egress-sim-port-error",
  "egress-sim-port-input",
  "egress-sim-protocol-select",
  "egress-sim-reason",
  "egress-sim-result",
  "egress-sim-retry-sessions",
  "egress-sim-select-org-scope-btn",
  "egress-sim-session-select",
  "egress-sim-session-stale",
  "egress-sim-sessions-source-status",
  "egress-sim-ssrf-badge",
  "egress-sim-submit-btn",
  "egress-sim-submit-error",
  "egress-sim-verdict-badge",
  "egress-summary-kpi-grid",
  "egress-summary-retry-btn",
  "egress-summary-scope-note",
  "egress-tab-error-alert",
  "egress-tab-retry-btn",
  "egress-tab-stale-notice",
  "egress-tabs-list",
  "egress-temp-grant-no-unitary-revoke",
  "egress-tls-opaque-badge",
  "egress-toggle-expand",
  "egress-view",
  "egress-wizard-add-dest",
  "egress-wizard-ai-explain-btn",
  "egress-wizard-ai-proposal",
  "egress-wizard-ai-validation-badge",
  "egress-wizard-apply-ai-btn",
  "egress-wizard-back-btn",
  "egress-wizard-bulk-apply",
  "egress-wizard-bulk-input",
  "egress-wizard-bulk-issues",
  "egress-wizard-bulk-panel",
  "egress-wizard-bulk-reopen-fix",
  "egress-wizard-bulk-toggle",
  "egress-wizard-cancel-btn",
  "egress-wizard-clear-all",
  "egress-wizard-clear-filter-btn",
  "egress-wizard-clear-saved-draft-btn",
  "egress-wizard-confirm-btn",
  "egress-wizard-conflicts",
  "egress-wizard-dest-filter",
  "egress-wizard-diff-stale-warning",
  "egress-wizard-discard-cancel",
  "egress-wizard-discard-confirm",
  "egress-wizard-discard-confirm-btn",
  "egress-wizard-discard-distinct-notice",
  "egress-wizard-discard-resumed-notice",
  "egress-wizard-draft-capacity",
  "egress-wizard-draft-filter-empty",
  "egress-wizard-existing-policy-notice",
  "egress-wizard-explain-engine-hint",
  "egress-wizard-explain-error",
  "egress-wizard-footer-summary",
  "egress-wizard-host-combobox",
  "egress-wizard-host-error",
  "egress-wizard-inline-error",
  "egress-wizard-intent-banner",
  "egress-wizard-load-more-sessions",
  "egress-wizard-modal",
  "egress-wizard-next-btn",
  "egress-wizard-operation-kind",
  "egress-wizard-port-error",
  "egress-wizard-port-input",
  "egress-wizard-port-label",
  "egress-wizard-preset-undo-banner",
  "egress-wizard-preset-undo-btn",
  "egress-wizard-resume-draft-btn",
  "egress-wizard-retry-sessions",
  "egress-wizard-revision-drift",
  "egress-wizard-revoking-policy-notice",
  "egress-wizard-save-draft-close",
  "egress-wizard-saved-draft-banner",
  "egress-wizard-scope-select",
  "egress-wizard-session-combobox",
  "egress-wizard-session-error",
  "egress-wizard-sessions-source-status",
  "egress-wizard-sim-error",
  "egress-wizard-sim-summary",
  "egress-wizard-simulate-btn",
  "egress-wizard-simulating-status",
  "egress-wizard-step-1",
  "egress-wizard-step-2",
  "egress-wizard-step-3",
  "egress-wizard-step3-added-pill",
  "egress-wizard-step3-empty-effect",
  "egress-wizard-step3-kept-pill",
  "egress-wizard-step3-removed-pill",
  "egress-wizard-step3-revision",
  "egress-wizard-step3-target",
  "egress-wizard-step3-ttl",
  "egress-wizard-ttl-select",
  "egress-wizard-zero-host-presets-note",
  "enterprise-governance-storage-unavailable",
  "ephemeral-destruction-proof",
  "ephemeral-inspect-missing-back-btn",
  "ephemeral-inspect-missing-notice",
  "ephemeral-inspection-environment",
  "ephemeral-isolation-badges",
  "ephemeral-kill-inline-error",
  "ephemeral-kill-reason-input",
  "ephemeral-kill-submitted-summary",
  "ephemeral-kill-target-summary",
  "ephemeral-kpi-active",
  "ephemeral-kpi-awaiting",
  "ephemeral-kpi-destroyed",
  "ephemeral-kpi-residual",
  "ephemeral-kpi-residual-label",
  "ephemeral-lifecycle-stepper",
  "ephemeral-progress-fill",
  "ephemeral-reset-filters-btn",
  "ephemeral-sandbox-approve-btn",
  "ephemeral-sandbox-card",
  "ephemeral-sandbox-inspect-btn",
  "ephemeral-sandbox-inspection-drawer",
  "ephemeral-sandbox-kill-btn",
  "ephemeral-sandbox-kill-dialog",
  "ephemeral-sandboxes-empty",
  "ephemeral-sandboxes-error",
  "ephemeral-sandboxes-kpis",
  "ephemeral-sandboxes-refresh-btn",
  "ephemeral-sandboxes-section",
  "ephemeral-workspace-badge",
  "ephemeral-workspace-filter-bar",
  "ephemeral-ws-filter-all",
  "ephemeral-ws-kill-switch-btn",
  "fleet-page-next",
  "fleet-page-prev",
  "fleet-pagination",
  "header-brand-btn",
  "header-brand-static",
  "header-context-expiring",
  "header-context-mode",
  "header-health-pill",
  "header-identity-dropdown-content",
  "header-identity-trigger",
  "header-lang-toggle",
  "header-open-contexts",
  "header-ops-utilities",
  "header-palette-btn",
  "header-palette-shortcut",
  "header-signout-btn",
  "header-suite-utilities",
  "header-theme-toggle",
  "header-tour-btn",
  "health-capabilities-scope-note",
  "health-diagnostic-dialog",
  "health-identity-copy-btn",
  "health-identity-summary",
  "health-refresh-btn",
  "health-status-announcement",
  "identity-context-ttl",
  "identity-menu-health-btn",
  "identity-menu-lang-toggle",
  "identity-menu-palette-btn",
  "identity-menu-refresh-btn",
  "identity-menu-signout-btn",
  "identity-menu-theme-toggle",
  "identity-menu-tour-btn",
  "journal-clear-scope-btn",
  "journal-drawer-source-provenance",
  "journal-empty-refresh-btn",
  "journal-empty-reset-filters",
  "journal-event-lookup-dismiss",
  "journal-event-lookup-notice",
  "journal-event-lookup-retry",
  "journal-export-csv",
  "journal-export-disabled-reason",
  "journal-export-md",
  "journal-export-menu",
  "journal-export-scope",
  "journal-inspect-btn",
  "journal-inspection-drawer",
  "journal-limit-btn",
  "journal-live-announcement",
  "journal-live-badge",
  "journal-live-counter",
  "journal-live-reason",
  "journal-live-reconnect",
  "journal-live-stale-warning",
  "journal-load-older",
  "journal-newest",
  "journal-reset-filters-btn",
  "journal-restart-live",
  "journal-row-actor",
  "journal-scope-banner",
  "journal-search-help",
  "journal-search-input",
  "journal-shown-count",
  "journal-trends-evaluated-at",
  "journal-trends-evaluated-utc",
  "journal-trends-freshness",
  "journal-trends-scope-note",
  "journal-trends-show-details",
  "journal-trends-zero-summary",
  "journal-view",
  "journal-workspace-badge",
  "journal-workspace-filter-bar",
  "journal-ws-filter-all",
  "login-lang-toggle",
  "login-local-toggle",
  "login-sso-btn",
  "login-sso-retry",
  "login-theme-toggle",
  "login-token-input",
  "login-token-submit",
  "m321-approval-open-journal",
  "m321-approval-select-checkbox",
  "m321-approvals-batch-approve",
  "m321-approvals-batch-bar",
  "m321-approvals-batch-reason",
  "m321-approvals-batch-reject",
  "m321-approvals-batch-ttl",
  "m321-approvals-egress-panel",
  "m321-approvals-search",
  "m321-approvals-select-all",
  "m321-approvals-tab-critical",
  "m321-approvals-tab-egress",
  "m321-approvals-tab-suite",
  "m321-approvals-tabs",
  "m321-approvals-urgent-filter",
  "m321-egress-drawer-bridges",
  "m321-egress-drawer-open-journal",
  "m321-egress-drawer-replay-sim",
  "m321-egress-grants-search",
  "m321-egress-request-card",
  "m321-egress-revoke-parent-btn",
  "m321-egress-sim-allow-host-btn",
  "m321-egress-wizard-fast-apply",
  "m321-emergency-contain-drawer",
  "m321-emergency-contain-receipt",
  "m321-emergency-contain-submit",
  "m321-emergency-cut-sessions",
  "m321-emergency-cut-workspace",
  "m321-emergency-mfa-box",
  "m321-emergency-mfa-input",
  "m321-emergency-mfa-submit",
  "m321-emergency-reason",
  "m321-emergency-revoke-egress",
  "m321-emergency-target-id",
  "m321-emergency-target-kind",
  "m321-idp-group-input",
  "m321-idp-preview-btn",
  "m321-idp-preview-result",
  "m321-journal-drawer-bridges",
  "m321-journal-drawer-egress",
  "m321-journal-drawer-limit",
  "m321-journal-drawer-simulator",
  "m321-journal-integrity-result",
  "m321-journal-server-q",
  "m321-journal-server-results",
  "m321-journal-server-search",
  "m321-journal-server-submit",
  "m321-journal-server-trace",
  "m321-journal-server-ws",
  "m321-journal-verify-integrity",
  "m321-models-search",
  "m321-onboarding-providers-btn",
  "m321-open-config-from-build",
  "m321-open-config-from-diag",
  "m321-overview-emergency-contain-btn",
  "m321-personal-blocks-panel",
  "m321-personal-request-host",
  "m321-personal-request-reason",
  "m321-personal-request-submit",
  "m321-personal-tab-blocks",
  "m321-policy-clean-obsolete",
  "m321-policy-sync-all-aifm",
  "m321-provider-templates",
  "m321-provision-idp-group",
  "m321-provision-name",
  "m321-provision-profile",
  "m321-provision-slug",
  "m321-ps-wizard-quick-launch",
  "m321-revoke-confirm",
  "m321-revoke-mfa-box",
  "m321-revoke-mfa-input",
  "m321-revoke-mfa-submit",
  "m321-revoke-reason",
  "m321-revoke-receipt",
  "m321-revoke-submit",
  "m321-revoke-target",
  "m321-sandbox-inline-approve",
  "m321-session-fast-launch-btn",
  "m321-simulator-allow-host-btn",
  "m321-simulator-history",
  "m321-simulator-presets",
  "m321-suite-inbox-panel",
  "m321-suite-provision-modal",
  "m321-suite-provision-receipt",
  "m321-suite-provision-submit",
  "m321-suite-return-banner",
  "m321-suite-return-cta",
  "m321-suite-revoke-modal",
  "m321-supervision-drawer-bridges",
  "m321-supervision-open-config",
  "m321-supervision-open-journal",
  "m321-usage-apply-filters",
  "m321-usage-export-csv",
  "m321-usage-export-json",
  "m321-usage-server-filters",
  "m321-usage-trace-filter",
  "m321-usage-ws-filter",
  "m321-users-emergency-revoke-btn",
  "m321-users-idp-preview",
  "m321-users-open-journal-btn",
  "m321-users-role-profiles",
  "m321-workspaces-provision-btn",
  "m321-ws-bulk-bar",
  "m321-ws-bulk-pause",
  "m321-ws-bulk-sync",
  "m321-ws-drawer-open-unleash",
  "m321-ws-status-filters",
  "manual-revision-error",
  "manual-revision-label",
  "manual-target-error",
  "manual-target-label",
  "mobile-health-btn",
  "mobile-lang-toggle",
  "mobile-menu-open",
  "mobile-nav-drawer",
  "mobile-nav-footer",
  "mobile-palette-btn",
  "mobile-refresh-btn",
  "mobile-theme-toggle",
  "mobile-tour-btn",
  "models-empty-state",
  "models-error-retry-btn",
  "models-error-state",
  "models-mixed-catalog-notice",
  "models-retry-btn",
  "models-source-badge",
  "models-source-meta",
  "models-stale-banner",
  "models-truncated-alert",
  "nav-admin-dropdown-content",
  "nav-admin-menu",
  "nav-admin-storage-note",
  "nav-refresh-btn",
  "onboarding-dismiss",
  "onboarding-guide",
  "onboarding-mobile-progress",
  "onboarding-mobile-toggle",
  "onboarding-start-tour",
  "onboarding-step-sessions",
  "onboarding-steps-grid",
  "open-action-simulator",
  "overview-attention-has-more",
  "overview-budget-banner",
  "overview-egress-grants-truncated",
  "overview-egress-truncated",
  "overview-error-fallback",
  "overview-error-retry-btn",
  "overview-fleet-empty-groups",
  "overview-fleet-toggle",
  "overview-freshness-details",
  "overview-freshness-strip",
  "overview-freshness-toggle",
  "overview-kpi-grid",
  "overview-open-egress-btn",
  "overview-open-journal-btn",
  "overview-open-workspaces-btn",
  "overview-operator-retry-btn",
  "overview-runtime-inventory-unknown",
  "overview-stale-fallback-banner",
  "overview-stale-retry-btn",
  "overview-telemetry-partial",
  "overview-unavailable-sections",
  "overview-usage",
  "overview-usage-method-toggle",
  "overview-verdicts-truncated",
  "overview-workers-scope-details",
  "ovpt-app-switcher-menu",
  "ovpt-app-switcher-pending-badge",
  "ovpt-app-switcher-trigger",
  "ovpt-auth-gate",
  "ovpt-guided-tour",
  "ovpt-suite-open-inbox-btn",
  "ovpt-suite-portal-link",
  "ovpt-tour-body",
  "ovpt-tour-close",
  "ovpt-tour-hint",
  "ovpt-tour-next",
  "ovpt-tour-popover",
  "ovpt-tour-prev",
  "ovpt-tour-skip",
  "ovpt-tour-spotlight",
  "ovpt-tour-step-badge",
  "ovpt-tour-title",
  "palette-count-bar",
  "palette-more-indicator",
  "palette-search-input",
  "palette-status",
  "persistent-session-card",
  "persistent-session-wizard",
  "persistent-sessions-section",
  "persistent-unleash-workspaces-card",
  "persistent-unleash-workspaces-disabled",
  "persistent-unleash-workspaces-empty",
  "persistent-workspace-data-badge",
  "persistent-workspace-unassigned-badge",
  "personal-other-load-more",
  "personal-other-status",
  "personal-other-workspaces",
  "personal-sessions-panel",
  "personal-tab-sessions",
  "personal-tab-workspace",
  "personal-welcome-banner",
  "personal-workspaces-tabs",
  "policies-admin-view",
  "policies-readonly-banner",
  "policies-refresh-btn",
  "policy-allowed-models-count",
  "policy-allowed-models-limit-notice",
  "policy-apply-server-btn",
  "policy-autosync-option-badge",
  "policy-confirm-missing-default",
  "policy-default-model-missing",
  "policy-default-model-select",
  "policy-dirty-badge",
  "policy-discard-confirm",
  "policy-form-card",
  "policy-idle-sleep-select",
  "policy-load-error",
  "policy-missing-allowed-models",
  "policy-models-empty-notice",
  "policy-models-error",
  "policy-models-retry-btn",
  "policy-models-truncated-notice",
  "policy-reset-draft-btn",
  "policy-restricted-models-section",
  "policy-retry-btn",
  "policy-save-btn",
  "policy-save-error",
  "policy-scope-note",
  "policy-server-updated-banner",
  "policy-simulator-workspace",
  "policy-stale-banner",
  "policy-stale-retry-btn",
  "policy-storage-badge",
  "policy-storage-number-input",
  "policy-storage-slider",
  "policy-sync-capability-notice",
  "policy-timestamp-meta",
  "policy-workspaces-empty",
  "policy-workspaces-error",
  "policy-workspaces-error-retry-btn",
  "policy-workspaces-loading",
  "policy-workspaces-retry-btn",
  "policy-workspaces-stale-banner",
  "policy-workspaces-sync-card",
  "primary-nav",
  "provider-api-key-error",
  "provider-cancel-btn",
  "provider-disable-confirm",
  "provider-discard-confirm",
  "provider-editor-dialog",
  "provider-endpoint-error",
  "provider-form-error",
  "provider-id-error",
  "provider-name-bytes",
  "provider-name-error",
  "provider-save-btn",
  "provider-secret-ref-error",
  "provider-validation-summary",
  "providers-add-btn",
  "providers-admin-view",
  "providers-deeplink-notice",
  "providers-empty-state",
  "providers-error-retry-btn",
  "providers-last-read",
  "providers-list-card",
  "providers-models-card",
  "providers-readonly-banner",
  "providers-refresh-btn",
  "providers-retry-btn",
  "providers-stale-banner",
  "ps-active-more-btn",
  "ps-attach-btn",
  "ps-busy-status",
  "ps-card-resources",
  "ps-checkpoint-btn",
  "ps-detach-btn",
  "ps-emergency-stop-btn",
  "ps-exec-error",
  "ps-exec-input",
  "ps-exec-submit",
  "ps-history-next-btn",
  "ps-history-prev-btn",
  "ps-inspect-btn",
  "ps-inspection-drawer",
  "ps-last-checkpoint-panel",
  "ps-last-exec-panel",
  "ps-load-error",
  "ps-open-wizard-btn",
  "ps-page-error",
  "ps-page-retry-btn",
  "ps-page-scope",
  "ps-pagination-bar",
  "ps-revoke-dialog",
  "ps-revoke-reason-input",
  "ps-revoke-remove-volume",
  "ps-revoke-submitted-summary",
  "ps-revoke-target-summary",
  "ps-search-clear-btn",
  "ps-search-empty",
  "ps-search-empty-clear-btn",
  "ps-search-input",
  "ps-stop-btn",
  "ps-stop-dialog",
  "ps-stop-target-summary",
  "ps-wizard-cpu-select",
  "ps-wizard-idle-select",
  "ps-wizard-image-combobox",
  "ps-wizard-image-error",
  "ps-wizard-inline-error",
  "ps-wizard-launch-btn",
  "ps-wizard-next-btn",
  "ps-wizard-pids-select",
  "ps-wizard-quotas-help",
  "ps-wizard-ram-select",
  "ps-wizard-step-1",
  "ps-wizard-step-2",
  "ps-wizard-step-3",
  "ps-wizard-step-heading",
  "ps-wizard-step-status",
  "ps-wizard-ttl-select",
  "pw-data-workspace-filter-bar",
  "pw-data-workspace-kill-switch-btn",
  "pw-empty-refresh-btn",
  "pw-inspection-drawer",
  "pw-kill-dialog",
  "pw-kill-reason-input",
  "pw-kill-remove-volume",
  "pw-kill-submitted-summary",
  "pw-load-error",
  "pw-pause-dialog",
  "pw-ws-filter-all",
  "pw-ws-filter-empty",
  "pw-ws-filter-reset-btn",
  "pw-ws-filter-unassigned",
  "quick-mode-switch-btn",
  "quota-memory-exact-bytes",
  "quota-memory-exact-toggle",
  "quota-refresh-status",
  "read-budget-banner",
  "read-budget-operator-retry",
  "route-not-found",
  "route-not-found-home",
  "service-versions-table",
  "session-advanced-toggle",
  "session-channel-journal-btn",
  "session-conv-close-notice",
  "session-conv-error",
  "session-conv-expired-notice",
  "session-conv-expired-reread-btn",
  "session-conv-not-offered",
  "session-conv-observed-at",
  "session-conv-refresh-btn",
  "session-emergency-stop-btn",
  "session-instruction-destination",
  "session-instruction-error",
  "session-instruction-input",
  "session-launch-btn",
  "session-launch-reconcile-badge",
  "session-launch-stepper",
  "session-manual-revision-input",
  "session-manual-target-input",
  "session-message-history",
  "session-message-history-item",
  "session-message-receipt-status",
  "session-message-reread-btn",
  "session-message-unknown-warning",
  "session-pending-launch-notice",
  "session-prepare-btn",
  "session-prepare-expired-badge",
  "session-prepare-expired-notice",
  "session-prepare-switch-context-btn",
  "session-prepare-unavailable-notice",
  "session-resume-op-input",
  "session-resume-prep-btn",
  "session-resume-prep-error",
  "session-resume-prep-section",
  "session-send-instruction-btn",
  "session-stop-dialog",
  "session-stop-uncertain-notice",
  "session-target-combobox",
  "session-target-conv-summary",
  "session-target-conv-unavailable",
  "session-targets-empty-guide",
  "session-targets-error",
  "session-targets-more",
  "session-targets-unavailable-guide",
  "sessions-admin-family-tabs",
  "sessions-empty-desc",
  "sessions-empty-guide",
  "sessions-empty-howto",
  "sessions-empty-howto-heading",
  "sessions-empty-ps-wizard-btn",
  "sessions-empty-readonly-guide",
  "sessions-header-subtitle",
  "sessions-header-switch-context-btn",
  "sessions-load-error",
  "sessions-personal-launch-content",
  "sessions-personal-launch-disclosure",
  "sessions-personal-launch-hint",
  "sessions-personal-launch-toggle",
  "sessions-resources-error",
  "sessions-resources-next",
  "sessions-resources-prev",
  "sessions-switch-personal-btn",
  "sessions-view",
  "sessions-workers-expand-btn",
  "sessions-workers-open-supervision-btn",
  "sessions-workers-scope",
  "sessions-workers-summary",
  "simulator-action-kind",
  "simulator-ai-explain-btn",
  "simulator-ai-result",
  "simulator-apply-to-egress-btn",
  "simulator-empty-result",
  "simulator-error",
  "simulator-isolation-select",
  "simulator-live-status",
  "simulator-result",
  "simulator-result-summary",
  "simulator-run-btn",
  "simulator-target-combobox",
  "simulator-target-input",
  "simulator-trace-details",
  "simulator-triggered-rule",
  "simulator-unknown-action-warning",
  "simulator-validation-errors",
  "simulator-validation-warnings",
  "skip-to-main",
  "sso-renewing-banner",
  "storage-unavailable-config-btn",
  "storage-unavailable-return-btn",
  "supervision-brokers-partial",
  "supervision-budget-banner",
  "supervision-budget-resume",
  "supervision-cadence-group",
  "supervision-cadence-paused",
  "supervision-drawer-entity-fields",
  "supervision-goto-sessions",
  "supervision-inspection-drawer",
  "supervision-manual-refresh",
  "supervision-posture-guide",
  "supervision-reset-filters-btn",
  "supervision-retry-btn",
  "supervision-search-input",
  "supervision-search-scope",
  "supervision-tab-brokers",
  "supervision-tab-resources",
  "supervision-tab-workers",
  "supervision-url-detail-clear",
  "supervision-url-detail-missing",
  "supervision-view",
  "supervision-worker-open-journal",
  "toast-region",
  "usage-allocations-retry",
  "usage-allocations-status",
  "usage-error-banner",
  "usage-expired-cursor-reset",
  "usage-page-indicator",
  "usage-page-size",
  "usage-pagination-nav",
  "usage-sort-scope-note",
  "usage-view",
  "usage-worker-ref",
  "user-workspace-empty",
  "user-workspace-hero",
  "user-workspaces-intro",
  "user-workspaces-view",
  "users-account-status",
  "users-active-server-query",
  "users-caps-details",
  "users-caps-empty",
  "users-caps-list",
  "users-confirm-remove-all-back",
  "users-confirm-remove-all-panel",
  "users-confirm-remove-all-submit",
  "users-conflict-rebase-draft",
  "users-conflict-reset-draft",
  "users-context-refresh-notice",
  "users-edit-btn",
  "users-edit-diff-summary",
  "users-edit-problems",
  "users-edit-removes-all-warning",
  "users-edit-save-error",
  "users-edit-uncertain-notice",
  "users-expired-cursor-notice",
  "users-expired-cursor-reset",
  "users-membership-status",
  "users-next-page",
  "users-page-counts-scope",
  "users-page-indicator",
  "users-prev-page",
  "users-search-constraints",
  "users-search-group",
  "users-search-hint",
  "users-search-input",
  "users-server-search-btn",
  "users-uncertain-banner",
  "users-uncertain-dismiss-btn",
  "users-uncertain-reconcile-status",
  "users-uncertain-reload-btn",
  "users-view",
  "verdict-distribution-layout",
  "view-error-dismiss-btn",
  "view-error-retry-btn",
  "workspace-busy-notice",
  "workspace-create-open-unleash-btn",
  "workspace-detail-busy-notice",
  "workspace-detail-card",
  "workspace-detail-inspect-btn",
  "workspace-detail-kill-btn",
  "workspace-detail-open-btn",
  "workspace-detail-pause-btn",
  "workspace-detail-skills-status",
  "workspace-expired-notice",
  "workspace-inspection-drawer",
  "workspace-launch-back-btn",
  "workspace-launch-error",
  "workspace-launch-retry-btn",
  "workspace-launch-status",
  "workspace-launch-view",
  "workspace-not-found-back-btn",
  "workspace-not-found-banner",
  "workspace-open-unleash-btn",
  "workspace-pause-btn",
  "workspace-service-unavailable",
  "workspace-skills-status-badge",
  "workspace-sync-skills-btn",
  "workspace-wake-role-notice",
  "workspaces-clear-filter-btn",
  "workspaces-filter-count",
  "workspaces-filter-empty",
  "workspaces-load-error",
  "workspaces-search-input",
  "workspaces-stale-banner",
  "workspaces-tab-fleet",
  "workspaces-tab-sessions",
  "ws-kill-dialog",
  "ws-kill-reason-input",
  "ws-kill-remove-volume",
  "ws-pause-dialog"
];

const FROZEN_DYNAMIC_TESTIDS = [
  "\"journal-count-\" + (outcome ?? \"none\")",
  "${dataTestId}-crypto-proof",
  "${testId}-menu",
  "${testId}-option-${entry.code}",
  "approvals-ws-filter-${opt.slug ?? opt.id}",
  "config-provenance-${entry.axis}-${entry.key}",
  "context-card-${ctx.mode}",
  "context-enter-${ctx.mode}",
  "context-resume-${ctx.mode}",
  "dataTestId ? `${dataTestId}-busy-status` : undefined",
  "dataTestId ? `${dataTestId}-cancel` : undefined",
  "dataTestId ? `${dataTestId}-confirm` : undefined",
  "dataTestId ? `${dataTestId}-custom` : undefined",
  "dataTestId ? `${dataTestId}-option-${opt.value}` : undefined",
  "dataTestId ? `${dataTestId}-panel` : undefined",
  "dataTestId ? `${dataTestId}-search` : undefined",
  "editorConflict.phase === \"member_missing\"\n                    ? \"users-edit-conflict-missing\"\n                    : \"users-edit-conflict-panel\"",
  "egress-${mode}-empty-load-more-btn",
  "egress-${mode}-empty-refresh-btn",
  "egress-${mode}-filter-${st}",
  "egress-${mode}-inspect-btn",
  "egress-${mode}-load-more-btn",
  "egress-${mode}-loaded-at",
  "egress-${mode}-partial-load-more-btn",
  "egress-${mode}-refresh-btn",
  "egress-${mode}-row",
  "egress-${mode}-search",
  "egress-${mode}-snapshot-bar",
  "egress-${mode}-table",
  "egress-journal-outcome-${out}",
  "egress-pole-${pole.id}",
  "egress-preset-${preset.id}",
  "egress-preset-${preset.id}-hosts",
  "egress-preset-${preset.id}-ttl",
  "egress-proto-${proto}",
  "egress-starter-${starter.id}",
  "egress-starter-${starter.id}-ttl",
  "egress-wizard-remove-dest-${idx}",
  "egress-wizard-stepper-${st.num}",
  "ephemeral-filter-${tab.id}",
  "ephemeral-ws-filter-${opt.slug ?? opt.id}",
  "id",
  "identity-menu-lang-option-${entry.code}",
  "isStorageUnavailableError(policyError)\n                  ? \"policy-storage-unavailable-alert\"\n                  : \"policy-error-alert\"",
  "isStorageUnavailableError(providersError)\n                  ? \"providers-storage-unavailable-alert\"\n                  : \"providers-error-state\"",
  "journal-filter-${key}",
  "journal-trend-${win}",
  "journal-ws-filter-${opt.slug ?? opt.id}",
  "m321-egress-quick-allow-15m-${attempt.attempt_id}",
  "m321-egress-quick-allow-1h-${attempt.attempt_id}",
  "m321-model-default-${model.id}",
  "m321-model-toggle-${model.id}",
  "m321-personal-block-${block.id}",
  "m321-personal-req-${req.request_id}",
  "m321-personal-request-open-${block.id}",
  "m321-provider-rotate-${rec.id}",
  "m321-provider-tpl-${tpl.id}",
  "m321-role-profile-${profile.id}",
  "m321-sim-preset-${preset.id}",
  "m321-sim-replay-${item.id}",
  "m321-suite-approve-next-${sItem.id}",
  "m321-suite-inbox-item-${sItem.id}",
  "m321-suite-reject-next-${sItem.id}",
  "m321-usage-open-journal-${alloc.attempt_id}",
  "m321-usage-open-supervision-${alloc.attempt_id}",
  "m321-usage-period-${p}",
  "m321-ws-filter-${pill.id}",
  "m321-ws-select-${ws.workspace_id}",
  "mode === \"denied\"\n                                  ? \"egress-denied-request-rule-btn\"\n                                  : \"m321-egress-journal-allow-btn\"",
  "mode === \"grants\" ? \"egress-grant-card\" : \"egress-revocation-card\"",
  "mode === \"grants\" ? \"egress-grants-panel\" : \"egress-revocations-panel\"",
  "mode === \"journal\" ? \"egress-attempts-panel\" : \"egress-denied-panel\"",
  "model-caps-undeclared-${model.id}",
  "model-card-${model.id}",
  "model-context-${model.id}",
  "model-policy-${model.id}",
  "model-source-${model.id}",
  "model-status-${model.id}",
  "nav-${item.id}",
  "nav-admin-${item.id}",
  "overview-period-${win}",
  "ovpt-suite-app-${app.id}",
  "ovpt-suite-app-pending-${app.id}",
  "palette-action-${item.id}",
  "personal-other-card-${idx}",
  "policy-missing-model-${id}",
  "policy-model-checkbox-${m.id}",
  "policy-remove-missing-model-${id}",
  "policy-storage-preset-${preset}",
  "policy-sync-skills-btn-${ws.workspace_id}",
  "policy-sync-status-${ws.workspace_id}",
  "policy-ws-row-${ws.workspace_id}",
  "policy-ws-state-${ws.workspace_id}",
  "provider-edit-${rec.id}",
  "provider-health-${rec.id}",
  "provider-row-${rec.id}",
  "provider-toggling-${rec.id}",
  "pw-inspect-${ws.workspace_id}",
  "pw-kill-${ws.workspace_id}",
  "pw-open-ui-${ws.workspace_id}",
  "pw-open-unavailable-${ws.workspace_id}",
  "pw-pause-${ws.workspace_id}",
  "pw-row-${ws.workspace_id}",
  "pw-ws-filter-${opt.slug ?? opt.id}",
  "sessions-family-tab-${tab.id}",
  "step.testId",
  "summary ? \"egress-summary-stale-alert\" : \"egress-summary-error-alert\"",
  "supervision-cadence-${ms}",
  "supervision-freshness-${source}",
  "supervision-more-${source}",
  "switch-context-${ctx.mode}",
  "tab.testId",
  "this.props.compact ? \"modal-error-boundary\" : \"view-error-boundary\"",
  "users-filter-${k}",
  "worker-journal-btn-${w.worker_id}",
  "workspace-launch-${ws.workspace_id}",
  "workspace-launch-step-${item.id}",
  "workspace-row-inspect-${ws.workspace_id}",
  "workspace-row-kill-${ws.workspace_id}",
  "workspace-row-pause-${ws.workspace_id}",
  "workspace-row-sync-${ws.workspace_id}"
];

// Verified mutually-exclusive same-file render branches (0 simultaneous DOM collision).
const ALLOWED_MUTUALLY_EXCLUSIVE_SAME_FILE_DUPLICATES = new Set([
  "contexts-load-error",
  "egress-sim-retry-sessions",
  "egress-wizard-retry-sessions",
  "ps-wizard-step-heading",
  "simulator-run-btn",
  "usage-page-indicator",
  "workspace-service-unavailable",
]);

const STATIC_PII_LITERAL_RE = /(@[a-z0-9.-]+\.[a-z]{2,}|eyJ[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9]{10,}|ghp_[A-Za-z0-9]{10,}|bearer\s+)/i;
const DYNAMIC_PII_EXPR_RE = /\b(email|mail|password|passwd|secret|token|credential|cookie|jwt|bearer|authorization|apiKey|api_key|phone|ssn|displayName|operatorName|userName|username|subject|rawValue)\b/i;
const KEBAB_STATIC_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function walkTsx(dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === ".git") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walkTsx(full, acc);
    else if (/\.(tsx|jsx)$/.test(full)) acc.push(full);
  }
  return acc;
}

function getJsxAttrs(node, sf) {
  const map = new Map();
  for (const prop of node.attributes.properties) {
    if (ts.isJsxAttribute(prop)) {
      map.set(prop.name.getText(sf), prop.initializer || true);
    }
  }
  return map;
}

function evalAttrValue(init, sf) {
  if (init === undefined || init === null) return null;
  if (init === true) return { value: "true", isDynamic: false };
  if (ts.isStringLiteral(init)) return { value: init.text, isDynamic: false };
  if (ts.isJsxExpression(init)) {
    const expr = init.expression;
    if (!expr) return null;
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return { value: expr.text, isDynamic: false };
    }
    if (ts.isTemplateExpression(expr)) {
      return { value: expr.getText(sf).slice(1, -1), isDynamic: true };
    }
    return { value: expr.getText(sf), isDynamic: true };
  }
  return { value: init.getText(sf), isDynamic: true };
}

function isInsideFunctionNamed(node, fnName) {
  let cur = node.parent;
  while (cur) {
    if (ts.isFunctionDeclaration(cur) && cur.name && cur.name.text === fnName) return true;
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name) && cur.name.text === fnName) return true;
    cur = cur.parent;
  }
  return false;
}

function findViewRootStarts(sf, rel) {
  const roots = new Set();
  if (!rel.startsWith("src/views/")) return roots;
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && /View$/.test(st.name.text) && st.body) {
      for (let i = st.body.statements.length - 1; i >= 0; i--) {
        const s = st.body.statements[i];
        if (ts.isReturnStatement(s) && s.expression) {
          let ex = s.expression;
          while (ts.isParenthesizedExpression(ex)) ex = ex.expression;
          if (ts.isJsxElement(ex)) {
            roots.add(ex.openingElement.getStart(sf));
            break;
          }
          if (ts.isJsxSelfClosingElement(ex)) {
            roots.add(ex.getStart(sf));
            break;
          }
        }
      }
    }
  }
  return roots;
}

function isAuditableElement(rel, node, sf, tag, map, viewRootStarts) {
  const roleEv = map.has("role") ? evalAttrValue(map.get("role"), sf) : null;
  const roleVal = roleEv ? roleEv.value : null;

  // M326-GUARD-043 dead component InfoTooltip excluded
  if (rel === "src/ui/RadixPrimitives.tsx" && isInsideFunctionNamed(node, "InfoTooltip")) return false;

  // Forwarded primitive roots are checked at every call site
  if (rel === "src/ui/Button.tsx" && tag === "button") return false;
  if (rel === "src/ui/Badge.tsx" && tag === "span") return false;
  if (rel === "src/ui/Dialog.tsx" && tag === "dialog") return false;
  if (rel === "src/ui/Dialog.tsx" && tag === "NativeDialog" && isInsideFunctionNamed(node, "ConfirmDialog")) return false;
  if (rel === "src/ui/InspectionDrawer.tsx" && tag === "NativeDialog") return false;
  if (rel === "src/ui/Combobox.tsx" && map.has("data-testid")) return false;
  if (rel === "src/ui/RadixPrimitives.tsx") {
    if (tag === "Switch.Root" && isInsideFunctionNamed(node, "ToggleSwitch")) return false;
    if (tag === "button" && isInsideFunctionNamed(node, "RadixSelect") && map.has("data-testid")) return false;
    if ((tag === "DropdownMenu.Content" || tag === "DropdownMenu.RadioItem") && isInsideFunctionNamed(node, "RadixSelect") && map.has("data-testid")) return false;
  }
  if (rel === "src/ui/Card.tsx" && tag === "button" && isInsideFunctionNamed(node, "KpiCard")) return false;
  if (rel === "src/ui/EmptyState.tsx") return false;
  if (rel === "src/ui/Skeleton.tsx") return false;
  if (rel === "src/ui/TechDetailsDrawer.tsx") {
    if (tag === "Button" && isInsideFunctionNamed(node, "CopyIdButton")) return false;
    if (tag === "button" && isInsideFunctionNamed(node, "TechDetailsButton")) return false;
    if (tag === "button" && isInsideFunctionNamed(node, "TechDetailsInline")) return false;
    if (tag === "CopyIdButton") return false;
    if (tag === "NativeDialog" && isInsideFunctionNamed(node, "TechDetailsButton")) return false;
  }
  if (rel === "src/components/egress/EgressCoveragePanel.tsx" && tag === "button" && isInsideFunctionNamed(node, "AlignedEgressKpiCard")) return false;

  if (["button", "a", "input", "textarea", "select", "form", "summary", "dialog"].includes(tag)) return true;
  if ([
    "Button",
    "CopyIdButton",
    "TechDetailsButton",
    "TechDetailsInline",
    "RadixSelect",
    "Combobox",
    "ToggleSwitch",
    "Tabs.Trigger",
    "Tabs.Content",
    "DropdownMenu.Content",
    "DropdownMenu.Item",
    "DropdownMenu.RadioItem",
    "NativeDialog",
    "ConfirmDialog",
    "InspectionDrawer",
    "Badge",
    "EmptyState",
    "TableSkeleton",
    "KpiGridSkeleton",
  ].includes(tag)) return true;
  if ((tag === "KpiCard" || tag === "AlignedEgressKpiCard") && map.has("onClick")) return true;
  if (rel === "src/ui/Toast.tsx" && tag === "div" && (roleVal === "region" || roleVal === "status" || (map.has("onMouseEnter") && map.has("onFocus")))) return true;
  if (roleVal) {
    if (["button", "tab", "tablist", "tabpanel", "switch", "checkbox", "combobox", "dialog", "alertdialog", "menu", "menuitem", "listbox", "option", "alert", "status", "progressbar"].includes(roleVal)) {
      return true;
    }
    if (roleVal.includes('"alert"')) return true;
  }
  if (["main", "nav", "header", "footer"].includes(tag)) return true;
  if (viewRootStarts.has(node.getStart(sf))) return true;
  return false;
}

function hasEffectiveTestId(tag, map, sf) {
  for (const attr of ["data-testid", "dataTestId", "testId", "ctaTestId"]) {
    if (map.has(attr)) {
      const ev = evalAttrValue(map.get(attr), sf);
      if (ev && ev.value && ev.value !== "undefined") return true;
    }
  }
  if (tag === "InspectionDrawer") return true;
  return false;
}

function scanFrontendAst() {
  const files = walkTsx(SRC_ROOT).sort();
  const missing = [];
  const staticMap = new Map();
  const dynamicSet = new Set();
  const piiViolations = [];
  const invalidKebab = [];
  let totalAuditable = 0;

  const skipForwardExprs = new Set(["dataTestId", "testId", "ctaTestId"]);
  const frozenStaticSet = new Set(FROZEN_STATIC_TESTIDS);

  for (const file of files) {
    const rel = relative(FRONT_ROOT, file).replaceAll("\\", "/");
    const code = readFileSync(file, "utf8");
    const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const viewRootStarts = findViewRootStarts(sf, rel);

    function visit(node) {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(sf);
        const map = getJsxAttrs(node, sf);
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

        for (const attr of ["data-testid", "dataTestId", "testId", "ctaTestId"]) {
          if (!map.has(attr)) continue;
          const ev = evalAttrValue(map.get(attr), sf);
          if (!ev || !ev.value || skipForwardExprs.has(ev.value.trim())) continue;

          if (!ev.isDynamic) {
            if (!staticMap.has(ev.value)) staticMap.set(ev.value, []);
            staticMap.get(ev.value).push({ file: rel, line, tag });
            if (STATIC_PII_LITERAL_RE.test(ev.value)) {
              piiViolations.push(`${rel}:${line} static "${ev.value}"`);
            }
            if (!frozenStaticSet.has(ev.value) && !KEBAB_STATIC_RE.test(ev.value)) {
              invalidKebab.push(`${rel}:${line} "${ev.value}"`);
            }
          } else {
            dynamicSet.add(ev.value);
            const exprs = [...ev.value.matchAll(/\$\{([^}]+)\}/g)].map((m) => m[1]);
            for (const ex of exprs.length > 0 ? exprs : [ev.value]) {
              if (DYNAMIC_PII_EXPR_RE.test(ex)) {
                piiViolations.push(`${rel}:${line} dynamic "${ev.value}" (expr: ${ex.trim()})`);
              }
            }
          }
        }

        if (isAuditableElement(rel, node, sf, tag, map, viewRootStarts)) {
          totalAuditable++;
          if (!hasEffectiveTestId(tag, map, sf)) {
            missing.push(`${rel}:${line} <${tag}>`);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);
  }

  return { totalAuditable, missing, staticMap, dynamicSet, piiViolations, invalidKebab };
}

const scan = scanFrontendAst();

test("M328: 100% data-testid coverage on all interactive elements, modals/drawers, badges, states and views", () => {
  assert.ok(scan.totalAuditable >= 900, `expected >= 900 auditable elements, got ${scan.totalAuditable}`);
  assert.deepEqual(
    scan.missing,
    [],
    `Found ${scan.missing.length} element(s) missing data-testid:\n  ${scan.missing.slice(0, 30).join("\n  ")}`,
  );
});

test("M328: 100% of FROZEN_EXISTING_TESTIDS preserved (zero renames, zero deletions)", () => {
  const missingStatic = FROZEN_STATIC_TESTIDS.filter((id) => !scan.staticMap.has(id));
  const missingDynamic = FROZEN_DYNAMIC_TESTIDS.filter((id) => !scan.dynamicSet.has(id));
  assert.deepEqual(missingStatic, [], `Frozen static testid(s) removed/renamed: ${missingStatic.join(", ")}`);
  assert.deepEqual(missingDynamic, [], `Frozen dynamic testid(s) removed/renamed: ${missingDynamic.join(", ")}`);
});

test("M328: zero PII/secret in data-testid and strict kebab-case for all new static IDs", () => {
  assert.deepEqual(scan.piiViolations, [], `PII/secret risk in data-testid: ${scan.piiViolations.join("; ")}`);
  assert.deepEqual(scan.invalidKebab, [], `Non-kebab-case data-testid: ${scan.invalidKebab.join("; ")}`);
});

test("M328: zero ambiguous static duplicate data-testid", () => {
  const ambiguous = [];
  for (const [id, occs] of scan.staticMap.entries()) {
    if (occs.length <= 1) continue;
    const files = new Set(occs.map((o) => o.file));
    if (files.size > 1 || !ALLOWED_MUTUALLY_EXCLUSIVE_SAME_FILE_DUPLICATES.has(id)) {
      ambiguous.push(`"${id}" x${occs.length} (${occs.map((o) => `${o.file}:${o.line}`).join(", ")})`);
    }
  }
  assert.deepEqual(ambiguous, [], `Ambiguous duplicate static data-testid(s):\n  ${ambiguous.join("\n  ")}`);
});


test("M328: zero GEMINI.md anti-patterns in active Playwright E2E and CI hermetic specs", () => {
  const dirs = [
    join(FRONT_ROOT, "tests", "ci-e2e-mocked"),
    join(FRONT_ROOT, "e2e"),
    join(FRONT_ROOT, "e2e", "helpers"),
  ];
  const violations = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith(".ts")) continue;
      const full = join(dir, entry);
      if (!statSync(full).isFile()) continue;
      const rel = relative(FRONT_ROOT, full).replaceAll("\\", "/");
      const code = readFileSync(full, "utf8");
      const sf = ts.createSourceFile(full, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      function visit(node) {
        if (ts.isCallExpression(node)) {
          const expr = node.expression;
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          if (ts.isPropertyAccessExpression(expr) && expr.name.text === "catch" && ts.isCallExpression(expr.expression)) {
            const inner = expr.expression.expression;
            if (ts.isPropertyAccessExpression(inner) && ["isVisible", "click"].includes(inner.name.text)) {
              violations.push(`${rel}:${line} ${inner.name.text}().catch`);
            }
          }
          const fnName = ts.isPropertyAccessExpression(expr) ? expr.name.text : ts.isIdentifier(expr) ? expr.text : null;
          if (fnName && /^_?safe_?click$/i.test(fnName)) {
            violations.push(`${rel}:${line} ${fnName}`);
          }
        }
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.LessThanToken) {
          if (/status/i.test(node.left.getText(sf)) && node.right.getText(sf).trim() === "500") {
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            violations.push(`${rel}:${line} status < 500`);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(sf);
    }
  }
  assert.deepEqual(violations, [], `Found GEMINI.md anti-pattern(s):\n  ${violations.join("\n  ")}`);
});
