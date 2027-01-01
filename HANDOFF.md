# AI-Guard — Handoff (M326 Clean-Slate)

## Intervention 1 janvier 2027 — autorisation des sessions persistantes

- **Identité** : 2027-01-01T18:33:25Z ; branche `fix/persistent-session-stopsession-authz-4da3` ; SHA de départ `6d82968765ea76ef5618b4a5cf70bf0c1341870c` ; SHA du correctif `508a2fc79eb00582a94d642c7f139deb8c8a7267` ; dépendance Unleash : non utilisée.
- **Journal** : `src/api/human/persistent_sessions.rs` — `can_revoke_tenant_sessions` exige `ManageMemberships` au lieu de `Administration && StopSession`. `src/persistent_session/service.rs` — commentaire d'autorisation aligné. `src/api/human/persistent_session_authz_tests.rs` — régression HTTP. `docs/engineering/PERSISTENT_SESSIONS.md`, `docs/engineering/WORK_TRACKING.md`, `docs/progress.md` — contrat et suivi.
- **Preuves** : reproduction avant correctif `FAIL` (liste Administration de l'approbateur contenait `session_id`, `owner_principal_id`, `container_name`, `workspace_volume` de la victime). Après correctif, même test `PASS` (`8.15 s`) : listes filtrées, `403` sur revoke croisé avec `remove_workspace_volume=true`, volume conservé, `ManageMemberships` liste et révoque. `cargo fmt --all -- --check` `PASS`. `cargo clippy --locked --offline --all-targets -- -D warnings` `PASS`. `cargo clippy --locked --offline --all-targets --no-default-features -- -D warnings` `PASS`. Campagne `cargo test --locked` complète et runtime Docker réel : `NOT_RUN`.
- **Terminé** : confirmation du défaut ; correctif owner-bound ; régression HTTP ; fmt ; clippy deux profils.
- **En cours** : PR, CI. Correctif G6 : la fonction de test dépassait 120 lignes ; extraite en sous-fonctions, régression rejouée `PASS`. `frontend-wire-and-e2e` a échoué sur `efcb1c27` (`supervision-active-count.parcours.py`, 360 en, `unchanged refresh repeated`) alors que le même job avait `PASS` sur `2c65db69` et que le script local a `PASS` `3/3` ; relance CI par ce commit de suivi.
- **Restant** : revue indépendante de sécurité ; sandboxes éphémères et workspaces persistants non modifiés (missions sans propriétaire / hors finding principal).
- **Ressources** : aucun conteneur, volume, réseau ou port de test runtime. Répertoire temporaire de test uniquement.
- **Hygiène** : aucun secret ni chemin personnel dans ce handoff.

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
