# Kubernetes Internal High Availability (HA) — `ai-guard`

This guide defines the internal Kubernetes High Availability (HA) architecture for `ai-guard`
(survival against Pod crashes, OOMKills, rolling updates, evictions, and worker node loss).
It distinguishes strictly between verified **active-active stateless**, **active-passive Lease
coordinator**, and **single-writer warm-recovery** tiers, with zero unverified claims.

## 1. Component HA Matrix (QA & Production)

| Component | Tier | QA Profile (`overlays/qa`) | DEV Profile (`overlays/dev`) | Failover / Recovery |
|---|---|---|---|---|
| `dashboard` | `HA-Stateless` | `replicas: 2`, `topologySpreadConstraints` (`maxSkew: 1`, `DoNotSchedule`), `PodDisruptionBudget` (`minAvailable: 1`), `RollingUpdate` (`maxUnavailable: 0`, `maxSurge: 1`), `preStop: sleep 5`, `SIGTERM` drain, `terminationGracePeriodSeconds: 30` | `replicas: 1` (RAM-saving) | **0 5xx / 0 connection drops** on single-Pod kill |
| `ingress` | `HA-Stateless` | `replicas: 2`, `topologySpreadConstraints` (`maxSkew: 1`, `DoNotSchedule`), `PodDisruptionBudget` (`minAvailable: 1`), `RollingUpdate` (`maxUnavailable: 0`, `maxSurge: 1`), `preStop: sleep 5`, `SIGTERM` drain, `terminationGracePeriodSeconds: 30`, `.pool_max_idle_per_host(0)` | `replicas: 1` | **0 5xx / 0 connection drops** on single-Pod kill |
| `warm-pool-controller` | `HA-Coordinator` | `replicas: 2` active-passive via native `coordination.k8s.io/v1` `Lease` (`ai-guard-warm-pool-leader`, `leaseDurationSeconds: 15`, `renew: 5s`), `PDB` (`minAvailable: 1`), `topologySpreadConstraints`, `preStop: sleep 5`, `readinessProbe` (`/tmp/warm-pool-controller.ready`), graceful `SIGTERM` step-down | Opt-in component | **< 15 s** leader failover (~2 s on graceful `SIGTERM`), **0 duplicate virgin Pods** |
| `gateway` (SQLite RWO default) | `HA-Warm-Recovery` | `replicas: 1`, `strategy: Recreate`, PVC RWO, durable hash-chained SQLite audit (explicit `HA-Warm-Recovery` exemption in `verify-k8s-ha.py`) | `replicas: 1`, `Recreate` | **0 audit loss**, ~10–15 s restart window |
| `gateway` (MySQL 8.4.13 TLS + `ha-gateway-mysql`) | `HA-Coordinator` (Active-Standby `2/2`) | Opt-in [`components/durable-mysql-storage`](../../../deploy/kubernetes/homelab/components/durable-mysql-storage/kustomization.yaml) + [`components/ha-gateway-mysql`](../../../deploy/kubernetes/homelab/components/ha-gateway-mysql/README.md) (`replicas: 2`, `RollingUpdate maxUnavailable: 0 maxSurge: 1`, `PDB minAvailable: 1`, `topologySpreadConstraints maxSkew: 1`, `readinessProbe /readyz`, `preStop: sleep 5`) | Opt-in component | **0 5xx / 0 connection drops** on Leader kill, automatic failover `< 2 s` (graceful `SIGTERM`, RPO=0) / `<= 6 s` (`SIGKILL`); see §3 below |

## 2. Active-Passive `warm-pool-controller` Leader Election (`Lease`)

`agentsandbox kubernetes warm-pool-controller` supports native Kubernetes
`coordination.k8s.io/v1` `Lease` election:

```text
--watch
--lease-name ai-guard-warm-pool-leader
--lease-holder "$(POD_NAME)"
--lease-duration-secs 15
--lease-renew-secs 5
--ready-file /tmp/warm-pool-controller.ready
```

- **Optimistic concurrency CAS**: `GET` → `404` `POST` or `200` `PUT` with exact
  `metadata.resourceVersion`; `409 Conflict` fails closed to standby so two replicas never
  reconcile concurrently.
- **Standby readiness**: standbys touch `--ready-file` on every healthy Lease poll without
  mutating Pods, and poll every `min(2s, lease_renew_secs)`.
- **Graceful `SIGTERM` step-down**: when a leader receives `SIGTERM`, it clears
  `spec.holderIdentity` via CAS and removes `--ready-file` so the warm standby takes over on
  its next poll (~2 s). On hard crash (`SIGKILL`/node loss), the Lease expires in `<= 15 s`.

- **Monotonic Lease fencing before every Pod mutation (`ASTRA-121`)**: lease expiry and renewal
  deadlines are computed from the monotonic clock sampled **before** each Lease request. Both
  the stateless loop and the durable `--state-dir` callbacks re-verify namespace authority,
  shutdown state, and active monotonic lease ownership immediately before every Pod `POST` or
  `DELETE`, proactively renewing during long cycles and stepping down to `standby` on expiry,
  `409 Conflict`, or transition change. *Honest limit*: a local monotonic check cannot make a
  Lease check and a remote Kubernetes API Pod write globally atomic; an in-flight `POST` whose
  response is lost surfaces `EffectUncertain` and suspends further mutations until inventory is
  reconciled under a valid lease.
