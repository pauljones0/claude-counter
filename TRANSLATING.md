# Translating Claude Counter
Locales: en (source), de, fr, es, pt, ja in `_locales/<loc>/messages.json` (manifest/store) and the string tables in `src/shared/i18n.js` (claude.ai UI and labels shared with it) and `src/shared/i18n-extension.js` (popup, welcome page, notifications). The longer sentences in the popup's Details, the copied summary and the weekly summary file are put together in `src/popup/details-text.js` from those same tables, so they are translated there too. Keep model names (Opus/Sonnet/Haiku) untranslated. Glossary: session = 5-hour limit window; weekly = 7-day limit; reset = when a limit refills; pace = usage vs even-rate marker; attribution = inferred split of local-history burn. Whole sentences, no concatenation; numbers via Intl. Tests enforce that every locale has exactly the en keys, with the same `{placeholders}`, and that every key used by the UI exists.

In HTML use `data-i18n` (text), `data-i18n-aria` (`aria-label`), `data-i18n-title` and `data-i18n-placeholder`; keep the English text in the markup as the fallback. In JS use `t()`/`tf()`, or `tn()` (popup, welcome page and notifications) for a counted string. Write `aria-label` strings as something a person would say aloud.

Counted strings: `tn(key, locale, count, vars)` picks `<key>_<form>` using the language's own plural rule (`Intl.PluralRules`) and falls back to `<key>`. English needs only `_one`; every locale must define the same keys, so where the form does not differ (Japanese) repeat the text.

`{window}` is filled with a bare name ("Sitzung", "semana") or a model name ("Opus"). Where that would need an article, a case ending or a compound, put it in brackets: "deines Limits ({window})".

Still English on purpose: the redacted diagnostics text, which is written for bug reports.
