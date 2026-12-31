# `ha-gateway-mysql` — Active-Standby HA Coordinator Profile (MySQL 8.4.13 TLS)

This Kustomize component upgrades `Deployment/gateway` from single-replica `HA-Warm-Recovery`
to real **`HA-Coordinator` Active-Standby (`2/2` Ready)** backed by MySQL 8.4.13 strict TLS
(`components/durable-mysql-storage`), solving `GAP-AIG-HA-01` while preserving 100% of:
- single-writer cryptographic audit hash-chain invariants (`HYP-GRD-007`),
- local SQLite Open-Source Quick Start (`Makefile`, `.env.example`, `README.md`) when
  `--ha-mysql-config` is omitted, and
- strict end-to-end mTLS on `:8443` (`gateway-mtls`).

## Kubernetes Controls Applied

- `replicas: 2`, `strategy: RollingUpdate` (`maxUnavailable: 0`, `maxSurge: 1`)
- `PodDisruptionBudget/gateway-pdb` (`minAvailable: 1`, `disruptionsAllowed: 1` when `2/2`)
- `topologySpreadConstraints` (`maxSkew: 1`, `topologyKey: kubernetes.io/hostname`, `DoNotSchedule`)
- `readinessProbe: /readyz` (strict fail-closed verification of MySQL 8.4.13 TLS lease + active Leader),
  `livenessProbe: /healthz`, `startupProbe: /healthz`, `preStop: sleep 5`,
  `terminationGracePeriodSeconds: 45`
- Dedicated `NetworkPolicy/ai-guard-gateway-ha-peers` + `CiliumNetworkPolicy/ai-guard-gateway-ha-egress`
  confining peer-to-peer forwarding (`8787`, `8788`, `8443`) and MySQL TLS (`3306`).

## Runtime Design (`src/ha_mysql.rs`, Vault / OpenBao HA Pattern)

1. **Double-fenced leader election (`ai_guard_ha_lease`)**: combines MySQL server-clock InnoDB
   row locking (`SELECT ... FOR UPDATE` + `UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000`) with a
   dedicated session advisory lock (`GET_LOCK`) and strictly monotonic `fencing_epoch`.
2. **Fenced durable state (`ai_guard_ha_state`)**: transactionally consistent SQLite Online Backup
   snapshots (`aifm_control.sqlite`, `authentication.sqlite`, per-tenant `audit.sqlite`,
   `guard_v1_revocation_debt.sqlite`), SHA-256 verified and guarded by `fencing_epoch`, synced
   periodically and flushed with RPO=0 before lease release on graceful `SIGTERM`.
3. **Transparent Standby forwarding**: Standby answers `/healthz`, `/readyz`, `/version` locally,
   relays HTTP/SSE/WebSocket traffic on `8787`/`8788` to the active Leader, and performs **pure L4
   TCP passthrough on `8443`** (zero TLS/mTLS termination on Standby; client X.509 mTLS is
   verified end-to-end by the Leader).
