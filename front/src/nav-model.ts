// Ordered navigation destinations offered by the Rust operation catalogue of one context.
// Pure: no DOM, no network, no clock. The order is the visible order of the navigation bar, so the
// default landing view after a context selection is always a destination the bar actually shows
// (never a view the context cannot read, which would only produce refused reads).
// UX-25: Standard personal (`user`) contexts land strictly on their Unleash workspace (`/workspaces`)
// with zero governance/infra/admin tabs exposed.
import type { HumanContext } from "./human-model.ts";
import { access, adminDestinationState, can } from "./access-model.ts";
import { sessionLaunchAvailable } from "./session-launch-model.ts";
import { sessionMessageAvailable } from "./session-message-model.ts";

export type NavDestination =
  | "overview"
  | "sessions"
  | "approvals"
  | "egress"
  | "journal"
  | "supervision"
  | "simulator"
  | "providers"
  | "policies"
  | "memberships"
  | "usage"
  | "configuration";

export interface NavDestinations {
  primary: NavDestination[];
  admin: NavDestination[];
}

const EGRESS_READS = [
  "egress_policies_read",
  "egress_attempts_read",
  "egress_grants_read",
  "egress_coverage_read",
  "egress_summary_read",
  "egress_grant_approve",
  "egress_grant_revoke",
] as const;

/**
 * Presentation offer for enterprise provider/policy pages. Matches the Rust
 * inventory-read gate: Administration plus configuration, tenant metadata, or
 * a governance write. ApproveLaunch alone opens Administration and must not
 * offer these destinations, which would only produce refused reads.
 */
export function enterpriseGovernanceNavOffered(context: HumanContext | null): boolean {
  if (!context || context.mode !== "administration") return false;
  if (can(context, "configuration_read")) return true;
  const resources = access(context, "resources_read");
  if (
    resources?.permission === "granted" &&
    resources.availability === "available" &&
    resources.scope === "organization"
  ) {
    return true;
  }
  return (
    can(context, "memberships_manage") ||
    can(context, "grants_manage") ||
    can(context, "egress_grant_approve") ||
    can(context, "egress_grant_revoke")
  );
}

/** Destinations in navigation order; `persistentSessionsEnabled` and `enterpriseGovernanceEnabled` come from runtime capabilities. */
export function navDestinations(
  context: HumanContext | null,
  persistentSessionsEnabled = false,
  enterpriseGovernanceEnabled = true,
): NavDestinations {
  if (!context) return { primary: [], admin: [] };
  const isAdmin = context.mode === "administration";

  // UX-25: Standard user (personal mode) sees ONLY their Unleash workspace entry ("sessions" -> /workspaces).
  if (!isAdmin) {
    return { primary: ["sessions"], admin: [] };
  }

  const primary: NavDestination[] = [];
  const admin: NavDestination[] = [];

  if (can(context, "summary_read")) primary.push("overview");
  if (
    sessionLaunchAvailable(context) ||
    sessionMessageAvailable(context) ||
    can(context, "workers_read") ||
    can(context, "resources_read") ||
    persistentSessionsEnabled
  ) {
    primary.push("sessions");
  }
  if (can(context, "launch_approve") || isAdmin) primary.push("approvals");
  if (isAdmin || EGRESS_READS.some((operation) => can(context, operation))) primary.push("egress");
  if (can(context, "events_read_metadata")) primary.push("journal");

  if (can(context, "brokers_read") || can(context, "workers_read")) admin.push("supervision");
  admin.push("simulator");
  if (enterpriseGovernanceEnabled && enterpriseGovernanceNavOffered(context)) {
    admin.push("providers", "policies");
  }
  if (adminDestinationState(context, "memberships") === "view") admin.push("memberships");
  if (adminDestinationState(context, "usage") === "view") admin.push("usage");
  if (adminDestinationState(context, "configuration") === "view") admin.push("configuration");

  return { primary, admin };
}

/**
 * First destination the navigation shows for this context. Returns null when the context offers
 * no destination at all: the caller then keeps the workspace chooser instead of opening a view
 * whose reads would all be refused.
 */
export function defaultViewForContext(
  context: HumanContext | null,
  persistentSessionsEnabled = false,
  enterpriseGovernanceEnabled = true,
): NavDestination | null {
  const { primary, admin } = navDestinations(context, persistentSessionsEnabled, enterpriseGovernanceEnabled);
  return primary[0] ?? admin[0] ?? null;
}
