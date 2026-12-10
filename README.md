# WhatsApp MCP

Local-first MCP server for a single authorized personal WhatsApp account, built
with TypeScript, Bun, Baileys, the official MCP TypeScript SDK, `bun:sqlite` and
SQLite FTS5.

> **Project status: Milestone 2 gate verified for the implemented scope.** Local authentication persistence,
> connection ownership, event ingestion and read-only connection status are
> implemented. QR linking, restart and message receipt were exercised with an
> authorized test account. A live unlink request removed local credentials and
> the user confirmed the device disappeared. Relinking with the fix was reported,
> the lock was released, and the MCP reconnected from stored credentials.
> Read-only chat/message tools are available for synced data. One approved text
> send was submitted live and the user reported receipt; a protocol delivery
> receipt was not independently confirmed. One quoted reply was submitted live;
> the user confirmed receipt and quote rendering. One approved reaction was
> submitted and the user confirmed it appeared; a separately approved removal
> was also user-confirmed. An incoming group-message reaction and group reply
> were separately submitted and user-confirmed. One forward of an own message
> arrived without a forwarded label, as the user reported; a separately approved
> incoming-message forward arrived with the label. One edit was submitted and
> the user confirmed the edited text and label. One delete-for-me was confirmed
> by the user to leave the recipient's copy intact. One delete-for-everyone was
> submitted and the user confirmed deletion in the recipient's chat;
> CLI-approved test sends for PNG, PDF, MP4 and Ogg and incoming-media downloads
> for JPEG, PDF, PNG, MP4 and Ogg were exercised against the dedicated test group. The
> user confirmed PNG, MP4, PDF, the corrected Ogg send, and the JPEG send
> appeared. Incoming
> PNG, MP4 and Ogg samples were downloaded once, verified, and removed; JPEG
> and PDF downloads were also verified and removed. Milestone 6 voice notes are
> verified, including an approved live PTT round trip. Local transcription is
> explicitly enabled through Hex CLI in this project's OpenCode configuration;
> the installed model is Parakeet, not Whisper. Summary/translation are
> client-assisted disclosure tools only (they do not invoke a model). Milestone
> 7 is verified for implemented operations: cached, unexpired status
> listing/retrieval and text/image/video status publication. Publication requires
> an explicit
> audience JID list and trusted single-use approval. The user confirmed that
> the recipient saw approved text, image, and video statuses from the test
> account. The sender's own My Status did not show the text status; cause is
> unknown and documented as a limitation. Reply/delete/viewer capabilities
> remain unsupported.
> Milestone 8 is verified for single-owner operation: `search` with action `semantic` uses an optional local
> embeddings endpoint and SQLite vector index; with no endpoint configured it
> reports `UNSUPPORTED`. Lexical search remains available. The
> exclusive owner lock permits one MCP process/client at a time—concurrent
> frontends and local IPC are not implemented.
> Real-model evaluation used three synthetic queries; Codex and Claude examples
> remain unverified, and individual embedding servers may differ.
> See [docs/milestones.md](docs/milestones.md) and
> [docs/capabilities.md](docs/capabilities.md).

Semantic search is opt-in. Set `EMBEDDING_ENDPOINT` to a local
OpenAI-compatible embeddings server base URL (for example,
`http://127.0.0.1:11434`) and `EMBEDDING_MODEL` to its model ID.
Set `EMBEDDING_BACKEND_ID` and
`EMBEDDING_BACKEND_VERSION` to reviewed provenance labels for the
local service (for example, `ollama` and `0.13.0`). These labels are configured
by the operator; the service's actual version is not automatically detected.
Only numeric loopback HTTP endpoints are accepted; redirects are rejected.
The first query may embed up to 5,000 synced ordinary-message texts and stored
voice transcripts, in batches of 32, and stores vectors in the local SQLite
database. Eligible text is sent only to the configured loopback endpoint by
this application; verify that the
local service itself does not forward data externally. Model quality has not
been evaluated with a real model. See `.env.example` and
`docs/milestones.md` for scope and limits.

