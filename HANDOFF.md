# AI-Guard — Handoff (M326 Clean-Slate)

- **Produit** : `ai-guard` (`agentsandbox` — dépôt **PUBLIC**, licence Apache-2.0)
- **Version courante** : `26.12.29` (CalVer `M325` / `OVPT-VERSION-1`)
- **Archive historique pré-purge (lecture seule scellée)** : `/Volumes/Home/MacStudioData/archives-ro-m326-pre-purge/ai-guard/HANDOFF.md` (`509 KiB`, `SHA256SUMS` vérifié)

## Intervention 1 janvier 2027 — owner-bind ateliers persistants

- **Branche** : `fix/settle-execution-workspace-owner-ae0d` (PR [#196](https://github.com/ovpt-production/ai-guard/pull/196))
- **SHA de départ** : `6d82968765ea76ef5618b4a5cf70bf0c1341870c`
- **SHA du correctif** : `7cc3ecf200e65f20cc4c37e4f6df81986151262c`
- **Constat** : un contexte Administration `SettleExecution` listait l'atelier d'un autre principal (`internal_ui_endpoint` compris) parce que `is_admin` levait `required_owner`.
- **Correctif** : `can_cross_owner` exige `ManageMemberships` ; `can_admin_write` ne retient plus `SettleExecution` ni `StopSession`.
- **Preuves** : reproduction `RED` sur le listage cross-owner ; après correctif, `m311_` `8/8` `PASS` dont `settle_execution_and_approve_launch_cannot_cross_owner_persistent_workspaces`. Relance après découpage G6 (`fat-function-new`) : même test `PASS`.
- **Hors périmètre** : Kill-Switch data-workspace, campagne `cargo test --locked` complète (`NOT_RUN` ici). `can_sync_skills` de `GET /human/admin/workspace-policy` aligné sur `ManageMemberships`/`ManageGrants`.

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
