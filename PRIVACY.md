# Privacy

Claude Counter collects nothing and sends nothing anywhere except
claude.ai itself (the site you are already using).

- **Local only.** Token counting, usage bars, the toolbar badge, popup,
  settings, and alerts all run in your browser.
- **Requests:** only to `claude.ai` — its own `/usage` endpoint and the
  conversation data your browser already loads. No third-party servers,
  no analytics, no tracking pixels, no remote code or config.
- **Storage:** `storage.local` holds your settings and the last usage
  snapshot (session/weekly percentages and reset times) so the popup and
  badge can show them outside claude.ai. It never leaves your browser
  and is removed when you uninstall.
- **Cookie read:** only `lastActiveOrg`, to query Claude's own usage
  endpoint for the right organization.
- **Sponsored line:** if a sponsored line is ever enabled, it is
  hardcoded text in the extension package, clearly labelled
  "Sponsored · Claude Counter", shown only when a limit is reached, and
  dismissible forever from the popup. Nothing is loaded from the
  sponsor, and the sponsor receives no data about you. Clicking the
  link is the only way the sponsor's site ever hears from you, the same
  as clicking any link. Any such change will be disclosed in the store
  listing, README, and changelog before that build ships.
- **Open source, unminified:** what you read in this repo is what ships
  (plus the vendored MIT tokenizer, see THIRD_PARTY_NOTICES.md).