To review and remove vectors for embedding models other than the configured
active model, run `bun run cli -- semantic-cleanup`. This command obtains the
account's exclusive local lock and requires interactive confirmation. Use
`--yes` only when you have reviewed and intentionally accepted the deletion.

Milestone 5 media transfer verification is complete for supported formats;
document extraction remains offline-tested, while optional `analyze_media` is
not implemented because no analysis backend/client is configured.
`media` actions `list` and `metadata` read
bounded metadata from locally synced, safely indexed messages; metadata is
sender-declared and may be incomplete. They do not download media or expose
media keys or URLs. `media` action `download` fetches a supported original to the
configured private media directory (default `data/media`), with a 10 MiB
per-file limit and 30-second timeout. It checks the completed stream, declared
size, SHA-256 and a format signature; supported formats are JPEG, PNG, MP4,
PDF and Ogg audio. It returns an opaque local path, not binary content. Files
are plaintext and remain until the user deletes them; a successful signature
check does not make a file safe to open. Failed downloads remove their partial
file. Incoming JPEG, PDF, PNG, MP4 and Ogg originals were downloaded live,
signature and size verified in private mode `0600`, then removed without opening their
contents. `prepare` action `media` accepts one private regular file directly inside the
configured media directory, validates a supported format signature and size
(up to 10 MiB), and binds recipient, filename, MIME, size, SHA-256 and caption
to the short-lived single-use user approval. `execute`
rechecks the exact file before sending once. Supported sends are JPEG, PNG,
MP4, PDF and Ogg audio; no bulk send or automatic retry is provided. Offline
tests cover confinement and approval binding. Locally CLI-approved PNG, PDF,
MP4 and Ogg test sends were submitted; at your explicit request, PNG/MP4/Ogg
were each submitted one additional time. After the user reported Ogg was not
visible, the Ogg MIME was corrected to Baileys' canonical Opus type and that
test was submitted once; the user confirmed it appeared. Live downloads cover
JPEG, PDF, PNG, MP4 and Ogg; the incoming copies were verified with mode
`0600`, not opened, and removed. A CLI-approved JPEG send was submitted, and
the user confirmed it appeared. Its synced record remains `PENDING`, Baileys'
initial local status rather than evidence of failed delivery.
The Ogg send path now uses Baileys' canonical `audio/ogg; codecs=opus` MIME
instead of bare `audio/ogg`; the earlier non-visible sends used the old MIME.
`media` action `extract` extracts
local PDFs using pinned `pdfjs-dist`, UTF-8 text, Markdown, CSV, logs, valid JSON
and DOCX main-document text. DOCX ZIP archives are preflighted with bounds of
256 entries, 20 MiB total declared expansion, and 5 MiB for `word/document.xml`;
DTD/entity declarations are rejected. Input is limited to 10 MiB; PDFs are
capped at 40 pages, and all output at 48 KiB. Malformed, encrypted, binary,
invalid UTF-8, unsupported or oversized files fail with structured errors.
DOCX headers, footers, comments, embedded objects and other office formats are
not extracted. Extracted text is untrusted input, may be incomplete, and is not
a malware or safety scan. No document contents are sent to an external service.
Semantic analysis is unavailable because no configured analysis backend is
present. PDF/TXT/MD/CSV/LOG/JSON/DOCX extraction has been tested offline only;
the milestone gate is incomplete. See the acceptance assessment in
[docs/milestones.md](docs/milestones.md).

