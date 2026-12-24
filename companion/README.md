# Claude Counter companions (MCP + statusline)

Local-only helpers that read a snapshot exported from the extension, or
the usage JSON Claude Code pipes to its statusline command.
No network, no credentials, no Claude account access.

## 1. Export a snapshot

(Skip this if you only want the Claude Code statusline below.)

Open the Claude Counter popup → **Details** → **Share & backup** →
**Export numbers (JSON)**. Save it as
`~/.claude-counter/snapshot.json` (or anywhere; point
`CC_SNAPSHOT_FILE` at it). Re-export to refresh; the MCP server reloads
the file on every request.

## 2. MCP server (`get_usage`, `get_statusline`)

```bash
node companion/mcp-server.mjs            # stdio MCP server
CC_SNAPSHOT_FILE=/path/snapshot.json node companion/mcp-server.mjs
```

Register it with any MCP client as a stdio server running that command.
Tools:

- `get_usage` — session/weekly percentages, per-model buckets, credits,
  reset times (official values from the export), plus the export's age.
  A window that has reset since the export returns `pct: null` and
  `reset_since_export: true` instead of its old number.
- `get_statusline` — one line, e.g. `Claude session 73% · weekly 41%`.

## 3. Statusline

Percentages are % used.

### Claude Code (live, no export)

Add to `~/.claude/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "node /path/to/claude-counter/companion/statusline.mjs -"
  }
}
```

Prints e.g. `Claude session 24% (2h 5m) · weekly 41% (3d 4h) · context 8%`.
Claude Code reports limits only on subscription plans and only after the
session's first response. Until then the line uses your exported
snapshot, if there is one, and marks it when it is over an hour old.

### Shells and menu bars (from the export)

```bash
node companion/statusline.mjs                       # default snapshot path
node companion/statusline.mjs --resets /path/snapshot.json
cat snapshot.json | node companion/statusline.mjs -
```

Prints e.g. `Claude session 73% · weekly 41% · Opus 95%`; `--resets` adds
the time to each reset. A window that has reset since the export shows as
`session reset`.

## Not included

Menu-bar/desktop widgets and session-window opener pings are not
shipped: they need per-OS packaging or extra extension permissions.
The statusline command covers the widget use case on most setups.
