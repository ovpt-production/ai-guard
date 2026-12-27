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
  CheckSquare,
  ChevronDown,
  Cpu,
  FileText,
  FolderKanban,
  Gauge,
  Globe,
  GlobeLock,
  LayoutDashboard,
  LogOut,
  Menu,
  Moon,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Shield,
  Sliders,
  Sun,
  Terminal,
  Users,
} from "lucide-react";
import { HumanApiClient, HumanApiError, HumanSuperseded } from "./human-api.ts";
import { HumanContractError, type HumanContext, type HumanIdentity } from "./human-model.ts";
import type { HumanCapabilitiesV1 } from "./capabilities-model.ts";
import { OidcSession, OidcSessionError, oidcErrorMessage, type OidcLogout } from "./oidc-session.ts";
import { translateControlMessage } from "./human-messages.ts";
import { can } from "./access-model.ts";
import { defaultViewForContext, navDestinations, type NavDestination } from "./nav-model.ts";
import {
  clearManualLogout,
  clearOidcAutoAttempted,
  consumeReturnTo,
  isAdminOnlyView,
  markManualLogout,
  navDestinationToView,
  parseRelativeUrl,
  parseRoute,
  routeToPath,
  viewToNavDestination,
  type AppViewId,
  type ParsedRoute,
} from "./router.ts";
import { sessionLaunchAvailable } from "./session-launch-model.ts";
import {
  formatCount,
  formatDurationSeconds,
  humanProviderLogoutStatus,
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
import type { PaletteAction } from "./components/CommandPaletteModal.tsx";
import type { EgressWizardInitialDraft } from "./components/EgressPolicyWizardModal.tsx";
import { LoginView } from "./views/LoginView.tsx";
import { ContextsView, type InterruptedContextResume } from "./views/ContextsView.tsx";
import type { AttentionTarget } from "./views/SupervisionView.tsx";
import type { UsageNavigationState } from "./views/UsageView.tsx";
import { cn } from "./ui/cn.ts";

// UX-16 / AUI-1674: Lazy-loaded views and heavy modals for optimal startup bundle splitting.
const OverviewView = lazy(() => import("./views/OverviewView.tsx").then((m) => ({ default: m.OverviewView })));
const ApprovalsView = lazy(() => import("./views/ApprovalsView.tsx").then((m) => ({ default: m.ApprovalsView })));
const EgressView = lazy(() => import("./views/EgressView.tsx").then((m) => ({ default: m.EgressView })));
const SupervisionView = lazy(() => import("./views/SupervisionView.tsx").then((m) => ({ default: m.SupervisionView })));
const JournalView = lazy(() => import("./views/JournalView.tsx").then((m) => ({ default: m.JournalView })));
const UsersView = lazy(() => import("./views/UsersView.tsx").then((m) => ({ default: m.UsersView })));
const UsageView = lazy(() => import("./views/UsageView.tsx").then((m) => ({ default: m.UsageView })));
const ConfigurationView = lazy(() => import("./views/ConfigurationView.tsx").then((m) => ({ default: m.ConfigurationView })));
const WorkspacesView = lazy(() => import("./views/WorkspacesView.tsx").then((m) => ({ default: m.WorkspacesView })));
const WorkspaceLaunchView = lazy(() => import("./views/WorkspaceLaunchView.tsx").then((m) => ({ default: m.WorkspaceLaunchView })));
const ProvidersAdminView = lazy(() => import("./views/ProvidersAdminView.tsx").then((m) => ({ default: m.ProvidersAdminView })));
const PoliciesAdminView = lazy(() => import("./views/PoliciesAdminView.tsx").then((m) => ({ default: m.PoliciesAdminView })));
const CommandPaletteModal = lazy(() => import("./components/CommandPaletteModal.tsx").then((m) => ({ default: m.CommandPaletteModal })));
const ActionSimulatorModal = lazy(() => import("./components/ActionSimulatorModal.tsx").then((m) => ({ default: m.ActionSimulatorModal })));
const PolicySimulatorWorkspace = lazy(() => import("./components/ActionSimulatorModal.tsx").then((m) => ({ default: m.PolicySimulatorWorkspace })));

const INITIAL_USAGE_NAVIGATION: UsageNavigationState = { limit: 50, cursors: [null] };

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

export function __resetSharedOidcCallbackForTests(): void {
  activeOidcCallback = null;
}

type LoginNoticeState =
  | { kind: "raw"; text: string; tone: "error" | "info" }
  | { kind: "oidc_code"; code: string }
  | { kind: "api_error"; code: string; status: number }
  | { kind: "signout_local" }
  | { kind: "signout_oidc"; result: OidcLogout }
  | { kind: "signout_oidc_unconfirmed" };

function resolveLoginNotice(
  notice: LoginNoticeState | null,
  locale: Locale,
): { text: string; tone: "error" | "info" } | null {
  if (!notice) return null;
  switch (notice.kind) {
    case "raw":
      return { text: notice.text, tone: notice.tone };
    case "oidc_code":
      return { text: oidcErrorMessage(notice.code, locale), tone: "error" };
    case "api_error":
      return {
        text:
          notice.code === "credential_expired"
            ? locale === "fr"
              ? "Votre session a expiré. Reconnectez-vous."
              : "Your session has expired. Sign in again."
            : notice.status === 401
              ? locale === "fr"
                ? "Jeton d’accès refusé ou expiré. Reconnectez-vous."
                : "Access token rejected or expired. Sign in again."
              : locale === "fr"
                ? "Connexion au contrôle impossible. Vérifiez le service puis réessayez."
                : "Unable to reach the control plane. Check the service and try again.",
        tone: "error",
      };
    case "signout_local":
      return {
        text: locale === "fr" ? "Session locale fermée." : "Local session closed.",
        tone: "info",
      };
    case "signout_oidc": {
      // AUI-1665: Report local_session, provider_logout, and audit independently.
      const { result } = notice;
      const clean =
        result.local_session === "closed" &&
        result.provider_logout === "accepted" &&
        result.audit === "recorded";
      const providerDetail = humanProviderLogoutStatus(result.provider_logout, locale);
      if (locale === "fr") {
        if (clean) {
          return {
            text: "Session locale fermée, déconnexion fournisseur acceptée et audit enregistré.",
            tone: "info",
          };
        }
        const localPart =
          result.local_session === "closed"
            ? "Session locale fermée"
            : "Clôture locale côté service inconnue (jetons effacés du navigateur)";
        const auditPart = result.audit === "recorded" ? "audit enregistré" : "audit indisponible";
        return { text: `${localPart} · ${providerDetail} · ${auditPart}.`, tone: "error" };
      }
      if (clean) {
        return {
          text: "Local session closed, provider sign-out accepted, and audit recorded.",
          tone: "info",
        };
      }
      const localPart =
        result.local_session === "closed"
          ? "Local session closed"
          : "Server-side local session closure unknown (browser tokens cleared)";
      const auditPart = result.audit === "recorded" ? "audit recorded" : "audit unavailable";
      return { text: `${localPart} · ${providerDetail} · ${auditPart}.`, tone: "error" };
    }
    case "signout_oidc_unconfirmed":
      return {
        text:
          locale === "fr"
            ? "Jetons retirés du navigateur. Clôture locale côté service, fermeture fournisseur et audit non confirmés."
            : "Browser tokens cleared. Server-side local closure, provider sign-out, and audit status could not be confirmed.",
        tone: "error",
      };
  }
}

// AUI-1673: Isolate the 5s TTL countdown timer strictly inside the header indicator & label
// so the interval stops when no context is active and NEVER re-renders WorkspaceApp or views.
const ContextTtlDot = memo(function ContextTtlDot({ expiresAt }: { expiresAt: string | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!expiresAt) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, [expiresAt]);

  const ttlSec = expiresAt ? Math.max(0, Math.floor((Date.parse(expiresAt) - now) / 1000)) : 0;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "h-2 w-2 rounded-full shrink-0",
        expiresAt
          ? ttlSec < 45
            ? "bg-[var(--ovpt-warn-solid)]"
            : "bg-[var(--ovpt-ok-solid)]"
          : "bg-[var(--ovpt-text-muted)]",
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
  return (
    <p className="text-[11px] text-[var(--ovpt-text-secondary)] tabular-nums">
      {humanTenantName(context, locale)} · {formatDurationSeconds(ttlSec, locale)}
    </p>
  );
});

