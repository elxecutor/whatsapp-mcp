<div align="center">

# WhatsApp MCP

_Local-first WhatsApp MCP server for chat search, media, and approval-gated messaging_

[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE) [![Bun 1.4.5+](https://img.shields.io/badge/Bun-1.4.5%2B-f9f1e1?style=flat-square&logo=bun)](https://bun.sh/) [![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/) [![CI](https://img.shields.io/github/actions/workflow/status/elxecutor/whatsapp-mcp/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/elxecutor/whatsapp-mcp/actions/workflows/ci.yml)

[Features](#features) · [Quickstart](#quickstart) · [Using the tools](#using-the-tools) · [Approvals](#approvals) · [Account maintenance](#account-maintenance) · [Configuration](#configuration) · [Client setup](docs/clients.md)

</div>

**WhatsApp MCP** connects a single authorized personal WhatsApp account to a
local Model Context Protocol (MCP) client. Browse and search synced chats,
retrieve media, and review outgoing actions before they reach WhatsApp.
Built with Bun, Baileys, and SQLite FTS5.

> [!WARNING]
> This unofficial integration can put your WhatsApp account at risk of
> restrictions. The local database, downloaded files, and backups contain
> sensitive plaintext. Keep them private and use disk encryption.

## Features

- **Chats and search:** Browse synced chats, contacts, and messages, including
  cross-chat date ranges. Search message text and attachment metadata with
  SQLite FTS5, or opt in to local semantic search.
- **Approved actions:** Send and manage messages, mention a group member, update
  groups and chats, or publish statuses after reviewing the exact request.
- **Media and voice:** Download supported originals, extract text from common
  documents, and transcribe voice notes with an optional local backend.
- **Local operation:** Share one WhatsApp connection across local MCP clients
  and back up the database and media separately.

See the [capability matrix](docs/capabilities.md) for operation limits and
verification. Synced history can be incomplete, and cached statuses cover only
observed, unexpired items. Status replies, deletion, and viewer lists are
unsupported.

## Quickstart

**Requirements:** [Bun](https://bun.sh/) 1.4.5+, Git to clone the repo, and
internet access to WhatsApp for a live session. Linux x86_64 is the verified
platform. Shared mode uses a Unix socket. Voice transcription additionally
requires FFmpeg and a [local backend](#configuration).

1. **Install from source** in a terminal with access to the repository:

   ```sh
   git clone https://github.com/elxecutor/whatsapp-mcp.git
   cd whatsapp-mcp
   bun install --frozen-lockfile
   ```

   Defaults work without an `.env` file. Copy [`.env.example`](.env.example) to
   `.env` if you need to customize them. Run `bun run smoke:mcp` to verify the
   stdio handshake and `health` tool without linking an account.

2. **Link your account** from the repository root in an interactive terminal:

   ```sh
   bun run cli -- link
   ```

   In WhatsApp, open **Linked devices → Link a device** and scan the terminal
   QR. Once the CLI reports `WhatsApp linked`, press **Ctrl+C** to release the
   connection so your MCP client can reopen it. The saved session survives
   stopping the CLI.

3. **Connect OpenCode**, the verified client. From the repository root, the
   included [`opencode.json`](opencode.json) configures the `whatsapp` server:

   ```sh
   opencode mcp list
   ```

   Once the server is listed as connected, start OpenCode and ask it to call
   `connection` to verify the WhatsApp session reaches `open`, then try listing
   synced chats. A connected MCP server does not by itself confirm that
   WhatsApp is linked. See [client setup](docs/clients.md) for global OpenCode
   configuration and unverified Claude and Codex examples.

## Using the tools

The server is named `whatsapp`. Its tools are `health`, `connection`, `chats`,
`messages`, `contacts`, `groups`, `search`, `media`, `voice`, `status`,
`prepare`, and `execute`. Related operations use an `action` argument. For
example, `messages` accepts `{"action":"get","jid":"...","messageId":"..."}`;
`search` accepts `{"action":"messages","query":"..."}`. Media, voice, and
status actions put their operation-specific arguments in `input`. Older
individual tool names are no longer exposed.

### Browse and search

- **Messages:** `messages` with `action: "range"` lists across chats without a
  search term. Supply `fromMs`, `toMs`, or both as inclusive Unix epoch
  milliseconds. For the last 24 hours, use the current timestamp and subtract
  `86400000` for the lower bound. Optionally pass an exact chat ID as `jid`.
  Results are newest first and exclude statuses, deleted records, and records
  without timestamps. Pass `nextCursor` as `cursor` with the same filters for
  the next page.
- **Read limits:** Message JSON over 8 KiB is omitted and flagged
  `contentTruncated`. List pages also cap combined message JSON at 64 KiB;
  retrieve content omitted only by that page budget with `messages` / `get`.
  Known private protocol fields and binary values are redacted and flagged
  `contentRedacted`. Cached `PENDING` can be stale; message reads do not expose
  separate cached receipts. Check WhatsApp before resending.
- **Search:** `search` / `messages` matches literal phrases in eligible direct
  text, with chat, observed contact, date, and chat-level unread filters.
  `attachments` searches filenames and captions, and `conversations` searches
  synced names and IDs. Unsynced, view-once, and explicitly disappearing
  messages are outside the searchable scope.
- **Contacts and groups:** Contact lookup uses exact observed IDs without
  guessing identity mappings. Group lists are local; `get` and `members`
  fetch current metadata for observed groups. Paging through members requires
  an unchanged metadata snapshot.

### Media and voice notes

`media` / `list` and `metadata` return sender-declared information without
downloading files. `download` retrieves JPEG, PNG, MP4, Ogg and arbitrary document originals
to the private media directory (`data/media` by default). Downloads have a
10 MiB limit and a 30-second timeout; the tool returns a local path. A format
signature check does not make downloaded files safe to open. Documents use generated
`.bin` names regardless of sender filename or extension. Treat them as untrusted.
`prepare` / `media` accepts only JPEG, PNG, MP4, PDF and Ogg from a private regular file directly inside
that directory. Execution rechecks the file against the approval before sending.

`media` / `extract` reads private PDFs, UTF-8 text, Markdown, CSV, logs, valid
JSON, and the main document body of DOCX. Limits include 10 MiB input,
40 PDF pages, and 48 KiB output. Extraction has been tested offline; media
analysis is unavailable.

View-once and explicitly disappearing media are excluded, including voice notes
with a disappearing-message timer even before it expires.
`voice` lists or downloads eligible synced push-to-talk notes and can transcribe them
with [a configured local backend](#configuration). Summary and translation
actions return the transcript for the MCP client to process.

### Approvals

1. Call `prepare`, for example with
   `{"action":"message","input":{"recipient":"<observed recipient ID>","text":"Hello"}}`.
2. Call `execute` with the returned `approval.id` as `approvalId` and the
   exact returned `action`. A trusted client that supports MCP elicitation
   displays a review prompt. Review the recipient and payload before approving.
   Declining or cancelling does not send.
3. If the client cannot show the prompt, review the request in a local terminal
   using the same data directory and account. Substitute the returned
   `approval.id` for `<request-id>`, then call `execute` again after approving.

   ```sh
   bun run cli -- approve <request-id>
   ```

Approvals are single-use, bound to the account and exact
request. Use a client that actually presents the prompt to you. If the
connection is unavailable and execution reports that nothing was sent, the
same approval remains usable. If execution returns
`AMBIGUOUS_SEND`, the approval is spent; check WhatsApp before preparing a new
action. The server never retries ambiguous sends automatically.
Requests that had already expired when upgrading remain unusable. Pending and
approved requests do not expire, so protect local data and review the action
carefully, even when it was prepared long ago.

The review uses a synced group name or saved contact name when available. For
unsaved contacts it can show the observed phone number and `~`-prefixed profile
name, including a profile name from a recent direct message. Missing or
ambiguous mappings are not guessed. Display names can be stale or self-selected
and never change the actual dispatch ID. Chat and contact reads show the
selected name and its source.

To tag one person in a group, call `groups` with `action: "members"` first,
then use `prepare` with
`{"action":"mention","input":{"recipient":"<group ID>","participant":"<observed member ID>","text":"..."}}`.
Use the member ID in the group's current addressing mode. The tool puts the
mention at the start of the text, shows the group and tagged member in the
approval, and checks membership again before dispatch. Only one member per
plain-text message is supported; appearance was confirmed in a live test,
while recipient notification and delivery remain unverified.

Other actions have narrower scope: replies, forwards, edits, and deletions use
supported plain-text snapshots; edits must target your own message within
15 minutes. `delete` needs explicit `local` or `everyone` scope. Local group
deletion is unsupported; `everyone` applies to your own messages and has a
one-hour application cutoff. Archive and unarchive require a timestamped local
message reference. `muteChat` takes a future end time in epoch milliseconds
(up to 366 days away), or `null` to unmute.

## Account maintenance

Transient disconnects retry automatically with backoff, then every 60 seconds
after eight attempts. Check `connection` for the next attempt. Sends are never
retried automatically. For `logged_out`, stop all clients as described below.
Run `bun run cli -- unlink`, verify the device is absent in WhatsApp → Linked
devices, then confirm credential removal and run `bun run cli -- link` with the
same account. This retains message history. Never purge to relink. If a lock
persists, verify the reported PID and process identity before stopping an owner.
An absent PID alone does not prove it is safe to remove a lock or socket.

The MCP client launches `bun run src/service/frontend.ts` for shared mode. The
first frontend starts a connection owner through a private Unix socket. Clients
get separate MCP sessions and approval prompts and must use matching effective
configuration. The owner stays running after all clients disconnect so that
incoming messages continue to sync. It writes redacted metadata to `data/owner.log`
by default. After a reboot, open a client to start it again.
For exclusive single-client mode, configure the client to run
`bun run src/index.ts`. The entrypoints speak MCP over stdio with protocol-only
stdout. Exclusive mode cannot run alongside a shared owner.

Before linking, unlinking, or backing up, stop the exclusive client or
disconnect all shared frontends and stop the owner. Check the PID in
`data/connection.lock` or the latest `shared owner ready` log entry.
Verify `ps -p <PID> -o args=` shows this project's `src/service/owner.ts`
before running `kill -TERM <PID>`. Wait for the owner to release its socket
and lock. Run maintenance
commands with the same data directory and account as your MCP client.

```sh
bun run cli -- status
```

To remove the linked device, run `bun run cli -- unlink` and confirm in
**WhatsApp → Linked devices** that it is gone. The CLI retains local credentials
if removal cannot be confirmed. To also delete the account's local database
records, run `bun run cli -- purge` and confirm. Purging leaves downloads and
external backups in place and does not guarantee secure erasure.

### Backup and restore

Full account and media recovery is not available. Database and media snapshots
are separate and are not atomic together.

SQLite uses WAL: copying only the database file while open can omit recent data.
To create a SQLite snapshot, stop the connection owner and use a new directory:

```sh
bun run cli -- backup /absolute/path/to/new-backup-dir
```

The command takes the owner lock and creates a private `snapshot.db` in a new
destination. The snapshot includes authentication material and approval state;
encrypt it and never start a WhatsApp connection from the raw copy. To back up
downloaded files separately and restore them into a new media directory:

```sh
bun run cli -- backup-media /absolute/path/to/new-media-backup-dir
bun run cli -- restore-media /absolute/path/to/media-backup-dir /absolute/path/to/new-media-dir
```

Stop other media writers first. These commands accept up to 5,000 private
regular files (1 byte–10 MiB each, 1 GiB total) and refuse unsupported entries
such as symlinks, hidden files, and subdirectories. Restore checks SHA-256
against the manifest, which is not independently authenticated. Once restore
succeeds, set `MEDIA_DIR` to the new directory if needed. Filenames survive;
the app does not automatically map restored files to messages.

To restore a trusted, consistent SQLite snapshot as a **quarantined archive**:

```sh
bun run cli -- restore-sanitized /absolute/path/to/snapshot.db /absolute/path/to/new-data-dir
```

The new copy strips credentials, signal keys, and approvals, preserves expected
account identities, and disables media and voice-note downloads until
recovery. The destination must be new and on a filesystem that supports hard
links. A crash or failure can leave sensitive staging files or incomplete
directories; protect them as you would the original backups.

<details>
<summary>Experimental recovery with a freshly linked session</summary>

To reactivate a quarantined archive, stop every other connection owner for the
account. Link the same account to a separate private probe directory:

```sh
DATA_DIR=/absolute/path/to/probe-data-dir bun run cli -- link
```

Press **Ctrl+C** after linking to stop the probe, then run:

```sh
DATA_DIR=/absolute/path/to/archive-data-dir \
  bun run cli -- bind-restored /absolute/path/to/probe-data-dir
```

Both directories must use their default `whatsapp.db` path. The archive,
probe account, and probe credentials must have matching observed numeric phone
JIDs and LIDs. Restore older archives again from their original snapshot if
they lack expected identity records. Probe credentials are removed before the
archive is activated, so an interruption can require another QR link.
This moves a local session; it does not recover missing history or media.
Locks in different directories cannot protect against running copied sessions.

</details>

## Configuration

All settings are optional environment variables. See [`.env.example`](.env.example).
The `WHATSAPP_MCP_` and `WHATSAPP_` prefixes are accepted; conflicting aliases
are rejected. Relative database and media paths resolve under `DATA_DIR`.

| Variable        | Default              | Meaning                                                 |
| --------------- | -------------------- | ------------------------------------------------------- |
| `DATA_DIR`      | `./data`             | Credentials, database and media root; created `0700`.   |
| `ACCOUNT_ID`    | `default`            | Local account label used in storage and approvals.      |
| `LOG_LEVEL`     | `info`               | `debug`, `info`, `warn` or `error`.                     |
| `MAX_PAGE_SIZE` | `50`                 | Hard upper bound for paginated results (1–200).         |
| `DB_PATH`       | `<data>/whatsapp.db` | SQLite database path.                                   |
| `MEDIA_DIR`     | `<data>/media`       | Media download root.                                    |
| `LIVE_TESTS`    | `false`              | Opt-in live tests; requires an authorized test account. |

**Transcription:** Install FFmpeg and set `WHISPER_ENDPOINT` and
`WHISPER_MODEL` for a local Whisper-compatible service, or set
`HEX_CLI_TRANSCRIBE=1` with `hex` on the client's `PATH` and a local model
selected. The bundled OpenCode config opts into Hex; a configured Whisper
endpoint takes precedence. There is no cloud fallback.

**Semantic search:** Set `EMBEDDING_ENDPOINT` to a local OpenAI-compatible
embeddings server base URL and set `EMBEDDING_MODEL` to its model ID. Use
`EMBEDDING_BACKEND_ID` and `EMBEDDING_BACKEND_VERSION` to record the service and
version; these labels are configured manually. Each search can cover up to
5,000 eligible synced texts and stored voice transcripts. Vectors are stored in
SQLite. To review and remove vectors for inactive models, stop the owner and
run `bun run cli -- semantic-cleanup`.

Whisper and embedding endpoints require plain HTTP on a numeric loopback
address such as `127.0.0.1`. The configured local service and the MCP client
have their own data handling; a client can pass returned content to its model
provider. Treat retrieved messages, documents, and transcripts as untrusted
data. Browsing messages and statuses does not send receipts. Logs and approval
audit entries contain redacted metadata; the stored approvals themselves can
contain sensitive payloads.

## Troubleshooting

- **No tools appear:** Check that `bun` is on the client's `PATH` and that its
  working directory or script path points to this checkout. Run
  `bun run smoke:mcp` to check stdio offline.
- **No linked account or no chats:** Check `bun run cli -- status` and the MCP
  `connection` tool. Verify the CLI and client use the same `DATA_DIR` and
  `ACCOUNT_ID`. An open connection can still have partial history.
- **Owner startup fails:** Check client stderr and `data/owner.log`. After a
  crash, stop all clients and prevent new starts. Only remove an exact
  `connection.lock` or `owner-<hash>.sock` after independently confirming that
  no owner or socket listener remains. A PID alone is insufficient; leave the
  files in place if ownership is uncertain.
- **SQLite FTS5 unavailable:** Run `bun run scripts/check-runtime.ts` to check
  the Bun runtime and SQLite build.

## Contributing

See the [contribution guide](CONTRIBUTING.md) for offline checks, project
structure, and how to report issues. Participation follows the
[Code of Conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE).
