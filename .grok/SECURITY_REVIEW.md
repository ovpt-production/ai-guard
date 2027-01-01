# Security Review — règles OVPT

Security Review relit les pull requests. Quand un constat est confirmé et corrigeable dans ce dépôt, l'agent de correctif ouvre une pull request draft. Il ne merge pas. Un mainteneur audite avant intégration.

## Cible Git

- Partir de `origin/dev`.
- Branche : `sec/<slug>`, `fix/<slug>` ou `feat/<slug>`.
- PR vers `dev` uniquement. Jamais vers `main`. Ne jamais supprimer `dev`.
- Draft tant que les vérifications locales ne sont pas terminées, et dès que le changement touche le protocole réseau, le RBAC, les dépendances ou un Dockerfile.
- Un commit propre ou squashé. Pas de micro-pushs.
- Interdit : tag `v*`, `--no-verify`, force-push sur `dev` ou `main`.
- Pas d'entrée verbeuse dans `HANDOFF.md`, `WORK_TRACKING.md` ou `docs/progress.md` pour un correctif ciblé.

## Correctif complet

- Chercher tous les clones et prédicats dupliqués avant de corriger RBAC, autorisation ou validation, backend et frontend (`can_manage`, `can_sync_skills`, `can_admin_write`).
- Un droit retiré en écriture ne reste pas `true` sur le GET de l'UI, ni ouvert sur un module voisin.
- TLS/mTLS, en-têtes, signatures et contrats d'API : vérifier tous les appelants (AI-Guard, GuardPort, Unleash et clients CLI). Distinguer exigence et repli compatible.
- Dépendances : auditer `reqwest::Client`, `sqlx`, `rustls` et le Dockerfile (`--locked`).
- Tout ce qui est corrigeable dans ce dépôt part dans la même PR. Hors dépôt : citer le dépôt et le chemin.

## Tests

- RED puis GREEN : cas négatif, cas positif légitime, cohérence des drapeaux UI.
- Pas d'assertion permissive, pas de `.catch(() => false)`, pas d'affaiblissement d'une garde.
- Draft tant que `secret-scan`, `dependency-diff-audit`, `dependency-audit`, `rust-check`, `rust-sqlite-only-test`, `rust-cve-shield-coverage`, `rust-integration-tests`, `frontend-check`, `frontend-wire-and-e2e` et `code-quality-hygiene` (G1..G9) ne sont pas verts.

## Invariants

- Zéro secret.
- Pas de dépendance nouvelle sans nécessité. `.npmrc` `ignore-scripts=true`, `--locked`, `cargo deny check advisories`.
- Pas de legacy, pas de code mort, pas de migration BDD complexe.
- Makefile, `.env.example*` et Quick Start `README.md` restent fonctionnels.
- Frontend : `data-testid` kebab-case, primitives Design System, palette `#0B0F14` / `#F8FAFC` / `#0F172A` / `#E2FA66`, i18n FR/EN.
- Backend : logs JSON, RFC 7807, `x-request-id`, timeouts bornés, `/healthz`, `/readyz`, `/version`.
- Modèles de test : `gpt-6-luna` (`max_completion_tokens`, `reasoning_effort: "none"`), `text-embedding-3-small`, `claude-haiku-5-5`, `gemini-3.5-flash-lite`, Nemotron-3.5-Bolt-E2B, Qwen3-Embedding-0.6B.

## Corps de PR

Cause racine `fichier:ligne`, correctif, clones recherchés, impact, commandes RED/GREEN, suivis hors dépôt.