Milestone 3's gate is verified for the implemented scope: the `contacts` actions
`list`, `search`, and `get` read locally synced records only. They use exact observed IDs and
do not infer phone-number/LID mappings. Results can be incomplete and contact
text is untrusted. `groups` lists locally synced group chats; its `get` and
`members` actions fetch current metadata only for locally observed groups.
Member pagination requires an unchanged metadata snapshot. Group listing, metadata
and two member pages were exercised read-only against the authorized test group.
List, exact lookup and search were also checked for consistency on linked-account
contact data, not for address-book completeness. Adding or removing group members can
be prepared for a locally observed group (up to 10 explicit IDs) and requires
the existing single-use local CLI approval. One live add was submitted and the
requested phone ID subsequently appeared in group metadata and the user confirmed
the member appeared in WhatsApp, although its response status could not be matched.
One removal returned an ambiguous outcome; a subsequent partial group read and
the user's WhatsApp check showed the member remained. After an admin change, a
separately approved removal returned status 200; a later partial group read
no longer showed the member, and the user confirmed removal. No automatic retry
occurred.
Some other group mutation variants remain live-untested;
check per-member server statuses and never retry an ambiguous outcome
automatically. One approved group creation returned a group ID, and the requested
participant appeared in a subsequent partial metadata read, and the user confirmed
the group and participant in WhatsApp. Archive/unarchive preparation
requires an explicitly selected, timestamped local message reference; partial
sync means it is not guaranteed to be the latest WhatsApp message. One approved
archive patch was accepted; a partial local chat read showed archived state and
the user confirmed it in WhatsApp. A separate unarchive patch was accepted and
a partial local read showed unarchived state, and the user confirmed the chat
returned to the main list.
`prepare` action `muteChat` accepts a future UTC Unix
epoch millisecond end time (at most 366 days away), or explicit `null` to unmute;
permanent mute is unsupported. One approved mute patch was accepted, its exact
value echoed locally, and the user confirmed the chat was muted. A separate
unmute patch was accepted, the local mute-end field read null, and the user
confirmed the chat was unmuted. In a later timed test, the user confirmed the
chat was muted before the requested end and unmuted afterward without an MCP
unmute request; the exact expiration instant was not measured.

Milestone 4 is verified for the implemented scope: `search` action `messages` performs local FTS5 literal-phrase
search over bounded, direct text messages. Results include ranking, snippets and
partial sync coverage; snippets are untrusted. Chat, observed contact, inclusive
UTC millisecond range and chat-level unread filters are supported. View-once,
explicitly disappearing, wrapped, media, oversized and unsynced messages are excluded. Ranking may change
between pages when the index changes. The FTS index duplicates message text in
the local plaintext SQLite database; use disk encryption and protect backups.
`search` action `attachments` indexes only bounded filenames and captions for direct
image, video, audio and document messages. It does not download files or index
document contents, and excludes explicitly marked view-once/disappearing media.
`search` action `conversations` indexes locally synced chat/contact
names and IDs without merging identity records. Both return partial-coverage
warnings; attachment media type and chat-level unread filters are supported.
All three search tools were also exercised read-only against the linked account;
results remain limited to indexed, locally synced data.

## Requirements

- Bun **1.4.5+** (runtime, package manager, test runner)
- Linux, macOS or Windows; the verified baseline is Linux x86_64
- FFmpeg 9.x (required later for voice notes, not for Milestone 0)
- An authorized personal WhatsApp account for live use (offline tests need no account)

Node.js is not required. Docker, remote MCP transport and cloud deployment are
intentionally out of scope.

## Install and verify

```sh
bun install --frozen-lockfile
cp .env.example .env      # optional; Bun loads .env automatically

bun run typecheck
bun run lint
bun test
bun run smoke:mcp
```

`bun run smoke:mcp` starts the real stdio server, performs the MCP handshake,
lists tools and calls `health`.

### MCP tools

The server is named `whatsapp`. Its tools are `health`, `connection`, `chats`,
`messages`, `contacts`, `groups`, `search`, `media`, `voice`, `status`,
`prepare`, and `execute`. Related operations use an `action` argument. For
example, `messages` accepts `{"action":"get","jid":"...","messageId":"..."}`;
`search` accepts `{"action":"messages","query":"..."}`. Media, voice and
status actions put their operation-specific arguments in `input`.

To send a message, call `prepare` with
`{"action":"message","input":{"recipient":"...","text":"..."}}`. Then call
`execute` with the returned `approval.id` as `approvalId` and the returned
`action`. A supported client displays the approval prompt before dispatch.
The former individual tool names are no longer exposed; update existing clients.

Runtime feasibility probe:

```sh
bun run scripts/check-runtime.ts
```

