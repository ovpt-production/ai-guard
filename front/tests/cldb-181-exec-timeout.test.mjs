import assert from "node:assert/strict";
import { test } from "node:test";
import { HumanApiClient, HumanApiError } from "../src/human-api.ts";
import { context, identity, secondUuid, uuid } from "./human-fixtures.mjs";

function makeSessionRecord(id) {
  return {
    schema_version: "ai-guard.persistent-session.v1",
    session_id: id,
    tenant_id: "tenant-a",
    owner_principal_id: "local:inst:alice",
    mission_id: null,
    image_ref: "registry.k8s.home.arpa/dev/unleash:v1",
    container_name: `aiguard-ps-${id.slice(0, 8)}`,
    workspace_volume: `aiguard-vol-${id.slice(0, 8)}`,
    state: "running",
    hardening: {
      user_uid: 1000,
      user_gid: 1000,
      read_only_root_fs: true,
      cap_drop_all: true,
      no_new_privileges: true,
      pids_limit: 128,
      memory_mb: 512,
      cpus_millicores: 1000,
      tmpfs_size_mb: 64,
    },
    egress: { mode: "none" },
    created_at_ms: 1_700_000_000_000,
    last_activity_at_ms: 1_700_000_000_050,
    expires_at_ms: 1_700_003_600_000,
    idle_timeout_secs: 900,
    exec_count: 0,
    checkpoint_count: 0,
    termination_reason: null,
    terminated_at_ms: null,
  };
}

test("cldb_181: execPersistentSession, create, and checkpoint do not abort at 15s while reads keep 15s", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const recordedTimeouts = [];
  const origTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    recordedTimeouts.push(ms);
    const ac = new AbortController();
    const timer = setTimeout(() => {
      ac.abort(new DOMException("The operation timed out.", "TimeoutError"));
    }, ms);
    timer.unref?.();
    return ac.signal;
  };

  try {
    let replyDelayMs = 0;
    let return504Unknown = false;
    const fetcher = async (path, init) => {
      if (path === "/api/v1/human/identity") {
        return Response.json(identity());
      }
      if (replyDelayMs > 0) {
        await new Promise((resolve, reject) => {
          const sig = init?.signal;
          if (sig?.aborted) {
            reject(sig.reason ?? new Error("aborted"));
            return;
          }
          const onAbort = () => {
            clearTimeout(timer);
            reject(sig.reason ?? new Error("aborted"));
          };
          const timer = setTimeout(() => {
            sig?.removeEventListener("abort", onAbort);
            resolve();
          }, replyDelayMs);
          sig?.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (path.endsWith("/exec")) {
        if (return504Unknown) {
          return Response.json(
            {
              error: {
                code: "result_unknown",
                message: "The persistent session command timed out; outcome unknown.",
                retry_action: "none",
              },
            },
            { status: 504 },
          );
        }
        return Response.json({
          session_id: uuid,
          exec_seq: 1,
          exit_code: 0,
          stdout: "ok\n",
          stderr: "",
          stdout_truncated: false,
          stderr_truncated: false,
          duration_ms: 16_000,
        });
      }
      if (path.endsWith("/checkpoint")) {
        return Response.json({
          version: 1,
          checkpoint_id: secondUuid,
          session_id: uuid,
          tenant_id: "tenant-a",
          created_at_ms: 1_700_000_016_000,
          sha256: "a".repeat(64),
          size_bytes: 128,
        });
      }
      if (path === "/api/v1/human/persistent-sessions" && init?.method === "POST") {
        return Response.json(makeSessionRecord(uuid), { status: 201 });
      }
      return Response.json({ version: 1, sessions: [makeSessionRecord(uuid)] });
    };

    const client = new HumanApiClient(
      "human-token",
      { onAuthentication() {}, onContextInvalidated() {} },
      fetcher,
    );
    const id = await client.identity();
    client.selectContext((id.contexts[0] ?? context()).id);

    // 1. Default execPersistentSession (timeoutSecs=60) surviving a 16s response.
    recordedTimeouts.length = 0;
    replyDelayMs = 16_000;
    const execPromise = client.execPersistentSession(uuid, ["cargo", "test"]);
    await Promise.resolve();
    t.mock.timers.tick(16_000);
    const execRes = await execPromise;
    assert.equal(execRes.exit_code, 0);
    assert.equal(execRes.stdout, "ok\n");
    assert.equal(
      recordedTimeouts[0],
      90_000,
      `CLDB-181: default execPersistentSession (60s) must set timeoutMs=90000, got ${recordedTimeouts[0]}`,
    );

    // 2. Custom timeoutSecs=300 scales the browser abort timeout to (300 + 30) * 1000.
    recordedTimeouts.length = 0;
    replyDelayMs = 0;
    await client.execPersistentSession(uuid, ["npm", "install"], { timeoutSecs: 300 });
    assert.equal(
      recordedTimeouts[0],
      330_000,
      `CLDB-181: execPersistentSession(timeoutSecs=300) must set timeoutMs=330000, got ${recordedTimeouts[0]}`,
    );

    // 3. createPersistentSession and checkpointPersistentSession get 90s timeout.
    recordedTimeouts.length = 0;
    await client.createPersistentSession({ image_ref: "unleash:local" });
    assert.equal(recordedTimeouts[0], 90_000);

    recordedTimeouts.length = 0;
    await client.checkpointPersistentSession(uuid);
    assert.equal(recordedTimeouts[0], 90_000);

    // 4. 504 result_unknown with retry_action=none is preserved verbatim (never turned into retry).
    return504Unknown = true;
    await assert.rejects(
      () => client.execPersistentSession(uuid, ["sleep", "999"]),
      (err) =>
        err instanceof HumanApiError &&
        err.status === 504 &&
        err.code === "result_unknown" &&
        err.retryAction === "none",
    );
    return504Unknown = false;

    // 5. Negative control: GET persistentSessions still uses the 15s read timeout.
    recordedTimeouts.length = 0;
    await client.persistentSessions();
    assert.equal(recordedTimeouts[0], 15_000);
    client.close();
  } finally {
    AbortSignal.timeout = origTimeout;
  }
});
