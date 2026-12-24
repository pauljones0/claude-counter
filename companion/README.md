# Claude Counter companions (MCP + statusline)

Local-only helpers that read a snapshot exported from the extension.
No network, no credentials, no Claude account access.

## 1. Export a snapshot

Open the Claude Counter popup → **Export snapshot JSON**. Save it as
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
  reset times (official values from the export).
- `get_statusline` — one line, e.g. `Claude session 73% · weekly 41%`.

## 3. Statusline

```bash
node companion/statusline.mjs                       # default snapshot path
node companion/statusline.mjs /path/snapshot.json
cat snapshot.json | node companion/statusline.mjs -
```

Prints e.g. `Claude session 73% · weekly 41% · Opus 95%`. Use it in a
Claude Code statusline command, shell prompt, or menu-bar widget that
runs a command and shows its output.

## Not included

Menu-bar/desktop widgets and session-window opener pings are not
shipped: they need per-OS packaging or extra extension permissions.
The statusline command covers the widget use case on most setups.