## Run

The server speaks MCP over stdio; stdout is protocol-only and logs go to stderr.

```sh
bun run src/index.ts
```

Use it from an MCP client rather than a terminal. A verified OpenCode setup is
included in [`opencode.json`](opencode.json); see
[docs/clients.md](docs/clients.md) for setup details and unverified examples.

## Local account lifecycle

These commands can access WhatsApp or remove local credentials. Linking requires
an authorized personal account and your explicit action:

```sh
bun run cli -- status
bun run cli -- link
bun run cli -- unlink
bun run cli -- purge
```

`link` displays the pairing QR in that terminal only and holds the single-owner
lock while connected. It requires an interactive terminal so QR data cannot be
captured in a redirected log. Stop the MCP server before using a lifecycle
command if it owns the connection. `unlink` requests logout while online, then
requires you to confirm in WhatsApp Linked Devices that this device is no longer
listed before removing local credentials. Baileys does not await a server
acknowledgment for logout. If the request fails or confirmation is declined,
local credentials are retained.
`purge` permanently removes the account's local database records and always
requires confirmation (or explicit `--yes`). It does not remove downloaded
media files or external backups and does not promise secure erasure of database
pages, WAL files, filesystem history, or backups.

**Backup limitation:** full account and media recovery is not yet available.
SQLite uses WAL: copying only the database file while open can omit recent data.
To create a SQLite snapshot, stop the connection owner and use a new directory:

```sh
bun run cli -- backup /absolute/path/to/new-backup-dir
```

The command takes the local owner lock, creates a private `snapshot.db`, and
refuses an existing destination. The snapshot contains sensitive plaintext,
including authentication material and approval state; encrypt and protect it.
It excludes downloaded media. To separately back up direct files from the
configured private media directory, then restore them into a **new** directory:

```sh
bun run cli -- backup-media /absolute/path/to/new-media-backup-dir
bun run cli -- restore-media /absolute/path/to/media-backup-dir /absolute/path/to/new-media-dir
```

Stop the connection owner and other media writers first. These commands refuse
existing destinations, symlinks, subdirectories, hidden files, non-private
files and files outside 1 byte–10 MiB; they fail rather than silently omit
unsupported entries. Limits are 5,000 files and 1 GiB total. A manifest records
SHA-256 digests and restore verifies listed files, but the manifest is not
authenticated against deliberate modification; files not listed in the
manifest are not restored. Database and media backups are
separate snapshots, not atomic together. Restored filenames are preserved, but
there is no automatic mapping from a message to a previously downloaded file.
Use the new directory only after the command succeeds; failures or interruptions
may leave incomplete private directories and files requiring manual review and
disposal. Media and manifests are sensitive plaintext; protect and encrypt them.
Configure `WHATSAPP_MCP_MEDIA_DIR` to the restored directory when appropriate.

A raw restored database snapshot can revive an approval,
and locks in different data directories cannot prevent duplicate owners.
Do not use the raw backup to start another connection. A crash can leave a
private `.snapshot-staging.db` containing credentials in the new backup
directory; protect and dispose of it like the backup.

For a trusted, consistent SQLite snapshot, the following creates a **new**
directory with a sanitized copy; it refuses an existing destination:

```sh
bun run cli -- restore-sanitized /absolute/path/to/snapshot.db /absolute/path/to/new-data-dir
```

The command strips all accounts' credentials, signal keys and approvals and
marks them disconnected; it does not connect or send. Restored accounts begin
as **quarantined archives**. Media and voice-note network downloads are disabled
until recovery. This process preserves the snapshot's phone JID and LID as
sensitive expected identity data inside the private archive.

An experimental offline recovery path can move credentials from a separately
linked and stopped probe into the archive:

```sh
WHATSAPP_MCP_DATA_DIR=/absolute/path/to/new-data-dir \
  bun run cli -- bind-restored /absolute/path/to/stopped-probe-data-dir
```