// AUI-1674: Explicit error recovery boundary for lazy-loaded views & chunks.
class ViewErrorBoundary extends Component<
  { resetKey: string; locale: Locale; children: ReactNode },
  { hasError: boolean; retryNonce: number }
> {
  constructor(props: { resetKey: string; locale: Locale; children: ReactNode }) {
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
      const isFr = this.props.locale === "fr";
      return (
        <div
          role="alert"
          data-testid="view-error-boundary"
          className="rounded-2xl border border-[var(--ovpt-danger-border)] bg-[var(--ovpt-danger-bg)] p-6 text-sm text-[var(--ovpt-danger-ink)] space-y-3"
        >
          <p className="font-semibold">
            {isFr
              ? "Impossible de charger cette vue."
              : "Unable to load this view."}
          </p>
          <p className="text-xs">
            {isFr
              ? "Un module d’interface n’a pas pu être chargé. Vérifiez votre connexion ou rechargez la vue."
              : "An interface module could not be loaded. Check your connection or retry loading the view."}
          </p>
          <Button
            variant="secondary"
            size="sm"
            data-testid="view-error-retry-btn"
            onClick={() => this.setState((s) => ({ hasError: false, retryNonce: s.retryNonce + 1 }))}
          >
            {isFr ? "Réessayer" : "Retry"}
          </Button>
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
  count: number;
  malformedCount: number;
  observedAt: number;
}

interface OvptThemeGlobal {
  getTheme: () => "light" | "dark";
  toggle: () => { theme: "light" | "dark" };
  subscribe: (cb: (snap: { theme: "light" | "dark"; preference: string }) => void) => () => void;
}

function getOvptTheme(): OvptThemeGlobal | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as { OvptTheme?: OvptThemeGlobal }).OvptTheme;
  return candidate && typeof candidate.getTheme === "function" ? candidate : null;
}

function readInitialDark(): boolean {
  const themeApi = getOvptTheme();
  if (themeApi) return themeApi.getTheme() === "dark";
  if (typeof document !== "undefined") {
    return document.documentElement.dataset.theme === "dark";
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
    return locale === "fr" ? translateControlMessage(error.message, error.code) : error.message;
  }
  if (error instanceof HumanContractError || error instanceof OidcSessionError) return error.message;
  return locale === "fr"
    ? "Connexion au contrôle impossible. Vérifiez le service puis réessayez."
    : "Unable to reach the control plane. Check the service and try again.";
}

function readBrowserRoute(): ParsedRoute {
  if (typeof window === "undefined") {
    return { view: "root", pathname: "/", query: {}, isLegacyRedirect: false };
  }
  return parseRoute(window.location.pathname, window.location.search, window.location.hash);
}

function ViewFallback() {
  return (
    <div className="py-4" role="status" aria-busy="true">
      <TableSkeleton rows={4} />
    </div>
  );
}

