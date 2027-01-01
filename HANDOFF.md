# AI-Guard — Handoff

## Intervention courante — 1 janvier 2027, 20 h 25 CET

- **Identité d'exécution** : 2027-01-01T19:25:00Z ; branche `cursor/fix-persistent-workspace-owner-bind-3954` ; SHA de départ `6d82968765ea76ef5618b4a5cf70bf0c1341870c` ; SHA final : celui du commit de ce lot ; `git status` avant commit : modifications dans `src/api/human/persistent_workspaces.rs` et `docs/engineering/PERSISTENT_WORKSPACES_V1.md`.
- **Objectif** : confirmer puis fermer le constat scanner « SettleExecution in Administration drops the persistent-workspace owner bind ».
- **Journal** : lecture des routes humaines, de `issue_persistent_workspace_ui_ticket_for_human` et de l'échange UI-proxy ; reproduction HTTP `SettleExecution` listant l'atelier d'un autre principal ; correctif : `can_admin_write` exige `Administration` + `ManageMemberships` ; `owner_filter` et `required_owner` suivent ce droit, plus le seul mode Administration ; régression ajoutée ; contrat `PERSISTENT_WORKSPACES_V1.md` aligné EN/FR.
- **Preuves** : `cargo test --locked --lib -- settle_execution_and_approve_launch_cannot_cross_owner_persistent_workspaces` **FAIL** avant correctif (liste cross-owner) puis **PASS** ; `cargo test --locked --lib -- m311_` **8/8 PASS** ; `cargo fmt --all -- --check` **PASS** ; `cargo clippy --locked --all-targets -- -D warnings` **PASS**. Échange UI-proxy réel, campagne `cargo test --locked` complète et runtime Mode 2 : `NOT_RUN`.
- **Terminé** : owner bind rétabli hors `ManageMemberships` ; tests SettleExecution-only, SettleExecution+StopSession et ApproveLaunch-only.
- **Restant** : revue indépendante sécurité ; intégration coordinateur. Hors périmètre volontaire : `enterprise_governance.rs` (`can_sync_skills`) et Kill-Switch `data-workspaces`.
- **Ressources** : aucun conteneur, volume, réseau ou port ouvert par ce lot.

# AI-Guard — Handoff (M326 Clean-Slate)

- **Produit** : `ai-guard` (`agentsandbox` — dépôt **PUBLIC**, licence Apache-2.0)
- **Version courante** : `26.12.29` (CalVer `M325` / `OVPT-VERSION-1`)
- **Archive historique pré-purge (lecture seule scellée)** : `/Volumes/Home/MacStudioData/archives-ro-m326-pre-purge/ai-guard/HANDOFF.md` (`509 KiB`, `SHA256SUMS` vérifié)

## État courant (M326 Clean-Slate)

- **Branche de pré-staging Vague 2A** : `feat/m326-clean-slate-ai-guard`
  - Remédiation `SAFE_AUTO` + Option A Lots 2–5 appliquée et vérifiée (`cargo check/clippy --all-targets --locked -- -D warnings`, `cargo test --locked`, `front/` `tsc --noEmit && vite build`, `front/tests/*.test.mjs`, parité i18n `FR == EN`).
  - Purges historiques réalisées (avec archive RO scellée) : `docs/engineering/evidence/`, `docs/evidence/`, `docs/engineering/VALIDATION.md`, propositions/handoffs clos, snapshots datés nov-déc 2026, 10 fichiers `.env.exemple.*` (consolidés vers `.env.example`), `PROMPT_PRODUCTION.md`, `CLAUDE.md`, `.claude/skills/` (source unique `.agents/skills/`), `tools/cargo-cache/`, `front/e2e/{pass3,pass5,pass6,demos,m131}/`.
- **Branche empilée Vague 2B (Lot 1 BDD — fenêtre cluster)** : `feat/m326-lot1-db-ai-guard`
  - Suppression des migrations SQLite incrémentales pré-GA (`persistent_session::open_or_migrate`, auth `v1→v4`, etc.) en conservant les baselines directes propres.

## Invariants strictement préservés

- Fichiers publics : `LICENSE`, `NOTICE`, `README.md`, `README.fr.md`, `SECURITY.md`, `SECURITY.fr.md`, `CONTRIBUTING.md`, `CONTRIBUTING.fr.md`.
- Sécurité & Conformité : `M314`, `M316`, `M317` (Supply-Chain / `.npmrc` `--ignore-scripts`), `M318` (i18n FR/EN), `M321`, `M322`, `M325` (CalVer), thème Volt `#E2FA66`, `OVPT-VERSION-1`.
- Contrats cross-repo actifs : GuardPort `/v1/*` (`unleash.guard.v1`), Mode 2 AIFM `/api/v1/installations/*`, OIDC `/auth/oidc/*`, alias SPA `/journal` (`e2e-industrial-1200`), cookie `ovpt_lang`, endpoints `/healthz`, `/v1/health`, `/api/version`, `/api/v1/status`.

## Prochaines étapes

1. Ouverture des PRs Vague 2A puis Vague 2B (Lot 1 BDD) sur validation coordinateur / fenêtre cluster.
2. Maintenir `HANDOFF.md` concis (`<= 40` lignes) ; archiver tout journal volumineux hors du dépôt public.