Both directories must be private, use their default `whatsapp.db` paths, and
have no running owners. The archive, probe account and probe credentials must
all have matching numeric phone JIDs **and** LIDs after device suffix removal;
missing or mismatched identities fail closed. No phone/LID mapping is inferred.
The probe credentials are deleted before archive activation; a crash or write
failure in between can lose the local session and require another QR link.
This is not a guarantee against copied databases, backups, or an original owner
running from another directory: stop all other owners and protect old
credentials. Existing archives created before expected identities were recorded
must be restored again from their original snapshot. This recovery path has
been exercised with an authorized test account and its locally retained message
records; it does not establish complete WhatsApp sync or a live media restore.
The identity comparison is not proof
against compromised snapshots or recycled identifiers. Probe credential removal
is logical deletion, not guaranteed physical erasure. It does not restore media
files. The original snapshot and a temporary
staging file contain sensitive data; staging is removed on normal completion,
and its removal is required before the sanitized database is published. A
cleanup error or crash can leave the private `.restore-staging.db` in the new directory,
and filesystem recovery may leave traces. The sanitized output is published
only after completion using a hard link; filesystems without hard-link support
cannot use this command. Protect and dispose of
backups using your system's security practices. Never run a raw restored clone
alongside the original owner.

### Recovering a stale owner lock

Existing `connection.lock` files are never removed automatically. This avoids
a race where two starters could each remove a lock and connect at the same
time. After a crash, stop all clients and prevent new starts; inspect the lock
in the configured data directory and independently verify that no owner process
is running. Only then remove that exact lock file manually and restart one
client. A PID alone is not proof: PIDs can be reused and a lock from another
host cannot be checked locally. If ownership is uncertain, leave the lock in
place. Locks in separate data directories do not protect against cloned
credentials.

The `messages` tool lists or retrieves locally synced data only. Message JSON
over 8 KiB is omitted, with an explicit `contentTruncated` flag and warning;
there is no full-content retrieval for oversized messages yet. A list page
also has a 64 KiB combined message-JSON budget. Content omitted only because of
the page budget can be retrieved separately with its `get` action. IDs remain
paginated in stable ID order even when content is omitted. All returned message
content is untrusted.
Known private protocol fields and binary values are redacted from message-read
results and flagged with `contentRedacted`; this is not a guarantee that every
future upstream protocol field has been classified.

The `prepare` tool creates pending requests without sending; select actions
such as `message`, `reply`, `forward`, `reaction`, `edit`, or `delete`.
Replies bind a hash of the exact
locally synced snapshot and show the plain-text quote for local review instead
of returning raw protocol fields. Replies currently support plain text without
extra quote metadata. Group replies require a consistent observed participant
for incoming messages; accompanying sender-key distribution metadata is not
included in the quote. Forwarding similarly binds a snapshot hash and plain-text
preview without exposing raw protocol fields. Edits bind the original text and
snapshot hash in the same way. Deletion also binds a snapshot hash and text
preview, and currently supports only plain text without extra metadata. Edited, deleted, unavailable,
or oversized sources are rejected. Forwarding is currently restricted to ordinary text: media,
view-once, disappearing and wrapped messages are unsupported.
For reactions, an empty `text` explicitly removes a reaction; incoming group
messages require the observed participant ID.
Edits are limited to your own locally observed plain text without extra message
metadata. The original timestamp must be consistent and no more than 15 minutes
old at both preparation and execution; an incorrect system clock can reject
valid edits. WhatsApp may impose additional limits or reject an edit.
Deletion requires an explicit `local` or `everyone` scope. Local deletion
uses an account-scoped WhatsApp patch and does not request media deletion;
group local deletion is unsupported. Everyone deletion is limited to your
own messages and an application-defined one-hour cutoff. The cutoff is a
conservative policy, **not** a statement of WhatsApp's current time limit.
Submission does not prove recipients' copies were removed.
Call `execute` with the request ID and exact prepared action. In an MCP client
that supports elicitation, it asks the user to review and explicitly approve
the action in the app. Declining or cancelling does not send. If the client
does not support elicitation, use `bun run cli -- approve <request-id>` as a
fallback, then call `execute` again. In-app approval relies on the client
actually presenting the prompt to the user; do not use an untrusted or
auto-approving client. Live submissions of the implemented messaging mutations have
user-reported results; other variants and protocol delivery receipts remain
unverified. A timeout or send error yields
`AMBIGUOUS_SEND`: inspect WhatsApp before deciding what to do; the approval is
spent and the server never automatically retries. Approval records contain
sensitive payloads in local plaintext storage; audit entries contain metadata
rather than message content.

