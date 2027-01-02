# Règles pour Bugbot — `ovpt-production/ai-guard`

Ces règles s'appliquent à toute revue Bugbot sur le dépôt public `ovpt-production/ai-guard`.

Bugbot relit et commente uniquement (`autofix.mode: disabled`, `triggers.frequency: oncePerPr`). Il ne crée pas de branche concurrente et ne merge jamais. L'intégration reste soumise à revue et validation humaine des mainteneurs.

## Cible Git, hygiène et anti-duplication

- Relire chaque PR, y compris les drafts, une seule fois par PR par défaut (sans boucle de micro-runs).
- Signaler comme bloquant toute PR qui cible `main` au lieu de `dev` (hors promotion explicite `dev` → `main`), toute suppression de `dev`, tout tag `v*` ou tout `--no-verify`.
- Signaler comme bloquant toute modification parasite de `HANDOFF.md`, `WORK_TRACKING.md` ou `docs/progress.md`, ainsi que tout chemin local machine (`/tmp/...`, `/Users/...`).
- **Dépôt public** : rejeter toute mention d'infrastructure, de ports, de domaines, de services ou d'identifiants internes privés.
- **Anti-duplication** : signaler immédiatement si une autre PR ouverte (`dev` ou `main`) couvre déjà la même cause racine.

## Périmètre interdit en remédiation autonome

Signaler comme bloquant tout patch autonome qui modifie sans prérequis Ops/architecture validé :

1. Les migrations de base de données existantes ou les changements de schéma/transactions complexes sans preuve BDD live.
2. Les secrets provisionnés en cluster (ESO, OpenBao, Vault) et les montages de secrets Kubernetes.
3. Les politiques IAM, S3/MinIO ou NetworkPolicies d'infrastructure partagée.
4. Les pipelines asynchrones multi-workers exposés aux deadlocks de pool BDD ou au blocage synchrone des routes d'authentification.

Sur ces sujets, recommander l'ouverture d'une Issue ou d'une spécification technique plutôt qu'un patch partiel.

## Complétude du correctif vérifiée en revue

- **RBAC et UI** : vérifier tous les clones et prédicats dupliqués backend et frontend (`can_manage`, `can_sync_skills`, `can_admin_write`, et drapeaux d'affichage associés). Un droit retiré en écriture ne reste jamais `true` sur un GET consommé par l'UI.
- **Protocoles et contrats** : vérifier tous les appelants (AI-Guard, GuardPort, Unleash, clients CLI et consommateurs d'API), les slugs autant que les UUID, et la distinction entre exigence stricte et repli compatible.
- **Dépendances, TLS et conteneurs** : vérifier tous les constructeurs `reqwest::Client`, `sqlx` et `rustls`, les dépendances build Docker (ex. `cmake` si `aws-lc-rs`/`aws-lc-sys`), `.dockerignore` et le hash de contexte de build (`BUILD_IGNORE_SHA256`), ainsi que `Makefile`, `.env.example*` sans secret et Quick Start `README.md`.
- **Qualité G1..G9 et CodeQL** : aucune fonction ni aucun test neuf/modifié ne doit dépasser **120 lignes (`G6 <= 120L`)** ; aucune clé ni aucun nonce cryptographique codé en dur, même dans `#[cfg(test)]` (utiliser un CSPRNG) ; aucun secret, aucune assertion permissive (`status < 500`, `.catch(() => false)`).

## Invariants produits vérifiés

- Frontend : `data-testid` kebab-case stable (jamais renommé silencieusement), primitives du Design System (pas de HTML natif brut), palette `#0B0F14` / `#F8FAFC` / `#0F172A` / `#E2FA66`, i18n FR/EN sans texte en dur.
- Backend : logs JSON sans secret ni PII, erreurs RFC 7807, `x-request-id`, timeouts bornés, `/healthz`, `/readyz`, `/version`.
- Modèles de test autorisés : `gpt-6-luna` (`max_completion_tokens`, `reasoning_effort: "none"`), `text-embedding-3-small`, `claude-haiku-5-5`, `gemini-3.5-flash-lite`, Nemotron-3.5-Bolt-E2B, Qwen3-Embedding-0.6B.
