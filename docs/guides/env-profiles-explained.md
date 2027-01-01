# Comprendre les profils `examples/env/*.env.example`

[Guide 5 min](../quickstart.md) · [Choisir son déploiement](choosing-your-deployment.md) · [Dépannage](troubleshooting.md)

La racine du dépôt contient **10 fichiers modèles `examples/env/*.env.example`** (100 % valeurs publiques, aucun secret).  
**Important :** si vous utilisez `make quickstart` ou `make up-*`, vous n'avez **pas besoin** de les manipuler à la main — `Makefile` configure tout dans `~/.ai-guard-dev`.

Ces fichiers servent uniquement lorsque vous pilotez `docker compose --env-file ...` directement. La CLI Rust `agentsandbox` ne lit **jamais** de fichier `.env` automatiquement.

## Quel fichier choisir ?

| Fichier | Quand l'utiliser ? | Fichier Compose associé |
|---|---|---|
| **`examples/env/local-sqlite.env.example`** | **Choix par défaut** : pile locale Docker/Podman + SQLite Store15 | `deploy/docker/compose.yaml` |
| **`examples/env/local-sqlite.env.example`** | Pile locale + moteur de décision déterministe Rust (`rust-rules`, 0 clé API) | `deploy/docker/compose.yaml` + `compose.jev-rules.example.yaml` |
| **`examples/env/keycloak-sso.env.example`** | **Recommandé pour tester le SSO** : pile SSO isolée + Keycloak DEMO | `deploy/docker/compose.sso.yaml` + `deploy/keycloak-demo/compose.yaml` |
| **`examples/env/keycloak-sso.env.example`** | Pile locale de base + projet Keycloak séparé | `deploy/docker/compose.yaml` + `deploy/keycloak-demo/compose.yaml` |
| **`examples/env/local-ai-qwen.env.example`** | Pile locale + petit modèle local Qwen2.5-0.5B (`<= 1 Go` RAM) | `deploy/docker/compose.yaml` + `deploy/local-ai/compose.yaml` |
| **`examples/env/local-ai-qwen.env.example`** | Petit modèle local Qwen avec TLS monté depuis répertoire privé | `deploy/local-ai/compose.tls.yaml` + `compose.jev-local-tls.example.yaml` |
| **`examples/env/local-ai-qwen.env.example`** | Petit modèle local Qwen avec volumes TLS nommés (idéal macOS/SMB) | `deploy/local-ai/compose.tls-volumes.yaml` + `compose.jev-local-tls-volumes.example.yaml` |
| **`examples/env/local-ai-qwen.env.example`** | Combinaison locale complète : base + Keycloak + Qwen (3 projets Compose) | Base + `deploy/keycloak-demo/` + `deploy/local-ai/` |
| **`examples/env/enterprise-tls.env.example`** | Paramètres de transport pour déploiement serveur/entreprise derrière ingress TLS | `deploy/docker/compose.yaml` (+ `compose.jev.example.yaml` si TypeSafe Jev) |
| **`examples/env/providers.env.example`** | Modèle d'entrée privée pour les clés API IA (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `XAI_API_KEY` optionnelle vide) | À copier dans un fichier privé `0600` hors Git — **jamais passé en entier à un worker** |

## 3 règles d'or sur les fichiers `.env`

1. **Ne jamais éditer un `examples/env/*.env.example` pour y mettre un secret** : copiez-le vers un fichier privé `0600` (ou `.env` ignoré par Git) hors du workspace des workers.
2. **Ne jamais sourcer un `.env` dans le shell** : passez-le explicitement à Compose via `--env-file`.
3. **Clé Jev TypeSafe séparée** : la clé Jev est un secret du **plan de contrôle**, stocké dans son propre fichier `0600` (`JEV_KEY_FILE=...`), jamais dans les credentials d'un worker.
