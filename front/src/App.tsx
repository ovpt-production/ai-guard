import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Activity,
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
import { OidcSession, OidcSessionError } from "./oidc-session.ts";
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
import { CommandPaletteModal, type PaletteAction } from "./components/CommandPaletteModal.tsx";
import { ActionSimulatorModal, PolicySimulatorWorkspace } from "./components/ActionSimulatorModal.tsx";
import type { EgressWizardInitialDraft } from "./components/EgressPolicyWizardModal.tsx";
import { LoginView } from "./views/LoginView.tsx";
import { ContextsView } from "./views/ContextsView.tsx";
import type { AttentionTarget } from "./views/SupervisionView.tsx";
import type { UsageNavigationState } from "./views/UsageView.tsx";
import { cn } from "./ui/cn.ts";

// UX-16: Lazy-loaded views for optimal initial bundle splitting (react-best-practices).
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

const INITIAL_USAGE_NAVIGATION: UsageNavigationState = { limit: 50, cursors: [null] };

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
  badge?: number;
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

  const [identity, setIdentity] = useState<HumanIdentity | null>(null);
  const [context, setContext] = useState<HumanContext | null>(null);
  const [runtimeCaps, setRuntimeCaps] = useState<HumanCapabilitiesV1 | null>(null);
  const [route, setRoute] = useState<ParsedRoute>(readBrowserRoute);
  const [loginNotice, setLoginNotice] = useState<{ text: string; tone: "error" | "info" } | null>(null);
  const [identityLoading, setIdentityLoading] = useState(false);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [pendingApprovals, setPendingApprovals] = useState<number>(0);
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
  const [now, setNow] = useState(() => Date.now());
  const [fleetFilter, setFleetFilter] = useState<{ id: string; term: string } | null>(null);

  const view = route.view;
  const isAdminContext = context?.mode === "administration";

  useEffect(() => {
    if (view !== "supervision") setAttentionTarget(undefined);
  }, [view]);

  useEffect(() => {
    setFleetFilter(null);
  }, [context?.id]);

  // Canonicalize legacy hash/query routes (#view=overview -> /overview) cleanly on boot.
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

  // Navigate by legacy/view name (used by child views' `onNavigate` callbacks)
  const navigateByName = useCallback(
    (target: string, pushHistory = true) => {
      if (target.startsWith("/")) {
        const parsed = parseRoute(target);
        navigateRoute(parsed.view, {
          pushHistory,
          workspaceId: parsed.workspaceId,
          eventId: parsed.eventId,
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
      setRoute(next);
      if (next.view === "egress_new") {
        setEgressAutoDraft({ selector: "tenant", destinations: [], ttlHours: 24 });
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);

  // Global Cmd+K / Ctrl+K shortcut for Quick Command Palette
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k" && identity) {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [identity]);

  const teardownSession = useCallback((notice?: string, tone: "error" | "info" = "error") => {
    toast.clear();
    capsAbortRef.current?.abort();
    apiRef.current?.close();
    apiRef.current = null;
    setIdentity(null);
    setContext(null);
    setRuntimeCaps(null);
    setPendingApprovals(0);
    setPaletteOpen(false);
    setSimulatorOpen(false);
    setMobileMenuOpen(false);
    setEgressAutoDraft(null);
    setSessionAutoWizard(false);
    setUsageNavigation(INITIAL_USAGE_NAVIGATION);
    if (notice) setLoginNotice({ text: notice, tone });
  }, [toast]);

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

  const resolveLandingForContext = useCallback(
    (selected: HumanContext, pushHistory: boolean) => {
      const pending = pendingReturnPathRef.current;
      pendingReturnPathRef.current = null;
      const isAdmin = selected.mode === "administration";

      if (pending) {
        const parsed = parseRoute(pending.split("?")[0] ?? "/", pending.includes("?") ? `?${pending.split("?")[1]}` : "");
        if (parsed.view !== "root" && parsed.view !== "login" && parsed.view !== "oidc_complete" && (isAdmin || !isAdminOnlyView(parsed.view))) {
          navigateRoute(parsed.view, {
            pushHistory,
            workspaceId: parsed.workspaceId,
            eventId: parsed.eventId,
            search: pending.includes("?") ? `?${pending.split("?")[1]}` : "",
          });
          return;
        }
      }

      const fallbackDest = defaultViewForContext(selected, Boolean(runtimeCaps?.features.persistent_sessions_enabled));
      const fallbackView: AppViewId = fallbackDest ? navDestinationToView(fallbackDest) : "contexts";
      navigateRoute(fallbackView, { pushHistory });
    },
    [navigateRoute, runtimeCaps],
  );

  const connectWithToken = useCallback(
    async (bearer: string, options?: { isRenewal?: boolean }) => {
      const isRenewal = options?.isRenewal === true;
      capsAbortRef.current?.abort();
      apiRef.current?.close();
      setContext(null);
      setRuntimeCaps(null);
      setPendingApprovals(0);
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
          teardownSession(errorMessage(err, localeRef.current), "error");
        },
        onContextInvalidated: (err, freshIdentity) => {
          if (apiRef.current !== client) return;
          capsAbortRef.current?.abort();
          setContext(null);
          setRuntimeCaps(null);
          navigateRoute("contexts", { pushHistory: false });
          setPendingApprovals(0);
          setPaletteOpen(false);
          setSimulatorOpen(false);
          setUsageNavigation(INITIAL_USAGE_NAVIGATION);
          // P2-CONC-01: immediately clear stale context offers and cleanly reload identity
          if (freshIdentity) {
            setIdentity(freshIdentity);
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
            void client
              .identity()
              .then((reloaded) => {
                if (apiRef.current !== client) return;
                setIdentity(reloaded);
              })
              .catch(() => {
                // Fail-closed: keep contexts empty until explicit retry
              })
              .finally(() => {
                reloadingIdentityOnInvalidation = false;
                if (apiRef.current === client) setIdentityLoading(false);
              });
          }
        },
        onReadBudgetExhausted: (err) => {
          toast.error(errorMessage(err, localeRef.current));
        },
      });
      apiRef.current = client;
      setIdentityLoading(true);
      try {
        const id = await client.identity();
        if (apiRef.current !== client) return;
        setIdentity(id);
        setLoginNotice(null);
        // Preserve explicit return_to deep link if navigated directly before local login too
        if (!pendingReturnPathRef.current && typeof window !== "undefined") {
          const cur = parseRoute(window.location.pathname, window.location.search, window.location.hash);
          if (cur.view !== "root" && cur.view !== "login" && cur.view !== "oidc_complete" && cur.view !== "contexts") {
            pendingReturnPathRef.current = `${cur.pathname}${window.location.search}`;
          }
        }
        // Security invariant (docs/sso.md): after OIDC token renewal, require explicit confirmation.
        if (!isRenewal && id.contexts.length === 1) {
          const only = id.contexts[0]!;
          const selected = client.selectContext(only.id);
          setContext(selected);
          resolveLandingForContext(selected, false);
        } else {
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
      }
    },
    [navigateRoute, resolveLandingForContext, teardownSession, toast],
  );

  // OIDC callback completion (/auth/oidc/complete) with return_to preservation (UX-02 / UX-30)
  useEffect(() => {
    if (window.location.pathname !== "/auth/oidc/complete") return;
    let hasConnectedOnce = false;
    const savedReturn = consumeReturnTo();
    if (savedReturn) {
      pendingReturnPathRef.current = savedReturn;
    }
    const session = new OidcSession(fetch, {
      onBeforeRefresh: () => {
        if (oidcRef.current !== session) return;
        capsAbortRef.current?.abort();
        apiRef.current?.close();
      },
      onChange: () => {
        const token = session.accessToken;
        if (token && oidcRef.current === session) {
          clearOidcAutoAttempted();
          clearManualLogout();
          const isRenewal = hasConnectedOnce;
          hasConnectedOnce = true;
          void connectWithToken(token, { isRenewal }).catch((cause) => {
            session.close(errorMessage(cause, localeRef.current));
          });
        }
      },
      onClose: (msg) => {
        if (oidcRef.current !== session) return;
        oidcRef.current = null;
        if (window.location.pathname === "/auth/oidc/complete") {
          window.history.replaceState(null, "", "/login");
        }
        teardownSession(msg, "error");
      },
    });
    oidcRef.current = session;
    void session
      .redeem()
      .then(() => {
        if (window.location.pathname === "/auth/oidc/complete") {
          window.history.replaceState(null, "", savedReturn ?? "/");
        }
      })
      .catch(() => {
        // onClose already handles redirect cleanup and notice
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSignOut = async () => {
    toast.clear();
    markManualLogout();
    clearOidcAutoAttempted();
    const oidc = oidcRef.current;
    oidcRef.current = null;
    capsAbortRef.current?.abort();
    apiRef.current?.close();
    apiRef.current = null;
    setIdentity(null);
    setContext(null);
    setRuntimeCaps(null);
    setPendingApprovals(0);
    setSimulatorOpen(false);
    setPaletteOpen(false);
    setUsageNavigation(INITIAL_USAGE_NAVIGATION);
    navigateRoute("login", { pushHistory: false });

    if (oidc) {
      try {
        const res = await oidc.logout();
        const clean = res.provider_logout === "accepted" && res.audit === "recorded";
        const providerDetail = humanProviderLogoutStatus(res.provider_logout, locale);
        const msg =
          locale === "fr"
            ? clean
              ? "Session fermée et auditée auprès du fournisseur."
              : `Session locale fermée (${providerDetail}${res.audit === "unavailable" ? " · audit indisponible" : ""}).`
            : clean
              ? "Signed out cleanly and recorded in audit."
              : `Local session closed (${providerDetail}${res.audit === "unavailable" ? " · audit unavailable" : ""}).`;
        setLoginNotice({ text: msg, tone: clean ? "info" : "error" });
      } catch {
        setLoginNotice({
          text:
            locale === "fr"
              ? "Session locale fermée. Fermeture fournisseur et audit de clôture non confirmés."
              : "Local session closed. Provider logout and audit status could not be confirmed.",
          tone: "error",
        });
      }
    } else {
      setLoginNotice({
        text: locale === "fr" ? "Session locale fermée." : "Local session closed.",
        tone: "info",
      });
    }
  };

  const handleSelectContext = (next: HumanContext) => {
    const api = apiRef.current;
    if (!api) return;
    try {
      const selected = api.selectContext(next.id);
      toast.clear();
      setContext(selected);
      setUsageNavigation(INITIAL_USAGE_NAVIGATION);
      resolveLandingForContext(selected, true);
    } catch (err) {
      toast.error(errorMessage(err, locale));
    }
  };

  const refreshIdentity = useCallback(async () => {
    const api = apiRef.current;
    if (!api) return;
    setIdentityLoading(true);
    try {
      const id = await api.identity();
      setIdentity(id);
    } catch (err) {
      toast.error(errorMessage(err, locale));
    } finally {
      setIdentityLoading(false);
    }
  }, [locale, toast]);

  // Adaptive RBAC Navigation driven STRICTLY by navDestinations(context) (UX-25).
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
        case "approvals":
          return {
            id: "approvals",
            view: "approvals",
            label: t("navApprovals"),
            shortLabel: locale === "fr" ? "Validations" : "Approvals",
            icon: <CheckSquare className="h-4 w-4" aria-hidden="true" />,
            badge: pendingApprovals > 0 ? pendingApprovals : undefined,
          };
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
  }, [context, locale, pendingApprovals, runtimeCaps, t]);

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

  // Unauthenticated view
  if (!identity || !apiRef.current) {
    return (
      <LoginView
        notice={loginNotice?.text}
        noticeTone={loginNotice?.tone ?? "error"}
        dark={dark}
        onToggleTheme={handleToggleTheme}
        onLocalLogin={connectWithToken}
      />
    );
  }

  const api = apiRef.current;
  const ttlSec = context ? Math.max(0, Math.floor((Date.parse(context.expires_at) - now) / 1000)) : 0;
  const activeDest = viewToNavDestination(view);
  const activeInAdminDropdown = Boolean(activeDest && adminNavItems.some((item) => item.id === activeDest));

  return (
    <div className="min-h-dvh flex flex-col bg-[var(--ovpt-canvas)] text-[var(--ovpt-text-primary)]">
      {/* UX-10 (WCAG 2.2 AA 2.4.1 Bypass Blocks) */}
      <a
        href="#main-content"
        data-testid="skip-to-main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-lg focus:bg-[var(--ovpt-accent)] focus:px-3 focus:py-2 focus:text-xs focus:font-semibold focus:text-[var(--ovpt-accent-ink)] focus:shadow-[var(--ovpt-shadow-md)]"
      >
        {t("skipToMain")}
      </a>

      {/* UX-08: Compact Mono-Bar OVPT v2 Header (<= 64px max height) */}
      <header className="sticky top-0 z-30 h-14 max-h-16 border-b border-[var(--ovpt-border)] bg-[var(--ovpt-surface)]">
        <div className="mx-auto flex h-full max-w-[1440px] items-center justify-between gap-2 px-3 sm:px-4">
          <div className="flex items-center gap-2 min-w-0 shrink-0">
            {context ? (
              <button
                type="button"
                onClick={() => setMobileMenuOpen(true)}
                aria-label={t("menuOpen")}
                data-testid="mobile-menu-open"
                className="flex lg:hidden shrink-0 h-9 w-9 items-center justify-center rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] text-[var(--ovpt-text-primary)] cursor-pointer"
              >
                <Menu className="h-4 w-4" aria-hidden="true" />
              </button>
            ) : null}

            <button
              type="button"
              onClick={() => {
                if (!context) return;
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
                      aria-current={active ? "page" : undefined}
                      data-testid={`nav-${item.id}`}
                      onClick={() => navigateRoute(item.view)}
                      className={cn(
                        "inline-flex items-center gap-1 xl:gap-1.5 rounded-lg px-2 xl:px-2.5 py-1.5 min-h-8 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer",
                        active
                          ? "bg-[var(--ovpt-accent-subtle)] text-[var(--ovpt-accent-subtle-ink)] font-semibold"
                          : "text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)]",
                      )}
                    >
                      <span className="hidden xl:inline-flex shrink-0">{item.icon}</span>
                      <span>{item.shortLabel ?? item.label}</span>
                      {item.badge ? (
                        <span
                          aria-label={formatCount(item.badge, locale, {
                            fr: ["validation en attente", "validations en attente"],
                            en: ["pending approval", "pending approvals"],
                          })}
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
                        data-testid="nav-admin-menu"
                        className={cn(
                          "inline-flex items-center gap-1 xl:gap-1.5 rounded-lg px-2 xl:px-2.5 py-1.5 min-h-8 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer",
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
                        data-testid="nav-admin-dropdown-content"
                        className="z-50 min-w-[220px] rounded-xl border border-[var(--ovpt-border-strong)] bg-[var(--ovpt-popover)] p-1.5 shadow-[var(--ovpt-shadow-md)]"
                      >
                        {adminNavItems.map((item) => (
                          <DropdownMenu.Item
                            key={item.id}
                            data-testid={`nav-admin-${item.id}`}
                            onSelect={() => navigateRoute(item.view)}
                            className={cn(
                              "flex cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 text-xs outline-none data-[highlighted]:bg-[var(--ovpt-surface-elevated)]",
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
          <div className="flex items-center gap-1.5 shrink-0">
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
                data-testid="nav-refresh-btn"
                aria-label={t("refresh")}
                onClick={() => setRefreshSignal((n) => n + 1)}
                className="h-8 w-8"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            ) : null}

            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              aria-label={t("searchShortcut")}
              data-testid="header-palette-btn"
              className="hidden md:inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-2 text-xs text-[var(--ovpt-text-secondary)] hover:border-[var(--ovpt-control-border-hover)] hover:text-[var(--ovpt-text-primary)] cursor-pointer shrink-0"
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
              className={cn("h-8 px-1.5 shrink-0", context ? "hidden sm:inline-flex" : "inline-flex")}
            >
              <Globe className="h-3.5 w-3.5" aria-hidden="true" />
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
                  data-testid="header-identity-trigger"
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--ovpt-border-control)] bg-[var(--ovpt-surface)] px-2 text-xs font-medium text-[var(--ovpt-text-primary)] hover:border-[var(--ovpt-control-border-hover)] cursor-pointer max-w-[110px] xl:max-w-[155px] shrink-0"
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "h-2 w-2 rounded-full shrink-0",
                      context
                        ? ttlSec < 45
                          ? "bg-[var(--ovpt-warn-solid)]"
                          : "bg-[var(--ovpt-ok-solid)]"
                        : "bg-[var(--ovpt-text-muted)]",
                    )}
                  />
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
                  className="z-50 min-w-[240px] rounded-xl border border-[var(--ovpt-border-strong)] bg-[var(--ovpt-popover)] p-1.5 shadow-[var(--ovpt-shadow-md)]"
                >
                  <div className="px-3 py-2 border-b border-[var(--ovpt-border)] mb-1">
                    <p className="text-xs font-semibold text-[var(--ovpt-text-primary)]">{identity.display_name}</p>
                    {context ? (
                      <p className="text-[11px] text-[var(--ovpt-text-secondary)] tabular-nums">
                        {humanTenantName(context, locale)} · {formatDurationSeconds(ttlSec, locale)}
                      </p>
                    ) : null}
                  </div>
                  {identity.contexts.map((ctx) => (
                    <DropdownMenu.Item
                      key={ctx.id}
                      onSelect={() => handleSelectContext(ctx)}
                      data-testid={`switch-context-${ctx.mode}`}
                      className="flex cursor-pointer items-center justify-between gap-3 rounded-lg px-3 py-2 text-xs text-[var(--ovpt-text-primary)] outline-none data-[highlighted]:bg-[var(--ovpt-surface-elevated)]"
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
                        className="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-xs text-[var(--ovpt-text-secondary)] outline-none data-[highlighted]:bg-[var(--ovpt-surface-elevated)]"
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
                aria-current={active ? "page" : undefined}
                onClick={() => {
                  navigateRoute(item.view);
                  setMobileMenuOpen(false);
                }}
                className={cn(
                  "flex w-full items-center justify-between gap-2.5 rounded-xl px-3.5 py-2.5 text-sm font-medium transition-colors cursor-pointer",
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
                  <span className="rounded-full border border-[var(--ovpt-warn-border)] bg-[var(--ovpt-warn-bg)] px-2 py-0.5 text-[11px] font-bold text-[var(--ovpt-warn-ink)] tabular-nums">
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
                    aria-current={active ? "page" : undefined}
                    onClick={() => {
                      navigateRoute(item.view);
                      setMobileMenuOpen(false);
                    }}
                    className={cn(
                      "flex w-full items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-sm font-medium transition-colors cursor-pointer",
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
              onClick={() => {
                setRefreshSignal((n) => n + 1);
                setMobileMenuOpen(false);
              }}
              className="flex w-full items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-sm font-medium text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)] cursor-pointer"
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
              className="flex w-full items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-sm font-medium text-[var(--ovpt-text-secondary)] hover:bg-[var(--ovpt-surface-elevated)] hover:text-[var(--ovpt-text-primary)] cursor-pointer"
            >
              <Globe className="h-4 w-4" aria-hidden="true" />
              <span>
                {t("switchLanguage")} ({locale.toUpperCase()})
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
      <main id="main-content" tabIndex={-1} className="flex-1 mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 sm:py-8 focus:outline-none">
        <Suspense fallback={<ViewFallback />}>
          {!context || view === "contexts" ? (
            <ContextsView
              identity={identity}
              activeContextId={context?.id ?? null}
              loading={identityLoading}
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
              onPendingApprovalsCount={setPendingApprovals}
            />
          ) : view === "simulator" && isAdminContext ? (
            <PolicySimulatorWorkspace
              key={JSON.stringify([context.id, context.authorization_version])}
              api={api}
              capabilities={runtimeCaps}
              syncUrl
              standalone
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
              onCountChange={setPendingApprovals}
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
      </main>

      {/* Subtle Footer — BuildIdentityPill shown ONLY to Administration roles (UX-20 / UX-25) */}
      <footer className="border-t border-[var(--ovpt-border)] bg-[var(--ovpt-canvas)]">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          {isAdminContext ? <BuildIdentityPill /> : <span className="text-xs text-[var(--ovpt-text-secondary)]">OVPT · AI-Guard</span>}
          <span className="text-xs text-[var(--ovpt-text-secondary)]">OVPT · AI-Guard</span>
        </div>
      </footer>

      <CommandPaletteModal open={paletteOpen} onClose={() => setPaletteOpen(false)} actions={paletteActions} />

      {context && isAdminContext ? (
        <ActionSimulatorModal
          open={simulatorOpen}
          onClose={() => setSimulatorOpen(false)}
          api={api}
          capabilities={runtimeCaps}
          onOpenEgressWithHosts={
            can(context, "egress_grant_approve")
              ? (hosts) => {
                  setEgressAutoDraft({ selector: "tenant", destinations: hosts, ttlHours: 24 });
                  navigateRoute("egress_new");
                }
              : undefined
          }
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
