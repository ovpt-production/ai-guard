import test from "node:test";
import assert from "node:assert/strict";
import {
  CONVERSATION_INCOMPATIBLE,
  CONVERSATION_UNAVAILABLE,
  formatContextRemaining,
  isolateBidiText,
  translateControlError,
  translateControlMessage,
} from "../src/human-messages.ts";
import {
  eventCoverageLabel,
  formatAuditEventsCsv,
  formatAuditEventsMarkdown,
  journalResourceIndex,
  sanitizeCsvCell,
  sanitizeMarkdownCell,
} from "../src/export-format.ts";
import {
  InvalidMessageRequest,
  SessionMessageJourney,
  messageContextLost,
  messageDestinationRefusal,
  messageFailure,
} from "../src/session-message-flow.ts";
import {
  egressKeepDeniedBody,
  egressKeepDeniedUrl,
  egressSimulateBody,
  parseEgressKeepDeniedReceipt,
} from "../src/egress-model.ts";
import {
  OidcSession,
  OidcSessionError,
  oidcErrorMessage,
} from "../src/oidc-session.ts";
import {
  HumanApiClient,
  HumanApiError,
  HumanSuperseded,
} from "../src/human-api.ts";
import { HumanContractError } from "../src/human-model.ts";
import { event, identity, secondUuid, uuid } from "./human-fixtures.mjs";

const OP_ID_1 = "11111111-1111-4111-8111-111111111111";
const OP_ID_2 = "22222222-2222-4222-8222-222222222222";
const SESSION_ID = "33333333-3333-4333-8333-333333333333";
const AUDIT_EVENT_ID = "44444444-4444-4444-8444-444444444444";
const HEX64_A = "a".repeat(64);
const HEX64_B = "b".repeat(64);
const FAKE_BEARER = "tok_" + "cldut059_" + "demo_value";

function makeMessageReceipt(operationId, status = "queued") {
  return {
    version: 1,
    operation_id: operationId,
    message_id: `msg-${operationId.slice(0, 8)}`,
    session_id: SESSION_ID,
    input_hash: HEX64_A,
    content_hash: HEX64_A,
    binding_fingerprint: HEX64_B,
    input_epoch: 1,
    status,
    ack: status === "acknowledged" ? { received_at: "2026-12-25T10:00:00Z", ack_id: "ack-1" } : null,
    audit_seq: 1,
    audit_hash: HEX64_A,
    replayed: false,
  };
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    map,
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, value); },
    removeItem(key) { map.delete(key); },
  };
}

function makeOidcTokens(overrides = {}) {
  return {
    version: 1,
    authentication_id: OP_ID_1,
    generation: 1,
    token_type: "Bearer",
    access_token: "acc-" + "cldut059-" + "v1",
    refresh_token: "ref-" + "cldut059-" + "v1",
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    expires_in_seconds: 60,
    ...overrides,
  };
}

