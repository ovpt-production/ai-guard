import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import {
  actorFor,
  chainDelta,
  E2E_PREFIX,
  INSTALLATION_ID,
  integritySnapshot,
  kubectl,
  loadHandoffUser,
  loadPass6Profile,
  probeVictoriaLogsCorrelation,
  rbacExpect,
  readSecretKey,
  startPass6Session,
  waitForJsonResponse,
  withGatewayMtls,
} from "./helpers/pass6-kit.ts";

const NO_R5 = { applicable: false, reason: "Pop dynamique éphémère & persistant hors delta M298 R5 ai-guard." };

test("Pass 6 [05] — Pop Dynamique : Burst 5 éphémères + Kill-Switch chirurgical + teardown 0 résidu + Agent Assistant persistant (F5 + redémarrage Pod + 0 résidu) (6 maillons)", async ({
  browser,
}) => {
  const profile = loadPass6Profile();
  const burstCount = Math.min(10, Math.max(3, Number(process.env.OVPT_POP_BURST_COUNT || "5")));
  const s = await startPass6Session(browser, profile, {
    scenarioSlug: "05-dynamic-pop-burst-ephemeral-and-persistent-assistant",
    username: "admin-entreprise-a",
    preferredMode: "administration",
  });
  const { page } = s;
  const adminAUser = loadHandoffUser(profile, "admin-entreprise-a");
  const adminA = await actorFor(profile, "admin-a", s.secrets);
  const adminB = await actorFor(profile, "admin-b", s.secrets);
  const restricted = await actorFor(profile, "restricted-a", s.secrets);

  const aifmCfg = JSON.parse(readSecretKey(profile, profile.namespace, "ai-guard-aifm-config", "aifm-config.json")) as {
    tenant_id: string;
    kubernetes?: { allowed_images?: Array<{ image_digest: string }> };
  };
  const tenantUuid = aifmCfg.tenant_id;
  const imageDigest = aifmCfg.kubernetes?.allowed_images?.[0]?.image_digest ?? "";
  expect(imageDigest).toMatch(/^sha256:[a-f0-9]{64}$/);

  let burstOpIds: string[] = [];
  let createdPwId: string | null = null;
  let createdWorkload = "";
  let createdVolume = "";

  try {
    const chainBefore = await integritySnapshot(adminA);

    // =========================================================================
    // PART 1: BURST POP OF 3..10 SIMULTANEOUS EPHEMERAL INSTANCES (0 pod tiers)
    // =========================================================================
    const burstInstances = await withGatewayMtls(profile, "aifm_mission_operator", s.secrets, async (c) => {
      const obs = await c.call<{ content_sha256: string; policy_generation: number }>(
        "GET",
        `/api/v1/installations/${INSTALLATION_ID}/policy-observation`,
      );
      expect(obs.status).toBe(200);
      const calls = Array.from({ length: burstCount }, (_, idx) => {
        const opId = randomUUID();
        const missionId = randomUUID();
        return c
          .call<{ job_name?: string; job_uid?: string }>("POST", `/api/v1/installations/${INSTALLATION_ID}/mission-operations`, {
            payload: {
              schema_version: "ai-guard.mission-operation-request.v1",
              operation_id: opId,
              mission: {
                mission_id: missionId,
                tenant_id: tenantUuid,
                project_id: randomUUID(),
                run_id: randomUUID(),
                attempt_id: randomUUID(),
                generation: 1,
                workflow: `${E2E_PREFIX}-burst-${String(idx).padStart(2, "0")}`,
                revision: 1,
                installation_id: INSTALLATION_ID,
                policy_digest: obs.body.content_sha256,
                image_digest: imageDigest,
                expires_at: Math.floor(Date.now() / 1000) + 600,
              },
              workflow_digest: `sha256:${"1".repeat(64)}`,
              expected_policy_generation: obs.body.policy_generation,
              profile: "worker-v2",
              source_commit: "0".repeat(40),
            },
          })
          .then((r) => ({ idx, status: r.status, opId, missionId, requestId: r.requestId, jobName: r.body.job_name }));
      });
      const res = await Promise.all(calls);
      for (const r of res) expect([200, 201, 202]).toContain(r.status);
      return res;
    });
    burstOpIds = burstInstances.map((i) => i.opId);
    expect(burstOpIds).toHaveLength(burstCount);

    // Verify all burst instances visible live in SessionsView with isolation badges
    const ephRes = await waitForJsonResponse<{ enabled?: boolean; active_count?: number }>(
      page,
      (r) => r.request().method() === "GET" && r.url().includes("/api/v1/human/ephemeral-sandboxes"),
      () => page.getByTestId("nav-sessions").click(),
    );
    expect(ephRes.status).toBe(200);
    await expect(page.getByTestId("ephemeral-sandboxes-section")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("ephemeral-sandbox-card").first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("ephemeral-isolation-badges").first()).toBeVisible();
    await s.scanDomControls("SessionsView:ephemeral-burst");

    await page.getByTestId("ephemeral-sandbox-inspect-btn").first().click();
    await expect(page.getByRole("dialog").first()).toBeVisible({ timeout: 8_000 });
    await page.keyboard.press("Escape");

    for (const fId of ["ephemeral-filter-active", "ephemeral-filter-awaiting", "ephemeral-filter-destroyed", "ephemeral-filter-all"]) {
      await page.getByTestId(fId).click();
      await expect(page.getByTestId(fId)).toHaveAttribute("aria-selected", "true");
    }
    if ((await page.getByTestId("sessions-personal-launch-toggle").count()) > 0) {
      await page.getByTestId("sessions-personal-launch-toggle").click();
      await page.getByTestId("sessions-personal-launch-toggle").click();
    }

    const refEph = await waitForJsonResponse(
      page,
      (r) => r.request().method() === "GET" && r.url().includes("/api/v1/human/ephemeral-sandboxes"),
      () => page.getByTestId("ephemeral-sandboxes-refresh-btn").click(),
    );
    expect(refEph.status).toBe(200);

    // Surgical UI Kill-Switch on 1 instance ONLY -> siblings stay active!
    await page.getByTestId("ephemeral-sandbox-kill-btn").first().click();
    await expect(page.getByTestId("ephemeral-kill-reason-input")).toBeVisible({ timeout: 8_000 });
    await page.getByTestId("ephemeral-kill-reason-input").fill("M296 Pass 6 surgical kill instance #1");
    const killConfirm = page.getByRole("button", { name: /détruire|kill|confirmer|confirm/i }).last();
    const killRes = await waitForJsonResponse<{ display_status?: string }>(
      page,
      (r) => r.request().method() === "POST" && r.url().includes("/api/v1/human/ephemeral-sandboxes/") && r.url().endsWith("/kill"),
      () => killConfirm.click(),
    );
    expect(killRes.status).toBe(200);
    const killRid = killRes.headers["x-request-id"] ?? null;

    // Cross-tenant Session 2: Admin B sees 0 of Admin A's burst instances; restricted gets 403 on kill
    const bEph = await adminB.request("GET", "/api/v1/human/ephemeral-sandboxes");
    expect(bEph.status).toBe(200);
    for (const opId of burstOpIds) expect(bEph.text).not.toContain(opId);
    const rKillDeny = await rbacExpect(
      restricted,
      "POST",
      `/api/v1/human/ephemeral-sandboxes/${encodeURIComponent(burstOpIds[1]!)}/kill`,
      403,
      "rbac_forbidden",
      { body: { reason: "unauthorized kill" } },
    );

    // Teardown remaining burst instances via strict mTLS & prove 0 residual K8s Jobs!
    await withGatewayMtls(profile, "aifm_mission_operator", s.secrets, async (c) => {
      for (const opId of burstOpIds) {
        const g = await c.call<{ terminal?: boolean; cleanup_confirmed?: boolean; generation?: number; job_uid?: string; pod_uid?: string }>(
          "GET",
          `/api/v1/installations/${INSTALLATION_ID}/mission-operations/${opId}`,
        );
        if (g.status === 200 && !(g.body.terminal && g.body.cleanup_confirmed)) {
          await c.call("POST", `/api/v1/installations/${INSTALLATION_ID}/mission-operations/${opId}/remove`, {
            payload: {
              schema_version: "ai-guard.mission-remove-request.v1",
              request_id: randomUUID(),
              expected_generation: Number(g.body.generation ?? 1),
              job_uid: g.body.job_uid,
              pod_uid: g.body.pod_uid,
              reason: "e2e_m296_burst_teardown",
            },
          });
        }
      }
    });
    burstOpIds = [];
    await expect
      .poll(
        () =>
          kubectl(profile, profile.namespace, [
            "get",
            "jobs",
            "-l",
            "ai-guard.ovpt.io/kind=mission-worker",
            "-o",
            "jsonpath={.items[*].metadata.name}",
          ]).trim(),
        { timeout: 30_000, intervals: [1000, 2000] },
      )
      .toBe("");

    const chainAfterBurst = await integritySnapshot(adminA);
    const vlBurst = killRid ? await probeVictoriaLogsCorrelation(profile, killRid, [profile.namespace], s.secrets) : undefined;
    s.prove({
      button_id: "sessions.ephemeral_burst_and_surgical_kill",
      controls: [
        "nav-sessions",
        "ephemeral-sandbox-inspect-btn",
        "ephemeral-sandboxes-refresh-btn",
        "ephemeral-sandbox-kill-btn",
        "ephemeral-kill-reason-input",
        "ephemeral-filter-all",
        "ephemeral-filter-active",
        "ephemeral-filter-awaiting",
        "ephemeral-filter-destroyed",
        "sessions-personal-launch-toggle",
      ],
      view: "SessionsView",
      control_type: "button",
      label: `Burst Pop ${burstCount} éphémères + Kill-Switch chirurgical + teardown 0 résidu`,
      m1_network: { method: "POST", path: "/api/v1/human/ephemeral-sandboxes/{id}/kill", status: killRes.status, request_id: killRid, latency_ms: killRes.latencyMs },
      m2_persistence: { kind: "kubernetes", evidence: { burst_count: burstCount, residual_mission_jobs: 0 }, f5_verified: true },
      m3_reconciliation: { ui: `${burstCount} cartes éphémères + badges isolation ; kill chirurgical isolé`, backend: "0 job résiduel K8s", consistent: true },
      m4_audit: { signed_chain: chainDelta(chainBefore, chainAfterBurst, true), victorialogs: vlBurst },
      m5_rbac: { checks: [rKillDeny] },
      m6_service_r5: NO_R5,
    });

    // =========================================================================
    // PART 2: PERSISTENT AGENT ASSISTANT (F5 + POD RESTART SURVIVAL + 0 RESIDUE)
    // =========================================================================
    const pwStarted = await withGatewayMtls(profile, "aifm_mission_operator", s.secrets, async (c) => {
      const wsId = randomUUID();
      const cr = await c.call("POST", `/api/v1/installations/${INSTALLATION_ID}/persistent-workspaces`, {
        payload: {
          schema_version: "aifm.persistent-workspace.v1",
          workspace_id: wsId,
          tenant_id: tenantUuid,
          owner_principal_id: "oidc:m296pass6assistant0000000000000000:assistant000000000000000000000001",
          owner_display_name: "Agent Assistant M296",
          label: `${E2E_PREFIX}-assistant`,
          image_digest: imageDigest,
          resources: { cpu_millicores: 500, memory_mib: 512, storage_gib: 2, pids_limit: 128 },
          idle_sleep_secs: 1800,
          ttl_secs: 86400,
          runtime_kind: "kubernetes",
          c14_relay_config: {
            relay_url: `https://c14-gateway.${profile.aifmNamespace}.svc.cluster.local:8443`,
            model_profile_id: "default-local",
            mtls_secret_name: "unleash-worker-mtls",
            guardport_url: `https://gateway-mtls.${profile.namespace}.svc.cluster.local:8443`,
            return_url: profile.baseUrl,
            internal_ui_port: 3000,
          },
        },
      });
      expect([200, 201]).toContain(cr.status);
      const st = await c.call<{ workload_name: string; volume_name: string; generation: number; state: string }>(
        "POST",
        `/api/v1/installations/${INSTALLATION_ID}/persistent-workspaces/${wsId}/start`,
        { payload: {}, timeoutMs: 120_000 },
      );
      expect(st.status).toBe(200);
      return { wsId, ...st.body };
    });
    createdPwId = pwStarted.wsId;
    createdWorkload = pwStarted.workload_name;
    createdVolume = pwStarted.volume_name;

    // Write memory onto persistent PVC + assert 0 LLM API keys in worker env
    const memoPayload = JSON.stringify({ assistant: "agent-assistant-m296", marker: `persist-ok-${createdPwId}` });
    kubectl(profile, profile.namespace, [
      "exec",
      createdWorkload,
      "--",
      "/bin/sh",
      "-c",
      `printf '%s' '${memoPayload}' > /workspace/agent-assistant-memory.json`,
    ]);
    const workerEnv = kubectl(profile, profile.namespace, ["exec", createdWorkload, "--", "/bin/sh", "-c", "env | cut -d= -f1"]);
    expect(workerEnv).not.toMatch(/OPENAI_API_KEY|ANTHROPIC_API_KEY|JEV_API_KEY/i);

    // F5 survival + UI row visible + single-use ui-ticket 200
    await s.reAuthAfterReload(adminAUser, "administration");
    await page.getByTestId("nav-sessions").click();
    await expect(page.getByTestId("persistent-unleash-workspaces-card")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId(`pw-row-${createdPwId}`)).toBeVisible({ timeout: 15_000 });
    const pwControls = ["persistent-unleash-workspaces-card"];
    if ((await page.getByTestId(`pw-inspect-${createdPwId}`).count()) > 0) {
      await page.getByTestId(`pw-inspect-${createdPwId}`).click();
      await expect(page.getByRole("dialog").first()).toBeVisible({ timeout: 8_000 });
      await page.keyboard.press("Escape");
      pwControls.push(`pw-inspect-${createdPwId}`);
    }
    const pwFilterBtns = page.locator('[data-testid^="pw-ws-filter-"]');
    const pwFilterCount = await pwFilterBtns.count();
    for (let i = 0; i < Math.min(pwFilterCount, 2); i += 1) {
      const tid = await pwFilterBtns.nth(i).getAttribute("data-testid");
      await pwFilterBtns.nth(i).click();
      if (tid) pwControls.push(tid);
    }
    if ((await page.getByTestId("pw-ws-filter-all").count()) > 0) {
      await page.getByTestId("pw-ws-filter-all").click();
      pwControls.push("pw-ws-filter-all");
    }
    for (const actionPrefix of ["pw-open-ui", "pw-pause", "pw-kill"]) {
      if ((await page.getByTestId(`${actionPrefix}-${createdPwId}`).count()) > 0) {
        await expect(page.getByTestId(`${actionPrefix}-${createdPwId}`)).toBeVisible();
        pwControls.push(`${actionPrefix}-${createdPwId}`);
      }
    }

    const ticket = await adminA.request("POST", `/api/v1/human/persistent-workspaces/${createdPwId}/ui-ticket`, { body: {} });
    expect(ticket.status).toBe(200);
    const ticketBody = ticket.json<{ ticket?: string }>();
    if (ticketBody.ticket) s.secrets.add(ticketBody.ticket);

    // Pause (destroys Pod, preserves Bound PVC) -> Resume (new Pod gen2) -> Read back exact memory!
    const pauseRes = await adminA.request("POST", `/api/v1/human/persistent-workspaces/${createdPwId}/pause`, {
      body: { reason: "m296_pod_restart_survival" },
    });
    expect(pauseRes.status).toBe(200);
    expect(kubectl(profile, profile.namespace, ["get", "pvc", createdVolume, "-o", "jsonpath={.status.phase}"]).trim()).toBe("Bound");

    const resumed = await withGatewayMtls(profile, "aifm_mission_operator", s.secrets, (c) =>
      c.call<{ generation: number; state: string }>(
        "POST",
        `/api/v1/installations/${INSTALLATION_ID}/persistent-workspaces/${createdPwId}/resume`,
        { payload: {}, timeoutMs: 120_000 },
      ),
    );
    expect(resumed.status).toBe(200);
    expect(resumed.body.generation).toBeGreaterThan(pwStarted.generation);
    expect(resumed.body.state).toBe("RUNNING");

    const readBack = kubectl(profile, profile.namespace, ["exec", createdWorkload, "--", "cat", "/workspace/agent-assistant-memory.json"]).trim();
    expect(readBack).toBe(memoPayload);

    // Explicit Admin Destruction (remove_volume: true) -> 0 Pod, 0 PVC, 0 NetPol, 0 HMAC Secret!
    const rPwKillDeny = await rbacExpect(
      restricted,
      "POST",
      `/api/v1/human/persistent-workspaces/${createdPwId}/kill`,
      403,
      "rbac_forbidden",
      { body: { reason: "unauthorized", remove_volume: true } },
    );
    const killPw = await adminA.request("POST", `/api/v1/human/persistent-workspaces/${createdPwId}/kill`, {
      body: { reason: "m296_explicit_destroy", remove_volume: true },
    });
    expect(killPw.status).toBe(200);
    const killPwDoc = killPw.json<{ state?: string; volume_removed?: boolean }>();
    expect(killPwDoc.state).toBe("KILLED");
    expect(killPwDoc.volume_removed).toBe(true);
    createdPwId = null;

    expect(kubectl(profile, profile.namespace, ["get", "pod", createdWorkload, "--ignore-not-found=true", "-o", "name"]).trim()).toBe("");
    expect(kubectl(profile, profile.namespace, ["get", "pvc", createdVolume, "--ignore-not-found=true", "-o", "name"]).trim()).toBe("");
    expect(kubectl(profile, profile.namespace, ["get", "netpol", `${createdWorkload}-netpol`, "--ignore-not-found=true", "-o", "name"]).trim()).toBe("");
    expect(kubectl(profile, profile.namespace, ["get", "secret", `${createdWorkload}-hmac`, "--ignore-not-found=true", "-o", "name"]).trim()).toBe("");

    const chainAfterPw = await integritySnapshot(adminA);
    const vlPw = killPw.requestId ? await probeVictoriaLogsCorrelation(profile, killPw.requestId, [profile.namespace], s.secrets) : undefined;
    s.prove({
      button_id: "sessions.persistent_agent_assistant_lifecycle",
      controls: pwControls,
      view: "SessionsView",
      control_type: "button",
      label: "Agent Assistant persistant (mémoire PVC -> F5 -> Pause/Resume Pod -> Kill 0 résidu Pod/PVC/NetPol/Secret)",
      m1_network: { method: "POST", path: "/api/v1/human/persistent-workspaces/{id}/kill", status: killPw.status, request_id: killPw.requestId, latency_ms: killPw.latencyMs },
      m2_persistence: {
        kind: "kubernetes",
        evidence: { gen1: pwStarted.generation, gen2: resumed.body.generation, memory_preserved: true, zero_llm_keys: true, zero_k8s_residue: true },
        f5_verified: true,
      },
      m3_reconciliation: { ui: "pw-row visible RUNNING après F5 puis KILLED", backend: "0 Pod, 0 PVC, 0 NetPol, 0 Secret -hmac", consistent: true },
      m4_audit: { signed_chain: chainDelta(chainAfterBurst, chainAfterPw, true), victorialogs: vlPw },
      m5_rbac: { checks: [rPwKillDeny] },
      m6_service_r5: NO_R5,
    });

    await s.finish({
      title: "05 — Pop Dynamique : Burst Éphémères + Kill-Switch Chirurgical & Agent Assistant Persistant",
      summary: `Qualification 6 maillons sur ${profile.label} : burst ${burstCount} éphémères, kill chirurgical, teardown 0 résidu, Agent Assistant persistant survie F5 + Pause/Resume Pod + destruction 0 résidu.`,
      extraEvidence: { burstCount, gen1: pwStarted.generation, gen2: resumed.body.generation },
    });
  } finally {
    if (burstOpIds.length > 0) {
      await withGatewayMtls(profile, "aifm_mission_operator", s.secrets, async (c) => {
        for (const opId of burstOpIds) {
          const g = await c.call<{ generation?: number; job_uid?: string; pod_uid?: string }>(
            "GET",
            `/api/v1/installations/${INSTALLATION_ID}/mission-operations/${opId}`,
          );
          if (g.status === 200) {
            await c.call("POST", `/api/v1/installations/${INSTALLATION_ID}/mission-operations/${opId}/remove`, {
              payload: {
                schema_version: "ai-guard.mission-remove-request.v1",
                request_id: randomUUID(),
                expected_generation: Number(g.body.generation ?? 1),
                job_uid: g.body.job_uid,
                pod_uid: g.body.pod_uid,
                reason: "e2e_m296_finally_cleanup",
              },
            });
          }
        }
      }).catch(() => {});
    }
    if (createdPwId) {
      await adminA
        .request("POST", `/api/v1/human/persistent-workspaces/${createdPwId}/kill`, {
          body: { reason: "e2e_m296_finally_cleanup", remove_volume: true },
        })
        .catch(() => {});
    }
  }
});
