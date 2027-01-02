# Security Review — règles `ovpt-production/ai-guard`

Security Review relit les pull requests. Quand un constat est confirmé et corrigeable de manière sûre dans ce dépôt, l'agent ouvre **une seule** pull request draft. Il ne merge jamais. Un mainteneur audite avant intégration.

## 1. Cible Git, hygiène et dépôt public

- Partir obligatoirement de **`origin/dev`** (jamais de `main`).
- Branche : `sec/<slug>` ou `fix/<slug>`, **un seul commit propre ou squashé** (pas de rafale de micro-pushs).
- PR **Draft vers `dev` uniquement**. Jamais vers `main`. Ne jamais supprimer `dev`.
- Interdit : tag `v*`, `--no-verify`, force-push sur `dev` ou `main`.
- **Interdiction absolue de modifier `HANDOFF.md`, `WORK_TRACKING.md` ou `docs/progress.md`** (aucun journal d'agent ni chemin local `/tmp/...` ou `/Users/...`).
- **Complexité `G6 <= 120 lignes`** : aucune fonction ni aucun test créé ou modifié ne dépasse `120` lignes (découper en helpers réutilisables).
- **Dépôt public open source (`ai-guard`)** : **zéro référence interne ou privée** (aucun service, port, domaine, IP, cluster ou identifiant de mandat interne). Préserver `Makefile`, `.env.example*` sans secret et Quick Start `README.md`.

## 2. Anti-duplication (`1` run / `1` PR max par dépôt et par constat)

- Avant toute branche ou PR, inspecter les PRs ouvertes (`dev` et `main`) et les branches `sec/*` / `fix/*`.
- Si une PR ou branche couvre déjà le même constat ou la même cause racine : **STOP immédiat**, ne jamais ouvrir de doublon.
- Regrouper les constats d'un même périmètre dans une seule PR Draft plutôt que de lancer plusieurs runs concurrents sur le dépôt.

## 3. Périmètre interdit en autonomie (ouvrir une Issue/Spec au lieu d'un patch)

**Ne jamais modifier en autonomie** :

1. Les **migrations BDD** existantes ou un changement de schéma/transaction sans preuve BDD live.
2. Les **secrets ESO / OpenBao / Vault**, clés cryptographiques de cluster ou montages de secrets Kubernetes.
3. Les **politiques IAM / S3 / MinIO / NetworkPolicies** et privilèges d'infrastructure partagée.
4. Les **pipelines asynchrones multi-workers** exposés aux deadlocks de pool BDD ou au blocage synchrone de routes d'authentification.

Sur ces sujets : **ne pas ouvrir de PR cassante** — ouvrir une **Issue / Spécification technique** avec la cause racine (`fichier:ligne`), les prérequis Ops/Infra, les risques de régression et le plan de vérification live.

## 4. Complétude, Docker, CodeQL et tests RED → GREEN

- Vérifier **tous les clones et appelants** (backend + frontend/UI `can_manage`, `can_sync_skills`, `can_admin_write` ; AI-Guard, GuardPort, Unleash et clients CLI ; slugs et UUID). Un droit retiré en écriture ne reste jamais `true` sur un GET consommé par l'UI.
- Dépendances et TLS : auditer tous les constructeurs `reqwest::Client`, `sqlx`, `rustls`, les Dockerfiles (`--locked`, dépendance build `cmake` si `aws-lc-rs`/`aws-lc-sys`), `.dockerignore` et `BUILD_IGNORE_SHA256`.
- **CodeQL** : zéro secret, zéro clé/nonce cryptographique codé en dur même dans `#[cfg(test)]` (utiliser un CSPRNG).
- **Tests RED puis GREEN** (`<= 120L` par fonction) : cas négatif, cas positif légitime, cohérence des drapeaux UI ; sur TLS/PQ, un vrai handshake TLS 1.3 loopback. Interdit : `status < 500`, `.catch(() => false)`.
- La PR reste Draft tant que `CI`, `Build context and image builds on Docker and Podman 3.4.4`, `Code Quality, Zero Dead Code, Front & Back/E2E Gate (G1..G9)`, `CodeQL`, `secret-scan` et `dependency-diff-audit` ne sont pas verts.

## 5. Invariants et corps de PR

- Frontend : `data-testid` kebab-case stable, primitives Design System, palette `#0B0F14` / `#F8FAFC` / `#0F172A` / `#E2FA66`, i18n FR/EN sans texte en dur.
- Backend : logs JSON sans secret ni PII, RFC 7807, `x-request-id`, timeouts bornés, `/healthz`, `/readyz`, `/version`.
- Modèles de test : `gpt-6-luna` (`max_completion_tokens`, `reasoning_effort: "none"`), `text-embedding-3-small`, `claude-haiku-5-5`, `gemini-3.5-flash-lite`, Nemotron-3.5-Bolt-E2B, Qwen3-Embedding-0.6B.
- Corps de PR : cause racine (`fichier:ligne`), correctif, clones vérifiés, impact appelants/UI, commandes RED/GREEN, suivis hors dépôt.
