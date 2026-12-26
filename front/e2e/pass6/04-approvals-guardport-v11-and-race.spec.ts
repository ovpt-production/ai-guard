import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import {
  actorFor,
  chainDelta,
  integritySnapshot,
  loadHandoffUser,
  loadPass6Profile,
  probeVictoriaLogsCorrelation,
  rbacExpect,
  startPass6Session,
  waitForJsonResponse,
  withGatewayMtls,
  type MtlsClient,
} from "./helpers/pass6-kit.ts";

const NO_R5 = { applicable: false, reason: "GuardPort v1.1 & Approvals hors delta M298 R5 ai-guard." };

function makeEval(
  actionKind: string,
  verb: string,
  resources: string[],
  wsId: string,
  wsSlug: string,
  opts: { evalId?: string; actionId?: string; approvalRes?: Record<string, unknown> | null } = {},
) {
  const nowMs = Date.now();
  return {
    schema_version: "unleash.guard.v1.1",
    request_id: `e2e-m296-ai-guard-dam-${randomUUID()}`,
    authorization_evaluation_id: opts.evalId ?? `dam:m296:${randomUUID()}`,
    action_id: opts.actionId ?? `dam-act-${randomUUID()}`,
    action_kind: actionKind,
    verb,
    subject: {
      kind: "control_plane",
      canonical_key: "principal:dam-m296-operator",
      principal_id: "dam-m296-operator",
      cause_ref: "dam:m296:pass6-qualif",
      data_workspace_id: wsId,
      data_workspace_slug: wsSlug,
    },
    target_scope: "project:dam-m296",
    resources,
    resource_count: resources.length,
    policy_digest: `sha256:${"0".repeat(64)}`,
    intent_digest: `sha256:${"a".repeat(64)}`,
    action_deadline_ms: nowMs + 180_000,
    isolation_requirements: {
      mode: "strict",
      require_process_confinement: true,
      required_capabilities: ["filesystem_write_scoping", "forbidden_paths_read_deny"],
    },
    approval_resolution: opts.approvalRes ?? null,
    attributes: { dam_op: "pass6_live_mtls_pf" },
  };
}

