import {
  Component,
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import {
  Activity,
  AlertTriangle,
  ArrowLeftRight,
  Check,
  CheckSquare,
  ChevronDown,
  Clock,
  Compass,
  Cpu,
  FileText,
  FolderKanban,
  Gauge,
  Globe,
  GlobeLock,
  Layers,
  LayoutDashboard,
  LogOut,
  Menu,
  Moon,
  OctagonX,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Shield,
  ShieldAlert,
  Sliders,
  Sun,
  Terminal,
  Users,
  UserX,
} from "lucide-react";
import { HumanApiClient, HumanApiError, HumanSuperseded } from "./human-api.ts";
import { HumanContractError, type HumanContext, type HumanIdentity } from "./human-model.ts";
import type { HumanCapabilitiesV1 } from "./capabilities-model.ts";
import { OidcSession, OidcSessionError } from "./oidc-session.ts";
import { formatControlMessageForLocale } from "./human-messages.ts";
import { can } from "./access-model.ts";
import { defaultViewForContext, navDestinations, type NavDestination } from "./nav-model.ts";
import {
  clearManualLogout,
  clearOidcAutoAttempted,
  clearSelectedContextId,
  consumeReturnTo,
  isAdminOnlyView,
  isDirectUnleashLaunchRoute,
  markManualLogout,
  navDestinationToView,
  parseRelativeUrl,
  parseRoute,
  readSelectedContextId,
  routeToPath,
  saveSelectedContextId,
  viewToNavDestination,
  type AppViewId,
  type ParsedRoute,
} from "./router.ts";
import { sessionLaunchAvailable } from "./session-launch-model.ts";
import {
  formatCount,
  formatDurationSeconds,
  humanTenantName,
  type Locale,
} from "./human-display.ts";
import { I18nProvider, useI18n } from "./i18n/index.tsx";
import { ToastProvider, useToast } from "./ui/Toast.tsx";
import { TooltipProvider, DropdownMenu } from "./ui/RadixPrimitives.tsx";
import { Button } from "./ui/Button.tsx";
import { Badge } from "./ui/Badge.tsx";
import { NativeDialog } from "./ui/Dialog.tsx";
import { TableSkeleton } from "./ui/Skeleton.tsx";
import { BrandMark } from "./components/BrandMark.tsx";
import { BuildIdentityPill } from "./components/BuildIdentityPill.tsx";
import { HealthStatusPill } from "./components/HealthStatusPill.tsx";
import { LanguageSelector } from "./components/LanguageSelector.tsx";
import { OvptAppSwitcher } from "./components/suite/OvptAppSwitcher.tsx";
import {
  OVPT_ALLOWED_APP_IDS,
  parseSuiteInboundContext,
  resolveOvptSuiteContext,
  type OvptAppId,
  type SuiteInboundContext,
} from "./components/suite/ovptSuiteContext.ts";
import { SuiteReturnBanner, type SuiteResolutionState } from "./components/SuiteReturnBanner.tsx";
import { EmergencyContainDrawer } from "./components/EmergencyContainDrawer.tsx";
import { SuiteProvisionWizardModal } from "./components/SuiteProvisionWizardModal.tsx";
import { SuiteEmergencyRevokeModal } from "./components/SuiteEmergencyRevokeModal.tsx";
import type { EmergencyContainInputV1 } from "./m321-suite-model.ts";
import { OvptGuidedTour } from "./components/tour/OvptGuidedTour.tsx";
import { AI_GUARD_TOUR_PRODUCT_KEY, buildAiGuardTourSteps } from "./components/tour/ai-guard-tour-steps.ts";
import { shouldAutoStartTour } from "./components/tour/tour-types.ts";
import type { PaletteAction } from "./components/CommandPaletteModal.tsx";
import type { EgressWizardInitialDraft } from "./components/EgressPolicyWizardModal.tsx";
import { LoginView, oidcMessageToNoticeCode, type LoginNoticeCode } from "./views/LoginView.tsx";
import { ContextsView, type InterruptedContextResume } from "./views/ContextsView.tsx";
import type { AttentionTarget } from "./views/SupervisionView.tsx";
import type { UsageNavigationState } from "./views/UsageView.tsx";
import { cn } from "./ui/cn.ts";
import { translateMessage } from "./i18n/locales/index.ts";

// UX-16 / AUI-1674 / AUI-3204: Factory that creates fresh React.lazy wrappers on retry so a transient
// dynamic import rejection is genuinely re-attempted rather than re-throwing a cached module rejection.
function createLazyViews() {
  return {
    OverviewView: lazy(() => import("./views/OverviewView.tsx").then((m) => ({ default: m.OverviewView }))),
    ApprovalsView: lazy(() => import("./views/ApprovalsView.tsx").then((m) => ({ default: m.ApprovalsView }))),
    EgressView: lazy(() => import("./views/EgressView.tsx").then((m) => ({ default: m.EgressView }))),
    SupervisionView: lazy(() => import("./views/SupervisionView.tsx").then((m) => ({ default: m.SupervisionView }))),
    JournalView: lazy(() => import("./views/JournalView.tsx").then((m) => ({ default: m.JournalView }))),
    UsersView: lazy(() => import("./views/UsersView.tsx").then((m) => ({ default: m.UsersView }))),
    UsageView: lazy(() => import("./views/UsageView.tsx").then((m) => ({ default: m.UsageView }))),
    ConfigurationView: lazy(() => import("./views/ConfigurationView.tsx").then((m) => ({ default: m.ConfigurationView }))),
    WorkspacesView: lazy(() => import("./views/WorkspacesView.tsx").then((m) => ({ default: m.WorkspacesView }))),
    WorkspaceLaunchView: lazy(() => import("./views/WorkspaceLaunchView.tsx").then((m) => ({ default: m.WorkspaceLaunchView }))),
    ProvidersAdminView: lazy(() => import("./views/ProvidersAdminView.tsx").then((m) => ({ default: m.ProvidersAdminView }))),
    PoliciesAdminView: lazy(() => import("./views/PoliciesAdminView.tsx").then((m) => ({ default: m.PoliciesAdminView }))),
    CommandPaletteModal: lazy(() => import("./components/CommandPaletteModal.tsx").then((m) => ({ default: m.CommandPaletteModal }))),
    ActionSimulatorModal: lazy(() => import("./components/ActionSimulatorModal.tsx").then((m) => ({ default: m.ActionSimulatorModal }))),
    PolicySimulatorWorkspace: lazy(() => import("./components/ActionSimulatorModal.tsx").then((m) => ({ default: m.PolicySimulatorWorkspace }))),
  };
}

const INITIAL_USAGE_NAVIGATION: UsageNavigationState = { limit: 50, cursors: [null] };

// AUI-5027: Detect Apple platforms so the header shortcut chip matches OS conventions while Ctrl+K & Cmd+K both work.
export function isApplePlatform(
  nav:
    | (Partial<Pick<Navigator, "platform" | "userAgent">> & { userAgentData?: { platform?: string } })
    | null
    | undefined = typeof navigator !== "undefined"
    ? (navigator as Navigator & { userAgentData?: { platform?: string } })
    : null,
): boolean {
  if (!nav) return false;
  const candidate = nav.userAgentData?.platform || nav.platform || nav.userAgent || "";
  return /mac|iphone|ipad|ipod/i.test(candidate);
}

export function commandPaletteShortcutLabel(
  nav?: (Partial<Pick<Navigator, "platform" | "userAgent">> & { userAgentData?: { platform?: string } }) | null,
): string {
  return isApplePlatform(nav) ? "⌘K" : "Ctrl+K";
}

// AUI-5181: Compute storage-unavailable recovery buttons strictly from actually offered destinations.
export function resolveStorageUnavailableActions({
  allNavItems,
  defaultDest,
  locale,
  configLabel,
}: {
  allNavItems: ReadonlyArray<{ id: NavDestination; label: string }>;
  defaultDest: NavDestination | null;
  locale: Locale;
  configLabel: string;
}): {
  showConfiguration: boolean;
  configLabel: string;
  returnView: AppViewId;
  returnLabel: string;
} {
  const showConfiguration = allNavItems.some((item) => item.id === "configuration");
  const returnView: AppViewId = defaultDest ? navDestinationToView(defaultDest) : "contexts";
  const matchedItem = defaultDest ? allNavItems.find((item) => item.id === defaultDest) : undefined;
  let returnLabel: string;
  if (defaultDest === "overview") {
    returnLabel = translateMessage(locale, "App.return_to_overview_10e396");
  } else if (matchedItem) {
    returnLabel = translateMessage(locale, "App.return_to_4be96f", { v0: matchedItem.label });
  } else {
    returnLabel = translateMessage(locale, "App.return_to_authorized_home_4fd9e5");
  }
  return { showConfiguration, configLabel, returnView, returnLabel };
}

// AUI-1649: StrictMode-safe deduplication for one-time OIDC callback redemption (`/auth/oidc/complete`).
interface SharedOidcCallback {
  key: string;
  session: OidcSession;
  savedReturn: string | null;
  hasConnectedOnce: boolean;
  deliveredToCurrentMount: boolean;
  handlers: {
    onBeforeRefresh: () => void;
    onChange: () => void;
    onClose: (msg: string) => void;
  };
}
let activeOidcCallback: SharedOidcCallback | null = null;

// R2-V1-AUI-1560: Shared approvals badge formatter distinguishing unavailable/error ("!") from real 0.
export function formatApprovalsBadge(
  state: { count: number | null; malformedCount: number; error?: boolean } | null | undefined,
  locale: Locale,
): { badge?: string; badgeAriaLabel?: string } {
  if (!state) return {};
  if (state.error || state.count === null) {
    return {
      badge: "!",
      badgeAriaLabel:
        translateMessage(locale, "App.pending_approvals_status_una_86c05c"),
    };
  }
  const count = state.count;
  const malformed = state.malformedCount ?? 0;
  const badge =
    malformed > 0
      ? count > 0
        ? `${count}+`
        : "!"
      : count > 0
        ? String(count)
        : undefined;
  const badgeAriaLabel =
    malformed > 0
      ? translateMessage(locale, "App.readable_approval_s_unreadab_edfab4", { v0: count, v1: malformed })
      : count > 0
        ? formatCount(count, locale, {
            fr: ["validation en attente", "validations en attente"],
            en: ["pending approval", "pending approvals"],
          })
        : undefined;
  return { badge, badgeAriaLabel };
}

function isContextCompatibleWithRoute(ctx: HumanContext, parsed: ParsedRoute | null): boolean {
  if (
    !parsed ||
    parsed.view === "root" ||
    parsed.view === "login" ||
    parsed.view === "oidc_complete" ||
    parsed.view === "contexts" ||
    parsed.view === "not_found"
  ) {
    return true;
  }
  const isAdmin = ctx.mode === "administration";
  const directUnleash = isDirectUnleashLaunchRoute(parsed);
  if (directUnleash && isAdmin) return false;
  if (!isAdmin && isAdminOnlyView(parsed.view)) return false;
  const dest = viewToNavDestination(directUnleash ? "launch_unleash" : parsed.view);
  if (!dest) return true;
  const offered = navDestinations(ctx, false);
  return offered.primary.includes(dest) || offered.admin.includes(dest);
}

// R2-VIS-B-005: Restore previously selected context (or route-compatible context for deep-link F5)
// when an identity has multiple contexts and is not in an OIDC renewal confirmation flow.
export function pickRestoredContextForConnect(
  contexts: ReadonlyArray<HumanContext>,
  savedContextId: string | null,
  pendingPath: string | null,
  currentView?: AppViewId,
): HumanContext | null {
  if (contexts.length === 0) return null;
  if (currentView === "contexts" && !pendingPath) return null;
  const parsedPending = pendingPath ? parseRelativeUrl(pendingPath).route : null;
  const isSpecificTarget = Boolean(
    parsedPending &&
      parsedPending.view !== "root" &&
      parsedPending.view !== "login" &&
      parsedPending.view !== "oidc_complete" &&
      parsedPending.view !== "contexts" &&
      parsedPending.view !== "not_found",
  );
  const saved = savedContextId ? contexts.find((c) => c.id === savedContextId) ?? null : null;
  if (saved && isContextCompatibleWithRoute(saved, parsedPending)) {
    return saved;
  }
  if (isSpecificTarget && parsedPending) {
    const compatible = contexts.filter((c) => isContextCompatibleWithRoute(c, parsedPending));
    if (compatible.length === 1 || (compatible.length > 0 && isAdminOnlyView(parsedPending.view))) {
      return compatible[0]!;
    }
  }
  return null;
}

function isElementHiddenForHeadingFocus(el: HTMLElement): boolean {
  let cur: HTMLElement | null = el;
  while (cur) {
    if (
      cur.hidden ||
      cur.hasAttribute("hidden") ||
      cur.getAttribute("aria-hidden") === "true" ||
      cur.hasAttribute("inert") ||
      Boolean(cur.closest?.("dialog:not([open])"))
    ) {
      return true;
    }
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      try {
        const style = window.getComputedStyle(cur);
        if (style.display === "none" || style.visibility === "hidden") return true;
      } catch {
        // Ignore computed style errors in synthetic DOMs
      }
    }
    cur = cur.parentElement;
  }
  return false;
}

// R2-V1-AUI-1668: Prefer dedicated visible h1[data-view-heading] over generic h1, skipping hidden views.
export function findVisibleViewHeading(root: ParentNode | null): HTMLElement | null {
  if (!root || typeof root.querySelectorAll !== "function") return null;
  const dedicated = Array.from(root.querySelectorAll<HTMLElement>("h1[data-view-heading]"));
  for (const heading of dedicated) {
    if (!isElementHiddenForHeadingFocus(heading)) return heading;
  }
  const fallback = Array.from(root.querySelectorAll<HTMLElement>("h1"));
  for (const heading of fallback) {
    if (!isElementHiddenForHeadingFocus(heading)) return heading;
  }
  return null;
}

// AUI-1673 / AUI-4720: Isolate the 5s TTL countdown timer strictly inside the header indicator & label
// so the interval stops when no context is active and NEVER re-renders WorkspaceApp or views.
// Approaching expiry (< 45s) surfaces an explicit clock icon + localized text rather than a color-only dot.
const ContextTtlDot = memo(function ContextTtlDot({
  expiresAt,
  locale,
}: {
  expiresAt: string | null;
  locale: Locale;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!expiresAt) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, [expiresAt]);

  const ttlSec = expiresAt ? Math.max(0, Math.floor((Date.parse(expiresAt) - now) / 1000)) : 0;
  const expiringSoon = Boolean(expiresAt && ttlSec < 45);
  if (expiringSoon) {
    const label =
      ttlSec === 0
        ? translateMessage(locale, "expired")
        : translateMessage(locale, "App.expiring_soon_4f612e");
    return (
      <span
        data-testid="header-context-expiring"
        className="inline-flex items-center gap-1 rounded-md border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--ovpt-warn-ink)] shrink-0"
      >
        <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span className="hidden sm:inline">{label}</span>
        <span className="sr-only sm:hidden">{label}</span>
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        "h-2 w-2 rounded-full shrink-0",
        expiresAt ? "bg-[var(--ovpt-ok-solid)]" : "bg-[var(--ovpt-text-muted)]",
      )}
    />
  );
});

const ContextTtlSummary = memo(function ContextTtlSummary({
  context,
  locale,
}: {
  context: HumanContext;
  locale: Locale;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, [context.expires_at]);

  const ttlSec = Math.max(0, Math.floor((Date.parse(context.expires_at) - now) / 1000));
  // AUI-4713: Explicitly clarify that the duration is the remaining access lifetime (or expired at 0).
  const expiryLabel =
    ttlSec === 0
      ? translateMessage(locale, "App.this_access_has_expired_126624")
      : translateMessage(locale, "App.this_access_expires_in_71d605", { v0: formatDurationSeconds(ttlSec, locale) });
  return (
    <p
      data-testid="identity-context-ttl"
      className="text-[11px] text-[var(--ovpt-text-secondary)] tabular-nums"
    >
      {humanTenantName(context, locale)} · {expiryLabel}
    </p>
  );
});

// AUI-1674 / AUI-3204: Explicit error recovery boundary for lazy-loaded views & auxiliary dialogs.
// Calls `onRetry` so the parent rebuilds fresh React.lazy wrappers and genuinely retries the import.
class ViewErrorBoundary extends Component<
  {
    resetKey: string;
    locale: Locale;
    onRetry?: () => void;
    onDismiss?: () => void;
    compact?: boolean;
    children: ReactNode;
  },
  { hasError: boolean; retryNonce: number }
