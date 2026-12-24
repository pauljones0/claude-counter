# Privacy

Claude Counter collects nothing and sends nothing anywhere except
claude.ai itself (the site you are already using).

- **Local only.** Token counting, usage bars, the toolbar badge, popup,
  settings, and alerts all run in your browser.
- **Requests:** only to `claude.ai` — its own `/usage` endpoint and the
  conversation data your browser already loads. No third-party servers,
  no analytics, no tracking pixels, no remote code or config.
- **Storage:** `storage.local` holds your settings, the last usage
  snapshot (session/weekly percentages and reset times), and a local
  usage history (timestamped percentages, capped at 90 days) so the
  popup, badge, pace forecast, and trend can work outside claude.ai.
  It never leaves your browser, can be cleared or disabled in the
  popup, and is removed when you uninstall.
- **Exports:** history CSV/JSON and conversation Markdown files are
  generated locally when you click export. Conversation content is
  kept in memory only for that button; it is never stored.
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

## Analytics additions

History points may also store, locally only: model family name, credits
balance/spent when the usage payload reports them, and context token
estimate. Plan price/currency and alert thresholds you enter are stored
locally for waste/alert math. History import reads a file you pick;
export downloads a local file. Switching org/account clears the cached
snapshot, context, and history. Estimates (calibration, cache penalty,
API-equivalent cost, forecasts) are computed on-device and labelled as
estimates; nothing is sent anywhere.

## Advanced additions

History points may also store, locally only: weighted-token estimate,
account/org id, conversation id, project name, cache-warm flag, and
thinking-effort level, for attribution and forecast calibration. A
forecast log (predicted vs actual percentage jump per message, capped
at 200) and per-account profiles (snapshot + history per org, capped
at 10 accounts) are stored locally; turn off "Keep per-account
profiles" to clear them on account switch instead. Draft text is read
in the composer only to estimate its token cost while you type; the
draft itself is never stored or sent anywhere, only the resulting
forecast numbers. Snapshot/digest exports are local file downloads you
trigger. The MCP/statusline companions read only a snapshot file you
export, or the JSON Claude Code pipes to its statusline command; they
make no network requests.
