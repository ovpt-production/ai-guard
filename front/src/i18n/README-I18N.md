# Internationalisation (i18n) — OVPT AI-Guard (`1 fichier = 1 langue`)

OVPT AI-Guard utilise le moteur i18n React + TypeScript pur (zéro dépendance npm externe) partagé sur les 7 produits OVPT.

## Structure
- `src/i18n/locales/fr.json` — Dictionnaire complet Français (langue par défaut sans préférence explicite)
- `src/i18n/locales/en.json` — Dictionnaire complet Anglais
- `src/i18n/locales/index.ts` — Registre `SUPPORTED_LOCALES`, moteur de repli `activeLocale -> en -> fr -> key`, interpolation `{{param}}`, helpers `formatDateForLocale` / `formatNumberForLocale`
- `src/i18n/index.tsx` — Façade React (`I18nProvider`, `useI18n()`, `useOptionalI18n()`, `t(key, params?)`, `formatDate()`, `formatNumber()`)
- Clé de stockage unifiée : `localStorage["ovpt.locale"]` (avec reprise douce en lecture des clés historiques `ovpt_lang`, `ovpt-language`, `hector.ui.lang`), support `?lang=<code>` et synchronisation automatique `<html lang>` + `<html dir>`.

## Ajouter une nouvelle langue (ex. Allemand `de`) en 2 étapes

### Étape 1 — Créer le fichier de langue
Dupliquer `src/i18n/locales/en.json` vers `src/i18n/locales/de.json` et traduire toutes les valeurs en conservant exactement les mêmes clés et placeholders `{{...}}`.

### Étape 2 — Déclarer la langue dans `src/i18n/locales/index.ts`
Importer `de` et ajouter son entrée dans `SUPPORTED_LOCALES` (et `MESSAGES`) :

```ts
import de from "./de.json" with { type: "json" };

export const SUPPORTED_LOCALES = [
  // ... fr, en
  {
    code: "de",
    label: "DE",
    nativeLabel: "Deutsch",
    htmlLang: "de",
    dir: "ltr",
    intlTag: "de-DE",
    decimalSeparator: ",",
    thousandsSeparator: ".",
    pluralZeroIsSingular: false,
    messages: de,
  },
] as const satisfies readonly LocaleDefinition[];
```

Le sélecteur de langue (`LanguageSelector`, pages connectées et non connectées), le paramètre `?lang=de`, `localStorage["ovpt.locale"]`, `<html lang="de">`, `Intl.*` et le Réactif Tour la prennent en charge automatiquement sans modifier aucun composant.

## Vérification CI obligatoire
Lancer `npm test`, `npm run test:coverage` et `npm run build` :
- parité stricte des clés entre toutes les locales de `SUPPORTED_LOCALES` ;
- zéro chaîne vide ;
- parité exacte des placeholders `{{...}}` ;
- zéro ternaire `locale === "fr"` / `isFr ?` dans `front/src/` ;
- bascule DOM dynamique FR ↔ EN et test d'extensibilité 3e locale.