> {
  constructor(props: {
    resetKey: string;
    locale: Locale;
    onRetry?: () => void;
    onDismiss?: () => void;
    compact?: boolean;
    children: ReactNode;
  }) {
    super(props);
    this.state = { hasError: false, retryNonce: 0 };
  }

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidUpdate(prevProps: { resetKey: string }): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Error handled cleanly by fallback UI
  }

  render() {
    if (this.state.hasError) {
      const loc = this.props.locale;
      return (
        <div
          role="alert"
          data-testid={this.props.compact ? "modal-error-boundary" : "view-error-boundary"}
          className={cn(
            "rounded-2xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] p-6 text-sm text-[var(--ovpt-danger-ink)] space-y-3",
            this.props.compact && "fixed bottom-4 right-4 z-50 max-w-sm shadow-[var(--ovpt-shadow-lg)]",
          )}
        >
          <p className="font-semibold">
            {translateMessage(loc, "App.viewErrorTitle")}
          </p>
          <p className="text-xs">
            {translateMessage(loc, "App.viewErrorBody")}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              data-testid="view-error-retry-btn"
              onClick={() => {
                this.props.onRetry?.();
                this.setState((s) => ({ hasError: false, retryNonce: s.retryNonce + 1 }));
              }}
            >
              {translateMessage(loc, "retry")}
            </Button>
            {this.props.onDismiss ? (
              <Button
                variant="ghost"
                size="sm"
                data-testid="view-error-dismiss-btn"
                onClick={() => {
                  this.setState({ hasError: false });
                  this.props.onDismiss?.();
                }}
              >
                {translateMessage(loc, "close")}
              </Button>
            ) : null}
          </div>
        </div>
      );
    }
    return <div key={this.state.retryNonce}>{this.props.children}</div>;
  }
}

// AUI-3020: Ensure opening or tabbing inside Radix DropdownMenu visibly focuses an active item.
function focusFirstMenuItemInContainer(container: HTMLElement | null): boolean {
  const firstItem = container?.querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled])');
  if (firstItem) {
    firstItem.focus();
    return true;
  }
  return false;
}

function handleMenuContentFocus(event: ReactFocusEvent<HTMLDivElement>): void {
  if (event.target === event.currentTarget) {
    focusFirstMenuItemInContainer(event.currentTarget);
  }
}

function handleMenuContentKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
  if (event.key === "Tab" && event.target === event.currentTarget) {
    if (focusFirstMenuItemInContainer(event.currentTarget)) {
      event.preventDefault();
    }
  }
}

interface InterruptedSessionRecord {
  previousContext: {
    tenant_id: string;
    organization_scope: string;
    mode: "personal" | "administration";
  };
  view: AppViewId;
  search: string;
  workspaceId?: string;
  eventId?: string;
  fleetFilter: { id: string; term: string } | null;
}

interface ApprovalsBadgeState {
  contextId: string;
  count: number | null;
  malformedCount: number;
  error: boolean;
  observedAt: number;
}

interface OvptThemeGlobal {
  getTheme: () => "light" | "dark";
  toggle: () => { theme: "light" | "dark" };
  subscribe: (cb: (snap: { theme: "light" | "dark"; preference: string }) => void) => () => void;
}

const SHARED_THEME_COOKIE_SUFFIXES = [
  "qa.k8s.home.arpa",
  "dev.k8s.home.arpa",
  "demo.ovpt.ai",
  "ovpt.test",
] as const;

// R2-VIS-B-007: Share ovpt_theme cookie across demo/homelab subdomains in fallback writes too.
export function resolveSharedThemeCookieDomain(hostname: string | undefined | null): string | null {
  if (!hostname) return null;
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!host || host === "localhost" || host.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return null;
  }
  for (const suffix of SHARED_THEME_COOKIE_SUFFIXES) {
    if (host === suffix || host.endsWith(`.${suffix}`)) {
      return `.${suffix}`;
    }
  }
  return null;
}

function getOvptTheme(): OvptThemeGlobal | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as { OvptTheme?: OvptThemeGlobal }).OvptTheme;
  return candidate && typeof candidate.getTheme === "function" ? candidate : null;
}

function readPersistedThemeFallback(): "light" | "dark" | null {
  try {
    if (typeof document !== "undefined" && document.cookie) {
      const parts = document.cookie.split(";");
      for (const raw of parts) {
        const trimmed = raw.trim();
        if (trimmed.startsWith("ovpt_theme=")) {
          const val = decodeURIComponent(trimmed.slice("ovpt_theme=".length));
          if (val === "light" || val === "dark") return val;
        }
      }
    }
  } catch {
    // Ignore restricted cookie access
  }
  return null;
}

function writePersistedThemeFallback(theme: "light" | "dark"): void {
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.themePreference = theme;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (meta) meta.setAttribute("content", theme);
    try {
      const secure = typeof window !== "undefined" && window.location?.protocol === "https:" ? "; Secure" : "";
      const domain = typeof window !== "undefined" ? resolveSharedThemeCookieDomain(window.location?.hostname) : null;
      if (domain) {
        document.cookie = `ovpt_theme=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
        document.cookie = `ovpt_theme=${theme}; Path=/; Max-Age=31536000; SameSite=Lax; Domain=${domain}${secure}`;
      } else {
        document.cookie = `ovpt_theme=${theme}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
      }
    } catch {
      // Ignore restricted cookie access
    }
  }
}

function readInitialDark(): boolean {
  const themeApi = getOvptTheme();
  if (themeApi) return themeApi.getTheme() === "dark";
  const persisted = readPersistedThemeFallback();
  if (persisted) return persisted === "dark";
  if (typeof document !== "undefined") {
    const domTheme = document.documentElement.dataset.theme;
    if (domTheme === "dark" || domTheme === "light") return domTheme === "dark";
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  }
  return false;
}

interface NavItem {
  id: NavDestination;
  view: AppViewId;
  label: string;
  shortLabel?: string;
  icon: ReactNode;
  badge?: string;
  badgeAriaLabel?: string;
}

function errorMessage(error: unknown, locale: Locale): string {
  if (error instanceof HumanApiError) {
    return formatControlMessageForLocale(error.message, error.code, locale);
  }
  if (error instanceof HumanContractError || error instanceof OidcSessionError) return error.message;
  return translateMessage(locale, "App.unable_to_reach_the_control_9a8d0c");
}

function readBrowserRoute(): ParsedRoute {
  if (typeof window === "undefined") {
    return { view: "root", pathname: "/", query: {}, isLegacyRedirect: false };
  }
  return parseRoute(window.location.pathname, window.location.search, window.location.hash);
}

function ViewFallback() {
  return (
    <div data-testid="app-loading" className="py-4" role="status" aria-busy="true">
      <TableSkeleton data-testid="app-loading-2" rows={4} />
    </div>
  );
}