function makeSseResponse(eventName, payload) {
  const body = `event: ${eventName}\ndata: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`;
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("cldut_059_human_messages_erreurs_visibles_echeance_et_isolation_bidi", () => {
  assert.equal(translateControlError("raw string"), "Une erreur est survenue côté contrôle.");

  const timeoutErr = new Error("timed out");
  timeoutErr.name = "TimeoutError";
  assert.equal(translateControlError(timeoutErr), "Délai de lecture dépassé. Réessayez.");

  const convUnavailable = Object.assign(new Error("ignored"), { code: "conversation_unavailable" });
  assert.equal(translateControlError(convUnavailable), CONVERSATION_UNAVAILABLE);
  const convIncompatible = Object.assign(new Error("ignored"), { code: "conversation_incompatible" });
  assert.equal(translateControlError(convIncompatible), CONVERSATION_INCOMPATIBLE);

  assert.equal(
    translateControlMessage("   ", "secret_rejected"),
    "Secret ou jeton détecté et bloqué (politique zéro-secret). Retirez toute donnée sensible avant de réessayer.",
  );
  assert.equal(translateControlMessage("", "code_inconnu"), "Une erreur est survenue côté contrôle.");
  assert.equal(
    translateControlMessage("Permission denied."),
    "Accès refusé pour ce contexte. Faites vérifier vos permissions.",
  );
  assert.equal(
    translateControlMessage("The session STOP request is invalid. bad operation_id"),
    "La demande d’arrêt de session est invalide.",
  );
  assert.equal(
    translateControlMessage("This context does not permit writing files."),
    "Ce contexte n’autorise pas cette opération.",
  );
  assert.equal(
    translateControlMessage("The gateway timed out upstream.", "request_timeout"),
    "La requête a expiré côté contrôle. Réessayez.",
  );
  assert.equal(
    translateControlMessage("Message métier français déjà clair."),
    "Message métier français déjà clair.",
  );

  const now = Date.parse("2026-12-25T12:00:00Z");
  assert.deepEqual(formatContextRemaining("not-a-date", now), {
    label: "Échéance inconnue",
    urgent: false,
    expired: false,
  });
  assert.deepEqual(formatContextRemaining("2026-12-25T11:59:59Z", now), {
    label: "Contexte expiré",
    urgent: true,
    expired: true,
  });
  assert.deepEqual(formatContextRemaining("2026-12-25T12:00:45Z", now), {
    label: "Expire dans 45\u00a0s",
    urgent: true,
    expired: false,
  });
  assert.deepEqual(formatContextRemaining("2026-12-25T12:01:00Z", now), {
    label: "Expire dans 1\u00a0min",
    urgent: true,
    expired: false,
  });
  assert.deepEqual(formatContextRemaining("2026-12-25T12:02:05Z", now), {
    label: "Expire dans 2\u00a0min 5\u00a0s",
    urgent: false,
    expired: false,
  });

  const isolated = isolateBidiText("org-\u202Eevil");
  assert.equal(isolated, "\u2068org-\u202Eevil\u2069");
});

test("cldut_059_export_format_sequences_controle_bidi_formules_et_labels", () => {
  assert.equal(sanitizeCsvCell(null), '""');
  assert.equal(sanitizeCsvCell("  =SUM(A1)\x07\u202E\x1B[31m"), "\"'=SUM(A1)  [31m\"");
  assert.equal(sanitizeCsvCell("+cmd|'/C calc'"), "\"'+cmd|'/C calc'\"");
  assert.equal(sanitizeCsvCell("-1+1"), "\"'-1+1\"");
  assert.equal(sanitizeCsvCell("@HYPERLINK"), "\"'@HYPERLINK\"");
  const fakeSecretText = "Header " + "Bearer " + "AbCdEfGh12345678" + " et " + "sk-" + "1234567890abcdef";
  const redactedCsv = sanitizeCsvCell(fakeSecretText);
  assert.ok(!redactedCsv.includes("AbCdEfGh12345678"));
  assert.ok(!redactedCsv.includes("1234567890abcdef"));
  assert.ok(redactedCsv.includes("[REDACTED]"));

  const mdCell = sanitizeMarkdownCell("a|b\\`<b>\x00\u2066\nc");
  assert.equal(mdCell, "a\\|b\\\\\\`&lt;b&gt;  c");

  const mkEv = (id, decision, provenance, coverage, actor) => ({
    ...event("metadata", id),
    metadata: {
      ...event("metadata", id).metadata,
      decision,
      provenance,
      coverage,
      actor_display_name: actor,
    },
  });
  const events = [
    mkEv("sess-1", "allow", "observed", "native", "Alice"),
    mkEv("sess-2", "deny", "declared", "observed", null),
    mkEv("sess-3", "review", "inferred", "generic", undefined),
    mkEv("sess-4", undefined, "inferred", "partial", "Bob"),
  ];

  const idxFn = journalResourceIndex(events.slice(0, 2));
  assert.equal(idxFn(events[3], 99), 99);

  const csvFr = formatAuditEventsCsv(events, "fr");
  assert.ok(csvFr.includes('"Autorisé"'));
  assert.ok(csvFr.includes('"Refusé"'));
  assert.ok(csvFr.includes('"À examiner"'));
  assert.ok(csvFr.includes('"Sans avis"'));
  assert.ok(csvFr.includes('"Observé"'));
  assert.ok(csvFr.includes('"Déclaré"'));
  assert.ok(csvFr.includes('"Inféré"'));
  assert.ok(csvFr.includes('"Acteur non renseigné"'));

  const csvEn = formatAuditEventsCsv(events, "en");
  assert.ok(csvEn.includes('"Allowed"'));
  assert.ok(csvEn.includes('"Denied"'));
  assert.ok(csvEn.includes('"Review"'));
  assert.ok(csvEn.includes('"Unspecified"'));
  assert.ok(csvEn.includes('"Observed"'));
  assert.ok(csvEn.includes('"Declared"'));
  assert.ok(csvEn.includes('"Inferred"'));
  assert.ok(csvEn.includes('"Actor not supplied"'));

  const mdFr = formatAuditEventsMarkdown(events, {
    locale: "fr",
    workspaceName: "Espace <ops>|1",
    exportedAtIso: "2026-12-25T10:00:00Z",
    filterSummary: "decision=deny | 24h",
  });
  assert.ok(mdFr.includes("Filtres actifs"));
  assert.ok(mdFr.includes("Espace &lt;ops&gt;\\|1"));
  assert.ok(mdFr.includes("Acteur non renseigné"));

  const mdEn = formatAuditEventsMarkdown(events, {
    locale: "en",
    workspaceName: "Ops",
    exportedAtIso: "2026-12-25T10:00:00Z",
    filterSummary: "   ",
  });
  assert.ok(!mdEn.includes("Active filters"));
  assert.ok(mdEn.includes("Actor not supplied"));
  assert.equal(eventCoverageLabel("native", "en"), "Native");
  assert.equal(eventCoverageLabel("unknown_cov", "fr"), "");
});

test("cldut_059_session_message_flow_decision_perimee_et_relecture", async () => {
  assert.equal(messageDestinationRefusal(null), null);
  assert.equal(messageDestinationRefusal(new HumanApiError(403, "session_closed", "x")), null);
  assert.equal(messageDestinationRefusal(new HumanApiError(409, "conflict", "x")), null);
  assert.equal(messageDestinationRefusal(new HumanApiError(409, "session_closed", "x")), "session_closed");
  assert.equal(messageDestinationRefusal(new HumanApiError(409, "binding_changed", "x")), "binding_changed");
  assert.equal(messageDestinationRefusal(new HumanApiError(409, "binding_expired", "x")), "binding_expired");

  assert.equal(messageFailure(new InvalidMessageRequest("bad")), "invalid");
  assert.equal(messageFailure(new HumanContractError()), "invalid");
  assert.equal(messageFailure(new HumanApiError(409, "conflict", "c")), "conflict");
  assert.equal(messageFailure(new HumanApiError(401, "authentication_required", "a")), "refused");
  assert.equal(messageFailure(new HumanApiError(404, "not_found", "n")), "not_found");
  assert.equal(messageFailure(new HumanApiError(400, "invalid_request", "i")), "invalid");
  assert.equal(messageFailure(new HumanApiError(429, "capacity_exhausted", "f")), "capacity");
  assert.equal(messageFailure(new HumanApiError(503, "audit_unavailable", "u")), "unknown");

  assert.equal(messageContextLost(new HumanApiError(403, "context_expired", "e")), true);
  assert.equal(messageContextLost(new HumanApiError(403, "permission_denied", "p")), false);

  let seq = 0;
  const OP_ID_3 = "55555555-5555-4555-8555-555555555555";
  const OP_ID_4 = "66666666-6666-4666-8666-666666666666";
  const ids = [OP_ID_1, OP_ID_2, OP_ID_3, OP_ID_4];
  const journey = new SessionMessageJourney(() => ids[seq++] ?? uuid);
  assert.equal(journey.operationId, null);
  assert.equal(await journey.refresh(async () => makeMessageReceipt(OP_ID_1)), "editing");

  let releaseSend;
  const firstSend = journey.send("k1", () => new Promise((resolve) => { releaseSend = resolve; }));
  assert.equal(journey.sending, true);
  assert.equal(journey.operationId, OP_ID_1);
  assert.equal(await journey.send("k2", async () => makeMessageReceipt(OP_ID_2)), "sending");
  assert.equal(await journey.refresh(async () => makeMessageReceipt(OP_ID_2)), "sending");
  journey.reset();
  assert.equal(journey.sending, true);
  releaseSend(makeMessageReceipt(OP_ID_1, "queued"));
  assert.equal(await firstSend, "sent");
  assert.equal(journey.operationId, null);

  await assert.rejects(
    journey.send("k-sup", async () => { throw new HumanSuperseded(); }),
    HumanSuperseded,
  );
  assert.equal(journey.phase, "sent");

  let releaseStaleOk;
  const staleRefreshOk = journey.refresh(() => new Promise((resolve) => { releaseStaleOk = resolve; }));
  journey.reset();
  assert.equal(journey.phase, "editing");
  assert.equal(journey.receipt, null);
  releaseStaleOk(makeMessageReceipt(OP_ID_1, "transmitted"));
  assert.equal(await staleRefreshOk, "editing");
  assert.equal(journey.receipt, null);

  await assert.rejects(
    journey.send("k-edit-sup", async () => { throw new HumanSuperseded(); }),
    HumanSuperseded,
  );
  assert.equal(journey.phase, "editing");

  assert.equal(
    await journey.send("k-unk", async () => { throw new Error("network lost"); }),
    "unknown",
  );
  assert.equal(journey.error, null);
  const pendingOpId = journey.operationId;
  assert.equal(pendingOpId, OP_ID_4);

  await assert.rejects(
    journey.send("k-unk", async () => { throw new HumanSuperseded(); }),
    HumanSuperseded,
  );
  assert.equal(journey.phase, "unknown");

  let rejectStaleErr;
  const staleRefreshErr = journey.refresh(() => new Promise((_, reject) => { rejectStaleErr = reject; }));
  journey.operationIdFor("k-new-intent");
  rejectStaleErr(new HumanApiError(503, "audit_unavailable", "stale err"));
  assert.equal(await staleRefreshErr, "unknown");
  assert.equal(journey.error, null);

  await assert.rejects(
    journey.refresh(async () => { throw new HumanSuperseded(); }),
    HumanSuperseded,
  );
  assert.equal(
    await journey.refresh(async () => { throw new HumanApiError(503, "audit_unavailable", "temp"); }),
    "unknown",
  );
  assert.equal(journey.error?.code, "audit_unavailable");

  let refreshedId = null;
  assert.equal(
    await journey.refresh(async (id) => {
      refreshedId = id;
      return makeMessageReceipt(id, "acknowledged");
    }),
    "sent",
  );
  assert.equal(refreshedId, journey.receipt?.operation_id);
  assert.equal(journey.receipt?.status, "acknowledged");
});

test("cldut_059_egress_model_keep_denied_et_simulation", () => {
  assert.equal(
    egressKeepDeniedUrl("att 01"),
    "/api/v1/human/egress/attempts/att%2001/keep-denied",
  );
  assert.throws(() => egressKeepDeniedUrl("att/escape"), HumanContractError);
  assert.throws(() => egressKeepDeniedUrl("att?q=1"), HumanContractError);
  assert.throws(() => egressKeepDeniedUrl(""), HumanContractError);

  assert.deepEqual(JSON.parse(egressKeepDeniedBody(OP_ID_1, "  Refus confirmé  ")), {
    version: 1,
    operation_id: OP_ID_1,
    reason: "Refus confirmé",
  });
  assert.deepEqual(JSON.parse(egressKeepDeniedBody(OP_ID_1, "   ")), {
    version: 1,
    operation_id: OP_ID_1,
  });
  assert.throws(() => egressKeepDeniedBody("not-a-uuid"), HumanContractError);

  const validReceipt = {
    version: 1,
    attempt_id: "att-1",
    decision: "keep_denied",
    decided_at: "2026-12-25T10:00:00Z",
    audit_event_id: AUDIT_EVENT_ID,
    audit_hash: HEX64_A,
  };
  assert.deepEqual(parseEgressKeepDeniedReceipt(validReceipt), validReceipt);
  assert.throws(() => parseEgressKeepDeniedReceipt({ ...validReceipt, decision: "allow" }), HumanContractError);
  assert.throws(() => parseEgressKeepDeniedReceipt({ ...validReceipt, extra: true }), HumanContractError);
  assert.throws(() => parseEgressKeepDeniedReceipt({ ...validReceipt, audit_event_id: "bad" }), HumanContractError);

  assert.deepEqual(
    JSON.parse(egressSimulateBody({ host: " api.example.test ", port: 443, protocol: "https", session_id: " sess-1 " })),
    { version: 1, host: "api.example.test", port: 443, protocol: "https", session_id: "sess-1" },
  );
  assert.deepEqual(
    JSON.parse(egressSimulateBody({ host: "api.example.test", port: 443, session_id: "  " })),
    { version: 1, host: "api.example.test", port: 443, session_id: null },
  );
  assert.throws(() => egressSimulateBody({ host: "api.example.test", port: 0 }), HumanContractError);
});

test("cldut_059_oidc_session_erreurs_visibles_http_rotation_et_conflit", async () => {
  assert.equal(oidcErrorMessage("session_conflict"), "Cette session a déjà changé. Connectez-vous de nouveau.");
  assert.equal(oidcErrorMessage("session_conflict", "en"), "This session has already changed. Sign in again.");
  assert.equal(oidcErrorMessage("toString", "en"), "Identity verification is unavailable. Retry.");
  const unknownErr = new OidcSessionError("code_inconnu_xyz");
  assert.equal(unknownErr.code, "identity_unavailable");
  assert.equal(unknownErr.message, oidcErrorMessage("identity_unavailable"));

  const statusPayload = {
    version: 1,
    enabled: true,
    issuer: "https://idp.internal/realms/ovpt",
    provider_label: "Keycloak",
  };

  const noStorage = new OidcSession(
    async (url) => {
      if (String(url).endsWith("/status")) return Response.json(statusPayload);
      return Response.json({
        version: 1,
        authorization_url: "https://idp.internal/realms/ovpt/auth?state=1",
        correlation_token: HEX64_A,
      });
    },
    {},
    null,
  );
  await assert.rejects(noStorage.start(), (e) => e instanceof OidcSessionError && e.code === "identity_unavailable");
  noStorage.close();

  const brokenStorage = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("quota"); },
    removeItem() { throw new Error("blocked"); },
  };
  const sBroken = new OidcSession(
    async (url) => {
      if (String(url).endsWith("/status")) return Response.json(statusPayload);
      return Response.json({
        version: 1,
        authorization_url: "https://idp.internal/realms/ovpt/auth?state=1",
        correlation_token: HEX64_A,
      });
    },
    {},
    brokenStorage,
  );
  await assert.rejects(sBroken.start(), (e) => e instanceof OidcSessionError && e.code === "identity_unavailable");
  await assert.rejects(sBroken.redeem(), (e) => e instanceof OidcSessionError && e.code === "authentication_required");
  assert.deepEqual(await sBroken.logout(), {
    version: 1,
    local_session: "unknown",
    provider_logout: "not_attempted",
    audit: "unavailable",
  });
  sBroken.close();

  const badAuthUrls = [
    "http://idp.internal/realms/ovpt/auth",
    "https://user:pass@idp.internal/realms/ovpt/auth",
    "https://idp.internal/realms/ovpt/auth#frag",
    "not a url",
  ];
  for (const badUrl of badAuthUrls) {
    const st = makeMemoryStorage();
    const s = new OidcSession(
      async (url) => {
        if (String(url).endsWith("/status")) return Response.json(statusPayload);
        return Response.json({ version: 1, authorization_url: badUrl, correlation_token: HEX64_A });
      },
      {},
      st,
    );
    await assert.rejects(s.start(), (e) => e instanceof OidcSessionError && e.code === "invalid_request");
    s.close();
  }

  const sBodyErrors = new OidcSession(
    async (url) => {
      if (String(url).endsWith("/status")) return { ok: true, status: 200, body: null };
      return Response.json({});
    },
    {},
    makeMemoryStorage(),
  );
  await assert.rejects(sBodyErrors.status(), (e) => e instanceof OidcSessionError && e.code === "invalid_request");
  sBodyErrors.close();

  const sOversize = new OidcSession(
    async () => new Response("x".repeat(70_000), { status: 200 }),
    {},
    makeMemoryStorage(),
  );
  await assert.rejects(sOversize.status(), (e) => e instanceof OidcSessionError && e.code === "invalid_request");
  sOversize.close();

  const sBadJson = new OidcSession(
    async () => new Response("{broken", { status: 500 }),
    {},
    makeMemoryStorage(),
  );
  await assert.rejects(sBadJson.status(), (e) => e instanceof OidcSessionError && e.code === "invalid_request");
  sBadJson.close();

  const sNonContractErr = new OidcSession(
    async () => Response.json({ weird: true }, { status: 503 }),
    {},
    makeMemoryStorage(),
  );
  await assert.rejects(sNonContractErr.status(), (e) => e instanceof OidcSessionError && e.code === "identity_unavailable");
  sNonContractErr.close();

  const stConflict = makeMemoryStorage();
  const closedMessages = [];
  let changed = 0;
  let step = 0;
  const sConflict = new OidcSession(
    async (url) => {
      const path = String(url);
      if (path.endsWith("/status")) return Response.json(statusPayload);
      if (path.endsWith("/start")) {
        return Response.json({
          version: 1,
          authorization_url: "https://idp.internal/realms/ovpt/auth?nonce=1",
          correlation_token: HEX64_A,
        });
      }
      if (path.endsWith("/tokens")) return Response.json(makeOidcTokens({ generation: 1 }));
      if (path.endsWith("/refresh")) {
        step += 1;
        return Response.json(
          step === 1
            ? makeOidcTokens({ generation: 99 })
            : makeOidcTokens({ generation: 2 }),
        );
      }
      return Response.json({ version: 1, local_session: "closed", provider_logout: "accepted", audit: "recorded" });
    },
    { onChange: () => { changed += 1; }, onClose: (msg) => { closedMessages.push(msg); } },
    stConflict,
  );
  try {
    const authUrl = await sConflict.start();
    assert.equal(authUrl, "https://idp.internal/realms/ovpt/auth?nonce=1");
    assert.equal(stConflict.getItem("aiguard.oidc.correlation_token"), HEX64_A);
    await sConflict.redeem();
    assert.equal(stConflict.getItem("aiguard.oidc.correlation_token"), null);
    assert.equal(changed, 1);
    await assert.rejects(sConflict.refresh(), (e) => e instanceof OidcSessionError && e.code === "session_conflict");
    assert.equal(closedMessages.length, 1);
    await assert.rejects(sConflict.start(), (e) => e instanceof OidcSessionError && e.code === "session_closed");
    await assert.rejects(sConflict.redeem(), (e) => e instanceof OidcSessionError && e.code === "session_closed");
  } finally {
    sConflict.close();
  }

  const stLogout = makeMemoryStorage();
  let logoutPhase = "bad";
  const sLogout = new OidcSession(
    async (url) => {
      const path = String(url);
      if (path.endsWith("/status")) return Response.json(statusPayload);
      if (path.endsWith("/start")) {
        return Response.json({
          version: 1,
          authorization_url: "https://idp.internal/realms/ovpt/auth?nonce=2",
          correlation_token: HEX64_B,
        });
      }
      if (path.endsWith("/tokens")) {
        return Response.json(makeOidcTokens({ refresh_token: undefined }));
      }
      if (path.endsWith("/logout")) {
        return Response.json(
          logoutPhase === "bad"
            ? { version: 1, local_session: "closed", provider_logout: "bogus", audit: "recorded" }
            : { version: 1, local_session: "closed", provider_logout: "accepted", audit: "recorded" },
        );
      }
      return Response.json({});
    },
    {},
    stLogout,
  );
  try {
    await sLogout.start();
    await sLogout.redeem();
    await assert.rejects(sLogout.logout(), (e) => e instanceof OidcSessionError && e.code === "invalid_request");
  } finally {
    sLogout.close();
  }

  logoutPhase = "good";
  const stLogoutOk = makeMemoryStorage();
  const sLogoutOk = new OidcSession(
    async (url) => {
      const path = String(url);
      if (path.endsWith("/status")) return Response.json(statusPayload);
      if (path.endsWith("/start")) {
        return Response.json({
          version: 1,
          authorization_url: "https://idp.internal/realms/ovpt/auth?nonce=3",
          correlation_token: HEX64_B,
        });
      }
      if (path.endsWith("/tokens")) return Response.json(makeOidcTokens({ refresh_token: undefined }));
      return Response.json({ version: 1, local_session: "closed", provider_logout: "accepted", audit: "recorded" });
    },
    {},
    stLogoutOk,
  );
  try {
    await sLogoutOk.start();
    await sLogoutOk.redeem();
    assert.deepEqual(await sLogoutOk.logout(), {
      version: 1,
      local_session: "closed",
      provider_logout: "accepted",
      audit: "recorded",
    });
  } finally {
    sLogoutOk.close();
  }
});