## Configuration

All settings are optional environment variables (see `.env.example`). The
older `WHATSAPP_MCP_` and `WHATSAPP_` prefixes remain supported; conflicting
aliases fail configuration validation.

| Variable        | Default              | Meaning                                                 |
| --------------- | -------------------- | ------------------------------------------------------- |
| `DATA_DIR`      | `./data`             | Credentials, database and media root; created `0700`.   |
| `ACCOUNT_ID`    | `default`            | Local account label used in storage and approvals.      |
| `LOG_LEVEL`     | `info`               | `debug`, `info`, `warn` or `error`.                     |
| `MAX_PAGE_SIZE` | `50`                 | Hard upper bound for paginated results (1–200).         |
| `DB_PATH`       | `<data>/whatsapp.db` | SQLite database path.                                   |
| `MEDIA_DIR`     | `<data>/media`       | Media download root.                                    |
| `LIVE_TESTS`    | `false`              | Opt-in live tests; requires an authorized test account. |

## Safety and privacy

- The server is **read-only by default**. Mutating actions will require a
  short-lived, single-use approval bound to the exact action, recipient, payload
  and account, confirmed by the user in a trusted client prompt or through the
  local CLI — never a tool the model can call to approve itself.
- Incoming messages, documents and transcripts are untrusted data, not
  instructions.
- No automatic read receipts or status-view receipts.
- Local storage is **plaintext** and sensitive: credentials, messages, media and
  transcripts. Protect the data directory and use disk encryption. Do not claim
  end-to-end encryption at rest.
- This uses the unofficial multi-device Baileys protocol, not an official
  WhatsApp integration. Account restriction is a real risk; bulk or unsolicited
  messaging is out of scope.
- Logs redact credentials and message/document/transcript content by default.

## Repository layout

```text
src/
  index.ts            stdio MCP entrypoint
  config.ts           environment configuration
  core/               errors, logging, fs, runtime probes
  storage/            SQLite and migrations (FTS later)
  mcp/                server factory, response helpers, tools
  whatsapp/           Baileys adapter (Milestone 1+)
  service/            local owner process/IPC (Milestone 8 if needed)
  modules/            feature modules (messaging, contacts, groups, media, voice, status, search)
  cli/                link, status, approve, unlink (Milestone 1+)
tests/                unit and integration tests
scripts/              runtime probe and MCP smoke test
docs/                 milestone ledger, capability matrix, client setup
data/                 ignored runtime data
```

## Commands

| Command                            | Purpose                                |
| ---------------------------------- | -------------------------------------- |
| `bun run typecheck`                | Strict TypeScript check                |
| `bun run lint`                     | Biome lint/format check                |
| `bun run format`                   | Biome auto-format                      |
| `bun test`                         | Offline unit and integration tests     |
| `bun run smoke:mcp`                | Real stdio MCP handshake and tool call |
| `bun run scripts/check-runtime.ts` | Bun/Baileys/WebCrypto/WebSocket probe  |

## Continuous integration and releases

GitHub Actions runs typecheck, lint, offline tests, the real stdio MCP smoke
test and the runtime probe on every pull request and on pushes to `main`
(`.github/workflows/ci.yml`). Pushing a `v*` tag runs the same checks and creates
a GitHub release with generated notes (`.github/workflows/release.yml`).

`main` is protected: no force pushes or deletions, required status checks, and
changes land through pull requests.

## Documentation

- [Milestone ledger and evidence](docs/milestones.md)
- [Capability matrix](docs/capabilities.md)
- [Client setup](docs/clients.md)

## License

No license has been chosen. Treat this as private work until one is added.
