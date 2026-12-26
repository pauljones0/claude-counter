# Claude Counter privacy policy

Last updated: 2026-12-25

## The short version

- **We never receive your chats or personal data.** Claude Counter does
  not collect them, does not save the text of your chats, and does not
  send any of it to us or to anyone else. We run no servers.
- **What it saves stays on your device.** That is your settings, usage
  numbers and history, and labels such as account and chat ID codes, model
  names, and project names. If your account reports them, it also includes
  credits, spending, and the names of API keys. The full list is
  [below](#what-is-saved-and-where).
- **No tracking.** No analytics, no ads network, no tracking pixels, no
  account to create.

Questions? Email **claudecounter@pauljones0.uk**.

## What the extension looks at, on your device

To show its numbers, the extension has to work with some of what is on
the claude.ai page. This happens inside your browser:

- **Usage numbers** that Claude reports: percentages, reset times, plan
  name, and, if your account has them, credits and API spending with the
  names of the API keys.
- **The open chat**, to count its tokens. The text is held in memory
  while the page is open and is never saved by the extension. If you
  click the export button, it makes a file on your device.
- **The message you are typing**, to estimate its cost. This includes
  the name, type, and size of attached files, not what is inside them.
  Only the resulting estimate is saved.
- **One claude.ai cookie**, `lastActiveOrg`, to ask for the usage of the
  right account.

## What is saved, and where

Saved in the browser's local extension storage, on your device only:

- Your settings, including a plan price or alert levels if you enter
  them.
- The latest usage reading and the one before it. If your account reports
  them, these include credit balances, spending, daily API spending, and
  the names of the API keys (never the keys themselves).
- A usage history of up to 90 days, including credit balances if you have
  them. A daily check removes older entries while the extension is in use.
- Labels that go with those numbers: model name, effort level, token
  estimates, Claude account and chat ID codes, and project name if the
  chat is in a project. These power the per-chat and per-project
  breakdowns.
- Recent cost estimates and how accurate they were.
- A separate usage record for each Claude account you use, labeled with
  its ID code. It holds that account's latest reading, with the same
  spending details and API key names, its history, and the size and ID code
  of the last chat counted there. A record is deleted once its account has
  not been used for 90 days, and turning this off deletes them all.

If you close the small fallback pill on claude.ai, that choice is kept in
the tab's session storage and is gone when the tab closes.

The name of your account or organization is not saved.

**Private windows:** browsers keep extensions out of private (incognito)
windows unless you allow them there. If you allow Claude Counter, what it
saves from a private window goes into the same storage as everything else
and is still there after that window closes.

### Clearing, turning off, and removing

- **Clear the history** in the popup's Details. This removes the history of
  every account, the saved cost estimates, and the saved chat ID codes. The
  latest reading and your settings stay. A chat you still have open is
  counted, and its ID code saved, again.
- **Turn the history off** in Settings → Advanced. This stops new entries
  and stops saving chat ID codes. Entries already saved stay until you clear
  them or they expire. Cost estimates and the latest reading are still
  saved, without chat ID codes.
- **Import a file** and its history is added even while history is off, with
  any chat ID codes in it.
- **Remove the extension** and everything it saved in the browser is removed
  too. Files you exported are yours to keep or delete.

## What goes over the network

The extension contacts only `claude.ai`, the site you are already using,
through your existing login. It asks for your usage numbers and for the
chat you have open, so it can count it. It sends nothing to any other
server and loads no code or settings from the internet.

The optional userscript version is separate: your userscript manager
downloads its token-counting library from `unpkg.com`.

## Files you choose to make

Exports, backups, and copied summaries are created only when you click.
They go to your own device or clipboard. Backups contain usage history and
Claude account IDs, and can include chat IDs and project names, so check a
file before you share it.

The optional companion scripts (an MCP server and a statusline) read only a
numbers file you export, or data that Claude Code passes to them on your
computer. They make no network requests. The numbers file leaves out
account and chat IDs, project and organization names, and your settings.

## Limited Use

Claude Counter's use of the data it handles complies with the
[Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/limited-use),
including the Limited Use requirements. The data is used only to show your
usage and to make the files you ask for, is never sold, and goes to no one
but claude.ai itself.

## No ads or sponsored content

Claude Counter does not show ads or sponsored content. If that ever changes,
this policy, the store listing, and the changelog will be updated before
that version ships. It would be limited to a single plain-text line labeled
"Sponsored", shown only after a usage limit is used up, and no user data
would be shared with the sponsor.

## Permissions

- **Storage:** to save the items above on your device.
- **Access to claude.ai:** to read usage and show the counter there. No
  other site.
- **Notifications (optional):** asked for only if you turn on an alert, or
  import a backup that has alerts on.

## Changes and contact

If this policy changes, the new version will be published here with a new
date, and the change will be listed in the changelog.

Contact: **claudecounter@pauljones0.uk**
