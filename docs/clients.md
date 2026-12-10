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
      "whatsapp": {
        "type": "local",
        "command": ["bun", "run", "src/index.ts"],
        "environment": {
          "LOG_LEVEL": "info"
        }
      }
    }
  }
}
```

From the repository root:

```sh
opencode mcp list
# ✓ whatsapp  connected
```

The former `server_health` tool was invoked through OpenCode and returned
`{"ok":true,...}`. If you use another directory, either set `cwd` to this
repository or use an absolute script path.

The current grouped API uses `health`, `chats`, `messages`, `contacts`,
`groups`, `search`, `media`, `voice`, `status`, `prepare`, and `execute`.
For supported clients, `execute` requests approval in the client UI. Otherwise
the local CLI approval remains available. Verification in clients other than
OpenCode remains outstanding.

On 2026-12-10, an isolated OpenCode test used the real MCP approval flow with
an in-memory account and fake sender. The user confirmed that they saw and
declined the prompt; execution returned `APPROVAL_REQUIRED` and did not reach
the fake sender. The server now returns a normal, readable declined/cancelled
result instead; MCP integration fixtures verify decline, cancellation, and an
unchecked approval do not dispatch. In a separate synthetic OpenCode test, the
user confirmed explicitly approving the form and the in-memory fake sender
returned `synthetic-dispatch-only`. No WhatsApp message was sent. This does not
verify a live WhatsApp send through the in-app approval path.

## Claude Desktop / Claude Code — not yet verified

A typical stdio entry uses an absolute path because desktop clients do not share
the project working directory:

```json
{
  "mcpServers": {
    "whatsapp": {
      "command": "bun",
      "args": ["run", "/absolute/path/to/whatsapp-mcp/src/index.ts"],
      "env": {
        "LOG_LEVEL": "info",
        "DATA_DIR": "/absolute/path/to/whatsapp-mcp/data"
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

## Codex — example, not yet verified

The following local stdio configuration follows the
[official Codex MCP documentation](https://developers.openai.com/codex/extend/mcp).
Add it to `~/.codex/config.toml`, or to `.codex/config.toml` in a trusted
project. Replace both paths with absolute paths on your machine:

```toml
[mcp_servers.whatsapp]
command = "bun"
args = ["run", "/absolute/path/to/whatsapp-mcp/src/index.ts"]

[mcp_servers.whatsapp.env]
LOG_LEVEL = "info"
DATA_DIR = "/absolute/path/to/whatsapp-mcp/data"
```

Ensure `bun` is on Codex's `PATH`, or use its absolute executable path. Stop
the existing WhatsApp MCP connection owner before starting Codex: this server
supports only one owner at a time. Within Codex, use `/mcp` to inspect the
connection and try the read-only `health` tool. This example has **not**
been tested with Codex in this repository; do not treat it as verified client
compatibility.

## Other stdio clients — not yet verified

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
  stderr. Common causes are a bad `MAX_PAGE_SIZE` value or an
  unwritable data directory.
- **`SQLite FTS5 unavailable`:** the Bun build lacks FTS5; this project requires
  it and will not start.
- **Permission errors on data:** the server creates the data directory with mode
  `0700` and tightens an existing permissive directory.