function WorkspaceApp() {
  const { t, locale, toggleLocale } = useI18n();
  const localeRef = useRef<Locale>(locale);
  useEffect(() => {
    localeRef.current = locale;
  }, [locale]);
  const toast = useToast();
  // UX-14: Never carry stale toasts across locale switches.
  useEffect(() => {
    toast.clear();
  }, [locale, toast]);

  // UX-05 / UX-14: Theme synchronized strictly via window.OvptTheme (Light default, never overwritten by OS).
  const [dark, setDark] = useState<boolean>(readInitialDark);
  useEffect(() => {
    const themeApi = getOvptTheme();
    if (themeApi) {
      setDark(themeApi.getTheme() === "dark");
      return themeApi.subscribe(({ theme }) => setDark(theme === "dark"));
    }
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = dark ? "dark" : "light";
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
        if (typeof document !== "undefined") {
          document.documentElement.dataset.theme = next ? "dark" : "light";
        }
        return next;
      });
    }
  }, []);

  // Auth & API client state — bearer kept STRICTLY in memory (never localStorage/sessionStorage!)
  const apiRef = useRef<HumanApiClient | null>(null);
  const oidcRef = useRef<OidcSession | null>(null);
  const capsAbortRef = useRef<AbortController | null>(null);
  const pendingReturnPathRef = useRef<string | null>(null);
  const contextRef = useRef<HumanContext | null>(null);
  const routeRef = useRef<ParsedRoute>(readBrowserRoute());
  const fleetFilterRef = useRef<{ id: string; term: string } | null>(null);
  const pendingFocusTransferRef = useRef(false);

  const [identity, setIdentity] = useState<HumanIdentity | null>(null);
  const [context, setContext] = useState<HumanContext | null>(null);
  const [runtimeCaps, setRuntimeCaps] = useState<HumanCapabilitiesV1 | null>(null);
  const [route, setRoute] = useState<ParsedRoute>(readBrowserRoute);
  const [loginNotice, setLoginNotice] = useState<LoginNoticeState | null>(null);
  const [identityLoading, setIdentityLoading] = useState(false);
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
  const [interruptedSession, setInterruptedSession] = useState<InterruptedSessionRecord | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [simulatorOpen, setSimulatorOpen] = useState(false);
  const [healthOpen, setHealthOpen] = useState(false);
  const [versionsMatched, setVersionsMatched] = useState(false);
  const [onboardingDismissed, setOnboardingDismissed] = useState(false);
  const [egressAutoDraft, setEgressAutoDraft] = useState<EgressWizardInitialDraft | null>(null);
  const [sessionAutoWizard, setSessionAutoWizard] = useState(false);
  const [usageNavigation, setUsageNavigation] = useState<UsageNavigationState>(INITIAL_USAGE_NAVIGATION);
  const [attentionTarget, setAttentionTarget] = useState<AttentionTarget | undefined>();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [fleetFilter, setFleetFilter] = useState<{ id: string; term: string } | null>(null);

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

  useEffect(() => {
    if (view !== "supervision") setAttentionTarget(undefined);
  }, [view]);

  useEffect(() => {
    setFleetFilter((prev) => (prev && prev.id === context?.id ? prev : null));
  }, [context?.id]);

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
      },
    ) => {
      const pushHistory = options?.pushHistory !== false;
      const pathname = routeToPath(nextView, {
        workspaceId: options?.workspaceId,
        eventId: options?.eventId,
      });
      const searchStr = options?.search ?? "";
      const nextUrl = `${pathname}${searchStr}`;
      if (routeRef.current.pathname !== pathname || routeRef.current.view !== nextView) {
        pendingFocusTransferRef.current = true;
      }
      setRoute({
        view: nextView,
        pathname,
        workspaceId: options?.workspaceId,
        eventId: options?.eventId,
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
      if (next.view === "egress_new") {
        setEgressAutoDraft({ selector: "tenant", destinations: [], ttlHours: 24 });
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // AUI-1668: Transfer keyboard focus to the destination heading on real route changes
  // (including after lazy Suspense mount and after closing the mobile navigation drawer).
  useEffect(() => {
    if (!pendingFocusTransferRef.current || mobileMenuOpen || !identity) return;
    if (typeof document === "undefined") return;
    const focusHeading = (): boolean => {
      const mainEl = document.getElementById("main-content");
      if (!mainEl) return false;
      const heading = mainEl.querySelector<HTMLElement>("h1");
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
    observer.observe(mainEl, { childList: true, subtree: true });
    const fallbackTimer = setTimeout(() => {
      observer.disconnect();
      if (pendingFocusTransferRef.current) {
        if (!focusHeading()) mainEl.focus();
        pendingFocusTransferRef.current = false;
      }
    }, 600);
    return () => {
      observer.disconnect();
      clearTimeout(fallbackTimer);
    };
  }, [context?.id, identity, mobileMenuOpen, route.pathname, route.view]);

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
    (notice?: LoginNoticeState | string, tone: "error" | "info" = "error") => {
      toast.clear();
      capsAbortRef.current?.abort();
      apiRef.current?.close();
      apiRef.current = null;
      contextRef.current = null;
      setIdentity(null);
      setContext(null);
      setRuntimeCaps(null);
      setApprovalsBadge(null);
      setSimulatedContextIds(new Set());
      setInterruptedSession(null);
      setIdentityError(null);
      setOidcCompleting(false);
      setSsoRenewing(false);
      setReadBudgetStopped(false);
      setBudgetResuming(false);
      setPaletteOpen(false);
      setSimulatorOpen(false);
      setMobileMenuOpen(false);
      setEgressAutoDraft(null);
      setSessionAutoWizard(false);
      setUsageNavigation(INITIAL_USAGE_NAVIGATION);
      if (notice) {
        setLoginNotice(typeof notice === "string" ? { kind: "raw", text: notice, tone } : notice);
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

  // AUI-1666 / AUI-1694: Context-scoped approvals badge update ignoring stale context replies.
  const updateApprovalsBadge = useCallback(
    (ctxId: string, count: number, malformedCount = 0) => {
      if (contextRef.current?.id !== ctxId) return;
      setApprovalsBadge({
        contextId: ctxId,
        count,
        malformedCount,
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
        const dest = viewToNavDestination(parsed.view);
        const permitted =
          parsed.view !== "root" &&
          parsed.view !== "login" &&
          parsed.view !== "oidc_complete" &&
          (isAdmin || !isAdminOnlyView(parsed.view)) &&
          (!dest || offeredIds.has(dest));
        if (permitted) {
          navigateRoute(parsed.view, {
            pushHistory,
            workspaceId: parsed.workspaceId,
            eventId: parsed.eventId,
            search,
          });
          return;
        }
        if (parsed.view !== "root" && parsed.view !== "login" && parsed.view !== "oidc_complete" && parsed.view !== "contexts") {
          toast.info(
            localeRef.current === "fr"
              ? "La destination demandée n’est pas disponible dans cet espace. Redirection vers votre vue d’accueil autorisée."
              : "The requested destination is not available in this workspace. Redirected to your authorized home view.",
          );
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
            session.close(errorMessage(err, localeRef.current));
          }
          teardownSession({ kind: "api_error", code: err.code, status: err.status });
        },
        onContextInvalidated: (err, freshIdentity) => {
          if (apiRef.current !== client) return;
          capsAbortRef.current?.abort();
          // AUI-1567: Capture interrupted view/filter only on context expiration/invalidation
          // so ContextsView can offer a focused Resume action on an equivalent renewed context.
          const prevCtx = contextRef.current;
          const prevRoute = routeRef.current;
          if (
            prevCtx &&
            prevRoute.view !== "contexts" &&
            prevRoute.view !== "root" &&
            prevRoute.view !== "login" &&
            prevRoute.view !== "oidc_complete"
          ) {
            const qs = new URLSearchParams(prevRoute.query).toString();
            setInterruptedSession({
              previousContext: {
                tenant_id: prevCtx.tenant_id,
                organization_scope: prevCtx.organization_scope,
                mode: prevCtx.mode,
              },
              view: prevRoute.view,
              search: qs ? `?${qs}` : "",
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
          setPaletteOpen(false);
          setSimulatorOpen(false);
          setUsageNavigation(INITIAL_USAGE_NAVIGATION);
          // P2-CONC-01: immediately clear stale context offers and cleanly reload identity
          if (freshIdentity) {
            setIdentity(freshIdentity);
            setIdentityError(null);
          } else {
            setIdentity((prev) => (prev ? { ...prev, contexts: [] } : prev));
          }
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
        if (!pendingReturnPathRef.current && typeof window !== "undefined") {
          const cur = parseRoute(window.location.pathname, window.location.search, window.location.hash);
          if (cur.view !== "root" && cur.view !== "login" && cur.view !== "oidc_complete" && cur.view !== "contexts") {
            const qs = new URLSearchParams(cur.query).toString();
            pendingReturnPathRef.current = `${cur.pathname}${qs ? `?${qs}` : ""}`;
          }
        }
        // Security invariant (docs/sso.md): after OIDC token renewal, require explicit confirmation.
        if (!isRenewal && id.contexts.length === 1) {
          const only = id.contexts[0]!;
          const selected = client.selectContext(only.id);
          contextRef.current = selected;
          setContext(selected);
          resolveLandingForContext(selected, false);
        } else {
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
        const code = cause instanceof OidcSessionError ? cause.code : undefined;
        if (code) {
          setLoginNotice({ kind: "oidc_code", code });
        }
        shared.session.close(errorMessage(cause, localeRef.current));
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
          teardownSession({ kind: "raw", text: msg, tone: "error" });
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
    const oidc = oidcRef.current;
    oidcRef.current = null;
    if (activeOidcCallback?.session === oidc) activeOidcCallback = null;
    capsAbortRef.current?.abort();
    apiRef.current?.close();
    apiRef.current = null;
    contextRef.current = null;
    setIdentity(null);
    setContext(null);
    setRuntimeCaps(null);
    setApprovalsBadge(null);
    setSimulatedContextIds(new Set());
    setInterruptedSession(null);
    setIdentityError(null);
    setOidcCompleting(false);
    setSsoRenewing(false);
    setReadBudgetStopped(false);
    setBudgetResuming(false);
    setSimulatorOpen(false);
    setPaletteOpen(false);
    setUsageNavigation(INITIAL_USAGE_NAVIGATION);
    navigateRoute("login", { pushHistory: false });

    if (oidc) {
      try {
        const res = await oidc.logout();
        setLoginNotice({ kind: "signout_oidc", result: res });
      } catch {
        setLoginNotice({ kind: "signout_oidc_unconfirmed" });
      }
    } else {
      setLoginNotice({ kind: "signout_local" });
    }
  };

  const handleSelectContext = (next: HumanContext) => {
    const api = apiRef.current;
    if (!api || ssoRenewing) return;
    try {
      const selected = api.selectContext(next.id);
      toast.clear();
      contextRef.current = selected;
      setContext(selected);
      // AUI-1520 / AUI-1666 / AUI-2658 / AUI-1567: Reset context-bound caches, modal & resume offer on voluntary switch.
      setRuntimeCaps(null);
      setApprovalsBadge(null);
      setSimulatorOpen(false);
      setInterruptedSession(null);
      setUsageNavigation(INITIAL_USAGE_NAVIGATION);
      resolveLandingForContext(selected, true);
    } catch (err) {
      toast.error(errorMessage(err, locale));
    }
  };

  const handleResumeInterruptedContext = useCallback(
    (next: HumanContext) => {
      const api = apiRef.current;
      const saved = interruptedSession;
      if (!api || !saved || ssoRenewing) return;
      try {
        const selected = api.selectContext(next.id);
        toast.clear();
        contextRef.current = selected;
        setContext(selected);
        setRuntimeCaps(null);
        setApprovalsBadge(null);
        setSimulatorOpen(false);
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

  const { primaryNavItems, adminNavItems, allNavItems } = useMemo(() => {
    if (!context) {
      return { primaryNavItems: [] as NavItem[], adminNavItems: [] as NavItem[], allNavItems: [] as NavItem[] };
    }
    const isAdmin = context.mode === "administration";
    const dests = navDestinations(context, Boolean(runtimeCaps?.features.persistent_sessions_enabled));

    const describe = (dest: NavDestination): NavItem => {
      switch (dest) {
        case "overview":
          return {
            id: "overview",
            view: "overview",
            label: t("navOverviewAdmin"),
            shortLabel: locale === "fr" ? "Vue" : "Overview",
            icon: <LayoutDashboard className="h-4 w-4" aria-hidden="true" />,
          };
        case "sessions":
          return {
            id: "sessions",
            view: "workspaces",
            label: isAdmin ? t("navSessions") : t("navMyWorkspace"),
            shortLabel: isAdmin ? (locale === "fr" ? "Espaces" : "Spaces") : t("navMyWorkspace"),
            icon: <FolderKanban className="h-4 w-4" aria-hidden="true" />,
          };
        case "approvals": {
          const count = currentApprovalsBadge?.count ?? 0;
          const malformed = currentApprovalsBadge?.malformedCount ?? 0;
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
              ? locale === "fr"
                ? `${count} validation(s) lisible(s), ${malformed} entrée(s) illisible(s)`
                : `${count} readable approval(s), ${malformed} unreadable entry(ies)`
              : count > 0
                ? formatCount(count, locale, {
                    fr: ["validation en attente", "validations en attente"],
                    en: ["pending approval", "pending approvals"],
                  })
                : undefined;
          return {
            id: "approvals",
            view: "approvals",
            label: t("navApprovals"),
            shortLabel: locale === "fr" ? "Validations" : "Approvals",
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
            shortLabel: locale === "fr" ? "Réseau" : "Egress",
            icon: <GlobeLock className="h-4 w-4" aria-hidden="true" />,
          };
        case "journal":
          return {
            id: "journal",
            view: "journal",
            label: t("navJournal"),
            shortLabel: locale === "fr" ? "Journal" : "Audit",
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
  }, [context, currentApprovalsBadge, locale, runtimeCaps, t]);

  // UX-25: Enforce strict RBAC route guard — personal (`user`) contexts attempting any admin route
  // are immediately redirected back to `/workspaces`.
  useEffect(() => {
    if (!context || view === "contexts") return;
    if (view === "root" || view === "login" || view === "oidc_complete") {
      const dest = defaultViewForContext(context, Boolean(runtimeCaps?.features.persistent_sessions_enabled));
      navigateRoute(dest ? navDestinationToView(dest) : "contexts", { pushHistory: false });
      return;
    }
    if (!isAdminContext && isAdminOnlyView(view)) {
      navigateRoute("workspaces", { pushHistory: false });
      return;
    }
    const activeDest = viewToNavDestination(view);
    if (activeDest && allNavItems.length > 0 && !allNavItems.some((item) => item.id === activeDest)) {
      navigateRoute(allNavItems[0]!.view, { pushHistory: false });
    }
  }, [allNavItems, context, isAdminContext, navigateRoute, runtimeCaps, view]);

  // UX-13 / UX-25: Strictly filter Command Palette actions by role (ZERO admin/infra actions for `user`)
  const paletteActions = useMemo<PaletteAction[]>(() => {
    const list: PaletteAction[] = allNavItems.map((item) => ({
      id: `nav-${item.id}`,
      label: item.label,
      group: locale === "fr" ? "Navigation" : "Navigate",
      icon: item.icon,
      onSelect: () => navigateRoute(item.view),
    }));

    if (context && isAdminContext) {
      list.push({
        id: "open-simulator",
        label: t("simulateActionCta"),
        group: locale === "fr" ? "Actions rapides" : "Quick actions",
        keywords: "simuler tester action politique dry-run",
        icon: <Play className="h-4 w-4" aria-hidden="true" />,
        onSelect: () => navigateRoute("simulator"),
      });

      if (can(context, "egress_grant_approve")) {
        list.push({
          id: "open-egress-wizard",
          label: t("addRule"),
          group: locale === "fr" ? "Actions rapides" : "Quick actions",
          keywords: "egress réseau règle wizard preset",
          icon: <Plus className="h-4 w-4" aria-hidden="true" />,
          onSelect: () => {
            setEgressAutoDraft({ selector: "tenant", destinations: [], ttlHours: 24 });
            navigateRoute("egress_new");
          },
        });
      }

      if (runtimeCaps?.features.persistent_sessions_enabled && sessionLaunchAvailable(context)) {
        list.push({
          id: "open-session-wizard",
          label: t("newPersistentSession"),
          group: locale === "fr" ? "Actions rapides" : "Quick actions",
          keywords: "session sandbox worker unleash lancer",
          icon: <Terminal className="h-4 w-4" aria-hidden="true" />,
          onSelect: () => {
            setSessionAutoWizard(true);
            navigateRoute("workspaces");
          },
        });
      }

      list.push({
        id: "open-health",
        label: t("serviceVersions"),
        group: locale === "fr" ? "Diagnostic" : "Diagnostics",
        keywords: "santé status gateway version mode",
        icon: <Activity className="h-4 w-4" aria-hidden="true" />,
        onSelect: () => setHealthOpen(true),
      });
    }

    if (identity && identity.contexts.length > 1) {
      list.push({
        id: "switch-ctx",
        label: t("navContexts"),
        group: locale === "fr" ? "Espaces" : "Workspaces",
        onSelect: () => navigateRoute("contexts"),
      });
    }
    list.push({
      id: "toggle-theme",
      label: dark ? t("lightTheme") : t("darkTheme"),
      group: locale === "fr" ? "Préférences" : "Preferences",
      onSelect: handleToggleTheme,
    });
    list.push({
      id: "toggle-lang",
      label: t("switchLanguage"),
      group: locale === "fr" ? "Préférences" : "Preferences",
      onSelect: toggleLocale,
    });
    return list;
  }, [allNavItems, context, dark, handleToggleTheme, identity, isAdminContext, locale, navigateRoute, runtimeCaps, t, toggleLocale]);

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

  const resolvedLoginNotice = useMemo(
    () => resolveLoginNotice(loginNotice, locale),
    [locale, loginNotice],
  );

  // Unauthenticated view
  if (!identity || !apiRef.current) {
    return (
      <LoginView
        notice={resolvedLoginNotice?.text}
        noticeTone={resolvedLoginNotice?.tone ?? "error"}
        completingSso={oidcCompleting || identityLoading}
        dark={dark}
        onToggleTheme={handleToggleTheme}
        onLocalLogin={connectWithToken}
      />
    );
  }

  const api = apiRef.current;
  const activeDest = viewToNavDestination(view);
  const activeInAdminDropdown = Boolean(activeDest && adminNavItems.some((item) => item.id === activeDest));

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

      {/* UX-08 / AUI-2659: Compact Mono-Bar OVPT v2 Header (<= 64px max height, fits cleanly down to 320px) */}
      <header className="sticky top-0 z-30 h-14 max-h-16 border-b border-[var(--ovpt-border)] bg-[var(--ovpt-surface)]">
        <div className="mx-auto flex h-full max-w-[1440px] items-center justify-between gap-1 sm:gap-2 px-2 sm:px-4">
          <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 shrink-0">
            {context ? (
              <button
                type="button"
                onClick={() => setMobileMenuOpen(true)}
                disabled={ssoRenewing}
                aria-label={t("menuOpen")}
                data-testid="mobile-menu-open"
                className="flex lg:hidden shrink-0 h-9 w-9 items-center justify-center rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-primary)] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Menu className="h-4 w-4" aria-hidden="true" />
              </button>
            ) : null}

            <button
              type="button"
              onClick={() => {
                if (!context || ssoRenewing) return;
                const dest = defaultViewForContext(context, Boolean(runtimeCaps?.features.persistent_sessions_enabled));
                navigateRoute(dest ? navDestinationToView(dest) : "contexts");
              }}
              aria-label="OVPT · AI-Guard"
              className="inline-flex items-center shrink-0 cursor-pointer rounded-lg"
            >
              <BrandMark compact />
            </button>

            {/* Inline Primary Navigation (Desktop >= lg, single row, ZERO horizontal scroll trap) */}
            {context && allNavItems.length > 0 ? (
              <nav
                aria-label={t("mainNavigation")}
                data-testid="primary-nav"
                className="hidden lg:flex items-center gap-0.5 xl:gap-1 min-w-0 shrink-0 pl-2 border-l border-[var(--ovpt-border)]"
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
                      onClick={() => navigateRoute(item.view)}
                      className={cn(
                        "inline-flex items-center gap-1 xl:gap-1.5 rounded-lg px-2 xl:px-2.5 py-1.5 min-h-8 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed",
                        active
                          ? "bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)] font-semibold"
                          : "text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)]",
                      )}
                    >
                      <span className="hidden xl:inline-flex shrink-0">{item.icon}</span>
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
                          "inline-flex items-center gap-1 xl:gap-1.5 rounded-lg px-2 xl:px-2.5 py-1.5 min-h-8 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed",
                          activeInAdminDropdown
                            ? "bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)] font-semibold"
                            : "text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)]",
                        )}
                      >
                        <Shield className="hidden xl:inline-flex h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>{locale === "fr" ? "Plus" : "More"}</span>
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
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>
                ) : null}
              </nav>
            ) : null}
          </div>

          {/* Compact Right Utility Actions */}
          <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
            {/* UX-13 / UX-25: HealthStatusPill strictly hidden for standard `user` (Michel) */}
            {isAdminContext ? (
              <HealthStatusPill
                capabilities={runtimeCaps}
                authMethod={identity.authentication.method === "oidc_access_token" ? "oidc" : "local"}
                openExternal={healthOpen}
                onOpenExternalChange={setHealthOpen}
                onVersionsChecked={setVersionsMatched}
              />
            ) : null}

            {context ? (
              <Button
                variant="ghost"
                size="icon"
                disabled={ssoRenewing}
                data-testid="nav-refresh-btn"
                aria-label={t("refresh")}
                onClick={handleGlobalRefresh}
                className="h-8 w-8"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            ) : null}

            <button
              type="button"
              disabled={ssoRenewing}
              onClick={() => setPaletteOpen(true)}
              aria-label={t("searchShortcut")}
              data-testid="header-palette-btn"
              className="hidden md:inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-2 text-xs text-[var(--ovpt-text-secondary)] hover:border-[var(--ovpt-control-border-hover)] hover:text-[var(--ovpt-text-primary)] cursor-pointer shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Search className="h-3.5 w-3.5" aria-hidden="true" />
              <kbd className="hidden xl:inline rounded border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface-elevated)] px-1 text-[10px] font-sans">
                ⌘K
              </kbd>
            </button>

            <Button
              variant="ghost"
              size="sm"
              onClick={toggleLocale}
              aria-label={t("switchLanguage")}
              data-testid="header-lang-toggle"
              className={cn("h-8 min-w-8 px-1.5 shrink-0", context ? "hidden sm:inline-flex" : "inline-flex")}
            >
              <Globe className="hidden sm:inline h-3.5 w-3.5" aria-hidden="true" />
              <span className="uppercase">{locale}</span>
            </Button>

            <Button
              variant="ghost"
              size="icon"
              onClick={handleToggleTheme}
              aria-label={dark ? t("lightTheme") : t("darkTheme")}
              data-testid="header-theme-toggle"
              className={cn("h-8 w-8 shrink-0", context ? "hidden sm:inline-flex" : "inline-flex")}
            >
              {dark ? <Sun className="h-4 w-4" aria-hidden="true" /> : <Moon className="h-4 w-4" aria-hidden="true" />}
            </Button>

            {/* Identity & Context Switcher */}
            <DropdownMenu.Root modal={false}>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  disabled={ssoRenewing}
                  data-testid="header-identity-trigger"
                  className="inline-flex h-8 items-center gap-1 sm:gap-1.5 rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-1.5 sm:px-2 text-xs font-medium text-[var(--ovpt-text-primary)] hover:border-[var(--ovpt-control-border-hover)] cursor-pointer max-w-[82px] sm:max-w-[110px] xl:max-w-[155px] shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <ContextTtlDot expiresAt={context?.expires_at ?? null} />
                  <span className="truncate font-semibold" title={identity.display_name}>
                    {identity.display_name}
                  </span>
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
                  {identity.contexts.map((ctx) => (
                    <DropdownMenu.Item
                      key={ctx.id}
                      onSelect={() => handleSelectContext(ctx)}
                      data-testid={`switch-context-${ctx.mode}`}
                      className="flex cursor-pointer items-center justify-between gap-3 rounded-lg px-3 py-2 text-xs text-[var(--ovpt-text-primary)] outline-none data-[highlighted]:bg-[var(--ovpt-accent-subtle)] data-[highlighted]:text-[var(--ovpt-accent-subtle-ink)] data-[highlighted]:ring-2 data-[highlighted]:ring-inset data-[highlighted]:ring-[var(--ovpt-focus)] focus:bg-[var(--ovpt-accent-subtle)] focus:text-[var(--ovpt-accent-subtle-ink)] focus:ring-2 focus:ring-inset focus:ring-[var(--ovpt-focus)] focus-visible:bg-[var(--ovpt-accent-subtle)] focus-visible:text-[var(--ovpt-accent-subtle-ink)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--ovpt-focus)]"
                    >
                      <span className="font-medium truncate">
                        {humanTenantName(ctx, locale)} · {ctx.mode === "administration" ? t("adminMode") : t("personalMode")}
                      </span>
                      {context?.id === ctx.id ? <Badge tone="accent">{t("activeWorkspace")}</Badge> : null}
                    </DropdownMenu.Item>
                  ))}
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
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>

            <Button
              variant="secondary"
              size="sm"
              onClick={() => void handleSignOut()}
              aria-label={t("signOut")}
              data-testid="header-signout-btn"
              className="h-8 w-8 px-0 xl:w-auto xl:px-2.5 shrink-0"
            >
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden xl:inline">{t("signOut")}</span>
            </Button>
          </div>
        </div>
      </header>

      {/* Mobile Slide-Out Navigation Drawer (adaptive Light/Dark OVPT v2) */}
      <NativeDialog
        open={mobileMenuOpen}
        onClose={() => setMobileMenuOpen(false)}
        variant="drawer-left"
        title="OVPT · AI-Guard"
        subtitle={context ? humanTenantName(context, locale) : undefined}
        dataTestId="mobile-nav-drawer"
      >
        <div className="space-y-1.5">
          {primaryNavItems.map((item) => {
            const active = activeDest === item.id;
            return (
              <button
                key={item.id}
                type="button"
                disabled={ssoRenewing}
                aria-current={active ? "page" : undefined}
                onClick={() => {
                  navigateRoute(item.view);
                  setMobileMenuOpen(false);
                }}
                className={cn(
                  "flex w-full items-center justify-between gap-2.5 rounded-xl px-3.5 py-2.5 text-sm font-medium transition-colors cursor-pointer disabled:opacity-50",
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
                  <button
                    key={item.id}
                    type="button"
                    disabled={ssoRenewing}
                    aria-current={active ? "page" : undefined}
                    onClick={() => {
                      navigateRoute(item.view);
                      setMobileMenuOpen(false);
                    }}
                    className={cn(
                      "flex w-full items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-sm font-medium transition-colors cursor-pointer disabled:opacity-50",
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
            </div>
          ) : null}

          <div className="pt-3 mt-3 border-t border-[var(--ovpt-border)] space-y-1">
            <button
              type="button"
              disabled={ssoRenewing}
              onClick={() => {
                handleGlobalRefresh();
                setMobileMenuOpen(false);
              }}
              className="flex w-full items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-sm font-medium text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)] cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              <span>{t("refresh")}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                toggleLocale();
                setMobileMenuOpen(false);
              }}
              data-testid="mobile-lang-toggle"
              className="flex w-full items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-sm font-medium text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)] cursor-pointer"
            >
              <Globe className="h-4 w-4" aria-hidden="true" />
              <span>
                {t("switchLanguage")} ({locale === "fr" ? "EN" : "FR"})
              </span>
            </button>
            <button
              type="button"
              onClick={() => {
                handleToggleTheme();
                setMobileMenuOpen(false);
              }}
              className="flex w-full items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-sm font-medium text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)] cursor-pointer"
            >
              {dark ? <Sun className="h-4 w-4" aria-hidden="true" /> : <Moon className="h-4 w-4" aria-hidden="true" />}
              <span>{dark ? t("lightTheme") : t("darkTheme")}</span>
            </button>
          </div>
        </div>
      </NativeDialog>

      {/* Main Content Area */}
      <main
        id="main-content"
        tabIndex={-1}
        aria-busy={ssoRenewing || undefined}
        className="flex-1 mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 sm:py-8 focus:outline-none space-y-4"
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
              {locale === "fr"
                ? "Renouvellement de la session SSO en cours… Les commandes de lecture et d’action sont suspendues jusqu’à confirmation."
                : "Renewing your SSO session… Read and action controls are paused until confirmation."}
            </span>
          </div>
        ) : null}

        {/* AUI-1722: Persistent common read-budget banner across ALL views with explicit operator recovery */}
        {readBudgetStopped && context ? (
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
          {...(ssoRenewing ? { inert: "" as unknown as boolean } : {})}
        >
        <ViewErrorBoundary resetKey={`${view}:${context?.id ?? ""}`} locale={locale}>
        <Suspense fallback={<ViewFallback />}>
          {!context || view === "contexts" ? (
            <ContextsView
              identity={identity}
              activeContextId={context?.id ?? null}
              loading={identityLoading}
              error={identityError}
              interruptedResume={interruptedResume}
              onSelect={handleSelectContext}
              onRefreshIdentity={() => void refreshIdentity()}
            />
          ) : view === "workspace_launch" && route.workspaceId ? (
            <WorkspaceLaunchView
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              workspaceId={route.workspaceId}
              onBack={() => navigateRoute("workspaces")}
            />
          ) : view === "workspaces" || view === "workspace_detail" ? (
            <WorkspacesView
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              context={context}
              capabilities={runtimeCaps}
              principal={identity.principal}
              refreshSignal={refreshSignal}
              selectedWorkspaceId={view === "workspace_detail" ? route.workspaceId : undefined}
              autoOpenWizard={sessionAutoWizard}
              onClearAutoOpenWizard={() => setSessionAutoWizard(false)}
              onSwitchContexts={identity.contexts.length > 1 ? () => navigateRoute("contexts") : undefined}
              onOpenWorkspaceLaunch={(id) => navigateRoute("workspace_launch", { workspaceId: id })}
              onOpenWorkspaceDetail={(id) => navigateRoute("workspace_detail", { workspaceId: id })}
              onBackToWorkspaces={() => navigateRoute("workspaces")}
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
              onboardingDismissed={onboardingDismissed}
              onDismissOnboarding={() => setOnboardingDismissed(true)}
              onOpenSimulator={() => navigateRoute("simulator")}
              onOpenHealth={() => setHealthOpen(true)}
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
              onPendingApprovalsCount={(count) => updateApprovalsBadge(context.id, count, 0)}
              onPendingApprovalsState={({ count, malformedCount }) =>
                updateApprovalsBadge(context.id, count, malformedCount)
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
              refreshSignal={refreshSignal}
              onCountChange={(count) => updateApprovalsBadge(context.id, count, 0)}
              onOpenSimulator={() => navigateRoute("simulator")}
              onNavigate={(v) => navigateByName(v)}
            />
          ) : (view === "egress" || view === "egress_new") && isAdminContext ? (
            <EgressView
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              context={context}
              capabilities={runtimeCaps}
              refreshSignal={refreshSignal}
              autoOpenDraft={
                egressAutoDraft ??
                (view === "egress_new" && can(context, "egress_grant_approve")
                  ? { selector: "tenant", destinations: [], ttlHours: 24 }
                  : null)
              }
              onClearAutoOpenDraft={() => {
                setEgressAutoDraft(null);
                if (view === "egress_new") navigateRoute("egress", { pushHistory: false });
              }}
            />
          ) : view === "providers" && isAdminContext ? (
            <ProvidersAdminView
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              refreshSignal={refreshSignal}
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
              onNavigate={(v) => navigateByName(v)}
            />
          ) : (view === "journal" || view === "journal_event") && isAdminContext ? (
            <JournalView
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              context={context}
              refreshSignal={refreshSignal}
            />
          ) : view === "memberships" && isAdminContext ? (
            <UsersView
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              context={context}
              refreshSignal={refreshSignal}
              onContextChanged={() => void refreshIdentity()}
            />
          ) : view === "usage" && isAdminContext ? (
            <UsageView
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              context={context}
              refreshSignal={refreshSignal}
              navigation={usageNavigation}
              onNavigationChange={setUsageNavigation}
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

      {/* Subtle Footer — BuildIdentityPill shown ONLY to Administration roles (UX-20 / UX-25) */}
      <footer className="border-t border-[var(--ovpt-border)] bg-[var(--ovpt-canvas)]">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          {isAdminContext ? <BuildIdentityPill /> : <span className="text-xs text-[var(--ovpt-text-secondary)]">OVPT · AI-Guard</span>}
          <span className="text-xs text-[var(--ovpt-text-secondary)]">OVPT · AI-Guard</span>
        </div>
      </footer>

      {paletteOpen ? (
        <Suspense fallback={null}>
          <CommandPaletteModal open={paletteOpen} onClose={() => setPaletteOpen(false)} actions={paletteActions} />
        </Suspense>
      ) : null}

      {context && isAdminContext && simulatorOpen ? (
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