- **Durable `--state-dir` occupancy reconciliation (`ASTRA-125`)**: when `--state-dir` is enabled,
  each reconciliation cycle fetches the live cluster warm-pool Pod UIDs (failing closed on
  partial lists or duplicate UIDs), deduplicates them against SQLite active/pending allocations,
  and caps replenishment by `max_ready.saturating_sub(occupied)` without adopting unverified
  pre-restart Pods into the virgin queue.

The controller clears the marker on startup. Both probes require a marker updated in the last 120 seconds. Lease observations keep standby replicas ready, and verified work refreshes the marker during long reconciliation cycles.

## 3. `gateway` Storage Modes & Honest Single-Owner Boundary

### Mode A — Lightweight SQLite RWO (`HA-Warm-Recovery`, Homelab QA Default)

- `replicas: 1`, `strategy: Recreate`, RWO PVC (`gateway-data`).
- Preserves the full SHA-256 hash-chained audit ledger across Pod restarts with zero data
  loss; service interruption during Pod restart is bounded by PVC re-attach + startup
  (~10–15 s).

### Mode B — Active-Standby HA Coordinator on Durable MySQL 8.4.13 Strict TLS (`components/durable-mysql-storage` + `components/ha-gateway-mysql`, `GAP-AIG-HA-01`)

- Runs `gateway` in **`replicas: 2`** (`RollingUpdate maxUnavailable: 0 maxSurge: 1`,
  `PodDisruptionBudget minAvailable: 1`, `topologySpreadConstraints maxSkew: 1`) using the
  **Vault / OpenBao Active-Standby HA model** (`src/ha_mysql.rs`, opt-in `--ha-mysql-config`,
  zero impact on local SQLite Quick Start when omitted):
  1. **Double-fenced leader election (`ai_guard_ha_lease`)**: combines MySQL server-clock InnoDB
     row locking (`SELECT ... FOR UPDATE` + `UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000`) with a
     dedicated session advisory lock (`GET_LOCK`) and strictly monotonic `fencing_epoch`. Preserves
     100% of single-writer audit hash-chain invariants (`HYP-GRD-007`) and zero clock-skew split-brain.
  2. **Fenced durable state (`ai_guard_ha_state`)**: transactionally consistent SQLite Online Backup
     snapshots (`aifm_control.sqlite`, `authentication.sqlite`, per-tenant `audit.sqlite`,
     `guard_v1_revocation_debt.sqlite`), SHA-256 verified and guarded by `fencing_epoch` CAS, synced
     periodically and flushed with RPO=0 before lease release on graceful `SIGTERM`.
  3. **Transparent Standby forwarding**: Standby answers `/healthz`, `/readyz` (verifying MySQL TLS
     + Leader health, fail-closed `503`), and `/version` locally, relays HTTP/SSE/WebSocket traffic
     on `8787`/`8788` to the active Leader, and performs **pure L4 TCP passthrough on `8443`**
     (zero TLS/mTLS termination on Standby; client X.509 mTLS is verified end-to-end by the Leader).
- **Per-replica rate-limit & fairness ceilings (`OPUS-164`)**: `ingress` concurrency/fairness
  caps (`StreamFairness`, `MAX_CONCURRENT`, `MAX_UPLOADS*`, `MAX_SSE_EXCHANGES`,
  `MAX_STREAMS_PER_KEY`) and `gateway` L7 rate limits (`l7_rate_limit_middleware`) are
  process-local in memory. In `replicas: N` profiles (e.g. `replicas: 2` on QA `ingress`),
  the effective aggregate ceiling across the service scales as `limit × N` (no shared external
  counter store is assumed).

## 4. Verification Commands

- Declarative + live HA scorecard (`0 GAP` required on `ai-guard`):
  ```bash
  python3 -B /Volumes/personal_folder/ovtp-ops/scripts/verify-k8s-ha.py --audit-only --env qa
  ```
- Controlled Pod-Kill under sustained HTTPS burst (`0` 5xx, `0` connection errors):
  ```bash
  python3 -B /Volumes/personal_folder/ovtp-ops/scripts/verify-k8s-ha.py --pod-kill --env qa --target ai-guard
  ```
- Automated Rust HA unit/integration proofs:
  - `cargo test --test kubernetes_cli warm_pool_lease_election_prevents_split_brain_and_fails_over_on_leader_loss`
  - `cargo test --test homelab_manifests_guard mandate_23_ha_manifests_enforce_qa_stateless_warmpool_lease_and_mysql_profile`

Version française : [HA.fr.md](HA.fr.md). General Kubernetes setup: [README.md](README.md) ·
Homelab deployment: [deploy/kubernetes/homelab/README.md](../../../deploy/kubernetes/homelab/README.md).