test("cldut_059_human_api_decisions_approbation_egress_et_erreurs_sse", async () => {
  const authErrors = [];
  const budgetErrors = [];
  const contextErrors = [];
  const queue = [];

  const client = new HumanApiClient(
    FAKE_BEARER,
    {
      onAuthentication: (err) => authErrors.push(err),
      onContextInvalidated: (err) => contextErrors.push(err),
      onReadBudgetExhausted: (err) => budgetErrors.push(err),
    },
    async (path) => {
      if (String(path).endsWith("/identity")) return Response.json(identity());
      const next = queue.shift();
      assert.ok(next, `Unexpected fetch to ${path}`);
      return typeof next === "function" ? next(String(path)) : next;
    },
  );

  try {
    await client.identity();
    client.selectContext("context-a");

    queue.push(
      Response.json({
        version: 1,
        evaluated_at: "2026-12-25T10:00:00Z",
        items: [
          {
            approval_id: "apr-1",
            evaluation_id: "eval-1",
            action_label: "Exécuter outil",
            action_summary: "Déploiement recette",
            requester_display_name: "Alice",
            target_scope_label: "org-a",
            reason_code: "require_approval",
            reason_message: "Validation humaine requise",
            policy_version: "v1",
            status: "pending",
            requested_at: "2026-12-25T09:59:00Z",
            expires_at: "2026-12-25T10:30:00Z",
            intent_digest: HEX64_A,
            audit_hash: HEX64_B,
            can_decide: true,
          },
          { broken: true },
        ],
        read_receipt: {
          request_id: uuid,
          audit_event_id: secondUuid,
          received_at: "2026-12-25T10:00:01Z",
        },
      }),
    );
    const pending = await client.pendingApprovals();
    assert.equal(pending.items.length, 1);
    assert.equal(pending.malformed_count, 1);

    queue.push(
      Response.json({
        version: 1,
        approval_id: "apr-1",
        decision: "approve",
        decided_at: "2026-12-25T10:01:00Z",
        audit_event_id: AUDIT_EVENT_ID,
        audit_hash: HEX64_A,
      }),
    );
    const decided = await client.decideApproval("apr-1", {
      operation_id: OP_ID_1,
      decision: "approve",
      reason: "Validé",
    });
    assert.equal(decided.decision, "approve");

    queue.push(
      Response.json({
        version: 1,
        attempt_id: "att-42",
        decision: "keep_denied",
        decided_at: "2026-12-25T10:02:00Z",
        audit_event_id: AUDIT_EVENT_ID,
        audit_hash: HEX64_B,
      }),
    );
    const kept = await client.keepEgressAttemptDenied("att-42", OP_ID_2, "Sortie non autorisée");
    assert.equal(kept.decision, "keep_denied");

    for (const [status, code, expectedAction] of [
      [409, "egress_policy_conflict", "retry"],
      [400, "egress_policy_invalid_request", "retry"],
      [403, "egress_policy_forbidden", "review_permissions"],
      [503, "egress_policy_busy", "retry"],
      [422, "egress_policy_custom_rule", "retry"],
    ]) {
      queue.push(Response.json({ error: { code } }, { status }));
      await assert.rejects(
        client.keepEgressAttemptDenied("att-err", OP_ID_2),
        (err) => err instanceof HumanApiError && err.status === status && err.code === code && err.retryAction === expectedAction,
      );
    }

    queue.push(Response.json({ message: "proxy forbidden" }, { status: 403 }));
    await assert.rejects(
      client.keepEgressAttemptDenied("att-err", OP_ID_2),
      (err) => err instanceof HumanApiError && err.status === 403 && err.code === "permission_denied" && err.retryAction === "review_permissions",
    );

    queue.push(Response.json({ message: "proxy down" }, { status: 502 }));
    await assert.rejects(
      client.keepEgressAttemptDenied("att-err", OP_ID_2),
      (err) => err instanceof HumanApiError && err.status === 502 && err.code === "identity_unavailable" && err.retryAction === "retry",
    );

    const sseCases = [
      [{ error: { code: "stream_admission_unavailable", message: "busy", retry_action: "retry" } }, 503, "stream_admission_unavailable"],
      [{ error: { code: "not_found", message: "missing", retry_action: "none" } }, 404, "not_found"],
      [{ error: { code: "invalid_cursor", message: "bad cursor", retry_action: "reread" } }, 400, "invalid_cursor"],
      [{ error: { code: "conflict", message: "conflict", retry_action: "reread" } }, 409, "conflict"],
      [{ error: { code: "bogus_code", message: "bad", retry_action: "retry" } }, 403, "permission_denied"],
    ];
    for (const [payload, expectedStatus, expectedCode] of sseCases) {
      queue.push(makeSseResponse("error", payload));
      await assert.rejects(
        client.listen({ view: "metadata" }, new AbortController().signal, () => {}, () => {}),
        (err) => err instanceof HumanApiError && err.status === expectedStatus && err.code === expectedCode,
      );
    }

    queue.push(
      makeSseResponse("error", {
        error: { code: "audit_read_budget_exhausted", message: "budget", retry_action: "contact_operator" },
      }),
    );
    await assert.rejects(
      client.listen({ view: "metadata" }, new AbortController().signal, () => {}, () => {}),
      (err) => err instanceof HumanApiError && err.status === 429 && err.code === "audit_read_budget_exhausted",
    );
    assert.equal(budgetErrors.length, 1);

    const clientAuth = new HumanApiClient(
      FAKE_BEARER,
      {
        onAuthentication: (err) => authErrors.push(err),
        onContextInvalidated: (err) => contextErrors.push(err),
      },
      async (path) => {
        if (String(path).endsWith("/identity")) return Response.json(identity());
        return makeSseResponse("error", {
          error: { code: "credential_expired", message: "expired", retry_action: "authenticate" },
        });
      },
    );
    try {
      await clientAuth.identity();
      clientAuth.selectContext("context-a");
      await clientAuth.listen({ view: "metadata" }, new AbortController().signal, () => {}, () => {});
    } finally {
      clientAuth.close();
    }
    assert.equal(authErrors.length, 1);
    assert.equal(authErrors[0].status, 401);
    assert.equal(contextErrors.length, 0);
  } finally {
    client.close();
  }
});