function WorkspaceApp() {
  const { t, locale, localeMeta, supportedLocales, setLocale, toggleLocale } = useI18n();
  const localeRef = useRef<Locale>(locale);
  useEffect(() => {
    localeRef.current = locale;
  }, [locale]);
  const toast = useToast();
  // UX-14: Never carry stale toasts across locale switches.
  useEffect(() => {
    toast.clear();
  }, [locale, toast]);

  // UX-05 / UX-14 / M310-C05: Theme synchronized strictly via window.OvptTheme (with cookie+localStorage fallback).
  const [dark, setDark] = useState<boolean>(readInitialDark);
  useEffect(() => {
    const themeApi = getOvptTheme();
    if (themeApi) {
      setDark(themeApi.getTheme() === "dark");
      return themeApi.subscribe(({ theme }) => setDark(theme === "dark"));
    }
    const persisted = readPersistedThemeFallback();
    const initial = persisted ?? (dark ? "dark" : "light");
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = initial;
      const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
      if (meta) meta.setAttribute("content", initial);
    }
    return undefined;
  }, []);

  const handleToggleTheme = useCallback(() => {
    const themeApi = getOvptTheme();
    if (themeApi) {
      const next = themeApi.toggle();
      setDark(next.theme === "dark");
    } else {
      setDark((prev) => {
        const next = !prev;
        writePersistedThemeFallback(next ? "dark" : "light");
        return next;
      });
    }
  }, []);

  // Auth & API client state — bearer kept STRICTLY in memory (never localStorage/sessionStorage!)
  const apiRef = useRef<HumanApiClient | null>(null);
  const oidcRef = useRef<OidcSession | null>(null);
  const capsAbortRef = useRef<AbortController | null>(null);
  const pendingReturnPathRef = useRef<string | null>(null);
  const identityRef = useRef<HumanIdentity | null>(null);
  const contextRef = useRef<HumanContext | null>(null);
  const renewalConfirmationRequiredRef = useRef(false);
  const routeRef = useRef<ParsedRoute>(readBrowserRoute());
  const fleetFilterRef = useRef<{ id: string; term: string } | null>(null);
  const pendingFocusTransferRef = useRef(false);
  const bootstrappingPersonalRef = useRef(false);

  const [identity, setIdentity] = useState<HumanIdentity | null>(null);
  const [context, setContext] = useState<HumanContext | null>(null);
  const [runtimeCaps, setRuntimeCaps] = useState<HumanCapabilitiesV1 | null>(null);
  const [route, setRoute] = useState<ParsedRoute>(readBrowserRoute);
  const [loginNotice, setLoginNotice] = useState<LoginNoticeCode | null>(null);
  const [identityLoading, setIdentityLoading] = useState(false);
  const [bootstrappingPersonal, setBootstrappingPersonal] = useState(false);
  const [identityError, setIdentityError] = useState<string | null>(null);
  const [oidcCompleting, setOidcCompleting] = useState<boolean>(
    () => typeof window !== "undefined" && window.location.pathname === "/auth/oidc/complete",
  );
  const [ssoRenewing, setSsoRenewing] = useState(false);
  const [readBudgetStopped, setReadBudgetStopped] = useState(false);
  const [budgetResuming, setBudgetResuming] = useState(false);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [approvalsBadge, setApprovalsBadge] = useState<ApprovalsBadgeState | null>(null);
  const [simulatedContextIds, setSimulatedContextIds] = useState<Set<string>>(() => new Set());
  const [openedWorkspaceContextIds, setOpenedWorkspaceContextIds] = useState<Set<string>>(() => new Set());
  const [interruptedSession, setInterruptedSession] = useState<InterruptedSessionRecord | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [simulatorOpen, setSimulatorOpen] = useState(false);
  const [healthOpen, setHealthOpen] = useState(false);
  const [tourOpen, setTourOpen] = useState(false);
  const tourAutoCheckedKeyRef = useRef<string | null>(null);
  const [versionsMatched, setVersionsMatched] = useState(false);
  const [dismissedOnboardingKeys, setDismissedOnboardingKeys] = useState<Set<string>>(() => new Set());
  const [lazyRetryGen, setLazyRetryGen] = useState(0);
  const lazyViews = useMemo(() => createLazyViews(), [lazyRetryGen]);
  const {
    OverviewView,
    ApprovalsView,
    EgressView,
    SupervisionView,
    JournalView,
    UsersView,
    UsageView,
    ConfigurationView,
    WorkspacesView,
    WorkspaceLaunchView,
    ProvidersAdminView,
    PoliciesAdminView,
    CommandPaletteModal,
    ActionSimulatorModal,
    PolicySimulatorWorkspace,
  } = lazyViews;
  const [egressAutoDraft, setEgressAutoDraft] = useState<EgressWizardInitialDraft | null>(null);
  const [sessionAutoWizard, setSessionAutoWizard] = useState(false);
  const [usageNavigation, setUsageNavigation] = useState<UsageNavigationState>(INITIAL_USAGE_NAVIGATION);
  const [attentionTarget, setAttentionTarget] = useState<AttentionTarget | undefined>();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [fleetFilter, setFleetFilter] = useState<{ id: string; term: string } | null>(null);
  // M321 cross-app & emergency states
  const suiteCtx = useMemo(() => resolveOvptSuiteContext({ currentApp: "ai-guard" }), []);
  const [inboundSuiteCtx, setInboundSuiteCtx] = useState<SuiteInboundContext | null>(() =>
    typeof window !== "undefined" ? parseSuiteInboundContext(window.location.search, suiteCtx) : null,
  );
  const [suiteResolution, setSuiteResolution] = useState<SuiteResolutionState | null>(null);
  const [suitePending, setSuitePending] = useState<{
    total: number;
    byApp: Partial<Record<OvptAppId, number>>;
  }>({ total: 0, byApp: {} });
  const [simulatorTarget, setSimulatorTarget] = useState<string | null>(null);
  const [journalInboundQuery, setJournalInboundQuery] = useState<{ contextId: string; query: string } | null>(null);
  const [emergencyContainOpen, setEmergencyContainOpen] = useState(false);
  const [emergencyContainTarget, setEmergencyContainTarget] = useState<{
    kind: EmergencyContainInputV1["target_kind"];
    id: string;
  }>({ kind: "workspace", id: "" });
  const [provisionWizardOpen, setProvisionWizardOpen] = useState(false);
  const [emergencyRevokeOpen, setEmergencyRevokeOpen] = useState(false);
  const [emergencyRevokeSubject, setEmergencyRevokeSubject] = useState("");
  const handledKillDeepLinkRef = useRef<string | null>(null);

  useEffect(() => {
    identityRef.current = identity;
  }, [identity]);

  useEffect(() => {
    contextRef.current = context;
  }, [context]);

  useEffect(() => {
    routeRef.current = route;
  }, [route]);

  useEffect(() => {
    fleetFilterRef.current = fleetFilter;
  }, [fleetFilter]);

  const view = route.view;
  const isAdminContext = context?.mode === "administration";

  // R2-V1-AUI-1684: Mark onboarding step 3 ('try') completed when user opens a workspace/session view.
  useEffect(() => {
    if (!context) return;
    if (
      view === "workspaces" ||
      view === "workspace_detail" ||
      view === "workspace_launch" ||
      view === "launch_unleash"
    ) {
      setOpenedWorkspaceContextIds((prev) => {
        if (prev.has(context.id)) return prev;
        const next = new Set(prev);
        next.add(context.id);
        return next;
      });
    }
  }, [context, view]);

  useEffect(() => {
    if (view !== "supervision") setAttentionTarget(undefined);
  }, [view]);

  useEffect(() => {
    setFleetFilter((prev) => (prev && prev.id === context?.id ? prev : null));
  }, [context?.id]);

  // M321 LEV-09/LEV-16: Refresh inbound suite context whenever route query carries suite handoff parameters.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const parsed = parseSuiteInboundContext(window.location.search, suiteCtx);
    if (parsed) {
      setInboundSuiteCtx(parsed);
      setSuiteResolution(null);
    }
  }, [route.pathname, route.query, suiteCtx]);

  // M321 LEV-09: Consume `/overview?action=kill&inspect=...` deep-link to pre-open the Atomic Emergency Center.
  useEffect(() => {
    if (!context || !isAdminContext || view !== "overview") return;
    if (route.query.action !== "kill") return;
    const key = `${context.id}:${route.query.inspect ?? ""}:${route.query.ws ?? ""}`;
    if (handledKillDeepLinkRef.current === key) return;
    handledKillDeepLinkRef.current = key;
    const targetId = route.query.inspect || route.query.ws || "";
    setEmergencyContainTarget({ kind: "workspace", id: targetId });
    setEmergencyContainOpen(true);
  }, [context, isAdminContext, route.query.action, route.query.inspect, route.query.ws, view]);

  // M321 LEV-04: Best-effort aggregated pending count for OvptAppSwitcher badge (fails silently if absent).
  useEffect(() => {
    const api = apiRef.current;
    if (!api || !context || !isAdminContext) {
      setSuitePending({ total: 0, byApp: {} });
      return;
    }
    const controller = new AbortController();
    const loadPending = async () => {
      try {
        if (typeof api.suiteApprovalsFeed === "function") {
          const feed = await api.suiteApprovalsFeed(controller.signal);
          if (controller.signal.aborted) return;
          const byApp: Partial<Record<OvptAppId, number>> = {};
          for (const src of feed.sources ?? []) {
            if (OVPT_ALLOWED_APP_IDS.has(src.app as OvptAppId)) {
              byApp[src.app as OvptAppId] = src.total_pending;
            }
          }
          setSuitePending({ total: feed.total_pending ?? 0, byApp });
          return;
        }
        if (typeof api.suitePendingSummary === "function") {
          const summary = await api.suitePendingSummary(controller.signal);
          if (controller.signal.aborted) return;
          setSuitePending({
            total: summary.total_pending ?? 0,
            byApp: { "ai-guard": summary.total_pending ?? 0 },
          });
        }
      } catch {
        if (!controller.signal.aborted) {
          setSuitePending({ total: 0, byApp: {} });
        }
      }
    };
    void loadPending();
    return () => controller.abort();
  }, [context, isAdminContext, refreshSignal]);

  const handleSuiteResolved = useCallback((reason: string, ref?: string) => {
    setSuiteResolution({ reason, ref });
  }, []);

  // Canonicalize legacy hash/query routes (#view=overview&lang=en -> /overview?lang=en) cleanly on boot.
  useEffect(() => {
    if (route.isLegacyRedirect && typeof window !== "undefined" && window.history?.replaceState) {
      const qs = new URLSearchParams(route.query).toString();
      const canonical = `${route.pathname}${qs ? `?${qs}` : ""}`;
      window.history.replaceState({ view: route.view }, "", canonical);
      setRoute((prev) => ({ ...prev, isLegacyRedirect: false }));
    }
  }, [route]);

  const navigateRoute = useCallback(
    (
      nextView: AppViewId,
      options?: {
        pushHistory?: boolean;
        workspaceId?: string;
        eventId?: string;
        search?: string;
        unknownPath?: string;
      },
    ) => {
      const pushHistory = options?.pushHistory !== false;
      const pathname =
        nextView === "not_found" && options?.unknownPath
          ? options.unknownPath
          : routeToPath(nextView, {
              workspaceId: options?.workspaceId,
              eventId: options?.eventId,
            });
      const searchStr = options?.search ?? "";
      const nextUrl = `${pathname}${searchStr}`;
      if (pushHistory && (routeRef.current.pathname !== pathname || routeRef.current.view !== nextView)) {
        pendingFocusTransferRef.current = true;
      }
      setRoute({
        view: nextView,
        pathname,
        workspaceId: options?.workspaceId,
        eventId: options?.eventId,
        unknownPath: nextView === "not_found" ? (options?.unknownPath ?? pathname) : undefined,
        query: searchStr ? Object.fromEntries(new URLSearchParams(searchStr.replace(/^\?/, ""))) : {},
        isLegacyRedirect: false,
      });
      if (typeof window !== "undefined") {
        try {
          if (pushHistory) {
            window.history.pushState({ view: nextView }, "", nextUrl);
          } else {
            window.history.replaceState({ view: nextView }, "", nextUrl);
          }
        } catch {
          // Ignore history restrictions in sandboxed environments
        }
      }
    },
    [],
  );

  // Navigate by legacy/view name or relative path (preserving query string via parseRelativeUrl)
  const navigateByName = useCallback(
    (target: string, pushHistory = true) => {
      if (target.startsWith("/")) {
        const { route: parsed, search } = parseRelativeUrl(target);
        navigateRoute(parsed.view, {
          pushHistory,
          workspaceId: parsed.workspaceId,
          eventId: parsed.eventId,
          search,
          unknownPath: parsed.unknownPath,
        });
        return;
      }
      const mapped: AppViewId =
        target === "sessions" ? "workspaces" : (target as AppViewId);
      navigateRoute(mapped, { pushHistory });
    },
    [navigateRoute],
  );

  // Sync History API popstate (browser Back/Forward + navigateSpa() from child views)
  useEffect(() => {
    const onPopState = () => {
      const next = readBrowserRoute();
      if (routeRef.current.pathname !== next.pathname || routeRef.current.view !== next.view) {
        pendingFocusTransferRef.current = true;
      }
      setRoute(next);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // R2-V1-AUI-1668: Transfer keyboard focus to visible h1[data-view-heading] on real route mount
  // (without a 600ms timeout cutoff that drops focus on lazy Suspense chunks).
  useEffect(() => {
    if (!pendingFocusTransferRef.current || mobileMenuOpen || !identity) return;
    if (typeof document === "undefined") return;
    const hasOpenOverlayFocus = (): boolean => {
      if (typeof document.querySelector === "function" && document.querySelector('[role="menu"], dialog[open]')) {
        return true;
      }
      const active = document.activeElement;
      if (!(active instanceof HTMLElement)) return false;
      return Boolean(
        active.closest(
          '[role="menu"], [role="menuitem"], [role="dialog"], dialog[open], [data-radix-popper-content-wrapper], [aria-expanded="true"]',
        ),
      );
    };
    const focusHeading = (): boolean => {
      if (hasOpenOverlayFocus()) {
        pendingFocusTransferRef.current = false;
        return true;
      }
      const mainEl = document.getElementById("main-content");
      if (!mainEl) return false;
      const heading = findVisibleViewHeading(mainEl);
      if (heading) {
        if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
        heading.focus();
        pendingFocusTransferRef.current = false;
        return true;
      }
      return false;
    };
    if (focusHeading()) return;
    const mainEl = document.getElementById("main-content");
    if (!mainEl || typeof MutationObserver === "undefined") {
      mainEl?.focus();
      pendingFocusTransferRef.current = false;
      return;
    }
    const observer = new MutationObserver(() => {
      if (focusHeading()) {
        observer.disconnect();
      }
    });
    observer.observe(mainEl, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden", "data-view-heading", "aria-hidden", "inert"],
    });
    return () => {
      observer.disconnect();
    };
  }, [context?.id, identity, mobileMenuOpen, route.pathname, route.view]);

  // R2-V1-AUI-2657: Close and mark inert any active top-layer <dialog> elements during SSO renewal.
  useEffect(() => {
    if (!ssoRenewing) return;
    setMobileMenuOpen(false);
    setPaletteOpen(false);
    setSimulatorOpen(false);
    setHealthOpen(false);
    setEmergencyContainOpen(false);
    setProvisionWizardOpen(false);
    setEmergencyRevokeOpen(false);
    if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
    const openDialogs = document.querySelectorAll<HTMLDialogElement>("dialog[open]");
    for (const dialog of openDialogs) {
      try {
        dialog.inert = true;
        if (typeof dialog.close === "function") {
          dialog.close();
        } else {
          dialog.removeAttribute("open");
        }
      } catch {
        // Ignore dialog close restrictions in synthetic DOMs
      }
    }
    return () => {
      if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
      for (const dialog of document.querySelectorAll<HTMLDialogElement>("dialog")) {
        if (dialog.inert) dialog.inert = false;
      }
    };
  }, [ssoRenewing]);

  // Global Cmd+K / Ctrl+K shortcut for Quick Command Palette
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k" && identity && !ssoRenewing) {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [identity, ssoRenewing]);

  const teardownSession = useCallback(
    (notice?: LoginNoticeCode | null) => {
      toast.clear();
      clearSelectedContextId(identityRef.current?.principal);
      renewalConfirmationRequiredRef.current = false;
      capsAbortRef.current?.abort();
      apiRef.current?.close();
      apiRef.current = null;
      contextRef.current = null;
      identityRef.current = null;
      setIdentity(null);
      setContext(null);
      setRuntimeCaps(null);
      setApprovalsBadge(null);
      setSimulatedContextIds(new Set());
      setOpenedWorkspaceContextIds(new Set());
      setInterruptedSession(null);
      setIdentityError(null);
      bootstrappingPersonalRef.current = false;
      setBootstrappingPersonal(false);
      setOidcCompleting(false);
      setSsoRenewing(false);
      setReadBudgetStopped(false);
      setBudgetResuming(false);
      setPaletteOpen(false);
      setSimulatorOpen(false);
      setHealthOpen(false);
      setEmergencyContainOpen(false);
      setProvisionWizardOpen(false);
      setEmergencyRevokeOpen(false);
      setSuitePending({ total: 0, byApp: {} });
      setMobileMenuOpen(false);
      setDismissedOnboardingKeys(new Set());
      setEgressAutoDraft(null);
      setSessionAutoWizard(false);
      setUsageNavigation(INITIAL_USAGE_NAVIGATION);
      if (notice) {
        setLoginNotice(notice);
      }
    },
    [toast],
  );

  useEffect(() => {
    const onUnload = () => {
      capsAbortRef.current?.abort();
      apiRef.current?.close();
      oidcRef.current?.close();
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, []);

  // Fetch server-derived adaptive capabilities whenever active context changes or refreshes
  useEffect(() => {
    capsAbortRef.current?.abort();
    const api = apiRef.current;
    if (!api || !context) {
      setRuntimeCaps(null);
      return;
    }
    const controller = new AbortController();
    capsAbortRef.current = controller;
    void api
      .capabilities(controller.signal)
      .then((caps) => {
        if (!controller.signal.aborted) setRuntimeCaps(caps);
      })
      .catch((err) => {
        if (controller.signal.aborted || err instanceof HumanSuperseded) return;
        const isTransient =
          (err instanceof HumanApiError && (err.status === 429 || err.status >= 500)) ||
          (err instanceof DOMException && err.name === "TimeoutError");
        if (!isTransient) {
          setRuntimeCaps(null);
        }
      });
    return () => controller.abort();
  }, [context, refreshSignal]);

  // AUI-1666 / AUI-1694 / R2-V1-AUI-1560: Context-scoped approvals badge update ignoring stale context replies
  // and preserving unavailable/error state distinct from real 0.
  const updateApprovalsBadge = useCallback(
    (ctxId: string, count: number | null, malformedCount = 0, error = false) => {
      if (contextRef.current?.id !== ctxId) return;
      setApprovalsBadge({
        contextId: ctxId,
        count,
        malformedCount,
        error: error || count === null,
        observedAt: Date.now(),
      });
    },
    [],
  );

  // AUI-1662 / AUI-1663 / AUI-2658: Compute landing strictly from the target context's own
  // server-offered operations (never stale runtimeCaps from a previous context), and inform
  // the user cleanly when a saved deep-link destination is unavailable in this workspace.
  const resolveLandingForContext = useCallback(
    (selected: HumanContext, pushHistory: boolean) => {
      const pending = pendingReturnPathRef.current;
      pendingReturnPathRef.current = null;
      const isAdmin = selected.mode === "administration";
      const offered = navDestinations(selected, false);
      const offeredIds = new Set<NavDestination>([...offered.primary, ...offered.admin]);

      if (pending) {
        const { route: parsed, search } = parseRelativeUrl(pending);
        const directUnleash = isDirectUnleashLaunchRoute(parsed);
        const dest = viewToNavDestination(directUnleash ? "launch_unleash" : parsed.view);
        const permitted =
          parsed.view !== "root" &&
          parsed.view !== "login" &&
          parsed.view !== "oidc_complete" &&
          (!directUnleash || !isAdmin) &&
          (isAdmin || !isAdminOnlyView(parsed.view)) &&
          (!dest || offeredIds.has(dest));
        if (permitted) {
          if (directUnleash) {
            navigateRoute("launch_unleash", { pushHistory, search });
          } else {
            navigateRoute(parsed.view, {
              pushHistory,
              workspaceId: parsed.workspaceId,
              eventId: parsed.eventId,
              search,
              unknownPath: parsed.unknownPath ?? (parsed.view === "not_found" ? parsed.pathname : undefined),
            });
          }
          return;
        }
        if (parsed.view !== "root" && parsed.view !== "login" && parsed.view !== "oidc_complete" && parsed.view !== "contexts") {
          if (!isAdmin && isAdminOnlyView(parsed.view)) {
            toast.info(
              translateMessage(localeRef.current, "App.administration_access_requir_c1c9d8"),
            );
          } else {
            toast.info(
              translateMessage(localeRef.current, "App.the_requested_destination_is_c2e317"),
            );
          }
        }
      }

      const fallbackDest = defaultViewForContext(selected, false);
      const fallbackView: AppViewId = fallbackDest ? navDestinationToView(fallbackDest) : "contexts";
      navigateRoute(fallbackView, { pushHistory });
    },
    [navigateRoute, toast],
  );

  const connectWithToken = useCallback(
    async (bearer: string, options?: { isRenewal?: boolean }) => {
      const isRenewal = options?.isRenewal === true;
      capsAbortRef.current?.abort();
      apiRef.current?.close();
      contextRef.current = null;
      setContext(null);
      setRuntimeCaps(null);
      setApprovalsBadge(null);
      setReadBudgetStopped(false);
      setBudgetResuming(false);
      setIdentityError(null);
      setPaletteOpen(false);
      setSimulatorOpen(false);
      setHealthOpen(false);
      setEmergencyContainOpen(false);
      setProvisionWizardOpen(false);
      setEmergencyRevokeOpen(false);
      setSuitePending({ total: 0, byApp: {} });
      setMobileMenuOpen(false);
      setUsageNavigation(INITIAL_USAGE_NAVIGATION);

      let reloadingIdentityOnInvalidation = false;
      const client = new HumanApiClient(bearer, {
        onAuthentication: (err) => {
          if (apiRef.current !== client) return;
          if (oidcRef.current?.renewing) return;
          if (oidcRef.current) {
            const session = oidcRef.current;
            oidcRef.current = null;
            session.close();
          }
          teardownSession({ kind: "api_error", code: err.code, status: err.status });
        },
        onContextInvalidated: (err, freshIdentity) => {
          if (apiRef.current !== client) return;
          capsAbortRef.current?.abort();
          // AUI-1567 / AUI-4406: Capture LIVE pathname + search (validated via parseRoute) at
          // interruption time so replaceState filter updates (e.g. Configuration axis/diag) survive resume.
          const prevCtx = contextRef.current;
          const liveRoute =
            typeof window !== "undefined"
              ? parseRoute(window.location.pathname, window.location.search, "")
              : routeRef.current;
          const prevRoute =
            liveRoute.view !== "root" && liveRoute.view !== "not_found" ? liveRoute : routeRef.current;
          const liveSearch =
            typeof window !== "undefined" && window.location.search
              ? window.location.search
              : (() => {
                  const qs = new URLSearchParams(prevRoute.query).toString();
                  return qs ? `?${qs}` : "";
                })();
          if (
            prevCtx &&
            prevRoute.view !== "contexts" &&
            prevRoute.view !== "root" &&
            prevRoute.view !== "not_found" &&
            prevRoute.view !== "login" &&
            prevRoute.view !== "oidc_complete"
          ) {
            setInterruptedSession({
              previousContext: {
                tenant_id: prevCtx.tenant_id,
                organization_scope: prevCtx.organization_scope,
                mode: prevCtx.mode,
              },
              view: prevRoute.view,
              search: liveSearch,
              workspaceId: prevRoute.workspaceId,
              eventId: prevRoute.eventId,
              fleetFilter:
                fleetFilterRef.current?.id === prevCtx.id ? fleetFilterRef.current : null,
            });
          }
          contextRef.current = null;
          setContext(null);
          setRuntimeCaps(null);
          navigateRoute("contexts", { pushHistory: false });
          setApprovalsBadge(null);
          setSuitePending({ total: 0, byApp: {} });
          setPaletteOpen(false);
          setSimulatorOpen(false);
          setHealthOpen(false);
          setUsageNavigation(INITIAL_USAGE_NAVIGATION);
          // P2-CONC-01: immediately clear stale context offers and cleanly reload identity
          if (freshIdentity) {
            setIdentity(freshIdentity);
            setIdentityError(null);
          } else {
            setIdentity((prev) => (prev ? { ...prev, contexts: [] } : prev));
          }
          // AUI-4319: Clear toasts belonging to the expired scope before announcing context expiry.
          toast.clear();
          toast.info(errorMessage(err, localeRef.current));
          if (
            (!freshIdentity || freshIdentity.contexts.length === 0) &&
            !client.readBudgetStopped &&
            !reloadingIdentityOnInvalidation
          ) {
            reloadingIdentityOnInvalidation = true;
            setIdentityLoading(true);
            setIdentityError(null);
            void client
              .identity()
              .then((reloaded) => {
                if (apiRef.current !== client) return;
                setIdentity(reloaded);
                setIdentityError(null);
              })
              .catch((reloadErr) => {
                // Fail-closed: keep contexts empty until explicit retry, expose recoverable error (AUI-1566)
                if (apiRef.current !== client) return;
                setIdentityError(errorMessage(reloadErr, localeRef.current));
              })
              .finally(() => {
                reloadingIdentityOnInvalidation = false;
                if (apiRef.current === client) setIdentityLoading(false);
              });
          }
        },
        onReadBudgetExhausted: (err) => {
          setReadBudgetStopped(true);
          toast.error(errorMessage(err, localeRef.current));
        },
      });
      apiRef.current = client;
      setIdentityLoading(true);
      try {
        const id = await client.identity();
        if (apiRef.current !== client) return;
        setIdentity(id);
        setIdentityError(null);
        setLoginNotice(null);
        // Preserve explicit return_to deep link if navigated directly before local login too
        if (!pendingReturnPathRef.current) {
          const savedFromStorage = consumeReturnTo();
          if (savedFromStorage) {
            pendingReturnPathRef.current = savedFromStorage;
          } else if (typeof window !== "undefined") {
            const cur = parseRoute(window.location.pathname, window.location.search, window.location.hash);
            if (cur.view !== "root" && cur.view !== "login" && cur.view !== "oidc_complete" && cur.view !== "contexts") {
              const qs = new URLSearchParams(cur.query).toString();
              pendingReturnPathRef.current = `${cur.pathname}${qs ? `?${qs}` : ""}`;
            }
          }
        }
        const pendingRelative = pendingReturnPathRef.current
          ? parseRelativeUrl(pendingReturnPathRef.current)
          : null;
        const pendingParsed = pendingRelative?.route ?? null;
        const pendingSearch = pendingRelative?.search ?? "";
        const wantsDirectUnleash = Boolean(pendingParsed && isDirectUnleashLaunchRoute(pendingParsed));
        // Security invariant (docs/sso.md): after OIDC token renewal, require explicit confirmation.
        if (!isRenewal && wantsDirectUnleash) {
          renewalConfirmationRequiredRef.current = false;
          const personalCtx = id.contexts.find((c) => c.mode === "personal");
          if (personalCtx) {
            pendingReturnPathRef.current = null;
            const selected = client.selectContext(personalCtx.id);
            saveSelectedContextId(id.principal, selected.id);
            contextRef.current = selected;
            setContext(selected);
            navigateRoute("launch_unleash", { pushHistory: false, search: pendingSearch });
          } else if (id.contexts.length === 0) {
            try {
              const bootstrapped = await client.bootstrapPersonalContext();
              if (apiRef.current !== client) return;
              setIdentity(bootstrapped);
              const createdPersonal = bootstrapped.contexts.find((c) => c.mode === "personal");
              if (createdPersonal) {
                pendingReturnPathRef.current = null;
                const selected = client.selectContext(createdPersonal.id);
                saveSelectedContextId(bootstrapped.principal, selected.id);
                contextRef.current = selected;
                setContext(selected);
                navigateRoute("launch_unleash", { pushHistory: false, search: pendingSearch });
              } else {
                pendingReturnPathRef.current = null;
                contextRef.current = null;
                setContext(null);
                navigateRoute("contexts", { pushHistory: false });
              }
            } catch (bootstrapErr) {
              if (apiRef.current !== client) return;
              setIdentityError(errorMessage(bootstrapErr, localeRef.current));
              pendingReturnPathRef.current = null;
              contextRef.current = null;
              setContext(null);
              navigateRoute("contexts", { pushHistory: false });
            }
          } else {
            // Only administration context(s) exist (zero personal context): never auto-enter
            // personal Unleash launch under an administration context (prevents cross-user
            // confusion and read-only auditor 403 loops); land explicitly on /contexts.
            pendingReturnPathRef.current = null;
            contextRef.current = null;
            setContext(null);
            navigateRoute("contexts", { pushHistory: false });
          }
        } else if (!isRenewal && id.contexts.length === 1) {
          renewalConfirmationRequiredRef.current = false;
          const only = id.contexts[0]!;
          const selected = client.selectContext(only.id);
          saveSelectedContextId(id.principal, selected.id);
          contextRef.current = selected;
          setContext(selected);
          resolveLandingForContext(selected, false);
        } else if (!isRenewal && id.contexts.length > 1) {
          renewalConfirmationRequiredRef.current = false;
          // R2-VIS-B-005 (UX-30): Restore persisted non-secret context ID (or route-compatible context) on F5/deep-link.
          const savedContextId = readSelectedContextId(id.principal);
          const currentView =
            typeof window !== "undefined"
              ? parseRoute(window.location.pathname, window.location.search, window.location.hash).view
              : routeRef.current.view;
          const restored = pickRestoredContextForConnect(
            id.contexts,
            savedContextId,
            pendingReturnPathRef.current,
            currentView,
          );
          if (restored) {
            const selected = client.selectContext(restored.id);
            saveSelectedContextId(id.principal, selected.id);
            contextRef.current = selected;
            setContext(selected);
            resolveLandingForContext(selected, false);
          } else {
            if (
              pendingParsed &&
              isAdminOnlyView(pendingParsed.view) &&
              !id.contexts.some((c) => c.mode === "administration")
            ) {
              toast.info(
                translateMessage(localeRef.current, "App.administration_access_requir_b4783a"),
              );
            }
            contextRef.current = null;
            setContext(null);
            navigateRoute("contexts", { pushHistory: false });
          }
        } else {
          if (isRenewal) renewalConfirmationRequiredRef.current = true;
          contextRef.current = null;
          setContext(null);
          navigateRoute("contexts", { pushHistory: false });
        }
      } catch (err) {
        if (apiRef.current === client) {
          client.close();
          apiRef.current = null;
        }
        throw err;
      } finally {
        setIdentityLoading(false);
        setOidcCompleting(false);
        setSsoRenewing(false);
      }
    },
    [navigateRoute, resolveLandingForContext, teardownSession, toast],
  );

  // OIDC callback completion (/auth/oidc/complete) with return_to preservation (UX-02 / UX-30 / AUI-1649 / AUI-1664 / AUI-2657)
  useEffect(() => {
    if (window.location.pathname !== "/auth/oidc/complete") return;
    setOidcCompleting(true);
    const callbackKey = `${window.location.pathname}${window.location.search}`;
    let isMounted = true;

    const handleSessionChange = (shared: SharedOidcCallback) => {
      const token = shared.session.accessToken;
      if (!token || oidcRef.current !== shared.session) return;
      clearOidcAutoAttempted();
      clearManualLogout();
      const isRenewal = shared.hasConnectedOnce;
      shared.hasConnectedOnce = true;
      shared.deliveredToCurrentMount = true;
      void connectWithToken(token, { isRenewal }).catch((cause) => {
        const typedNotice: LoginNoticeCode =
          cause instanceof OidcSessionError
            ? { kind: "oidc_code", code: cause.code }
            : cause instanceof HumanApiError
              ? { kind: "api_error", code: cause.code, status: cause.status }
              : cause instanceof HumanContractError
                ? { kind: "contract" }
                : { kind: "control_unreachable" };
        if (activeOidcCallback === shared) activeOidcCallback = null;
        if (oidcRef.current === shared.session) oidcRef.current = null;
        shared.session.close();
        if (window.location.pathname === "/auth/oidc/complete") {
          window.history.replaceState(null, "", "/login");
        }
        teardownSession(typedNotice);
      });
    };

    const bindHandlers = (shared: SharedOidcCallback) => {
      shared.handlers = {
        onBeforeRefresh: () => {
          if (oidcRef.current !== shared.session) return;
          // AUI-2657: Surface explicit renewing state and suspend actions while old client is closed.
          setSsoRenewing(true);
          capsAbortRef.current?.abort();
          apiRef.current?.close();
        },
        onChange: () => {
          if (!isMounted) return;
          handleSessionChange(shared);
        },
        onClose: (msg) => {
          if (activeOidcCallback === shared) activeOidcCallback = null;
          if (oidcRef.current !== shared.session) return;
          oidcRef.current = null;
          if (window.location.pathname === "/auth/oidc/complete") {
            window.history.replaceState(null, "", "/login");
          }
          teardownSession(oidcMessageToNoticeCode(msg));
        },
      };
    };

    // AUI-1649: Reuse the single in-flight OIDC callback completion across React StrictMode double mounts.
    if (activeOidcCallback && activeOidcCallback.key === callbackKey) {
      const shared = activeOidcCallback;
      if (shared.savedReturn) {
        pendingReturnPathRef.current = shared.savedReturn;
      }
      oidcRef.current = shared.session;
      bindHandlers(shared);
      if (shared.session.accessToken && !shared.deliveredToCurrentMount) {
        handleSessionChange(shared);
      }
      return () => {
        isMounted = false;
      };
    }

    const savedReturn = consumeReturnTo();
    if (savedReturn) {
      pendingReturnPathRef.current = savedReturn;
    }

    const shared: SharedOidcCallback = {
      key: callbackKey,
      session: null as unknown as OidcSession,
      savedReturn,
      hasConnectedOnce: false,
      deliveredToCurrentMount: false,
      handlers: {
        onBeforeRefresh: () => {},
        onChange: () => {},
        onClose: () => {},
      },
    };
    const session = new OidcSession(fetch, {
      onBeforeRefresh: () => shared.handlers.onBeforeRefresh(),
      onChange: () => shared.handlers.onChange(),
      onClose: (msg) => shared.handlers.onClose(msg),
    });
    shared.session = session;
    activeOidcCallback = shared;
    oidcRef.current = session;
    bindHandlers(shared);

    void session
      .redeem()
      .then(() => {
        if (window.location.pathname === "/auth/oidc/complete") {
          window.history.replaceState(null, "", savedReturn ?? "/");
        }
      })
      .catch((cause) => {
        if (cause instanceof OidcSessionError) {
          setLoginNotice({ kind: "oidc_code", code: cause.code });
        }
        setOidcCompleting(false);
        setSsoRenewing(false);
      });

    return () => {
      isMounted = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSignOut = async () => {
    toast.clear();
    markManualLogout();
    clearOidcAutoAttempted();
    clearSelectedContextId(identityRef.current?.principal);
    renewalConfirmationRequiredRef.current = false;
    const oidc = oidcRef.current;
    oidcRef.current = null;
    if (activeOidcCallback?.session === oidc) activeOidcCallback = null;
    capsAbortRef.current?.abort();
    apiRef.current?.close();
    apiRef.current = null;
    contextRef.current = null;
    identityRef.current = null;
    setIdentity(null);
    setContext(null);
    setRuntimeCaps(null);
    setApprovalsBadge(null);
    setSimulatedContextIds(new Set());
    setOpenedWorkspaceContextIds(new Set());
    setInterruptedSession(null);
    setIdentityError(null);
    bootstrappingPersonalRef.current = false;
    setBootstrappingPersonal(false);
    setOidcCompleting(false);
    setSsoRenewing(false);
    setReadBudgetStopped(false);
    setBudgetResuming(false);
    setSimulatorOpen(false);
    setPaletteOpen(false);
    setHealthOpen(false);
    setEmergencyContainOpen(false);
    setProvisionWizardOpen(false);
    setEmergencyRevokeOpen(false);
    setSuitePending({ total: 0, byApp: {} });
    setDismissedOnboardingKeys(new Set());
    setUsageNavigation(INITIAL_USAGE_NAVIGATION);
    navigateRoute("login", { pushHistory: false });

    if (oidc) {
      try {
        const res = await oidc.logout();
        setLoginNotice({ kind: "signed_out_oidc", result: res });
      } catch {
        setLoginNotice({ kind: "signed_out_oidc_unconfirmed" });
      }
    } else {
      setLoginNotice({ kind: "signed_out_local" });
    }
  };

  const handleSelectContext = (next: HumanContext) => {
    const api = apiRef.current;
    if (!api || ssoRenewing) return;
    try {
      const selected = api.selectContext(next.id);
      renewalConfirmationRequiredRef.current = false;
      if (identityRef.current) {
        saveSelectedContextId(identityRef.current.principal, selected.id);
      }
      toast.clear();
      contextRef.current = selected;
      setContext(selected);
      // AUI-1520 / AUI-1666 / AUI-2658 / AUI-1567: Reset context-bound caches, modal & resume offer on voluntary switch.
      setRuntimeCaps(null);
      setApprovalsBadge(null);
      setSuitePending({ total: 0, byApp: {} });
      setSimulatorOpen(false);
      setHealthOpen(false);
      setEmergencyContainOpen(false);
      setProvisionWizardOpen(false);
      setEmergencyRevokeOpen(false);
      setInterruptedSession(null);
      setUsageNavigation(INITIAL_USAGE_NAVIGATION);
      resolveLandingForContext(selected, true);
    } catch (err) {
      toast.error(errorMessage(err, locale));
    }
  };

  // M321 LEV-21: 1-click Perso <-> Admin toggle preserving current route when compatible.
  const pairedModeContext = useMemo(() => {
    if (!identity || !context) return null;
    const targetMode = context.mode === "administration" ? "personal" : "administration";
    return (
      identity.contexts.find((c) => c.mode === targetMode && c.tenant_id === context.tenant_id) ??
      identity.contexts.find((c) => c.mode === targetMode) ??
      null
    );
  }, [context, identity]);

  const handleQuickToggleMode = useCallback(() => {
    const api = apiRef.current;
    if (!api || !pairedModeContext || ssoRenewing) return;
    try {
      const currentRoute = routeRef.current;
      const currentSearch =
        typeof window !== "undefined" && window.location.search ? window.location.search : "";
      const selected = api.selectContext(pairedModeContext.id);
      renewalConfirmationRequiredRef.current = false;
      if (identityRef.current) {
        saveSelectedContextId(identityRef.current.principal, selected.id);
      }
      toast.clear();
      contextRef.current = selected;
      setContext(selected);
      setRuntimeCaps(null);
      setApprovalsBadge(null);
      setSimulatorOpen(false);
      setHealthOpen(false);
      setEmergencyContainOpen(false);
      setProvisionWizardOpen(false);
      setEmergencyRevokeOpen(false);
      setInterruptedSession(null);
      setUsageNavigation(INITIAL_USAGE_NAVIGATION);
      if (
        currentRoute.view !== "contexts" &&
        currentRoute.view !== "root" &&
        isContextCompatibleWithRoute(selected, currentRoute)
      ) {
        navigateRoute(currentRoute.view, {
          pushHistory: true,
          workspaceId: currentRoute.workspaceId,
          eventId: currentRoute.eventId,
          search: currentSearch,
        });
      } else {
        const dest = defaultViewForContext(selected, false);
        navigateRoute(dest ? navDestinationToView(dest) : "contexts", { pushHistory: true });
      }
    } catch (err) {
      toast.error(errorMessage(err, locale));
    }
  }, [locale, navigateRoute, pairedModeContext, ssoRenewing, toast]);

  const handleOpenFullSimulator = useCallback(
    (target?: string) => {
      setSimulatorTarget(target?.trim() || null);
      navigateRoute("simulator", { pushHistory: true });
    },
    [navigateRoute],
  );

  const handleOpenJournalWithQuery = useCallback(
    (query?: string) => {
      const trimmed = query?.trim() || "";
      const activeCtxId = contextRef.current?.id ?? "";
      setJournalInboundQuery(trimmed && activeCtxId ? { contextId: activeCtxId, query: trimmed } : null);
      navigateRoute("journal", { pushHistory: true });
    },
    [navigateRoute],
  );

  // M338-AIG-D015 / M338-AIG-D016: Clear transient simulator target and journal query when leaving their destination view or switching context.
  useEffect(() => {
    if (route.view !== "simulator") {
      setSimulatorTarget(null);
    }
    if (route.view !== "journal" && route.view !== "journal_event") {
      setJournalInboundQuery(null);
    }
  }, [route.view, context?.id]);

  // M311 Chantier E: 1-click direct Unleash handoff from a personal context card.
  const handleOpenUnleashDirect = useCallback(
    (next: HumanContext) => {
      const api = apiRef.current;
      if (!api || ssoRenewing) return;
      try {
        const selected = api.selectContext(next.id);
        renewalConfirmationRequiredRef.current = false;
        if (identityRef.current) {
          saveSelectedContextId(identityRef.current.principal, selected.id);
        }
        toast.clear();
        contextRef.current = selected;
        setContext(selected);
        setRuntimeCaps(null);
        setApprovalsBadge(null);
        setSimulatorOpen(false);
        setHealthOpen(false);
        setInterruptedSession(null);
        setUsageNavigation(INITIAL_USAGE_NAVIGATION);
        pendingReturnPathRef.current = null;
        navigateRoute("launch_unleash", { pushHistory: true });
      } catch (err) {
        toast.error(errorMessage(err, locale));
      }
    },
    [locale, navigateRoute, ssoRenewing, toast],
  );

  // M311 Chantier D/E (t=0): Create strictly personal context (zero admin rights) and enter Unleash handoff.
  const handleBootstrapPersonalAndOpenUnleash = useCallback(async () => {
    const api = apiRef.current;
    if (!api || ssoRenewing || bootstrappingPersonalRef.current) return;
    bootstrappingPersonalRef.current = true;
    setBootstrappingPersonal(true);
    setIdentityError(null);
    try {
      const fresh = await api.bootstrapPersonalContext();
      if (apiRef.current !== api) return;
      setIdentity(fresh);
      const personalCtx = fresh.contexts.find((c) => c.mode === "personal") ?? fresh.contexts[0];
      if (!personalCtx) {
        toast.info(
          t("App.no_active_personal_context_w_fa4d0b"),
        );
        return;
      }
      const selected = api.selectContext(personalCtx.id);
      renewalConfirmationRequiredRef.current = false;
      saveSelectedContextId(fresh.principal, selected.id);
      toast.clear();
      contextRef.current = selected;
      setContext(selected);
      setRuntimeCaps(null);
      setApprovalsBadge(null);
      setSimulatorOpen(false);
      setHealthOpen(false);
      setInterruptedSession(null);
      setUsageNavigation(INITIAL_USAGE_NAVIGATION);
      pendingReturnPathRef.current = null;
      navigateRoute("launch_unleash", { pushHistory: true });
    } catch (err) {
      if (apiRef.current !== api) return;
      const msg = errorMessage(err, locale);
      setIdentityError(msg);
      toast.error(msg);
    } finally {
      bootstrappingPersonalRef.current = false;
      setBootstrappingPersonal(false);
    }
  }, [locale, navigateRoute, ssoRenewing, toast]);

  const handleResumeInterruptedContext = useCallback(
    (next: HumanContext) => {
      const api = apiRef.current;
      const saved = interruptedSession;
      if (!api || !saved || ssoRenewing) return;
      try {
        const selected = api.selectContext(next.id);
        renewalConfirmationRequiredRef.current = false;
        if (identityRef.current) {
          saveSelectedContextId(identityRef.current.principal, selected.id);
        }
        toast.clear();
        contextRef.current = selected;
        setContext(selected);
        setRuntimeCaps(null);
        setApprovalsBadge(null);
        setSimulatorOpen(false);
        setHealthOpen(false);
        setInterruptedSession(null);
        setUsageNavigation(INITIAL_USAGE_NAVIGATION);
        if (saved.view === "supervision" && saved.fleetFilter) {
          setFleetFilter({ id: selected.id, term: saved.fleetFilter.term });
        }
        navigateRoute(saved.view, {
          pushHistory: true,
          workspaceId: saved.workspaceId,
          eventId: saved.eventId,
          search: saved.search,
        });
      } catch (err) {
        toast.error(errorMessage(err, locale));
      }
    },
    [interruptedSession, locale, navigateRoute, ssoRenewing, toast],
  );

  const refreshIdentity = useCallback(async () => {
    const api = apiRef.current;
    if (!api || ssoRenewing) return;
    setIdentityLoading(true);
    setIdentityError(null);
    try {
      const id = await api.identity();
      setIdentity(id);
      setIdentityError(null);
      if (!api.readBudgetStopped) setReadBudgetStopped(false);
    } catch (err) {
      if (err instanceof HumanSuperseded) return;
      const msg = errorMessage(err, locale);
      setIdentityError(msg);
      toast.error(msg);
    } finally {
      setIdentityLoading(false);
    }
  }, [locale, ssoRenewing, toast]);

  // AUI-1671: Global header/drawer Refresh refreshes identity when on the workspaces chooser,
  // and increments refreshSignal on active workspace views.
  const handleGlobalRefresh = useCallback(() => {
    if (ssoRenewing) return;
    if (!context || view === "contexts") {
      void refreshIdentity();
      return;
    }
    setRefreshSignal((n) => n + 1);
  }, [context, refreshIdentity, ssoRenewing, view]);

  // AUI-1722: Common explicit operator budget recovery across ALL views (single probe before resuming reads).
  const handleShellBudgetRecovery = useCallback(async () => {
    const api = apiRef.current;
    if (!api || budgetResuming || ssoRenewing) return;
    setBudgetResuming(true);
    try {
      api.allowReadAfterOperatorAction();
      const fresh = await api.identity();
      if (apiRef.current !== api) return;
      setIdentity(fresh);
      setIdentityError(null);
      setReadBudgetStopped(false);
      setRefreshSignal((n) => n + 1);
    } catch (err) {
      toast.error(errorMessage(err, locale));
    } finally {
      setBudgetResuming(false);
    }
  }, [budgetResuming, locale, ssoRenewing, toast]);

  // Adaptive RBAC Navigation driven STRICTLY by navDestinations(context) (UX-25).
  const currentApprovalsBadge =
    context && approvalsBadge?.contextId === context.id ? approvalsBadge : null;

  const enterpriseGovernanceEnabled = runtimeCaps?.features.enterprise_governance_enabled !== false;

  const { primaryNavItems, adminNavItems, allNavItems } = useMemo(() => {
    if (!context) {
      return { primaryNavItems: [] as NavItem[], adminNavItems: [] as NavItem[], allNavItems: [] as NavItem[] };
    }
    const isAdmin = context.mode === "administration";
    const dests = navDestinations(
      context,
      Boolean(runtimeCaps?.features.persistent_sessions_enabled),
      enterpriseGovernanceEnabled,
    );

    const describe = (dest: NavDestination): NavItem => {
      switch (dest) {
        case "overview":
          return {
            id: "overview",
            view: "overview",
            label: t("navOverviewAdmin"),
            shortLabel: t("App.overview_945991"),
            icon: <LayoutDashboard className="h-4 w-4" aria-hidden="true" />,
          };
        case "sessions":
          return {
            id: "sessions",
            view: "workspaces",
            label: isAdmin ? t("navSessions") : t("navMyWorkspace"),
            shortLabel: isAdmin ? (t("App.spaces_229f97")) : t("navMyWorkspace"),
            icon: <FolderKanban className="h-4 w-4" aria-hidden="true" />,
          };
        case "approvals": {
          const { badge, badgeAriaLabel } = formatApprovalsBadge(currentApprovalsBadge, locale);
          return {
            id: "approvals",
            view: "approvals",
            label: t("navApprovals"),
            shortLabel: t("navApprovals"),
            icon: <CheckSquare className="h-4 w-4" aria-hidden="true" />,
            badge,
            badgeAriaLabel,
          };
        }
        case "egress":
          return {
            id: "egress",
            view: "egress",
            label: t("navEgress"),
            shortLabel: t("App.egress_62cd68"),
            icon: <GlobeLock className="h-4 w-4" aria-hidden="true" />,
          };
        case "journal":
          return {
            id: "journal",
            view: "journal",
            label: t("navJournal"),
            shortLabel: t("App.audit_9a1a28"),
            icon: <FileText className="h-4 w-4" aria-hidden="true" />,
          };
        case "supervision":
          return {
            id: "supervision",
            view: "supervision",
            label: t("navSupervision"),
            icon: <Activity className="h-4 w-4" aria-hidden="true" />,
          };
        case "simulator":
          return {
            id: "simulator",
            view: "simulator",
            label: t("navSimulator"),
            icon: <Play className="h-4 w-4" aria-hidden="true" />,
          };
        case "providers":
          return {
            id: "providers",
            view: "providers",
            label: t("navProviders"),
            icon: <Cpu className="h-4 w-4" aria-hidden="true" />,
          };
        case "policies":
          return {
            id: "policies",
            view: "policies",
            label: t("navPolicies"),
            icon: <Sliders className="h-4 w-4" aria-hidden="true" />,
          };
        case "memberships":
          return {
            id: "memberships",
            view: "memberships",
            label: t("navUsers"),
            icon: <Users className="h-4 w-4" aria-hidden="true" />,
          };
        case "usage":
          return {
            id: "usage",
            view: "usage",
            label: t("navUsage"),
            icon: <Gauge className="h-4 w-4" aria-hidden="true" />,
          };
        case "configuration":
          return {
            id: "configuration",
            view: "configuration",
            label: t("navConfig"),
            icon: <Settings className="h-4 w-4" aria-hidden="true" />,
          };
      }
    };

    const primary = dests.primary.map(describe);
    const admin = dests.admin.map(describe);
    return {
      primaryNavItems: primary,
      adminNavItems: admin,
      allNavItems: [...primary, ...admin],
    };
  }, [context, currentApprovalsBadge, enterpriseGovernanceEnabled, locale, runtimeCaps, t]);

  // R2-VIS-B-006: Auto-redirect single-context accounts directly into their authorized home without stopping on /contexts.
  useEffect(() => {
    const api = apiRef.current;
    if (
      !api ||
      !identity ||
      identity.contexts.length !== 1 ||
      identityLoading ||
      identityError ||
      ssoRenewing ||
      interruptedSession ||
      renewalConfirmationRequiredRef.current
    ) {
      return;
    }
    if (context && view !== "contexts") return;
    const only = identity.contexts[0]!;
    if (Date.parse(only.expires_at) <= Date.now()) return;
    try {
      const selected = context?.id === only.id ? context : api.selectContext(only.id);
      saveSelectedContextId(identity.principal, selected.id);
      contextRef.current = selected;
      if (context?.id !== selected.id) setContext(selected);
      resolveLandingForContext(selected, false);
    } catch {
      // Leave on /contexts if server context selection fails
    }
  }, [context, identity, identityError, identityLoading, interruptedSession, resolveLandingForContext, ssoRenewing, view]);

  // UX-25 / AUI-3550 / AUI-3575 / R2-VIS-B-005: Enforce strict RBAC route guard with explicit RBAC toast
  // without silently hiding not_found or storage-unavailable enterprise governance pages.
  useEffect(() => {
    if (!context || view === "contexts" || view === "not_found") return;
    if (view === "root" || view === "login" || view === "oidc_complete") {
      const dest = defaultViewForContext(
        context,
        Boolean(runtimeCaps?.features.persistent_sessions_enabled),
        enterpriseGovernanceEnabled,
      );
      navigateRoute(dest ? navDestinationToView(dest) : "contexts", { pushHistory: false });
      return;
    }
    if (!isAdminContext && isAdminOnlyView(view)) {
      toast.info(
        translateMessage(localeRef.current, "App.administration_access_requir_c1c9d8"),
      );
      navigateRoute("workspaces", { pushHistory: false });
      return;
    }
    if (isAdminContext && !enterpriseGovernanceEnabled && (view === "providers" || view === "policies")) {
      return;
    }
    const activeDest = viewToNavDestination(view);
    if (activeDest && allNavItems.length > 0 && !allNavItems.some((item) => item.id === activeDest)) {
      navigateRoute(allNavItems[0]!.view, { pushHistory: false });
    }
  }, [allNavItems, context, enterpriseGovernanceEnabled, isAdminContext, navigateRoute, runtimeCaps, toast, view]);

  // UX-13 / UX-25: Strictly filter Command Palette actions by role (ZERO admin/infra actions for `user`)
  const paletteActions = useMemo<PaletteAction[]>(() => {
    const list: PaletteAction[] = allNavItems.map((item) => ({
      id: `nav-${item.id}`,
      label: item.label,
      group: t("App.navigate_25df85"),
      icon: item.icon,
      onSelect: () => navigateRoute(item.view),
    }));

    // AUI-3214: Expose persistent-session launch in palette for BOTH personal and admin contexts
    // whenever runtime persistent sessions and launch permissions are active.
    if (context && runtimeCaps?.features.persistent_sessions_enabled && sessionLaunchAvailable(context)) {
      list.push({
        id: "open-session-wizard",
        label: t("newPersistentSession"),
        group: t("App.quick_actions_74df92"),
        keywords: "session sandbox worker unleash lancer",
        icon: <Terminal className="h-4 w-4" aria-hidden="true" />,
        onSelect: () => {
          setSessionAutoWizard(true);
          navigateRoute("workspaces");
        },
      });
    }

    if (context && isAdminContext) {
      list.push({
        id: "open-simulator",
        label: t("simulateActionCta"),
        group: t("App.quick_actions_74df92"),
        keywords: "simuler tester action politique dry-run",
        icon: <Play className="h-4 w-4" aria-hidden="true" />,
        onSelect: () => navigateRoute("simulator"),
      });

      if (can(context, "egress_grant_approve")) {
        list.push({
          id: "open-egress-wizard",
          label: t("addRule"),
          group: t("App.quick_actions_74df92"),
          keywords: "egress réseau règle wizard preset",
          icon: <Plus className="h-4 w-4" aria-hidden="true" />,
          onSelect: () => {
            setEgressAutoDraft({ selector: "tenant", destinations: [], ttlHours: 24 });
            navigateRoute("egress_new");
          },
        });
      }

      // M321 LEV-12 / LEV-21 / LEV-18: Deep Command Palette commands (Admin-only RBAC gated)
      list.push({
        id: "m321-emergency-center",
        label: t("m321.cmd.emergencyCenter"),
        group: t("m321.cmd.groupM321"),
        keywords: "urgence kill switch containment arrêt couper mfa",
        icon: <OctagonX className="h-4 w-4" aria-hidden="true" />,
        onSelect: () => {
          setEmergencyContainTarget({ kind: "workspace", id: "" });
          setEmergencyContainOpen(true);
        },
      });
      if (can(context, "launch_approve")) {
        list.push({
          id: "m321-suite-inbox",
          label: t("m321.cmd.suiteInbox"),
          group: t("m321.cmd.groupM321"),
          keywords: "approvals suite validations boite hector unleash",
          icon: <CheckSquare className="h-4 w-4" aria-hidden="true" />,
          onSelect: () => navigateByName("/approvals?tab=suite"),
        });
      }
      if (can(context, "events_read_metadata")) {
        list.push({
          id: "m321-verify-integrity",
          label: t("m321.cmd.verifyIntegrity"),
          group: t("m321.cmd.groupM321"),
          keywords: "intégrité hash audit journal verify sha256",
          icon: <ShieldAlert className="h-4 w-4" aria-hidden="true" />,
          onSelect: () => {
            navigateRoute("journal");
            const client = apiRef.current;
            if (client && typeof client.adminIntegrity === "function") {
              void client
                .adminIntegrity()
                .then((res) => {
                  if (res.valid) toast.success(t("m321.journal.integrityOk"));
                  else toast.error(t("m321.journal.integrityFail"));
                })
                .catch((err) => toast.error(errorMessage(err, localeRef.current)));
            }
          },
        });
      }
      if (can(context, "egress_policies_read") || can(context, "egress_attempts_read")) {
        list.push(
          {
            id: "m321-egress-pending",
            label: t("m321.cmd.egressPending"),
            group: t("m321.cmd.groupM321"),
            keywords: "egress réseau demandes attente pending",
            icon: <GlobeLock className="h-4 w-4" aria-hidden="true" />,
            onSelect: () => navigateByName("/egress?tab=pending"),
          },
          {
            id: "m321-egress-denied",
            label: t("m321.cmd.egressDenied"),
            group: t("m321.cmd.groupM321"),
            keywords: "egress réseau blocages refus denied",
            icon: <GlobeLock className="h-4 w-4" aria-hidden="true" />,
            onSelect: () => navigateByName("/egress?tab=denied"),
          },
          {
            id: "m321-egress-grants",
            label: t("m321.cmd.egressGrants"),
            group: t("m321.cmd.groupM321"),
            keywords: "egress réseau autorisations grants temporaires",
            icon: <GlobeLock className="h-4 w-4" aria-hidden="true" />,
            onSelect: () => navigateByName("/egress?tab=grants"),
          },
          {
            id: "m321-egress-coverage",
            label: t("m321.cmd.egressCoverage"),
            group: t("m321.cmd.groupM321"),
            keywords: "egress réseau couverture capteurs coverage",
            icon: <GlobeLock className="h-4 w-4" aria-hidden="true" />,
            onSelect: () => navigateByName("/egress?tab=coverage"),
          },
        );
      }
      list.push(
        {
          id: "m321-provision-workspace",
          label: t("m321.cmd.provisionWorkspace"),
          group: t("m321.cmd.groupM321"),
          keywords: "espace workspace ovpt provision creer",
          icon: <Plus className="h-4 w-4" aria-hidden="true" />,
          onSelect: () => setProvisionWizardOpen(true),
        },
        {
          id: "m321-emergency-revoke",
          label: t("m321.cmd.emergencyRevoke"),
          group: t("m321.cmd.groupM321"),
          keywords: "révocation urgence utilisateur revoke offboarding mfa",
          icon: <UserX className="h-4 w-4" aria-hidden="true" />,
          onSelect: () => {
            setEmergencyRevokeSubject("");
            setEmergencyRevokeOpen(true);
          },
        },
      );

      list.push({
        id: "open-health",
        label: t("serviceVersions"),
        group: t("App.diagnostics_af42f9"),
        keywords: "santé status gateway version mode",
        icon: <Activity className="h-4 w-4" aria-hidden="true" />,
        onSelect: () => setHealthOpen(true),
      });
    }

    if (pairedModeContext) {
      list.push({
        id: "m321-quick-toggle-mode",
        label: isAdminContext ? t("m321.shell.switchToPersonal") : t("m321.shell.switchToAdmin"),
        group: t("App.workspaces_e153b5"),
        keywords: "mode personnel admin bascule switch",
        icon: <ArrowLeftRight className="h-4 w-4" aria-hidden="true" />,
        onSelect: handleQuickToggleMode,
      });
    }

    if (identity && identity.contexts.length > 1) {
      list.push({
        id: "switch-ctx",
        label: t("navContexts"),
        group: t("App.workspaces_e153b5"),
        icon: <Layers className="h-4 w-4" aria-hidden="true" />,
        onSelect: () => navigateRoute("contexts"),
      });
    }
    // AUI-4787: Every preference action supplies its matching icon for aligned columns.
    list.push({
      id: "guided-tour",
      label: t("guidedTour"),
      group: t("App.preferences_1cbffa"),
      keywords: "guide visite tour onboarding aide help",
      icon: <Compass className="h-4 w-4" aria-hidden="true" />,
      onSelect: () => setTourOpen(true),
    });
    list.push({
      id: "toggle-theme",
      label: dark ? t("lightTheme") : t("darkTheme"),
      group: t("App.preferences_1cbffa"),
      icon: dark ? <Sun className="h-4 w-4" aria-hidden="true" /> : <Moon className="h-4 w-4" aria-hidden="true" />,
      onSelect: handleToggleTheme,
    });
    list.push({
      id: "toggle-lang",
      label: t("switchLanguage"),
      group: t("App.preferences_1cbffa"),
      icon: <Globe className="h-4 w-4" aria-hidden="true" />,
      onSelect: toggleLocale,
    });
    return list;
  }, [allNavItems, context, dark, handleQuickToggleMode, handleToggleTheme, identity, isAdminContext, locale, navigateByName, navigateRoute, pairedModeContext, runtimeCaps, t, toast, toggleLocale]);

  // UX-29 & WCAG 2.4.2: Canonical browser tab title `^OVPT · .+`
  useEffect(() => {
    if (!identity) {
      document.title = `OVPT · AI-Guard — ${t("signInTitle")}`;
      return;
    }
    if (!context || view === "contexts") {
      document.title = `OVPT · AI-Guard — ${t("chooseWorkspace")}`;
      return;
    }
    if (view === "not_found") {
      document.title = `OVPT · AI-Guard — ${t("App.page_not_found_92b076")}`;
      return;
    }
    const activeDest = viewToNavDestination(view);
    const activeItem = activeDest ? allNavItems.find((item) => item.id === activeDest) : undefined;
    document.title = activeItem ? `OVPT · AI-Guard — ${activeItem.label}` : "OVPT · AI-Guard";
  }, [allNavItems, context, identity, t, view]);

  // AUI-1567: Compute focused resume offer for ContextsView only after expiration/invalidation.
  const interruptedResume = useMemo<InterruptedContextResume | null>(() => {
    if (!interruptedSession) return null;
    const viewLabels: Partial<Record<AppViewId, string>> = {
      overview: t("navOverviewAdmin"),
      workspaces: t("navSessions"),
      workspace_detail: t("navSessions"),
      workspace_launch: t("navSessions"),
      launch_unleash: t("navMyWorkspace"),
      approvals: t("navApprovals"),
      egress: t("navEgress"),
      egress_new: t("navEgress"),
      journal: t("navJournal"),
      journal_event: t("navJournal"),
      supervision: t("navSupervision"),
      simulator: t("navSimulator"),
      providers: t("navProviders"),
      policies: t("navPolicies"),
      memberships: t("navUsers"),
      usage: t("navUsage"),
      configuration: t("navConfig"),
    };
    const dest = viewToNavDestination(interruptedSession.view);
    return {
      viewLabel: viewLabels[interruptedSession.view] ?? interruptedSession.view,
      isEquivalent: (candidate: HumanContext) => {
        if (
          candidate.tenant_id !== interruptedSession.previousContext.tenant_id ||
          candidate.organization_scope !== interruptedSession.previousContext.organization_scope ||
          candidate.mode !== interruptedSession.previousContext.mode
        ) {
          return false;
        }
        if (candidate.mode !== "administration" && isAdminOnlyView(interruptedSession.view)) {
          return false;
        }
        if (!dest) return true;
        const offered = navDestinations(candidate, false);
        return offered.primary.includes(dest) || offered.admin.includes(dest);
      },
      onResume: handleResumeInterruptedContext,
    };
  }, [handleResumeInterruptedContext, interruptedSession, t]);

  const activeTourRole = context ? (isAdminContext ? "admin" : "personal") : undefined;
  const hasPersonalSessionsAccess = Boolean(
    context &&
      !isAdminContext &&
      (can(context, "session_launch_prepare") ||
        can(context, "session_launch") ||
        can(context, "session_message_send") ||
        can(context, "resources_read")),
  );
  const tourSteps = useMemo(
    () => buildAiGuardTourSteps({ hasPersonalSessionsAccess }),
    [hasPersonalSessionsAccess],
  );
  useEffect(() => {
    if (!identity || !context || !activeTourRole) {
      setTourOpen(false);
      return;
    }
    if (view === "contexts" || view === "workspace_launch" || isDirectUnleashLaunchRoute(route) || ssoRenewing) {
      return;
    }
    const autoKey = `${context.id}:${activeTourRole}`;
    if (tourAutoCheckedKeyRef.current === autoKey) return;
    tourAutoCheckedKeyRef.current = autoKey;
    const conflictingModal = paletteOpen || simulatorOpen || healthOpen || mobileMenuOpen;
    if (shouldAutoStartTour(AI_GUARD_TOUR_PRODUCT_KEY, conflictingModal, activeTourRole)) {
      setTourOpen(true);
    }
  }, [activeTourRole, context, healthOpen, identity, mobileMenuOpen, paletteOpen, route, simulatorOpen, ssoRenewing, view]);

  // Unauthenticated view (AUI-4407 / R2-V1-AUI-1660: pass typed LoginNoticeCode for dynamic FR/EN translation)
  if (!identity || !apiRef.current) {
    return (
      <LoginView
        noticeCode={loginNotice}
        completingSso={oidcCompleting}
        localAuthLoading={identityLoading && !oidcCompleting}
        dark={dark}
        onToggleTheme={handleToggleTheme}
        onLocalLogin={connectWithToken}
      />
    );
  }

  const api = apiRef.current;
  const activeDest = viewToNavDestination(view);
  const activeInAdminDropdown = Boolean(activeDest && adminNavItems.some((item) => item.id === activeDest));
  const onboardingScopeKey = context
    ? `${identity.principal.kind}:${
        identity.principal.kind === "human_oidc"
          ? identity.principal.subject
          : identity.principal.account_id
      }:${context.id}`
    : "";
  const onboardingDismissed = Boolean(onboardingScopeKey && dismissedOnboardingKeys.has(onboardingScopeKey));
  const showGlobalRefresh = Boolean(context && view !== "workspace_launch") && !isDirectUnleashLaunchRoute(route);
  const paletteShortcutLabel = commandPaletteShortcutLabel();

  return (
    <div className="min-h-dvh flex flex-col bg-[var(--ovpt-canvas)] text-[var(--ovpt-text-primary)]">
      {/* UX-10 / AUI-1667 (WCAG 2.2 AA 2.4.1 Bypass Blocks without mutating URL hash/history) */}
      <a
        href="#main-content"
        data-testid="skip-to-main"
        onClick={(e) => {
          e.preventDefault();
          const mainEl = document.getElementById("main-content");
          if (mainEl) {
            mainEl.focus();
            mainEl.scrollIntoView?.({ block: "start" });
          }
        }}
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-lg focus:bg-[var(--ovpt-accent)] focus:px-3 focus:py-2 focus:text-xs focus:font-semibold focus:text-[var(--ovpt-accent-ink)] focus:shadow-[var(--ovpt-shadow-md)]"
      >
        {t("skipToMain")}
      </a>

      {/* UX-08 / AUI-2659 / AUI-4650 / AUI-5032 / R2-VIS-B-003 / R2-VIS-B-013: Compact Mono-Bar OVPT v2.1 Header aligned with main & footer (max-w-[1640px]) */}
      <header data-testid="app-header" className="sticky top-0 z-30 h-14 max-h-16 border-b border-[var(--ovpt-border)] bg-[var(--ovpt-surface)]">
        <div className="w-full max-w-[1640px] mx-auto flex h-full items-center justify-between gap-2 px-4 sm:px-6 lg:px-8">
          <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-1">
            {context ? (
              <button
                type="button"
                onClick={() => setMobileMenuOpen(true)}
                disabled={ssoRenewing}
                aria-label={t("menuOpen")}
                data-testid="mobile-menu-open"
                data-tour="mobile-menu-open"
                className="flex lg:hidden shrink-0 min-h-[44px] min-w-[44px] h-11 w-11 items-center justify-center rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-primary)] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Menu className="h-4 w-4" aria-hidden="true" />
              </button>
            ) : null}

            {/* AUI-3202 / AUI-5028: Static brand mark without context; >= 44px active hit area without scaling logo */}
            {context ? (
              <button
                type="button"
                onClick={() => {
                  if (ssoRenewing) return;
                  const dest = defaultViewForContext(
                    context,
                    Boolean(runtimeCaps?.features.persistent_sessions_enabled),
                    enterpriseGovernanceEnabled,
                  );
                  navigateRoute(dest ? navDestinationToView(dest) : "contexts");
                }}
                aria-label="OVPT · AI-Guard"
                data-testid="header-brand-btn"
                className="inline-flex min-h-[44px] items-center py-1.5 px-1 shrink-0 cursor-pointer rounded-lg"
              >
                <BrandMark compact />
              </button>
            ) : (
              <div
                data-testid="header-brand-static"
                aria-label="OVPT · AI-Guard"
                className="inline-flex items-center shrink-0"
              >
                <BrandMark compact />
              </div>
            )}

            {/* Inline Primary Navigation (Desktop >= lg, single row, ZERO horizontal scroll trap) */}
            {context && allNavItems.length > 0 ? (
              <nav
                aria-label={t("mainNavigation")}
                data-testid="primary-nav"
                className="hidden lg:flex items-center gap-0.5 2xl:gap-1 min-w-0 pl-2 border-l border-[var(--ovpt-border)]"
              >
                {primaryNavItems.map((item) => {
                  const active = activeDest === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      disabled={ssoRenewing}
                      aria-current={active ? "page" : undefined}
                      data-testid={`nav-${item.id}`}
                      data-tour={`nav-${item.id}`}
                      onClick={() => navigateRoute(item.view)}
                      className={cn(
                        "relative inline-flex items-center gap-1 2xl:gap-1.5 rounded-lg border px-1.5 xl:px-2 2xl:px-2.5 py-2 min-h-[44px] text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed",
                        active
                          ? "border-[var(--ovpt-accent)] bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)] font-semibold after:absolute after:inset-x-2 after:bottom-1 after:h-0.5 after:rounded-full after:bg-[var(--ovpt-accent)]"
                          : "border-transparent text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)]",
                      )}
                    >
                      <span className="hidden 2xl:inline-flex shrink-0">{item.icon}</span>
                      <span>{item.shortLabel ?? item.label}</span>
                      {item.badge ? (
                        <span
                          aria-label={item.badgeAriaLabel}
                          className="rounded-full border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] px-1.5 py-0.5 text-[10px] font-bold text-[var(--ovpt-warn-ink)] tabular-nums"
                        >
                          {item.badge}
                        </span>
                      ) : null}
                    </button>
                  );
                })}

                {adminNavItems.length > 0 ? (
                  <DropdownMenu.Root modal={false}>
                    <DropdownMenu.Trigger asChild>
                      <button
                        type="button"
                        disabled={ssoRenewing}
                        data-testid="nav-admin-menu"
                        className={cn(
                          "relative inline-flex items-center gap-1 2xl:gap-1.5 rounded-lg border px-1.5 xl:px-2 2xl:px-2.5 py-2 min-h-[44px] text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed",
                          activeInAdminDropdown
                            ? "border-[var(--ovpt-accent)] bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)] font-semibold after:absolute after:inset-x-2 after:bottom-1 after:h-0.5 after:rounded-full after:bg-[var(--ovpt-accent)]"
                            : "border-transparent text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)]",
                        )}
                      >
                        <Shield className="hidden 2xl:inline-flex h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>{t("App.more_989daf")}</span>
                        <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      </button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.Content
                        align="start"
                        sideOffset={6}
                        onFocus={handleMenuContentFocus}
                        onKeyDown={handleMenuContentKeyDown}
                        data-testid="nav-admin-dropdown-content"
                        className="z-50 min-w-[220px] rounded-xl border border-[var(--ovpt-border-strong)] bg-[var(--ovpt-popover)] p-1.5 shadow-[var(--ovpt-shadow-md)] focus:outline-2 focus:outline-offset-[-2px] focus:outline-[var(--ovpt-focus)] focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
                      >
                        {adminNavItems.map((item) => (
                          <DropdownMenu.Item
                            key={item.id}
                            data-testid={`nav-admin-${item.id}`}
                            onSelect={() => navigateRoute(item.view)}
                            className={cn(
                              "flex cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 text-xs outline-none data-[highlighted]:bg-[var(--ovpt-accent-subtle)] data-[highlighted]:text-[var(--ovpt-accent-subtle-ink)] data-[highlighted]:ring-2 data-[highlighted]:ring-inset data-[highlighted]:ring-[var(--ovpt-focus)] focus:bg-[var(--ovpt-accent-subtle)] focus:text-[var(--ovpt-accent-subtle-ink)] focus:ring-2 focus:ring-inset focus:ring-[var(--ovpt-focus)] focus-visible:bg-[var(--ovpt-accent-subtle)] focus-visible:text-[var(--ovpt-accent-subtle-ink)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--ovpt-focus)]",
                              activeDest === item.id
                                ? "font-semibold text-[var(--ovpt-accent-subtle-ink)] bg-[var(--ovpt-accent-subtle)]"
                                : "text-[var(--ovpt-text-primary)]",
                            )}
                          >
                            {item.icon}
                            <span>{item.label}</span>
                          </DropdownMenu.Item>
                        ))}
                        {isAdminContext && !enterpriseGovernanceEnabled ? (
                          <div
                            data-testid="nav-admin-storage-note"
                            className="mt-1 border-t border-[var(--ovpt-border)] px-3 py-2 text-[11px] text-[var(--ovpt-text-secondary)]"
                          >
                            {t("App.providers_policies_requires_81b9a5")}
                          </div>
                        ) : null}
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>
                ) : null}
              </nav>
            ) : null}
          </div>

          {/* Compact Right Utility Actions (AIG-B02 decluttered + SUITE-B01 App Switcher + SUITE-A02 canonical order) */}
          <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
            {/* UX-13 / UX-25: HealthStatusPill strictly hidden for standard `user` (Michel) */}
            {isAdminContext ? (
              <HealthStatusPill
                capabilities={runtimeCaps}
                authMethod={identity.authentication.method === "oidc_access_token" ? "oidc" : "local"}
                openExternal={healthOpen}
                onOpenExternalChange={setHealthOpen}
                onVersionsChecked={setVersionsMatched}
                onOpenConfiguration={
                  allNavItems.some((item) => item.id === "configuration")
                    ? () => navigateRoute("configuration")
                    : undefined
                }
              />
            ) : null}

            {/* M321 LEV-21: 1-click Perso <-> Admin mode toggle preserving route when dual contexts exist */}
            {pairedModeContext ? (
              <button
                type="button"
                disabled={ssoRenewing}
                onClick={handleQuickToggleMode}
                data-testid="quick-mode-switch-btn"
                aria-label={t("m321.shell.switchModeAria")}
                title={isAdminContext ? t("m321.shell.switchToPersonal") : t("m321.shell.switchToAdmin")}
                className="hidden xl:inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] px-2 text-xs font-medium text-[var(--ovpt-text-primary)] hover:border-[var(--ovpt-control-border-hover)] cursor-pointer shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <ArrowLeftRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="hidden 2xl:inline whitespace-nowrap">
                  {isAdminContext ? t("m321.shell.switchToPersonal") : t("m321.shell.switchToAdmin")}
                </span>
              </button>
            ) : null}

            {/* AIG-B02: Quiet grouped operational actions (Refresh + ⌘K) */}
            <div
              data-testid="header-ops-utilities"
              className="hidden sm:inline-flex items-center gap-0.5 shrink-0"
            >
              {/* AUI-3227 / AUI-4846 / R2-VIS-B-003: Hide global Refresh during live workspace_launch & below sm even when !context */}
              {showGlobalRefresh ? (
                <Button
                  variant="ghost"
                  size="icon"
                  disabled={ssoRenewing}
                  data-testid="nav-refresh-btn"
                  aria-label={t("refresh")}
                  onClick={handleGlobalRefresh}
                  className="hidden sm:inline-flex min-h-[44px] min-w-[44px] h-11 w-11 shrink-0"
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              ) : null}

              <button
                type="button"
                disabled={ssoRenewing}
                onClick={() => setPaletteOpen(true)}
                aria-label={`${t("commandPaletteTitle")} (${paletteShortcutLabel})`}
                title={`${t("commandPaletteTitle")} (${paletteShortcutLabel})`}
                data-testid="header-palette-btn"
                className="hidden sm:inline-flex h-8 items-center gap-1.5 rounded-lg border border-transparent bg-transparent px-2 text-xs text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)] cursor-pointer shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Search className="h-3.5 w-3.5" aria-hidden="true" />
                <kbd
                  data-testid="header-palette-shortcut"
                  className="hidden xl:inline rounded border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-1 text-[10px] font-sans font-medium text-[var(--ovpt-text-primary)] whitespace-nowrap"
                >
                  {paletteShortcutLabel}
                </kbd>
              </button>
            </div>

            {/* SUITE-B01 + SUITE-A02: Unified OVPT Suite utility trio (App Switcher · Guide · Language · Theme) */}
            <div
              data-testid="header-suite-utilities"
              className="hidden sm:inline-flex items-center gap-0.5 border-l border-[var(--ovpt-border)] pl-1.5 shrink-0"
            >
              <OvptAppSwitcher
                currentApp="ai-guard"
                t={t}
                className="hidden sm:inline-flex shrink-0"
                pendingTotal={isAdminContext ? suitePending.total : 0}
                pendingByApp={isAdminContext ? suitePending.byApp : undefined}
                onOpenSuiteInbox={
                  context && isAdminContext && can(context, "launch_approve")
                    ? () => navigateByName("/approvals?tab=suite")
                    : undefined
                }
              />

              <Button
                variant="ghost"
                size="icon"
                disabled={ssoRenewing}
                onClick={() => setTourOpen(true)}
                aria-label={t("startGuidedTour")}
                title={t("guidedTour")}
                data-testid="header-tour-btn"
                data-tour-trigger="true"
                data-tour="tour-replay-trigger"
                className="hidden sm:inline-flex h-8 w-8 shrink-0"
              >
                <Compass className="h-4 w-4" aria-hidden="true" />
              </Button>

              <LanguageSelector
                data-testid="header-lang-toggle"
                variant="header"
                className="hidden sm:inline-flex h-8 min-w-8 px-1.5 shrink-0"
              />

              <Button
                variant="ghost"
                size="icon"
                onClick={handleToggleTheme}
                aria-label={dark ? t("lightTheme") : t("darkTheme")}
                data-testid="header-theme-toggle"
                className="hidden sm:inline-flex h-8 w-8 shrink-0"
              >
                {dark ? <Sun className="h-4 w-4" aria-hidden="true" /> : <Moon className="h-4 w-4" aria-hidden="true" />}
              </Button>
            </div>

            {/* Identity & Context Switcher */}
            <DropdownMenu.Root modal={false}>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  disabled={ssoRenewing}
                  data-testid="header-identity-trigger"
                  data-tour="header-identity-trigger"
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-2 text-xs font-medium text-[var(--ovpt-text-primary)] hover:border-[var(--ovpt-control-border-hover)] cursor-pointer max-w-[130px] sm:max-w-[180px] lg:max-w-[150px] xl:max-w-[240px] 2xl:max-w-[260px] shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <ContextTtlDot expiresAt={context?.expires_at ?? null} locale={locale} />
                  <span className="min-w-0 truncate font-semibold" title={identity.display_name}>
                    {identity.display_name}
                  </span>
                  {context ? (
                    <span
                      data-testid="header-context-mode"
                      className="hidden xl:inline-flex shrink-0 rounded-md bg-[var(--ovpt-surface-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ovpt-text-secondary)] whitespace-nowrap"
                    >
                      <span className="2xl:hidden">
                        {context.mode === "administration"
                          ? "Admin"
                          : t("App.personal_452181")}
                      </span>
                      <span className="hidden 2xl:inline">
                        {context.mode === "administration" ? t("adminMode") : t("personalMode")}
                      </span>
                    </span>
                  ) : null}
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--ovpt-text-secondary)]" aria-hidden="true" />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="end"
                  sideOffset={6}
                  onFocus={handleMenuContentFocus}
                  onKeyDown={handleMenuContentKeyDown}
                  data-testid="header-identity-dropdown-content"
                  className="z-50 min-w-[240px] rounded-xl border border-[var(--ovpt-border-strong)] bg-[var(--ovpt-popover)] p-1.5 shadow-[var(--ovpt-shadow-md)] focus:outline-2 focus:outline-offset-[-2px] focus:outline-[var(--ovpt-focus)] focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
                >
                  <div className="px-3 py-2 border-b border-[var(--ovpt-border)] mb-1">
                    <p className="text-xs font-semibold text-[var(--ovpt-text-primary)]">{identity.display_name}</p>
                    {context ? <ContextTtlSummary context={context} locale={locale} /> : null}
                  </div>
                  {identity.contexts.map((ctx, idx) => {
                    const seenSameMode = identity.contexts
                      .slice(0, idx)
                      .filter((prev) => prev.mode === ctx.mode).length;
                    const ctxSlug =
                      ctx.id
                        .replace(/[^a-z0-9-]+/gi, "-")
                        .replace(/^-+|-+$/g, "")
                        .toLowerCase()
                        .slice(0, 16) || String(seenSameMode + 1);
                    const itemClassName =
                      "flex cursor-pointer items-center justify-between gap-3 rounded-lg px-3 py-2 text-xs text-[var(--ovpt-text-primary)] outline-none data-[highlighted]:bg-[var(--ovpt-accent-subtle)] data-[highlighted]:text-[var(--ovpt-accent-subtle-ink)] data-[highlighted]:ring-2 data-[highlighted]:ring-inset data-[highlighted]:ring-[var(--ovpt-focus)] focus:bg-[var(--ovpt-accent-subtle)] focus:text-[var(--ovpt-accent-subtle-ink)] focus:ring-2 focus:ring-inset focus:ring-[var(--ovpt-focus)] focus-visible:bg-[var(--ovpt-accent-subtle)] focus-visible:text-[var(--ovpt-accent-subtle-ink)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--ovpt-focus)]";
                    const itemBody = (
                      <>
                        <span className="font-medium truncate">
                          {humanTenantName(ctx, locale)} · {ctx.mode === "administration" ? t("adminMode") : t("personalMode")}
                        </span>
                        {context?.id === ctx.id ? <Badge data-testid={`app-badge-active-workspace-item-${ctx.id}`} tone="accent">{t("activeWorkspace")}</Badge> : null}
                      </>
                    );
                    if (seenSameMode === 0) {
                      return (
                        <DropdownMenu.Item
                          key={ctx.id}
                          onSelect={() => handleSelectContext(ctx)}
                          data-testid={`switch-context-${ctx.mode}`}
                          className={itemClassName}
                        >
                          {itemBody}
                        </DropdownMenu.Item>
                      );
                    }
                    return (
                      <DropdownMenu.Item
                        key={ctx.id}
                        onSelect={() => handleSelectContext(ctx)}
                        data-testid={`switch-context-${ctx.mode}-${ctxSlug}`}
                        className={itemClassName}
                      >
                        {itemBody}
                      </DropdownMenu.Item>
                    );
                  })}
                  {identity.contexts.length > 1 ? (
                    <>
                      <DropdownMenu.Separator className="my-1 h-px bg-[var(--ovpt-border)]" />
                      <DropdownMenu.Item
                        onSelect={() => navigateRoute("contexts")}
                        data-testid="header-open-contexts"
                        className="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-xs text-[var(--ovpt-text-secondary)] outline-none data-[highlighted]:bg-[var(--ovpt-accent-subtle)] data-[highlighted]:text-[var(--ovpt-accent-subtle-ink)] data-[highlighted]:ring-2 data-[highlighted]:ring-inset data-[highlighted]:ring-[var(--ovpt-focus)] focus:bg-[var(--ovpt-accent-subtle)] focus:text-[var(--ovpt-accent-subtle-ink)] focus:ring-2 focus:ring-inset focus:ring-[var(--ovpt-focus)] focus-visible:bg-[var(--ovpt-accent-subtle)] focus-visible:text-[var(--ovpt-accent-subtle-ink)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--ovpt-focus)]"
                      >
                        {t("navContexts")}
                      </DropdownMenu.Item>
                    </>
                  ) : null}
                  {/* R2-VIS-B-003: Compact mobile utilities inside identity menu so /contexts has zero header collision */}
                  <div className="sm:hidden">
                    <DropdownMenu.Separator className="my-1 h-px bg-[var(--ovpt-border)]" />
                    <DropdownMenu.Item
                      onSelect={() => setPaletteOpen(true)}
                      data-testid="identity-menu-palette-btn"
                      className="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-xs text-[var(--ovpt-text-primary)] outline-none data-[highlighted]:bg-[var(--ovpt-accent-subtle)] data-[highlighted]:text-[var(--ovpt-accent-subtle-ink)] focus:bg-[var(--ovpt-accent-subtle)]"
                    >
                      <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>{t("commandPaletteTitle")}</span>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      onSelect={handleGlobalRefresh}
                      data-testid="identity-menu-refresh-btn"
                      className="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-xs text-[var(--ovpt-text-primary)] outline-none data-[highlighted]:bg-[var(--ovpt-accent-subtle)] data-[highlighted]:text-[var(--ovpt-accent-subtle-ink)] focus:bg-[var(--ovpt-accent-subtle)]"
                    >
                      <RefreshCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>{t("refresh")}</span>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      onSelect={() => setTourOpen(true)}
                      data-testid="identity-menu-tour-btn"
                      data-tour-trigger="true"
                      className="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-xs text-[var(--ovpt-text-primary)] outline-none data-[highlighted]:bg-[var(--ovpt-accent-subtle)] data-[highlighted]:text-[var(--ovpt-accent-subtle-ink)] focus:bg-[var(--ovpt-accent-subtle)]"
                    >
                      <Compass className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>{t("guidedTour")}</span>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      onSelect={toggleLocale}
                      data-testid="identity-menu-lang-toggle"
                      className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-3 py-2 text-xs text-[var(--ovpt-text-primary)] outline-none data-[highlighted]:bg-[var(--ovpt-accent-subtle)] data-[highlighted]:text-[var(--ovpt-accent-subtle-ink)] focus:bg-[var(--ovpt-accent-subtle)]"
                    >
                      <span className="flex items-center gap-2">
                        <Globe className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>{t("currentLanguage", { lang: localeMeta.label })}</span>
                      </span>
                      <span className="text-[11px] font-medium text-[var(--ovpt-text-secondary)]">
                        {supportedLocales.map((entry) => entry.label).join(" / ")}
                      </span>
                    </DropdownMenu.Item>
                    {supportedLocales.length > 2
                      ? supportedLocales.map((entry) => (
                          <DropdownMenu.Item
                            key={entry.code}
                            onSelect={() => setLocale(entry.code as Locale)}
                            data-testid={`identity-menu-lang-option-${entry.code}`}
                            className="flex cursor-pointer items-center justify-between gap-2 rounded-lg pl-7 pr-3 py-1.5 text-xs text-[var(--ovpt-text-primary)] outline-none data-[highlighted]:bg-[var(--ovpt-accent-subtle)]"
                          >
                            <span>{entry.nativeLabel}</span>
                            {entry.code === locale ? <Check className="h-3 w-3 shrink-0" aria-hidden="true" /> : null}
                          </DropdownMenu.Item>
                        ))
                      : null}
                    <DropdownMenu.Item
                      onSelect={handleToggleTheme}
                      data-testid="identity-menu-theme-toggle"
                      className="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-xs text-[var(--ovpt-text-primary)] outline-none data-[highlighted]:bg-[var(--ovpt-accent-subtle)] data-[highlighted]:text-[var(--ovpt-accent-subtle-ink)] focus:bg-[var(--ovpt-accent-subtle)]"
                    >
                      {dark ? (
                        <Sun className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      ) : (
                        <Moon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      )}
                      <span>{dark ? t("lightTheme") : t("darkTheme")}</span>
                    </DropdownMenu.Item>
                  </div>
                  {/* AIG-B02: Secondary diagnostic & sign-out actions consolidated cleanly inside identity menu */}
                  {isAdminContext ? (
                    <>
                      <DropdownMenu.Separator className="my-1 h-px bg-[var(--ovpt-border)]" />
                      <DropdownMenu.Item
                        onSelect={() => setHealthOpen(true)}
                        data-testid="identity-menu-health-btn"
                        className="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-xs text-[var(--ovpt-text-primary)] outline-none data-[highlighted]:bg-[var(--ovpt-accent-subtle)] data-[highlighted]:text-[var(--ovpt-accent-subtle-ink)] focus:bg-[var(--ovpt-accent-subtle)]"
                      >
                        <Activity className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>{t("serviceVersions")}</span>
                      </DropdownMenu.Item>
                    </>
                  ) : null}
                  <DropdownMenu.Separator className="my-1 h-px bg-[var(--ovpt-border)]" />
                  <DropdownMenu.Item
                    onSelect={() => void handleSignOut()}
                    data-testid="identity-menu-signout-btn"
                    className="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-xs text-[var(--ovpt-text-secondary)] outline-none data-[highlighted]:bg-[var(--ovpt-accent-subtle)] data-[highlighted]:text-[var(--ovpt-accent-subtle-ink)] focus:bg-[var(--ovpt-accent-subtle)]"
                  >
                    <LogOut className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{t("signOut")}</span>
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>

            <Button
              variant="secondary"
              size="sm"
              onClick={() => void handleSignOut()}
              aria-label={t("signOut")}
              title={t("signOut")}
              data-testid="header-signout-btn"
              className="min-h-[44px] min-w-[44px] h-11 w-11 px-0 2xl:w-auto 2xl:px-2.5 shrink-0"
            >
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden 2xl:inline">{t("signOut")}</span>
            </Button>
          </div>
        </div>
      </header>

      {/* Mobile Slide-Out Navigation Drawer (adaptive Light/Dark OVPT v2, R2-VIS-B-013 sticky footer) */}
      <NativeDialog
        open={mobileMenuOpen}
        onClose={() => setMobileMenuOpen(false)}
        variant="drawer-left"
        title="OVPT · AI-Guard"
        subtitle={context ? humanTenantName(context, locale) : undefined}
        dataTestId="mobile-nav-drawer"
      >
        <div className="flex min-h-full flex-col">
          <div className="flex-1 overflow-y-auto space-y-1.5 pb-3">
            {primaryNavItems.map((item) => {
              const active = activeDest === item.id;
              return (
                <button data-testid={`app-btn-button-item-${item.id}`}
                  key={item.id}
                  type="button"
                  disabled={ssoRenewing}
                  aria-current={active ? "page" : undefined}
                  onClick={() => {
                    navigateRoute(item.view);
                    setMobileMenuOpen(false);
                  }}
                  className={cn(
                    "flex min-h-[44px] w-full items-center justify-between gap-2.5 rounded-xl px-3.5 py-2.5 text-sm font-medium transition-colors cursor-pointer disabled:opacity-50",
                    active
                      ? "bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)] font-semibold"
                      : "text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)]",
                  )}
                >
                  <span className="flex items-center gap-2.5">
                    {item.icon}
                    <span>{item.label}</span>
                  </span>
                  {item.badge ? (
                    <span
                      aria-label={item.badgeAriaLabel}
                      className="rounded-full border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] px-2 py-0.5 text-[11px] font-bold text-[var(--ovpt-warn-ink)] tabular-nums"
                    >
                      {item.badge}
                    </span>
                  ) : null}
                </button>
              );
            })}

            {adminNavItems.length > 0 ? (
              <div className="pt-2 mt-2 border-t border-[var(--ovpt-border)] space-y-1">
                <p className="px-3.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--ovpt-text-secondary)]">
                  {t("navAdminMenu")}
                </p>
                {adminNavItems.map((item) => {
                  const active = activeDest === item.id;
                  return (
                    <button data-testid={`app-btn-button-item-2-${item.id}`}
                      key={item.id}
                      type="button"
                      disabled={ssoRenewing}
                      aria-current={active ? "page" : undefined}
                      onClick={() => {
                        navigateRoute(item.view);
                        setMobileMenuOpen(false);
                      }}
                      className={cn(
                        "flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-sm font-medium transition-colors cursor-pointer disabled:opacity-50",
                        active
                          ? "bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)] font-semibold"
                          : "text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)]",
                      )}
                    >
                      {item.icon}
                      <span>{item.label}</span>
                    </button>
                  );
                })}
                {isAdminContext && !enterpriseGovernanceEnabled ? (
                  <p className="px-3.5 py-1.5 text-[11px] text-[var(--ovpt-text-secondary)]">
                    {t("App.providers_policies_sqlite_st_60c27b")}
                  </p>
                ) : null}
              </div>
            ) : null}

            <div className="pt-3 mt-3 border-t border-[var(--ovpt-border)] space-y-1">
              {/* AUI-4722: Explicit touch trigger for Command Palette at <= 390px */}
              <button
                type="button"
                disabled={ssoRenewing}
                data-testid="mobile-palette-btn"
                onClick={() => {
                  setMobileMenuOpen(false);
                  setPaletteOpen(true);
                }}
                className="flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-sm font-medium text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)] cursor-pointer disabled:opacity-50"
              >
                <Search className="h-4 w-4" aria-hidden="true" />
                <span>{t("commandPaletteTitle")}</span>
              </button>
              <button
                type="button"
                disabled={ssoRenewing}
                data-testid="mobile-tour-btn"
                data-tour-trigger="true"
                onClick={() => {
                  setMobileMenuOpen(false);
                  setTourOpen(true);
                }}
                className="flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-sm font-medium text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)] cursor-pointer disabled:opacity-50"
              >
                <Compass className="h-4 w-4" aria-hidden="true" />
                <span>{t("guidedTour")}</span>
              </button>
              {isAdminContext ? (
                <button
                  type="button"
                  disabled={ssoRenewing}
                  data-testid="mobile-health-btn"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    setHealthOpen(true);
                  }}
                  className="flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-sm font-medium text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)] cursor-pointer disabled:opacity-50"
                >
                  <Activity className="h-4 w-4" aria-hidden="true" />
                  <span>{t("serviceVersions")}</span>
                </button>
              ) : null}
            </div>
          </div>

          {/* R2-VIS-B-013: Pinned mobile drawer footer grouping Theme, Language, and Refresh */}
          <div
            data-testid="mobile-nav-footer"
            className="sticky bottom-0 z-10 -mx-5 -mb-4 mt-auto flex items-center justify-between gap-1.5 border-t border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] px-4 py-2.5"
          >
            <button
              type="button"
              onClick={() => {
                handleToggleTheme();
                setMobileMenuOpen(false);
              }}
              data-testid="mobile-theme-toggle"
              aria-label={dark ? t("lightTheme") : t("darkTheme")}
              className="flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] px-2.5 py-2 text-xs font-medium text-[var(--ovpt-text-primary)] hover:border-[var(--ovpt-control-border-hover)] cursor-pointer"
            >
              {dark ? <Sun className="h-4 w-4 shrink-0" aria-hidden="true" /> : <Moon className="h-4 w-4 shrink-0" aria-hidden="true" />}
              <span className="truncate">{dark ? (t("App.light_a6c041")) : (t("App.dark_dbf850"))}</span>
            </button>
            <LanguageSelector
              data-testid="mobile-lang-toggle"
              variant="mobile"
              onLocaleSelect={() => setMobileMenuOpen(false)}
            />
            {showGlobalRefresh ? (
              <button
                type="button"
                disabled={ssoRenewing}
                data-testid="mobile-refresh-btn"
                aria-label={t("refresh")}
                onClick={() => {
                  handleGlobalRefresh();
                  setMobileMenuOpen(false);
                }}
                className="flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-xl border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] px-2.5 py-2 text-xs font-medium text-[var(--ovpt-text-primary)] hover:border-[var(--ovpt-control-border-hover)] cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="truncate">{t("refresh")}</span>
              </button>
            ) : null}
          </div>
        </div>
      </NativeDialog>

      {/* Main Content Area */}
      <main data-testid="app-main"
        id="main-content"
        tabIndex={-1}
        aria-busy={ssoRenewing || undefined}
        className="flex-1 w-full max-w-[1640px] mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8 focus:outline-none space-y-4"
      >
        {/* AUI-2657: Explicit SSO renewal banner suspending actions while the old client is closed */}
        {ssoRenewing ? (
          <div
            role="status"
            aria-live="polite"
            data-testid="sso-renewing-banner"
            className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--ovpt-info-border)] bg-[var(--ovpt-info-bg)] px-5 py-3.5 text-xs text-[var(--ovpt-info-ink)]"
          >
            <span className="font-medium">
              {t("App.renewing_your_sso_session_re_234d58")}
            </span>
          </div>
        ) : null}

        {/* AUI-1722 / R2-V1-AUI-1722: Persistent common read-budget banner across ALL views, even when context is null */}
        {readBudgetStopped ? (
          <div
            role="status"
            data-testid="read-budget-banner"
            className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] px-5 py-3.5 text-xs text-[var(--ovpt-warn-ink)]"
          >
            <span className="flex items-center gap-2 font-medium">
              <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{t("budgetStopped")}</span>
            </span>
            <Button
              variant="secondary"
              size="sm"
              loading={budgetResuming}
              disabled={ssoRenewing}
              data-testid="read-budget-operator-retry"
              onClick={() => void handleShellBudgetRecovery()}
            >
              {t("operatorRetry")}
            </Button>
          </div>
        ) : null}

        <div
          className={cn(ssoRenewing && "pointer-events-none opacity-60")}
          inert={ssoRenewing}
        >
        {inboundSuiteCtx ? (
          <div className="mb-4">
            <SuiteReturnBanner
              inbound={inboundSuiteCtx}
              resolution={suiteResolution}
              onDismiss={() => {
                setInboundSuiteCtx(null);
                setSuiteResolution(null);
              }}
            />
          </div>
        ) : null}
        <ViewErrorBoundary
          resetKey={`${view}:${context?.id ?? ""}`}
          locale={locale}
          onRetry={() => setLazyRetryGen((n) => n + 1)}
        >
        <Suspense fallback={<ViewFallback />}>
          {!context || view === "contexts" ? (
            <ContextsView
              identity={identity}
              activeContextId={context?.id ?? null}
              loading={identityLoading}
              bootstrappingPersonal={bootstrappingPersonal}
              error={identityError}
              interruptedResume={interruptedResume}
              onSelect={handleSelectContext}
              onOpenUnleashDirect={handleOpenUnleashDirect}
              onBootstrapAndOpenUnleash={() => void handleBootstrapPersonalAndOpenUnleash()}
              onRefreshIdentity={() => void refreshIdentity()}
            />
          ) : view === "not_found" ? (
            <section
              data-testid="route-not-found"
              className="mx-auto max-w-3xl w-full rounded-2xl border border-[var(--ovpt-border)] bg-[var(--ovpt-surface)] p-6 text-center space-y-4 shadow-[var(--shadow-sm)]"
            >
              <h1
                data-view-heading=""
                tabIndex={-1}
                className="text-xl font-semibold text-[var(--ovpt-text-primary)] focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
              >
                {t("App.page_not_found_92b076")}
              </h1>
              <p className="text-sm text-[var(--ovpt-text-secondary)]">
                {t("App.the_requested_address_does_n_bafa3b")}
              </p>
              {route.unknownPath ? (
                <p className="rounded-lg border border-[var(--ovpt-border)] bg-[var(--ovpt-surface-elevated)] px-3 py-1.5 font-mono text-xs text-[var(--ovpt-text-secondary)] break-all">
                  {route.unknownPath}
                </p>
              ) : null}
              <div className="pt-1">
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="route-not-found-home"
                  onClick={() => {
                    const dest = defaultViewForContext(
                      context,
                      Boolean(runtimeCaps?.features.persistent_sessions_enabled),
                      enterpriseGovernanceEnabled,
                    );
                    navigateRoute(dest ? navDestinationToView(dest) : "contexts", { pushHistory: true });
                  }}
                >
                  {t("App.return_to_authorized_home_4fd9e5")}
                </Button>
              </div>
            </section>
          ) : (view === "providers" || view === "policies") && isAdminContext && !enterpriseGovernanceEnabled ? (
            (() => {
              const defaultDest = defaultViewForContext(
                context,
                Boolean(runtimeCaps?.features.persistent_sessions_enabled),
                enterpriseGovernanceEnabled,
              );
              const storageActions = resolveStorageUnavailableActions({
                allNavItems,
                defaultDest,
                locale,
                configLabel: t("navConfig"),
              });
              return (
                <section
                  data-testid="enterprise-governance-storage-unavailable"
                  role="status"
                  className="mx-auto max-w-3xl w-full rounded-2xl border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] p-6 space-y-3 text-sm text-[var(--ovpt-warn-ink)]"
                >
                  <h1
                    data-view-heading=""
                    tabIndex={-1}
                    className="text-lg font-semibold focus:outline-none focus-visible:outline-2 focus-visible:outline-[var(--ovpt-focus)]"
                  >
                    {view === "providers"
                      ? t("App.ai_providers_models_unavaila_577314")
                      : t("App.workspaces_storage_policy_un_dc49d0")}
                  </h1>
                  <p className="text-xs leading-relaxed">
                    {t("App.this_workspace_runs_on_a_mys_347546")}
                  </p>
                  <div className="flex flex-wrap gap-2 pt-1">
                    {storageActions.showConfiguration ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        data-testid="storage-unavailable-config-btn"
                        onClick={() => navigateRoute("configuration", { pushHistory: true })}
                      >
                        {storageActions.configLabel}
                      </Button>
                    ) : null}
                    <Button
                      variant="primary"
                      size="sm"
                      data-testid="storage-unavailable-return-btn"
                      onClick={() => navigateRoute(storageActions.returnView, { pushHistory: true })}
                    >
                      {storageActions.returnLabel}
                    </Button>
                  </div>
                </section>
              );
            })()
          ) : view === "launch_unleash" || isDirectUnleashLaunchRoute(route) ? (
            <WorkspaceLaunchView
              key={JSON.stringify([context.id, context.authorization_version, "direct-unleash"])}
              api={api}
              directUnleash
              hideBrandMark
              onBack={() => navigateRoute("workspaces")}
            />
          ) : view === "workspace_launch" && route.workspaceId ? (
            <WorkspaceLaunchView
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              workspaceId={route.workspaceId}
              hideBrandMark
              onBack={() => navigateRoute("workspaces")}
            />
          ) : view === "workspaces" || view === "workspace_detail" ? (
            <WorkspacesView
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              context={context}
              capabilities={runtimeCaps}
              aifmMode2Enabled={runtimeCaps?.features.aifm_mode2_enabled}
              routeQuery={route.query}
              principal={identity.principal}
              refreshSignal={refreshSignal}
              selectedWorkspaceId={view === "workspace_detail" ? route.workspaceId : undefined}
              autoOpenWizard={sessionAutoWizard}
              inboundInspect={route.query.inspect ?? inboundSuiteCtx?.inspect ?? null}
              onClearAutoOpenWizard={() => setSessionAutoWizard(false)}
              onSwitchContexts={identity.contexts.length > 1 ? () => navigateRoute("contexts") : undefined}
              onOpenWorkspaceLaunch={(id) => navigateRoute("workspace_launch", { workspaceId: id })}
              onOpenWorkspaceDetail={(id) => navigateRoute("workspace_detail", { workspaceId: id })}
              onBackToWorkspaces={() => navigateRoute("workspaces")}
              onOpenProvisionWizard={isAdminContext ? () => setProvisionWizardOpen(true) : undefined}
              onNavigate={(v) => navigateByName(v)}
            />
          ) : view === "overview" && isAdminContext ? (
            <OverviewView
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              context={context}
              refreshSignal={refreshSignal}
              versionsMatched={versionsMatched}
              hasSimulatedAction={simulatedContextIds.has(context.id)}
              hasOpenedWorkspaceOrSession={openedWorkspaceContextIds.has(context.id)}
              onboardingDismissed={onboardingDismissed}
              hideBudgetBanner={readBudgetStopped}
              onDismissOnboarding={() => {
                if (!onboardingScopeKey) return;
                setDismissedOnboardingKeys((prev) => {
                  const next = new Set(prev);
                  next.add(onboardingScopeKey);
                  return next;
                });
              }}
              onOpenSimulator={() => handleOpenFullSimulator()}
              onOpenHealth={() => setHealthOpen(true)}
              onStartTour={() => setTourOpen(true)}
              onOpenEmergencyContain={() => {
                setEmergencyContainTarget({ kind: "workspace", id: "" });
                setEmergencyContainOpen(true);
              }}
              onOpenEgressWizard={() => {
                if (can(context, "egress_grant_approve")) {
                  setEgressAutoDraft({ selector: "tenant", destinations: [], ttlHours: 24 });
                  navigateRoute("egress_new");
                } else {
                  navigateRoute("egress");
                }
              }}
              onNavigate={(v, target) => {
                setAttentionTarget(target);
                navigateByName(v);
              }}
              onAccessDoubt={() => void refreshIdentity()}
              onPendingApprovalsState={({ count, malformedCount, error }: { count: number | null; malformedCount: number; error?: boolean }) =>
                updateApprovalsBadge(context.id, count, malformedCount, error)
              }
              onBudgetRecovered={() => setReadBudgetStopped(false)}
            />
          ) : view === "simulator" && isAdminContext ? (
            <PolicySimulatorWorkspace
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              capabilities={runtimeCaps}
              syncUrl
              standalone
              initialTarget={route.query.domain ?? simulatorTarget ?? inboundSuiteCtx?.domain ?? null}
              onSimulated={() =>
                setSimulatedContextIds((prev) => {
                  const next = new Set(prev);
                  next.add(context.id);
                  return next;
                })
              }
              onOpenEgressWithHosts={
                can(context, "egress_grant_approve")
                  ? (hosts) => {
                      setEgressAutoDraft({ selector: "tenant", destinations: hosts, ttlHours: 24 });
                      navigateRoute("egress_new");
                    }
                  : undefined
              }
            />
          ) : view === "approvals" && isAdminContext ? (
            <ApprovalsView
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              context={context}
              refreshSignal={refreshSignal}
              onApprovalsStateChange={({ count, malformedCount, error }: { count: number | null; malformedCount: number; error?: boolean }) =>
                updateApprovalsBadge(context.id, count, malformedCount, error)
              }
              onOpenSimulator={() => handleOpenFullSimulator()}
              onNavigate={(v) => navigateByName(v)}
              onSuiteResolved={handleSuiteResolved}
            />
          ) : (view === "egress" || view === "egress_new") && isAdminContext ? (
            <EgressView
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              context={context}
              capabilities={runtimeCaps}
              refreshSignal={refreshSignal}
              autoOpenDraft={egressAutoDraft}
              autoOpenNew={view === "egress_new" && can(context, "egress_grant_approve")}
              inboundDomain={route.query.domain ?? inboundSuiteCtx?.domain ?? null}
              onClearAutoOpenDraft={() => {
                setEgressAutoDraft(null);
              }}
              onWizardClose={() => {
                setEgressAutoDraft(null);
                if (view === "egress_new") navigateRoute("egress", { pushHistory: false });
              }}
              onOpenFullSimulator={handleOpenFullSimulator}
              onOpenJournal={handleOpenJournalWithQuery}
              onSuiteResolved={handleSuiteResolved}
            />
          ) : view === "providers" && isAdminContext ? (
            <ProvidersAdminView
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              refreshSignal={refreshSignal}
              inboundQuery={route.query.q ?? inboundSuiteCtx?.q ?? null}
              onSuiteResolved={handleSuiteResolved}
            />
          ) : view === "policies" && isAdminContext ? (
            <PoliciesAdminView
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              refreshSignal={refreshSignal}
            />
          ) : view === "supervision" && isAdminContext ? (
            <SupervisionView
              key={JSON.stringify([context.id, context.authorization_version])}
              initialSearch={fleetFilter?.id === context.id ? fleetFilter.term : ""}
              onSearchChange={(term) => setFleetFilter({ id: context.id, term })}
              initialTarget={attentionTarget}
              api={api}
              context={context}
              principal={identity.principal}
              refreshSignal={refreshSignal}
              onBudgetRecovered={() => setReadBudgetStopped(false)}
              onNavigate={(v) => navigateByName(v)}
            />
          ) : (view === "journal" || view === "journal_event") && isAdminContext ? (
            <JournalView
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              context={context}
              refreshSignal={refreshSignal}
              inboundQuery={journalInboundQuery?.contextId === context.id ? journalInboundQuery.query : null}
              onOpenSimulator={handleOpenFullSimulator}
              onNavigate={(v) => navigateByName(v)}
            />
          ) : view === "memberships" && isAdminContext ? (
            <UsersView
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              context={context}
              refreshSignal={refreshSignal}
              onContextChanged={() => void refreshIdentity()}
              onNavigate={(v) => navigateByName(v)}
              onOpenEmergencyRevoke={(subject) => {
                setEmergencyRevokeSubject(subject ?? "");
                setEmergencyRevokeOpen(true);
              }}
            />
          ) : view === "usage" && isAdminContext ? (
            <UsageView
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              context={context}
              refreshSignal={refreshSignal}
              navigation={usageNavigation}
              onNavigationChange={setUsageNavigation}
              inboundWs={route.query.ws ?? inboundSuiteCtx?.ws ?? null}
              onNavigate={(v) => navigateByName(v)}
            />
          ) : view === "configuration" && isAdminContext ? (
            <ConfigurationView
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              capabilities={runtimeCaps}
              refreshSignal={refreshSignal}
            />
          ) : null}
        </Suspense>
        </ViewErrorBoundary>
        </div>
      </main>

      {/* Subtle Footer — BuildIdentityPill shown ONLY to Administration roles (UX-20 / UX-25 / AUI-3203 / AUI-4411) */}
      <footer data-testid="app-footer" className="border-t border-[var(--ovpt-border)] bg-[var(--ovpt-canvas)]">
        <div className="w-full max-w-[1640px] mx-auto flex flex-wrap items-center justify-between gap-3 px-4 sm:px-6 lg:px-8 py-3">
          {isAdminContext ? <BuildIdentityPill announce={false} /> : null}
          <span className="text-xs text-[var(--ovpt-text-secondary)]">OVPT · AI-Guard</span>
        </div>
      </footer>

      {context && isAdminContext ? (
        <>
          <EmergencyContainDrawer
            open={emergencyContainOpen}
            onClose={() => setEmergencyContainOpen(false)}
            api={api}
            initialTargetKind={emergencyContainTarget.kind}
            initialTargetId={emergencyContainTarget.id}
            onContained={(receipt) => {
              handleSuiteResolved("emergency_contained", receipt.containment_id);
              setRefreshSignal((n) => n + 1);
            }}
          />
          <SuiteProvisionWizardModal
            open={provisionWizardOpen}
            onClose={() => setProvisionWizardOpen(false)}
            api={api}
            onProvisioned={() => setRefreshSignal((n) => n + 1)}
          />
          <SuiteEmergencyRevokeModal
            open={emergencyRevokeOpen}
            onClose={() => setEmergencyRevokeOpen(false)}
            api={api}
            initialSubject={emergencyRevokeSubject}
            onRevoked={(receipt) => {
              handleSuiteResolved("emergency_revoked", receipt.revocation_receipt_id);
              setRefreshSignal((n) => n + 1);
            }}
          />
        </>
      ) : null}

      {paletteOpen ? (
        <ViewErrorBoundary
          resetKey={`palette:${lazyRetryGen}`}
          locale={locale}
          compact
          onRetry={() => setLazyRetryGen((n) => n + 1)}
          onDismiss={() => setPaletteOpen(false)}
        >
          <Suspense fallback={null}>
            <CommandPaletteModal open={paletteOpen} onClose={() => setPaletteOpen(false)} actions={paletteActions} />
          </Suspense>
        </ViewErrorBoundary>
      ) : null}

      {context && isAdminContext && simulatorOpen ? (
        <ViewErrorBoundary
          resetKey={`simulator:${context.id}:${lazyRetryGen}`}
          locale={locale}
          compact
          onRetry={() => setLazyRetryGen((n) => n + 1)}
          onDismiss={() => setSimulatorOpen(false)}
        >
          <Suspense fallback={null}>
            <ActionSimulatorModal
              key={JSON.stringify([context.id, context.authorization_version])}
              open={simulatorOpen}
              onClose={() => setSimulatorOpen(false)}
              api={api}
              capabilities={runtimeCaps}
              onSimulated={() =>
                setSimulatedContextIds((prev) => {
                  const next = new Set(prev);
                  next.add(context.id);
                  return next;
                })
              }
              onOpenEgressWithHosts={
                can(context, "egress_grant_approve")
                  ? (hosts) => {
                      setEgressAutoDraft({ selector: "tenant", destinations: hosts, ttlHours: 24 });
                      navigateRoute("egress_new");
                    }
                  : undefined
              }
            />
          </Suspense>
        </ViewErrorBoundary>
      ) : null}
      {context ? (
        <OvptGuidedTour
          productKey={AI_GUARD_TOUR_PRODUCT_KEY}
          steps={tourSteps}
          activeRole={activeTourRole}
          isOpen={tourOpen}
          onClose={() => setTourOpen(false)}
          t={t}
          currentRoute={route.pathname}
        />
      ) : null}
    </div>
  );
}

export function App() {
  return (
    <I18nProvider>
      <TooltipProvider>
        <ToastProvider>
          <WorkspaceApp />
        </ToastProvider>
      </TooltipProvider>
    </I18nProvider>
  );
}