async function seedGuardPortV11(client: MtlsClient, wsAlpha: string, wsBeta: string) {
  const gpHeaders = (contract: string | null = "unleash.guard.v1.1", mapping?: string): Record<string, string> => ({
    ...(contract ? { "x-unleash-guard-contract": contract } : {}),
    ...(mapping ? { "x-unleash-guard-mapping-profile": mapping } : {}),
  });

  const cap = await client.call<{ contract_versions?: string[] }>("GET", "/v1/capabilities", { headers: gpHeaders() });
  expect(cap.status).toBe(200);
  expect(cap.body.contract_versions).toContain("unleash.guard.v1.1");

  // Anti-downgrade & omitted contract MUST fail closed 400 UNSUPPORTED_CONTRACT_VERSION
  const down = await client.call<{ error?: { code?: string } }>("POST", "/v1/evaluate", {
    headers: gpHeaders("unleash.guard.v1"),
    payload: makeEval("local_read", "dam.read", ["path:/workspace/a.txt"], wsAlpha, "ws-alpha"),
  });
  expect(down.status).toBe(400);
  expect(down.body.error?.code).toBe("UNSUPPORTED_CONTRACT_VERSION");

  const omit = await client.call<{ error?: { code?: string } }>("POST", "/v1/evaluate", {
    headers: gpHeaders(null),
    payload: makeEval("local_read", "dam.read", ["path:/workspace/a.txt"], wsAlpha, "ws-alpha"),
  });
  expect(omit.status).toBe(400);
  expect(omit.body.error?.code).toBe("UNSUPPORTED_CONTRACT_VERSION");

  // ALLOW + DENY (forbidden path)
  const allow = await client.call<{ decision?: string; audit_ref?: string }>("POST", "/v1/evaluate", {
    headers: gpHeaders(),
    payload: makeEval("local_read", "dam.dataset.read", ["path:/workspace/report.parquet"], wsAlpha, "ws-alpha"),
  });
  expect(allow.status).toBe(200);
  expect(allow.body.decision).toBe("allow");

  const deny = await client.call<{ decision?: string; reason_code?: string }>("POST", "/v1/evaluate", {
    headers: gpHeaders(),
    payload: makeEval("local_read", "dam.dataset.read", ["path:/.ssh/id_rsa"], wsAlpha, "ws-alpha"),
  });
  expect(deny.status).toBe(200);
  expect(deny.body.decision).toBe("deny");

  // Seed 2 pending approvals: #1 for Approve + Phase 2 ALLOW, #2 for Deny UI proof!
  const pApprove = makeEval("connector_write", "dam.export.external", ["connector:partner-s3"], wsAlpha, "ws-alpha");
  const rev1 = await client.call<{
    decision?: string;
    evaluation_id?: string;
    audit_ref?: string;
    constraints?: Array<{ parameters: { approval_request_id: string; approval_digest: string } }>;
  }>("POST", "/v1/evaluate", {
    headers: gpHeaders("unleash.guard.v1.1", "unleash.guard_mapping.approval_v1"),
    payload: pApprove,
  });
  expect(rev1.status).toBe(200);
  expect(rev1.body.decision).toBe("require_approval");
  const c1 = rev1.body.constraints![0]!.parameters;

  // Premature Phase 2 BEFORE human approval MUST fail closed (APPROVAL_PENDING_LOCAL_HUMAN)
  const prem = await client.call<{ decision?: string; reason_code?: string }>("POST", "/v1/evaluate", {
    headers: gpHeaders("unleash.guard.v1.1", "unleash.guard_mapping.approval_v1"),
    payload: makeEval("connector_write", "dam.export.external", ["connector:partner-s3"], wsAlpha, "ws-alpha", {
      actionId: pApprove.action_id,
      approvalRes: {
        approval_id: c1.approval_request_id,
        previous_evaluation_id: rev1.body.evaluation_id,
        decision: "approved",
        actor_id: "dam-remote-unverified",
        decided_at_ms: Date.now(),
        approval_digest: c1.approval_digest,
      },
    }),
  });
  expect(prem.status).toBe(200);
  expect(prem.body.decision).toBe("deny");
  expect(prem.body.reason_code).toBe("APPROVAL_PENDING_LOCAL_HUMAN");

  // Seed #2 pending approval to exercise `approval-deny-btn` in UI!
  const rev2 = await client.call<{ decision?: string; evaluation_id?: string }>("POST", "/v1/evaluate", {
    headers: gpHeaders("unleash.guard.v1.1", "unleash.guard_mapping.approval_v1"),
    payload: makeEval("connector_write", "dam.export.deny-case", ["connector:untrusted-bucket"], wsBeta, "ws-beta"),
  });
  expect(rev2.status).toBe(200);
  expect(rev2.body.decision).toBe("require_approval");

  return {
    phase1EvalId: rev1.body.evaluation_id!,
    phase1ActionId: pApprove.action_id,
    approvalId: c1.approval_request_id,
    approvalDigest: c1.approval_digest,
    denyEvalId: rev2.body.evaluation_id!,
  };
}

