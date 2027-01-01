# AI-Guard — Handoff (M326 Clean-Slate)

## Lot courant — Kill-Switch data-workspace réservé à ManageMemberships

- **Identité** : 2027-01-01T20:26:54+01:00 (Europe/Paris). Branche `fix/data-workspace-kill-switch-authz` (le distant refuse le préfixe `cursor/`). SHA de départ `6d82968765ea76ef5618b4a5cf70bf0c1341870c`. SHA du correctif `324baf2465fc3194d5a02deae446b7e131f5d317`.
- **Constat confirmé** : `POST /api/v1/human/data-workspaces/{id}/kill-switch` n’exigeait que Administration + `StopSession`. Un contexte Administration ouvert par `ApproveLaunch` + `StopSession` était admis (`404` faute d’AIFM, donc la garde d’autorisation était franchie) avec `remove_volumes=true`.
- **Correctif** : la route exige désormais Administration + `StopSession` + `ManageMemberships`. `StopSession` reste requis. MFA de `emergency/contain` non ajouté (hors plus petit correctif). Pause/kill d’un workspace persistant et kill d’une sandbox éphémère inchangés.
- **Fichiers** : `src/api/human/persistent_workspaces.rs`, `src/api/owned_executions_fixture.rs`, `src/api/owned_session_stop_tests.rs`, `front/src/delegation-model.ts`, `front/src/views/SessionsView.tsx`, tests front associés, `docs/engineering/PERSISTENT_WORKSPACES_V1.md`, ce handoff, `docs/engineering/WORK_TRACKING.md`, `docs/progress.md`.
- **Preuves** : RED `data_workspace_kill_switch_requires_manage_memberships` (`approver+stop` → 404 au lieu de 403). GREEN après correctif : ce test `PASS` ; `opus_030_ownerless_stops_require_stop_session_at_tenant_scope` `PASS` ; front ciblé `80/80 PASS` ; `cargo fmt --all -- --check` `PASS` ; `cargo clippy --locked --lib --tests -- -D warnings` `PASS`. Runtime AIFM réel avec volumes : `NOT_RUN`. Suite `cargo test --locked` complète : `NOT_RUN`. `clippy --all-targets` : `NOT_RUN`.
- **Terminé** : autorisation serveur, régression, contrat EN/FR du bouton dashboard. Revue Bugbot : le bouton dashboard exige aussi `stop_session`, aligné sur `require_stop=true`.
- **Restant** : MFA step-up éventuel ; qualification runtime Mode 2 réelle.
- **Ressources** : aucun conteneur, volume ou port ouvert pour ce lot.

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
