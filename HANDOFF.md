# AI-Guard — Handoff

## 1 janvier 2027 — Fuite pending egress en Administration `ApproveLaunch`

- **Identité d'exécution** : 2027-01-01T19:26:00Z (UTC) ; branche `cursor/fix-approvelaunch-pending-egress-a9f3` ; SHA de départ `6d82968765ea76ef5618b4a5cf70bf0c1341870c` ; SHA final `77c7daffea8d642a356317118fc4147c1f167fd3` ; après ce commit HANDOFF, `git status` propre hors suivi documentaire éventuel.
- **Journal** : constat confirmé puis reproduit ; liste store des demandes personnelles non filtrée dès `mode == Administration` ; `ApproveLaunch` ouvre ce contexte sans `ApproveEgress`. Correctif : revue tenant si Administration + (`ApproveEgress` ou `ReadTenantMetadata`) ; sinon uniquement le demandeur. Un filtre `authorized_data_workspaces` appliqué à `workspace_id` a été retiré : ce champ reprend l'id de session/workspace/sandbox/projet du bloc, pas un UUID de data-workspace.
- **Preuves** : `cargo test --locked --test m321_levers m321_approve_launch_only_cannot_read_other_principals_pending_egress -- --exact` FAIL avant correctif (fuite `crates.io` / `ws-alice-001` / principal Alice), PASS après ; `cargo test --locked --test m321_levers -- --test-threads=1` `13/13` PASS ; `cargo fmt --all -- --check` PASS ; `cargo clippy --locked --all-targets -- -D warnings` PASS ; `cargo clippy --locked --all-targets --no-default-features -- -D warnings` PASS.
- **Terminé et prouvé** : reproduction HTTP, correctif d'autorisation, régression, suite `m321_levers`.
- **En cours** : PR et CI.
- **Restant / bloqué** : scoping data-workspace des demandes personnelles non livré (pas de `data_workspace_id` persisté sur ces événements) ; second regard sécurité après intégration ; campagne `cargo test --locked` complète `NOT_RUN`.
- **Ressources actives** : aucune (pas de conteneur, volume, ni port ouvert pour ce lot).
- **Hygiène** : aucun secret ni chemin personnel dans ce handoff.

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
