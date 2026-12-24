# Translating Claude Counter
Locales: en (source), de, fr, es, pt, ja in `_locales/<loc>/messages.json` (manifest/store) and `STRINGS` in `src/shared/i18n.js` (popup, welcome page, claude.ai UI, notifications). Keep model names (Opus/Sonnet/Haiku) untranslated. Glossary: session = 5-hour limit window; weekly = 7-day limit; reset = when a limit refills; pace = usage vs even-rate marker; attribution = inferred split of local-history burn. Whole sentences, no concatenation; numbers via Intl. Tests enforce that every locale has exactly the en keys, with the same `{placeholders}`, and that every key used by the UI exists.

In HTML use `data-i18n` (text), `data-i18n-aria` (`aria-label`), `data-i18n-title` and `data-i18n-placeholder`; keep the English text in the markup as the fallback. In JS use `t()`/`tf()`. Write `aria-label` strings as something a person would say aloud.

Not translated yet: the longer estimate sentences built in `src/shared/analytics.js`, `advanced.js`, `reliability.js` and `events.js` (popup Details). They render in English, and all-English lines are marked `lang="en"` so screen readers pronounce them correctly.
