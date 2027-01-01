# Règles OVPT pour Bugbot et Autofix

Ces règles s'appliquent à toute revue Bugbot et à tout correctif Autofix sur `ovpt-production/ai-guard`.

Le merge n'est pas le travail de Bugbot ni d'Autofix. Autofix ouvre une pull request de correctif. L'intégration reste soumise à une revue et une validation humaine des mainteneurs.

## Autonomie et pull request

- Relire chaque PR, y compris les drafts.
- Quand un défaut est confirmé, Autofix corrige et ouvre une PR draft. Il ne pousse pas sur `dev` ni sur `main`.
- Branche de correctif : `sec/<slug>`, `fix/<slug>` ou `feat/<slug>`.
- Base obligatoire de la PR : `dev`. Jamais `main`. Partir de `origin/dev`. Ne jamais supprimer `dev`.
- La promotion `dev` → `main` est hors périmètre.
- Un correctif qui touche le protocole réseau, le RBAC, les dépendances ou un Dockerfile reste en draft.
- Un seul commit propre, ou un squash. Pas de rafale de micro-pushs.
- Interdit : tag `v*`, `--no-verify`, force-push sur `dev` ou `main`.
- Ne pas ajouter d'entrée verbeuse dans `HANDOFF.md`, `WORK_TRACKING.md` ou `docs/progress.md` pour un correctif ciblé. Mettre à jour seulement la documentation contractuelle réellement impactée.

## Complétude du correctif

- Avant de corriger une règle RBAC, d'autorisation ou de validation, chercher tous les clones et prédicats dupliqués dans le backend et le frontend (`can_manage`, `can_sync_skills`, `can_admin_write`, et tout booléen d'affichage voisin).
- Un droit retiré sur POST/PUT/DELETE ne reste jamais à `true` dans un GET consommé par l'UI, et ne reste pas ouvert sur un module voisin.
- Tout changement TLS/mTLS, schéma d'en-tête, signature ou contrat d'API entre services (AI-Guard, GuardPort, Unleash, clients CLI et consommateurs d'API) vérifie tous les appelants. Le titre et la PR distinguent ce qui est exigé de ce qui est préféré avec repli compatible.
- Tout changement `Cargo.toml`, `Cargo.lock` ou `package.json` audite tous les constructeurs de clients (`reqwest::Client`, `sqlx`, `rustls`) et reste compatible avec le Dockerfile existant (`--locked`, pas de dépendance système cachée).
- Corriger dans la même PR tout ce qui appartient à ce dépôt. Si une action vit dans un autre dépôt, citer le dépôt et le chemin cible.

## Tests

- Tout correctif sécurité ou métier inclut un test de non-régression RED puis GREEN :
  1. cas négatif (403, rejet TLS 1.2, etc.) ;
  2. cas positif légitime (200/201/428 MFA, handshake TLS 1.3, etc.) ;
  3. cohérence des drapeaux d'autorisation exposés à l'UI.
- Interdit : assertion permissive (`status < 500`), `.catch(() => false)`, affaiblissement d'un test, d'un ratchet ou d'une garde sécurité.
- La PR reste draft tant que les checks CI ne sont pas verts, y compris `secret-scan`, `dependency-diff-audit`, `dependency-audit`, `rust-check`, `rust-sqlite-only-test`, `rust-cve-shield-coverage`, `rust-integration-tests`, `frontend-check`, `frontend-wire-and-e2e` et `code-quality-hygiene` (G1..G9).

## Invariants

- Aucun secret dans le code, les tests, les logs ou la description de PR.
- Pas de nouvelle dépendance sans nécessité démontrée. Respecter `.npmrc` (`ignore-scripts=true`), `--locked`, et `cargo deny check advisories`.
- Pas de couche legacy, pas de code mort, pas de migration BDD incrémentale complexe.
- Préserver Makefile, `.env.example*` sans secret, et le Quick Start `README.md` multi-modes.
- Frontend : `data-testid` kebab-case sur tout élément interactif, sans renommer un `data-testid` existant ; pas de HTML natif brut hors primitives du Design System ; palette gelée (`#0B0F14`, `#F8FAFC`, `#0F172A`, `#E2FA66`) ; i18n FR/EN, un fichier par langue, aucun texte UI en dur.
- Backend : logs JSON sans secret ni PII, erreurs RFC 7807, `x-request-id`, timeouts bornés, `/healthz`, `/readyz`, `/version`.
- Modèles de test autorisés seulement : `gpt-6-luna` avec `max_completion_tokens` et `reasoning_effort: "none"`, `text-embedding-3-small`, `claude-haiku-5-5`, `gemini-3.5-flash-lite`, Airgap local Nemotron-3.5-Bolt-E2B / Qwen3-Embedding-0.6B. Ne pas introduire `gpt-4o*`, `gpt-3.5-*`, `claude-3-*`, `claude-*-4-*`, `gemini-1.5/2.0/2.5-*`.

## Format de la PR de correctif

- Résumé : cause racine (`fichier:ligne`), correctif, périmètre vérifié, recherche des clones.
- Impact et compatibilité : appelants, UI/API, risques de régression.
- Preuves : commandes exactes et résultats RED puis GREEN.
- Suivis hors dépôt, s'il y en a : dépôt et fichiers.
