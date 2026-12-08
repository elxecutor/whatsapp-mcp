# Client setup

Only configurations actually exercised are marked verified. The server uses the
local **stdio** transport; do not expose it over a network listener.

## OpenCode — verified

Verified on 2026-12-08 with OpenCode v2.4.5 and Bun 1.4.5.

The repository contains a project-local [`opencode.json`](../opencode.json):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "whatsapp-mcp": {
        "type": "local",
        "command": ["bun", "run", "src/index.ts"],
        "environment": {
          "WHATSAPP_MCP_LOG_LEVEL": "info"
        }
      }
    }
  }
}
```

From the repository root:

```sh
opencode mcp list
# ✓ whatsapp-mcp  connected
```

The `server_health` tool was invoked through OpenCode and returned
`{"ok":true,...}`. If you use another directory, either set `cwd` to this
repository or use an absolute script path.

## Claude Desktop / Claude Code — not yet verified

A typical stdio entry uses an absolute path because desktop clients do not share
the project working directory:

```json
{
  "mcpServers": {
    "whatsapp-mcp": {
      "command": "bun",
      "args": ["run", "/absolute/path/to/whatsapp-mcp/src/index.ts"],
      "env": {
        "WHATSAPP_MCP_LOG_LEVEL": "info",
        "WHATSAPP_MCP_DATA_DIR": "/absolute/path/to/whatsapp-mcp/data"
      }
    }
  }
}
```

On macOS the config is usually
`~/Library/Application Support/Claude/claude_desktop_config.json`; on Windows
`%APPDATA%\Claude\claude_desktop_config.json`. This has **not** been tested in
this repository and will be verified in a later milestone before being
advertised as supported.

## Codex and other stdio clients — not yet verified

Other MCP clients generally need the executable and arguments, for example:

```text
command: bun
args:    run /absolute/path/to/whatsapp-mcp/src/index.ts
```

Client-specific configuration formats differ. No client other than OpenCode has
been verified, and direct ChatGPT Web compatibility is not claimed.

## Troubleshooting

- **No tools appear:** confirm Bun is on the client's `PATH` (or use the
  absolute Bun path) and the script path is absolute.
- **Server exits immediately:** run `bun run src/index.ts` manually and check
  stderr. Common causes are a bad `WHATSAPP_MCP_MAX_PAGE_SIZE` value or an
  unwritable data directory.
- **`SQLite FTS5 unavailable`:** the Bun build lacks FTS5; this project requires
  it and will not start.
- **Permission errors on data:** the server creates the data directory with mode
  `0700` and tightens an existing permissive directory.