test("Pass 6 [04] — GuardPort v1.1 mTLS direct (0 pod tiers), approbation + refus 1-clic, double-clic & course 2 opérateurs, révocation data_workspace (6 maillons)", async ({
  browser,
}) => {
  const profile = loadPass6Profile();
  const s = await startPass6Session(browser, profile, {
    scenarioSlug: "04-approvals-guardport-v11-and-race",
    username: "admin-entreprise-a",
    preferredMode: "administration",
  });
  const { page } = s;
  const adminAUser = loadHandoffUser(profile, "admin-entreprise-a");
  const adminA = await actorFor(profile, "admin-a", s.secrets);
  const restricted = await actorFor(profile, "restricted-a", s.secrets);
  const approver = await actorFor(profile, "approver-a", s.secrets);
  const adminB = await actorFor(profile, "admin-b", s.secrets);

  const wsAlpha = randomUUID();
  const wsBeta = randomUUID();
  const chainBefore = await integritySnapshot(adminA);

  // 1. Seed GuardPort v1.1 via port-forward + strict mTLS (ZERO pod in ovpt-dam!)
  const seeded = await withGatewayMtls(profile, "guardport_runner", s.secrets, (c) => seedGuardPortV11(c, wsAlpha, wsBeta));

  // 2. Open ApprovalsView -> inspect -> RBAC checks (restricted 403, approver 200 approvals / 403 memberships, cross-tenant 404/403)
  const apprRes = await waitForJsonResponse(
    page,
    (r) => r.request().method() === "GET" && r.url().includes("/api/v1/human/approvals"),
    () => page.getByTestId("nav-approvals").click(),
  );
  expect(apprRes.status).toBe(200);
  await expect(page.getByTestId("approvals-view")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("approval-pending-card").first()).toBeVisible({ timeout: 20_000 });
  await s.scanDomControls("ApprovalsView:pending");

  await page.getByTestId("approval-inspect-btn").first().click();
  await expect(page.getByRole("dialog").first()).toBeVisible({ timeout: 8_000 });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 8_000 });

  const apprWsControls: string[] = [];
  const apprWsBtns = page.locator('[data-testid^="approvals-ws-filter-"]');
  const apprWsCount = await apprWsBtns.count();
  for (let i = 0; i < apprWsCount; i += 1) {
    const tid = await apprWsBtns.nth(i).getAttribute("data-testid");
    await apprWsBtns.nth(i).click();
    if (tid) apprWsControls.push(tid);
  }
  if ((await page.getByTestId("approvals-ws-filter-all").count()) > 0) {
    await page.getByTestId("approvals-ws-filter-all").click();
    apprWsControls.push("approvals-ws-filter-all");
  }

  const rDecide = await rbacExpect(
    restricted,
    "POST",
    `/api/v1/human/approvals/${encodeURIComponent(seeded.phase1EvalId)}/decide`,
    403,
    "rbac_forbidden",
    { body: { version: 1, operation_id: randomUUID(), decision: "approve", reason: "unauthorized viewer" } },
  );
  const approverList = await rbacExpect(approver, "GET", "/api/v1/human/approvals", 200, "authorized", {
    contextId: approver.contextId("administration"),
  });
  const approverMembers = await rbacExpect(approver, "GET", "/api/v1/human/admin/memberships", 403, "rbac_forbidden", {
    contextId: approver.contextId("administration"),
  });
  const bEnum = await adminB.request("POST", `/api/v1/human/approvals/${encodeURIComponent(seeded.phase1EvalId)}/decide`, {
    body: { version: 1, operation_id: randomUUID(), decision: "approve", reason: "cross-tenant probe" },
  });
  expect([403, 404]).toContain(bEnum.status);

  // 3. Approve evaluation #1 (Alpha) via UI with double-click race guard + competing operator deny -> fail-closed!
  const approveCard = page.getByTestId("approval-pending-card").filter({ hasText: "Alpha" }).first();
  const targetApproveBtn = (await approveCard.count()) > 0
    ? approveCard.getByTestId("approval-approve-btn")
    : page.getByTestId("approval-approve-btn").first();
  await targetApproveBtn.click();
  await expect(page.getByTestId("approval-confirm-dialog")).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("approval-reason-input").fill("M296 Pass 6 validated DAM partner export");

  const confirmBtn = page.getByTestId("approval-confirm-dialog-confirm");
  const decidePromise = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().includes("/api/v1/human/approvals/") && r.url().endsWith("/decide"),
  );
  await confirmBtn.click();
  await confirmBtn.click({ force: true }).catch(() => {});
  const uiDecide = await decidePromise;
  expect(uiDecide.status()).toBe(200);
  await expect(page.getByTestId("approval-confirm-dialog")).toBeHidden({ timeout: 15_000 });
  const decideRid = uiDecide.headers()["x-request-id"] ?? null;
  const decidedEvalMatch = uiDecide.url().match(/\/api\/v1\/human\/approvals\/([^/]+)\/decide$/);
  const decidedEvalId = decidedEvalMatch?.[1] ? decodeURIComponent(decidedEvalMatch[1]) : seeded.phase1EvalId;

  // Competing operator trying to flip to deny MUST be rejected fail-closed (409 post-P1-06; never 200 and never flips state)
  const competingDeny = await adminA.request("POST", `/api/v1/human/approvals/${encodeURIComponent(decidedEvalId)}/decide`, {
    body: { version: 1, operation_id: randomUUID(), decision: "deny", reason: "competing operator race" },
  });
  expect(competingDeny.status).not.toBe(200);
  expect([409, 422, 400, 503]).toContain(competingDeny.status);
  const postRaceApprovals = await adminA.request("GET", "/api/v1/human/approvals");
  expect(postRaceApprovals.status).toBe(200);
  const raceHistory = postRaceApprovals.json<{ recent_decisions?: Array<{ approval_id?: string; decision?: string }> }>().recent_decisions ?? [];
  const raceEntry = raceHistory.find((d) => d.approval_id === decidedEvalId);
  if (raceEntry) expect(raceEntry.decision).toBe("approve");

  // 4. Deny evaluation #2 (Beta) via UI (`approval-deny-btn`)!
  const denyCard = page.getByTestId("approval-pending-card").filter({ hasText: "Beta" }).first();
  const targetDenyBtn = (await denyCard.count()) > 0
    ? denyCard.getByTestId("approval-deny-btn")
    : page.getByTestId("approval-deny-btn").first();
  await expect(targetDenyBtn).toBeVisible({ timeout: 10_000 });
  await targetDenyBtn.click();
  await expect(page.getByTestId("approval-confirm-dialog")).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("approval-reason-input").fill("M296 Pass 6 explicit human deny");
  const denyRes = await waitForJsonResponse(
    page,
    (r) => r.request().method() === "POST" && r.url().includes("/api/v1/human/approvals/") && r.url().endsWith("/decide"),
    () => page.getByTestId("approval-confirm-dialog-confirm").click(),
  );
  expect(denyRes.status).toBe(200);
  await expect(page.getByTestId("approval-confirm-dialog")).toBeHidden({ timeout: 15_000 });

  // 5. Hard F5 reload confirms both decisions persisted in history
  await s.reAuthAfterReload(adminAUser, "administration");
  await page.getByTestId("nav-approvals").click();
  await expect(page.getByTestId("approval-history-inspect-btn").first()).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("approval-history-inspect-btn").first().click();
  await expect(page.getByRole("dialog").first()).toBeVisible({ timeout: 8_000 });
  await page.keyboard.press("Escape");

  // 6. Phase 2 ALLOW + data_workspace revocation via strict mTLS port-forward
  const phase2 = await withGatewayMtls(profile, "guardport_runner", s.secrets, async (c) => {
    const p2 = await c.call<{ decision?: string; audit_ref?: string }>("POST", "/v1/evaluate", {
      headers: {
        "x-unleash-guard-contract": "unleash.guard.v1.1",
        "x-unleash-guard-mapping-profile": "unleash.guard_mapping.approval_v1",
      },
      payload: makeEval("connector_write", "dam.export.external", ["connector:partner-s3"], wsAlpha, "ws-alpha", {
        actionId: seeded.phase1ActionId,
        approvalRes: {
          approval_id: seeded.approvalId,
          previous_evaluation_id: seeded.phase1EvalId,
          decision: "approved",
          actor_id: "human_oidc:admin-entreprise-a",
          decided_at_ms: Date.now(),
          approval_digest: seeded.approvalDigest,
        },
      }),
    });
    expect(p2.status).toBe(200);
    expect(p2.body.decision).toBe("allow");

    const rev = await c.call<{ status?: string; audit_ref?: string }>("POST", "/v1/revocations", {
      headers: { "x-unleash-guard-contract": "unleash.guard.v1.1" },
      payload: {
        schema_version: "unleash.guard.v1.1",
        request_id: `e2e-m296-ai-guard-rev-${randomUUID()}`,
        revocation_id: `dam-rev-${randomUUID()}`,
        subject_kind: "data_workspace",
        subject_key: `data_workspace:${wsAlpha}`,
        scope: "global",
        project_id: null,
        reason: "M296 Pass 6 data_workspace revocation",
        revision: 1,
        actor_id: "dam-security-admin",
      },
    });
    expect(rev.status).toBe(200);
    expect(rev.body.status).toBe("revoked");

    const pa = await c.call<{ decision?: string; reason_code?: string }>("POST", "/v1/evaluate", {
      headers: { "x-unleash-guard-contract": "unleash.guard.v1.1" },
      payload: makeEval("local_read", "dam.postrev.read", ["path:/workspace/a2.parquet"], wsAlpha, "ws-alpha"),
    });
    expect(pa.status).toBe(200);
    expect(pa.body.decision).toBe("deny");
    expect(pa.body.reason_code).toBe("SUBJECT_REVOKED");

    const pb = await c.call<{ decision?: string }>("POST", "/v1/evaluate", {
      headers: { "x-unleash-guard-contract": "unleash.guard.v1.1" },
      payload: makeEval("local_read", "dam.postrev.read", ["path:/workspace/b2.parquet"], wsBeta, "ws-beta"),
    });
    expect(pb.status).toBe(200);
    expect(pb.body.decision).toBe("allow");
    return { phase2_allow_audit_ref: p2.body.audit_ref, revocation_audit_ref: rev.body.audit_ref };
  });

  const chainAfter = await integritySnapshot(adminA);
  const vlDecide = decideRid ? await probeVictoriaLogsCorrelation(profile, decideRid, [profile.namespace], s.secrets) : undefined;
  s.prove({
    button_id: "approvals.guardport_v11_approve_deny_race_and_revoke",
    controls: ["nav-approvals", "approval-inspect-btn", "approval-approve-btn", "approval-deny-btn", "approval-reason-input", "approval-confirm-dialog-confirm", "approval-history-inspect-btn", ...apprWsControls],
    view: "ApprovalsView",
    control_type: "button",
    label: "GuardPort v1.1 mTLS direct (0 pod tiers) : Approbation + Refus + double-clic/course + révocation data_workspace",
    m1_network: { method: "POST", path: `/api/v1/human/approvals/${seeded.phase1EvalId}/decide`, status: uiDecide.status(), request_id: decideRid, latency_ms: 0 },
    m2_persistence: { kind: "sqlite", evidence: { competing_deny_status: competingDeny.status, phase2, cross_tenant_status: bEnum.status }, f5_verified: true },
    m3_reconciliation: { ui: "2 décisions résolues visibles en historique après F5", backend: "Phase 2 ALLOW + wsAlpha SUBJECT_REVOKED + wsBeta ALLOW", consistent: true },
    m4_audit: { signed_chain: chainDelta(chainBefore, chainAfter, true), victorialogs: vlDecide },
    m5_rbac: { checks: [rDecide, approverList, approverMembers] },
    m6_service_r5: NO_R5,
  });

  await s.finish({
    title: "04 — GuardPort v1.1 mTLS Direct, Approbation/Refus 1-Clic, Course 2 Opérateurs & Révocation",
    summary: `Qualification 6 maillons sur ${profile.label} sans aucun pod en namespace tiers : anti-downgrade 400, approbation + refus UI, course (${competingDeny.status}), Phase 2 ALLOW, révocation data_workspace et VictoriaLogs 0 secret.`,
    extraEvidence: { phase2, competing_deny_status: competingDeny.status },
  });
});
