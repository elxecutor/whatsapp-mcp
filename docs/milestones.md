# Milestone ledger

## Group mentions — in progress (2026-12-12)

Plan: prepare a single-member group mention using observed group metadata,
bind its exact group, member, observed phone mapping and text to a trusted
approval, test it offline, then perform the requested live test only after
approval. The pinned Baileys 7.1.1 `mentions` field produces
`contextInfo.mentionedJid` in an offline encoding fixture. `prepare` action
`mention` validates the member against the group's current addressing mode
and rechecks the group subject and observed phone mapping before dispatch.
The approval review uses readable names and a phone-number qualifier; no
internal IDs appear in its ordinary identity fields. Dispatch spends approval
once and never retries an ambiguous result.

Offline unit tests cover exact payload binding, missing or changed membership,
unknown addressing mode, ambiguous sends and replay. An in-memory MCP client
fixture checks the approval prompt, a tampered participant, decline, dispatch
and replay. A lifecycle fixture checks the adapter call. `bun run test:offline`
passed 281 tests with 2 skipped; `bun run typecheck` and `bun run smoke:mcp`
passed; `bun run lint` passed. Preparation alone never sends.

On 2026-12-12, after permission to restart the shared owner and a separate
trusted approval, one mention test was submitted to the user-selected group
member. The audit recorded prepared, approved, consumed, submitted, in that
order. The locally cached outgoing message contains exactly that member in
`contextInfo.mentionedJid`. The user confirmed the tag appeared correctly for
the selected person. Its cached status was pending when checked; recipient
notification and delivery remain unverified. It was not retried.

## Send approval review and recipient names — in progress (2026-12-11)

Plan: investigate approval and dispatch without sending, improve the human
review, and test the exact-action gate and synced name selection offline.
The in-app and CLI reviews show readable content, the saved contact name,
unverified profile name, group name, or an observed phone number. At the user's
request, internal WhatsApp and linked-account IDs no longer appear in the normal
review. Unknown identities are labelled as such; names may be duplicated or
stale. The exact account and recipient remain bound internally. Unicode text
remains readable while control and bidirectional characters are escaped.
Contact and chat reads use the same bounded, account-scoped lookup; only
explicitly observed, unambiguous aliases are used.
For a direct chat with no contact profile, a bounded scan of recent cached
incoming messages can supply an unverified sender profile name.

On 2026-12-11, read-only inspection found that an explicitly linked saved
contact's phone record and LID record displayed different names: the latter's
masked-number placeholder hid the saved name. Name resolution now prefers a
real saved name over such placeholders, follows only unambiguous recorded
identity mappings, and displays unsaved profiles with a `~` prefix in approvals,
contact reads and chat reads. Synced names and profiles may still be stale, and
duplicate saved names must not be used to guess a recipient.
After this correction, `bun run test:offline` passed 271 tests with 2 skipped;
typecheck, lint and MCP smoke also passed. The shared owner was restarted, and
read-only MCP checks confirmed the linked saved-contact records now show their
saved names. The unsaved-profile presentation was verified with offline fixtures;
current profile names still depend on WhatsApp sync.

The user subsequently requested both the number and `~` profile name for
unsaved contacts. Approval reviews now show both when the number is directly
observed or unambiguously linked. Missing or conflicting mappings are labelled
unavailable; saved contacts still use their saved names.
`bun run test:offline` passed 272 tests with 2 skipped; typecheck, lint and
MCP smoke passed. The owner was restarted and the read-only connection check
reported `open`. The updated display was verified offline; no message was sent.

An execution is now checked against the prepared action before prompting, then
checked again when consuming approval. The unavailable-connection error states
that dispatch did not occur. Offline MCP fixtures cover mismatch before prompt,
disconnection, one approved fake dispatch and replay rejection. These tests do
not verify WhatsApp delivery or a live send after this change. The cause of an
earlier approved but unconsumed request is not established by the audit alone.
`bun run test:offline` passed 265 tests with 2 skipped; `bun run typecheck`,
`bun run lint` and `bun run smoke:mcp` passed. With the user's permission the
shared owner was restarted, both OpenCode clients reconnected, and a read-only
connection check reported `open`. A read-only lookup of the user's example
group returned a synced group name. No live message was sent during this work,
and the updated approval form has not yet been verified in the OpenCode UI.
After the subsequent change to hide IDs, `bun run test:offline` passed 267 tests
with 2 skipped; `bun run typecheck`, `bun run lint`, and `bun run smoke:mcp`
passed. The shared owner was restarted and a read-only connection check reported
`open`. The final prompt layout has not yet been confirmed in the OpenCode UI.
For the user's previously sent example, a matching cached message remained
`PENDING` despite separate stored delivery and read receipts. Message reads do
not yet expose those receipts; the cached status alone cannot establish failure.

## Cross-chat message date range — in progress (2026-12-10)

Added the read-only `messages` action `range` for cross-chat date-only listing,
with inclusive epoch-millisecond bounds, optional exact chat filter, chronological
cursor pagination and existing redaction, size bounds and sync warnings.
Status updates, tombstones and rows without timestamps are excluded; other
non-text records may be returned. Migration 13 adds an account/time index.
Offline unit and MCP tests cover boundaries, ties, cursor binding, upgrades,
redaction and existing reads. On 2026-12-10, the running OpenCode MCP returned
two successive read-only range pages of two records each from the linked local
account, with a cursor and `partial: true`; its connection status was `open`.
No read receipts or WhatsApp mutations were requested.

## Concurrent local clients — in progress (2026-12-10)

The user requested simultaneous sessions after the original single-client
Milestone 8 scope was verified. A local Unix-socket owner and stdio frontends
now share one WhatsApp lifecycle and repository while keeping a separate MCP
server, capabilities and approval-prompt channel per client. The existing
exclusive WhatsApp lock remains in force. The socket is inside the private data
directory, uses mode `0600`, and is not automatically removed when already
present. The owner exits 60 seconds after its last frontend disconnects.

Offline `tests/integration/shared-owner.test.ts` checks automatic concurrent
startup, duplicate-owner rejection, concurrent MCP tool calls, approval prompt
isolation and one client continuing after another disconnects.
`tests/integration/local-socket.test.ts` checks permissions and path rejection.
On 2026-12-10, OpenCode reported WhatsApp connected in both the project and home
directories while multiple frontend processes shared one owner. Two simultaneous
MCP clients independently queried connection status and both reported `open`.
These were read-only checks; live approval and dispatch through the shared owner
remain unverified, and no live mutations were performed.

The older Milestone 8 single-client notes below describe the scope selected at
that time and are superseded for local multi-client operation by this section.

Status values: **not started**, **in progress**, **blocked**, **verified**.
A milestone is verified only when its gate is met on the stated runtime. Live
WhatsApp gates remain pending until an authorized secondary account exists.

Runtime baseline: Linux x86_64, Bun 1.4.5, FFmpeg 9.1, git 2.56.1.

Pinned dependencies:

| Package                     | Version                      |
| --------------------------- | ---------------------------- |
| `@whiskeysockets/baileys`   | 7.1.1 (published 2026-12-07) |
| `@modelcontextprotocol/sdk` | 1.32.2                       |
| `zod`                       | 4.6.7                        |
| `typescript`                | 7.0.2                        |
| `@types/bun`                | 1.4.5                        |
| `@biomejs/biome`            | 2.6.10                       |

---

## Milestone 0 — P0: feasibility and foundation — **verified**

Dependencies: none.

### Scope delivered

- Bun project initialized with `bun.lock`, strict TypeScript, Biome lint/format.
- Configuration loader with env validation and documented defaults.
- Structured error taxonomy and JSON-serializable error payloads.
- Stderr-only structured logger with recursive redaction of credentials and
  message/document/transcript content; stdout remains protocol-only.
- Private data directory creation/enforcement (mode `0700`).
- SQLite foundation using `bun:sqlite`; FTS5 probe; WAL/foreign-key setup.
- MCP stdio server with one read-only smoke tool, `server_health`.
- Official MCP SDK client smoke script and integration test.
- Baileys import/runtime probe on the actual Bun/OS combination.
- Capability matrix researched against Baileys 7.1.1.

### Gate evidence

Commands run from the repository root:

```text
bun install
  -> 156 packages installed, bun.lock written
  -> 2 lifecycle scripts blocked (Baileys engine check, protobufjs postinstall);
     both are advisory and irrelevant to Bun execution (inspected)

bun run typecheck
  -> tsc 7.0.2, no errors

bun run lint
  -> biome 2.6.10, no errors

bun test
  -> 24 pass, 0 fail, 83 expect() calls, 8 files

bun run smoke:mcp
  -> handshake ok, tools ["server_health"], sqliteFts5 true

bun run scripts/check-runtime.ts
  -> bun 1.4.5, linux/x64, webCrypto true, webSocket true,
     Baileys 7.1.1 loaded, no missing required exports

opencode mcp add whatsapp-mcp -- bun run src/index.ts
opencode mcp list
  -> whatsapp-mcp connected
  -> server_health invoked through OpenCode v2.4.5, returned ok:true
```

`server_health` returned: version `0.1.0`, transport `stdio`, SQLite FTS5 true,
WebCrypto true, WebSocket true, read-only-by-default true.

### Compatibility risks recorded

1. **Bun is not a supported Baileys runtime on paper.** Baileys 7.1.1 declares
   `engines.node >= 20`. It imports and executes under Bun 1.4.5 in the offline
   probe, but no live WhatsApp socket has been exercised yet. Milestone 1 must
   prove linking, reconnect and event receipt under Bun before this risk is
   retired.
2. **Baileys 7.1.1 is very new** (published one day before this baseline,
   `2026-12-07`). The version is pinned exactly; upgrades require re-running the
   capability research and live tests.
3. **Optional native peer dependencies are intentionally absent**: `sharp`,
   `jimp`, `audio-decode`, `better-sqlite3`, `link-preview-js`. Their absence
   affects Baileys-side image processing, audio decoding, optional internal
   SQLite storage and link previews. This project uses `bun:sqlite` for its own
   storage and FFmpeg for audio, and will not advertise image resizing or rich
   link previews unless verified.
4. **Lifecycle scripts were blocked by Bun's install policy.** Inspected:
   Baileys' script only rejects Node < 20; protobufjs' script only prints a
   version-scheme warning. Neither generates required artifacts.
5. **MCP protocol compatibility** was verified with the official SDK client and
   OpenCode v2.4.5 over stdio. Other clients remain unverified.
6. **Local storage is plaintext.** Credentials, messages, media and transcripts
   are sensitive; disk encryption is recommended. No at-rest encryption claim is
   made.

### Unresolved decisions

- Whether the single-owner lock in Milestone 1 is sufficient before adding a
  local IPC owner process. Milestone 8 decides based on concurrent-client need.
- Which local Whisper-compatible backend to document first (Milestone 6).
- Which PDF text extractor to use without adding an unnecessary runtime
  dependency (Milestone 5).

### Next milestone

Milestone 1 — authentication, connection and persistence.

---

## Milestone 1 — P0: authentication, connection and persistence — **verified**

Dependencies: Milestone 0.

### Scope delivered (offline implementation)

- Numbered transactional SQLite migration with account-scoped auth creds and
  Signal keys, chats, contacts, messages, receipts, sync coverage and event
  ingestion tables.
- Baileys `AuthenticationState` adapter using `bun:sqlite` and Baileys
  `BufferJSON` for binary key round-tripping.
- Exclusive local owner lock (0600 lock file). As of Milestone 9, stale locks
  are preserved for manual recovery rather than automatically removed.
- Injectable Baileys socket adapter and lifecycle state machine; no socket is
  constructed/connected until explicit CLI link or stored credentials.
- Bounded exponential reconnect (8 attempts default, capped 60 seconds), terminal
  logout handling, no retry for logged-out/forbidden/bad-session states.
- Event ingestion for history batches, incremental messages, edits/status
  updates, receipts, chat/contact events and deletion tombstones. Stable key is
  account/chat/message/participant; replays do not resurrect tombstones.
- CLI: `status`, `link`, `unlink`, `purge`; QR is rendered only in the local
  interactive `link` terminal, not MCP stdout/logs. Non-TTY linking is refused
  so QR data cannot be redirected into logs. Unlink requests remote removal and
  requires trusted user confirmation in Linked Devices before deleting credentials;
  request failure, offline state or unconfirmed removal retains credentials.
- MCP read-only `connection_status` tool with identity and history coverage;
  MCP starts a connection only when credentials are already present.
- Tests use an injected fake socket; no network or WhatsApp mutations are used.
- Baileys' default Pino logger is replaced with a silent logger because its
  protocol debug output can include pairing/session details. Application
  structured logs remain redacted.

### Verification

```text
bun run typecheck
  -> pass
bun run lint
  -> pass (full run below)
bun test
  -> 42 pass, 0 fail, 144 assertions across 14 files
bun run smoke:mcp
  -> pass with repository initialized; server_health and connection_status verified
bun run cli -- status (temporary private data dir)
  -> pass; disconnected, no credentials, no identity values
bun run cli -- purge --yes (temporary private data dir)
  -> pass; account-scoped local records removed
bun install --frozen-lockfile
  -> pass; lockfile unchanged
WHATSAPP_MCP_LIVE_TESTS=1 bun run scripts/live-connection-test.ts
  -> PASS: stored credentials survived a new MCP process; connection reached
     open; messages sent by app: 0
WHATSAPP_MCP_LIVE_TESTS=1 bun run scripts/live-receive-test.ts
  -> PASS: user manually sent a harmless inbound test message; incremental
     message event observed; content was not printed; app sent 0 messages
```

The offline tests verify SQLite migration idempotence, credential and binary
key persistence, key deletion, message deduplication, UTC timestamp
normalization, tombstone replay protection, history coverage, QR callback,
connection identity, transient reconnect, terminal logout behavior and lock
exclusion. Automatic stale-lock recovery was later removed in Milestone 9 due
to a concurrent-recovery race.

### Live gate — verified for the implemented scope

Using the user-authorized test account on 2026-12-08:

- QR link completed under Bun 1.4.5 / Baileys 7.1.1 and the connection reached
  `open`.
- Baileys' `restartRequired` path occurred during initial pairing; the lifecycle
  created a new socket and reached `open`.
- A separate MCP process restarted from persisted credentials and reached
  `open` without showing another QR.
- A user-sent inbound message produced a live incremental ingestion event. The
  test observer read only counts/metadata and printed no content. The message
  itself is stored locally in the plaintext SQLite database, consistent with
  configured ingestion.
- The app sent no messages.
- A user-authorized live unlink sent the logout request and the CLI reported
  local credential removal. A read-only database check found zero credential
  and signal-key rows and `logged_out` state. The CLI then exited with a
  late-event/closed-database exception. The user subsequently confirmed the
  device no longer appeared in Linked Devices. The user then reported relinking
  with the fix; local checks observed credentials and keys present, a released
  connection lock and disconnected state after the CLI ended. A separate MCP
  process subsequently opened from the stored credentials.

Shutdown remediation: socket events are now ignored after stop/unlink or socket
replacement, preventing late callbacks from touching a closed database or
restoring credentials. The pinned Baileys `logout` implementation sends a
remove-device node but does not await server acknowledgment; future unlink
therefore requires the user to verify device removal in Linked Devices before
local auth is deleted. Failure or declined confirmation retains credentials.
Offline verification: `bun run typecheck`, `bun run lint`, `bun test` (146 passed,
857 assertions), `bun run smoke:mcp` and `git diff --check` passed.

**Security incident/remediation:** the first pairing attempt used Baileys'
default logger, which wrote raw protocol diagnostics—including ephemeral
pairing material and account identifiers—to the captured shell output. Pairing
completed and the connection reached `open` before the process was terminated.
The captured local shell-output artifact was sanitized. Baileys logging is now disabled in the adapter, an offline
regression test covers the silent logger, and CLI linking refuses non-TTY
execution so QR output cannot be redirected into logs. The earlier tool
transcript itself cannot be withdrawn by this agent; do not share it. The QR
was consumed during successful pairing. If concerned, remove this companion
device from WhatsApp's Linked Devices.

Baileys 7.1.1 declares Node >=20, while this project is constrained to Bun.
Live pairing, event ingestion and restart have been demonstrated under Bun.
User-confirmed remote device removal was observed after a logout request. The
old CLI crashed during shutdown; after the offline fix, the user reported
relinking and a separate MCP process opened using the stored credentials.
The live test proves only the account/session and events observed during this
run, not complete history or general reliability.

### Remaining risks / next

- Connection lock process recovery and SQLite disk-error behavior need further
  hardening at Milestone 9.
- Local auth and messages are plaintext inside a permission-restricted data
  directory.
- The revised interactive unlink confirmation path has offline tests only; do
  not repeat remote logout without separate approval.

---

## Milestone 2 — P0: messaging and approval system — **verified**

Dependencies: Milestone 1.

Plan: (1) implement and test scoped, paginated read-only messaging; (2) build
transactional exact-bound, single-use approvals confirmed only by a local user;
(3) add typed mutation adapter and rejection/replay/expiry/ambiguity tests;
(4) perform separately authorized live tests.

Read-only implementation: `list_chats`, `get_chat`, `list_messages`,
`get_message` and `list_unread` query local SQLite only. They include partial
coverage warnings; messages are ordered by stable ID, not chronology. Message
objects are untrusted. Individual message JSON is limited to 8 KiB and each
list page to 64 KiB of serialized message JSON; excess content is omitted with
per-item and page warnings, without dropping IDs or altering cursor progression.
Oversized single messages cannot yet be retrieved in full. SQLite projects out
oversized content before loading it into the application. Chat names and sync
coverage metadata are bounded and omissions are flagged. Offline tests use
fixtures, not the user's database.
Known private protocol fields and binary values in message-read results are
redacted and flagged; unknown future protocol fields are not guaranteed to be
classified.

The approval gate now has a SQLite migration, account-identity/action/recipient/
payload/request/expiry binding, pending/approved/rejected/consumed states, and
metadata-only audit records. `bun run cli -- approve <request-id>` requires an
interactive terminal and explicit `APPROVE` or `REJECT`; no `--yes` bypass or MCP
approval tool exists. `prepare_send_message` creates a pending action;
`prepare_reply` binds a SHA-256 hash of the exact account-scoped, same-chat
message JSON snapshot plus a plain-text preview into the approval; raw protocol
fields are not returned by preparation. Missing, deleted, altered, inconsistent,
oversized or non-plain-text source messages fail closed. Quoted text remains
untrusted. `prepare_forward` binds a separate destination, a hash of the exact
source snapshot, and a plain-text preview. It only supports plain text without
extra content metadata;
view-once, disappearing, media and wrapped messages are explicitly unsupported.
Deletion is restricted to plain text without additional content metadata.
`prepare_reaction` binds the observed message key and one emoji, or an explicit
empty string for removal. Incoming group reactions require an observed participant;
no identity mapping is guessed. `prepare_edit` binds the original message snapshot
hash, plain-text preview, key, timestamp and replacement. It only permits own plain text with no additional
metadata. The original timestamp must agree with stored UTC timestamp and must
not be missing, in the future, or at least 15 minutes old, both at preparation
and immediately before dispatch. This conservative local check follows
[Meta's 2023 announcement](https://about.fb.com/news/2023/05/edit-whatsapp-messages/);
the server remains authoritative and system clock skew can cause rejection.
`prepare_delete` binds a hash of the exact source, a plain-text preview, and an explicit `local` or `everyone`
scope. Local uses Baileys `chatModify({ deleteForMe })`, does not request media
deletion, and is limited to one-to-one chats because the upstream patch index
does not encode the group participant. A successful local patch results in a
local tombstone. Everyone uses Baileys revoke, is limited to the account's own
messages, and has a conservative one-hour application cutoff checked twice; that
cutoff is not asserted to be WhatsApp's actual time limit. Server acceptance
and deletion from recipient devices are not established by submission.
`execute_approved_action` consumes the exact approved action before dispatching
one message, reply, forward, reaction, edit or deletion.
A timeout, upstream exception, missing message ID, or outcome
audit failure returns `AMBIGUOUS_SEND`, with no automatic retry. A successful
call means submitted, not delivered. Link previews are disabled.

Offline tests cover refusal without approval, expiry, rejection, payload and
recipient changes, linked-account changes, tampering, replay, and concurrent
consumption by two processes. Verification: `bun run typecheck`, `bun run lint`,
`bun install --frozen-lockfile`, `bun test` (105 passed, 564 assertions), and
`bun run smoke:mcp` all passed. MCP stdio integration tests verify that
preparing reply, forward, edit and both deletion scopes does not expose a
fixture protocol secret or raw source snapshots. Offline tests cover the text dispatch path and
ambiguous errors/timeouts, including quoted replies, forwards, reactions,
edits and both deletion scopes. The offline tests verify the pinned Baileys
patch and revoke shapes but not live server behavior or local timestamp units.

Live evidence (2026-12-08): with the user's specified test recipient and explicit
local CLI approval, one text send was submitted once through MCP. The result
returned a message ID, and `get_message` observed the matching outgoing record
with status `PENDING` (1). The user subsequently reported that the message
arrived; this is user-reported receipt, not a separately observed protocol
delivery or read receipt. A separate, user-approved quoted reply was submitted
once; `get_message` observed its outgoing record as `PENDING` (1), with private
protocol fields redacted. The user subsequently confirmed receipt and rendering
as a quote; protocol delivery and read receipts were not independently confirmed.
A separately approved reaction was submitted once, and the user confirmed it
appeared on the original message. A separately approved removal was submitted
once, and the user confirmed it disappeared; a protocol delivery receipt was
not observed. In a separate authorized group test, a reaction to an incoming
message with an observed participant ID was submitted once and user-confirmed.
A separately approved group reply to an incoming message was submitted once;
the user confirmed that it appeared as a reply to the intended message.
A separately approved forward of an own message was submitted once; the user
reported it arrived without a forwarded label. The pinned Baileys
`generateForwardMessageContent` intentionally omits that label for own messages
unless `force` is set; this implementation does not set it. A separately approved
forward of an incoming contact message was submitted once; the user confirmed it
arrived with a forwarded label. A separately approved edit was submitted once;
the user confirmed the replacement text and edited label appeared. No protocol
delivery receipt was verified. A separately approved delete-for-me patch was
accepted; the user confirmed the message disappeared from the linked account
and remained in the recipient's chat. A separately approved delete-for-everyone
was submitted once; the user confirmed it appeared deleted in the recipient's
chat. No protocol delivery receipt was independently verified.
No recipient, message content, or message ID is recorded in this ledger.
The stated Milestone 2 gate is met for the implemented scope. Other group-message
variants have not all been separately validated live. The documented
restrictions remain.

Group-reply preparation initially rejected an incoming text with accompanying
sender-key distribution metadata. It now permits that metadata only for group
replies, requires a consistent observed participant, and binds the full source
hash. A pinned-Baileys offline test confirms the generated quote contains the
text and participant but not sender-key metadata. The group reply was subsequently
submitted once and confirmed by the user to render as a reply to the target.

Live edit preparation stopped before dispatch because the outgoing test message
had a missing indexed timestamp despite a decimal-string timestamp in its stored
snapshot. Ingestion now normalizes safe decimal strings and preserves the receiver
when converting Long objects; offline tests pass. Existing missing timestamps
are not automatically backfilled. A newly received outgoing test record passed
the timestamp check and was successfully used for the user-confirmed live edit.

Security finding during live reply preparation: the earlier implementation
returned the raw quoted snapshot through MCP, including a per-message
cryptographic field. That request was not sent. The resulting transcript cannot be
withdrawn by this agent and should not be shared. Reply preparation now returns
only a snapshot hash and restricted text preview, message reads redact known
private fields and binary data, legacy raw approvals are guarded, forwarding
editing, and deletion also use a hash and text preview. The original
reply request expired and must not be used.

Gate: pagination, deduplication, incoming events, approval rejection/replay/
expiry, exact recipient binding and ambiguous-send handling tested. Authorized
live send/reply and each supported mutation tested separately.

---

## Milestone 3 — P1: contacts and groups — **verified**

Dependencies: Milestones 1–2 (approval system).

Plan: (1) bounded, account-scoped local contact reads with exact observed IDs;
(2) group metadata reads and identity-safe member pagination; (3) approval-gated
group/chat mutations; (4) separately authorized live reads and mutations.

First slice: `list_contacts`, `search_contacts` and `get_contact` read the local
contact table only. Pagination uses the observed ID; search uses literal
parameterized matching. No phone/LID aliases are inferred. Oversized fields and
IDs are omitted and results carry partial-data warnings. Offline verification:
`bun run typecheck`, `bun run lint`, `bun test` (107 passed, 586 assertions),
and `bun run smoke:mcp` passed. Contact types were checked against the pinned
Baileys `lib/Types/Contact.d.ts`.
On the linked account, read-only MCP checks listed two local records, fetched
one by its exact observed ID and found that same ID through literal search;
all calls succeeded and list/search reported partial data. No contact IDs or
names were recorded in this ledger. This checks consistency, not completeness
or independent correctness of the address book.

Group reads now provide a locally synced `list_groups` and live `get_group` /
`list_group_members` for groups already present in this account's local data.
The pinned `GroupMetadata` and socket declarations define the data and method.
Metadata is allowlisted; invite codes are withheld. Member pages re-fetch and
bind a normalized snapshot hash; changed snapshots fail with `CONFLICT`.
Member IDs and roles are returned as observed, without identity inference.
Network failures, permission errors, malformed responses and timeouts fail closed.
`bun run typecheck`, `bun run lint`, `bun test` (111 passed, 609 assertions),
and `bun run smoke:mcp` passed. In a read-only live check against the authorized
test group, its local listing and live subject matched; two one-member pages
returned distinct members with partial-data warnings. No identifiers, member
details or group settings were recorded in this ledger.

`prepare_add_members` and `prepare_remove_members` now bind the exact locally
observed group and 1–10 explicit, distinct participant JIDs to the existing
single-use CLI approval gate. No phone/LID conversion occurs. The pinned
`groups.d.ts` declares `groupParticipantsUpdate` and its per-participant status
results. Dispatch is single-attempt; timeouts and exceptions are ambiguous
and never automatically retried. Returned statuses are matched only by exact
observed JID; missing or duplicate results are null. The server remains
authoritative on permissions and partial success. Offline verification:
`bun run typecheck`, `bun run lint`, `bun test` (116 passed, 641 assertions),
`bun run smoke:mcp`, and `git diff --check` passed. No live group mutation was
performed at that point.

Live add test: one separately CLI-approved add was submitted once to the
dedicated test group. The tool returned a null status for the requested phone
JID because no response row matched it exactly. A subsequent live metadata read
showed the requested phone JID as an explicitly reported `phoneNumber` on a
group member; the group count had increased. The user also confirmed the person
appeared in WhatsApp. This is not a recovered server status or independently
verified notification.
The implementation now retains bounded unmatched server JID/status pairs without
inferring that they are aliases of a requested participant; raw nodes remain
withheld. Offline regression: `bun test` (131 passed, 742 assertions), plus
typecheck, lint and MCP smoke test. No retry was sent.

Live remove test: a separately authorized and CLI-approved removal was
submitted once for that member's explicitly observed group participant ID.
The tool returned `AMBIGUOUS_SEND`; the cause and remote outcome were not
established. A subsequent partial live member read still showed that participant,
and the user confirmed the participant remained in WhatsApp.
Afterwards a read-only metadata check matched the linked account's
device-normalized observed ID to one group member with no admin role reported.
This is consistent with a permission limitation but does not establish the
cause of the earlier ambiguous outcome.
No automatic retry was sent. After the linked account was observed as an admin,
the user separately authorized and CLI-approved a new removal. It was submitted
once; Baileys returned participant status `200`, and a subsequent partial member
read no longer included the participant. The user confirmed removal in WhatsApp.
The timed mute was user-confirmed muted before the requested end and unmuted
afterwards, without an MCP unmute request.

`prepare_create_group` binds the linked account, exact subject and participant
IDs to a single-use approval. The returned group ID does not establish that all
requested members joined; raw metadata and invite codes are withheld. Pinned
Baileys `groups.d.ts` declares `groupCreate(subject, participants)` returning
group metadata. Exceptions, timeouts and malformed responses remain ambiguous
and are not retried. Offline verification: `bun run typecheck`, `bun run lint`,
`bun test` (118 passed, 661 assertions), `bun run smoke:mcp`, and
`git diff --check` passed. A separately authorized and CLI-approved live
creation was submitted once; Baileys returned a group ID, the locally synced
chat showed the requested subject, and a subsequent partial metadata read
contained the requested phone ID. The user confirmed the group and participant
in WhatsApp. No group
identifier, participant identifier, or invite material is recorded here.

`prepare_archive_chat` and `prepare_unarchive_chat` bind an explicit locally
observed message key, validated UTC timestamp and full snapshot hash without
returning raw protocol metadata. No claim is made that the selected reference
is the latest WhatsApp message when sync is partial. The pinned Baileys
`chatModificationToAppPatch` fixture confirms archive and unarchive patch
shapes and group participant handling. Rejection, reference changes, timeouts
and replay fail closed; outcomes remain ambiguous on dispatch errors. Offline
verification: `bun run typecheck`, `bun run lint`, `bun test` (124 passed,
701 assertions), `bun run smoke:mcp` and `git diff --check` passed. A separately
approved live archive patch was submitted once for the dedicated test group;
the tool reported acceptance, a subsequent partial local chat read showed
`archived: 1`, and the user confirmed the chat appeared in Archived. A separate
approved unarchive patch was submitted once and accepted; a subsequent partial
local chat read showed `archived: 0`, and the user confirmed the chat returned
to the main list.

`prepare_mute_chat` binds the exact chat and a future Unix epoch millisecond
end time, or explicit null for unmute, with the same single-use approval gate.
End times must remain in the future at execution and be within 366 days; permanent
mute is unsupported. Pinned Baileys `Chat.d.ts` accepts `number | null` and
`chatModificationToAppPatch` writes the number directly into
`muteEndTimestamp` (null yields `muted: false`). The pinned upstream type does
not document units: the millisecond interpretation has independent live
evidence in [OpenWA PR 1197](https://github.com/rmyndharis/OpenWA/pull/1197),
but has not been independently verified against this pinned version/account.
Offline verification: `bun run typecheck`, `bun run lint`, `bun test` (130
passed, 738 assertions), `bun run smoke:mcp` and `git diff --check` passed.
A separately approved one-hour mute was submitted once to the authorized test
group; the patch was accepted and local chat data echoed the exact requested
millisecond value. The user confirmed the chat was muted, but did not confirm
the expiry time. A separately approved unmute patch was submitted once and
accepted; the local chat's mute-end field subsequently read null. WhatsApp UI
confirmation followed: the user reported the chat was no longer muted. The
timed mute's actual expiry remains unverified because it was unmuted early.
A later separately approved short timed mute was submitted once and accepted;
the user later saw the chat unmuted after the requested end time, but did not
check whether it was muted during that interval. The result is inconclusive:
automatic expiry was not verified. No unmute was submitted for that request.
A subsequent separately approved timed mute was submitted once; the user
confirmed the chat was muted before the end time and unmuted when checked after
the end time. No MCP unmute was sent between those observations. The exact
instant of expiration was not measured.

Gate: contact identity resolution and group metadata tests; live read validation
and approved group mutations in a dedicated test group.

Gate result: verified for the implemented scope. Contact list, lookup and search
were checked for linked-account consistency; group metadata and member pages
were checked live; separately approved add, remove, create, archive, unarchive,
mute and unmute were submitted with the user-confirmed outcomes above. Offline
fixtures cover account scoping, observed identity fields, group roles, approval
binding, replay and ambiguous outcomes. The final regression passed
`bun install --frozen-lockfile`, `bun run typecheck`, `bun run lint`, `bun test`
(132 passed, 746 assertions), `bun run smoke:mcp`, and `git diff --check`.
Explicit upstream numeric error status, when present during group dispatch, is
returned as bounded `reportedStatusCode` detail while retaining
`AMBIGUOUS_SEND` and the no-retry rule. This is not a diagnosis of the earlier
ambiguous removal. Remaining limitations include partial sync, no inferred
identity mappings, unverified timed-mute expiry, and unverified client variants.

---

## Milestone 4 — P1: advanced search (lexical) — **verified**

Dependencies: Milestones 1–2.

Plan: (1) account-scoped FTS5 indexing and literal message search;
(2) bounded attachment and conversation search; (3) combined-filter,
mutation, migration and pagination regression; (4) measured performance.

Migration 3 backfills direct ordinary text and installs SQLite
triggers so insert, update, tombstone and delete maintain the FTS index in the
same transaction. Raw protocol fields, view-once or wrapped messages, media,
JSON over 24,000 bytes and body text over 8,192 bytes are excluded. Index text
is plaintext local data and increases sensitive storage. `search_messages`
quotes the entire query as an FTS literal phrase, uses bound SQL parameters,
ranked stable-ID tie breaks and filter-bound cursors. Filters cover exact
observed chat/contact IDs, inclusive UTC millisecond range and chat-level
unread; results include bounded snippets, provenance and sync coverage. Index
changes can alter ranking between pages. No inference of identity mappings or
search over unsynced data is claimed.

Offline tests cover migration backfill, transactional rollback, account
isolation, Unicode, combined filters, date endpoints, operator/injection
resistance, pagination, edits and tombstones.

Migration 4 adds transactional attachment and conversation FTS indexes.
Attachment search indexes bounded filenames/captions for direct image, video,
audio and document messages; it does not download or analyze files, index URLs,
keys or document contents. Conversation search indexes locally synced chat and
contact names and IDs as distinct records. Migration 5 rebuilds message and
attachment indexes while excluding explicitly marked disappearing content; it
also updates triggers for future writes. View-once and wrapped content remain
excluded. Missing or unrecognized expiry metadata cannot be inferred. Deleted
data is removed from logical search results; no secure physical erasure from
SQLite pages or backups is promised.

Verification: `bun install --frozen-lockfile`, `bun run typecheck`, `bun run lint`,
`bun test` (143 passed, 830 assertions), `bun run smoke:mcp`, and
`git diff --check` passed. `bun run scripts/search-benchmark.ts` uses synthetic
in-memory data only: 5,000 message records, 1,000 chat records, 5 warm-ups and
50 queries at page size 20. On this environment, p50/p95 were 11.442/12.772 ms
for 500 text matches, 12.456/13.416 ms for 500 attachment matches and
2.203/2.812 ms for 100 conversation matches. These are not production latency
guarantees.

Live read-only validation: before migration, a private mode-0600 SQLite backup
passed `PRAGMA quick_check`. The linked account database migrated to schema 5
and passed `quick_check`; at that point it contained 29,101 indexed messages,
6,888 indexed attachments and 3,832 indexed conversation records. The controlled
test message and test-group conversation were found through MCP; a document
attachment result matched a subsequent source-message read without exposing a
media key. Message pagination returned distinct results and an explicitly dated
test message matched inclusive equal start/end timestamps. All three tools
reported partial coverage. No message content, contact ID or group ID is
recorded in this ledger, and no mutation was performed.

After relinking, the MCP process used approximately one CPU core for over ten
minutes and requests were interrupted. The previous FTS update triggers used
unindexed account/chat/message predicates; `EXPLAIN QUERY PLAN` showed a virtual
table scan for each delete. Migration 6 rebuilds message and attachment FTS
using the source rowid, adds indexed keys for conversation FTS, and skips index
rewrites when searchable fields are unchanged. `bun run scripts/search-write-benchmark.ts`
measured 500 synthetic metadata-only updates among 5,000 records at 3,687.075 ms
before and 30.937 ms after (119.18x in that in-memory fixture; not a production
guarantee). A private database-copy rehearsal migrated from version 5 to 6 in
5,210 ms, preserved index counts and passed `quick_check`. The live database
was backed up again, migrated to version 6 and passed `quick_check`; after
reconnect the MCP reported `open`, the controlled search found its expected
message and three status calls took 14, 12 and 11 ms. No contents, identities
or secrets were logged. Backups remain sensitive plaintext. The final offline
regression after the fix passed typecheck, lint, `bun test` (147 passed,
871 assertions), MCP smoke and `git diff --check`.

Gate: deterministic fixtures verify combined filters, Unicode, date boundaries,
updates/deletes, injection resistance and pagination; latency measured.
The gate is met for the documented scope; history, media text extraction and
identity mapping remain partial or unsupported as described above.

---

## Milestone 5 — P1: media and documents — **verified**

Dependencies: Milestones 1–2.

Plan: implement bounded local metadata reads, safe bounded downloads, approved
media sends and local document extraction; test each offline before requesting
separate authorization for live downloads or sends.

`list_media` and `get_media_metadata` expose only locally synced, safely
indexed media references and bounded sender-declared metadata. They do not
download content or return media keys, URLs or thumbnail bytes. The metadata
does not establish content validity or original availability; view-once,
disappearing, wrapped and oversized data may be excluded. Coverage is partial.
Offline unit and MCP integration tests exercise pagination, account isolation,
excluded messages, bounded output, secret withholding and invalid references.
Live coverage: approved PNG, PDF, MP4, Ogg and JPEG test sends were
submitted upstream with message IDs. The user confirmed PNG, MP4, PDF, and the
corrected canonical-MIME Ogg appeared, and has now confirmed the JPEG appeared.
Earlier Ogg sends using bare
`audio/ogg` were not visible. Synced records can still report `PENDING` despite
the user's receipt confirmation. One incoming JPEG, PDF, PNG, MP4, and Ogg were
downloaded and locally verified. Larger-file transfers remain untested.

`download_media` downloads supported originals to opaque names in a private
local directory. The 10 MiB and 30-second bounds apply to full downloads;
size, sender-declared MIME signature and SHA-256 are checked before publishing.
The pinned Baileys stream verifies the complete encrypted media MAC; failed or
timed-out attempts remove temporary files. It does not request reuploads or
retry; expired/unavailable content returns a structured error. Supported
signatures are JPEG, PNG, MP4, PDF and Ogg. Signature checks are not malware
scanning, and the sender's digest is not independent proof of trustworthiness.
Successful plaintext files persist until manually removed; the live test copy
was removed after local verification.
Offline regression: `bun run typecheck`, `bun run lint`, `bun test` (158 passed,
931 assertions), `bun run smoke:mcp` and `git diff --check` passed. Tests cover
size, digest, MIME signature, failed streams, timeouts, stale source, private
directory checks, partial-file cleanup and rejection of an untrusted URL by
the pinned Baileys implementation.

`prepare_send_media` binds recipient, configured-directory file path, basename,
format, size, SHA-256 and caption through the existing short-lived local CLI
approval. File confinement rejects traversal and symlinks; execution reopens
and hashes the file before consuming the approval, then sends the same validated
bytes once. Size is limited to 10 MiB and content signatures support JPEG, PNG,
MP4, PDF and Ogg audio. Dispatch failure is ambiguous and cannot be retried
with the consumed approval. Offline tests cover path confinement, symlinks,
permissions, oversize/mismatched content, exact action binding, changed files,
replay prevention and ambiguous dispatch. Approved PNG, PDF, MP4 and Ogg sends
have been performed. The user confirmed PNG, MP4 and PDF appeared but not Ogg,
although their synced statuses remain `PENDING`. Following the user's explicit
retry request, fresh single-use approvals were obtained and PNG/MP4/Ogg were
each sent once more; records from both rounds remain `PENDING`. Because
originals could still arrive, duplicates are possible. No further retries were
made.
Regression after adding the send tool: `bun run typecheck`, `bun run lint`,
`bun test` (162 passed, 950 assertions), `bun run smoke:mcp` (handshake
registered `prepare_send_media` and `execute_approved_action`) and
`git diff --check` passed.

`extract_document_text` supports local PDFs with `pdfjs-dist@5.4.394` (pinned
in the manifest and lockfile), UTF-8 TXT, Markdown, CSV, LOG and valid JSON,
plus DOCX main-document text. It uses no external service and confines access
to private regular files directly inside the media directory; symlinks and
files over 10 MiB are rejected. PDF extraction processes at most 40 pages with
a 15-second parser deadline. DOCX ZIP preflight limits archives to 256 entries,
20 MiB total declared expansion and a 5 MiB `word/document.xml`; ZIP64,
encrypted/multidisk archives, DTDs and entity declarations are rejected. DOCX
headers, footers, comments and embedded objects are not extracted. All output is
capped at 48 KiB. Malformed or encrypted PDFs, malformed archives/XML, binary
data, invalid UTF-8 and malformed JSON return structured errors. The output is
explicitly untrusted and partial; extraction is not a safety scan. Offline
fixtures verify PDF/text formats, DOCX paragraphs/entities, ZIP entry and
expansion bounds, DTD rejection, malformed archives, output bounds, path and
permission rejection and parser timeout behavior.
Current offline regression: `bun run typecheck`, `bun run lint`, `bun test`
(175 passed, 1,007 assertions), `bun run smoke:mcp` and `git diff --check`
pass.

Live media send: a synthetic 384×384 PNG was created locally with private file
permissions and passed the configured PNG-signature check. The user approved
the exact recipient, path, size, digest and caption through the local CLI; one
`send_media` action was executed. The tool returned `submitted` and a message
ID; delivery/read status remains unknown and no retry occurred. A subsequent
single download attempt for that exact outgoing message failed safely before
network access with `UNAVAILABLE` because its locally synced message record had
no media key or file digest (only URL/direct-path fields). Do not retry this
message. After the user sent a non-sensitive image into the dedicated test
group, the locally synced incoming image was downloaded once as a 175,446-byte
JPEG original. Local verification confirmed the JPEG signature, exact size,
and private mode `0600`; the downloaded test copy was then removed. No media
content or identity was retained in this ledger.

Live PDF send: a synthetic one-page 606-byte PDF was created with private mode
`0600`, SHA-256 `31843e89356554ab1c033a0a7e9fce2c9db03dbd584c84324a9d81c498b5922f`.
After a separate local CLI approval, the PDF was submitted once to the dedicated
test group. WhatsApp returned message ID `3EB0C6E14FAE068F04C124`; the locally
synced record identifies it as an outgoing `application/pdf` document with the
expected filename, size and caption, but reports `PENDING` and does not prove
recipient delivery/read; the user subsequently confirmed that the PDF appeared.
No retry was made.

Live PDF download: after the user said they had sent a PDF, the local test-group
index showed one incoming document with declared MIME `application/pdf` and
declared size 1,469,275 bytes. That exact message and participant were selected;
one original download succeeded. The local file was confirmed inside the
private media directory, mode `0600`, exactly 1,469,275 bytes, and beginning
with the PDF signature. Its content was not opened, and the temporary copy was
removed. No filename, sender identity, hash or document content is retained.

Live incoming PNG/MP4/Ogg verification: the user forwarded samples into the
test group from the other account. The event index showed one incoming image
(`image/png`, 4,484 bytes), one video (`video/mp4`, 1,666 bytes), and one audio
item (`audio/ogg; codecs=opus`, 3,982 bytes). Each exact incoming message was
downloaded once as an original. Local checks confirmed the PNG signature, MP4
`ftyp` marker, Ogg `OggS` signature, expected sizes, and mode `0600`. The three
temporary copies were removed without opening their content or retaining file
names, sender identity or hashes.

Live PNG/MP4/Ogg sends: the user separately approved each exact action through
the trusted CLI. Synthetic private test assets (4,484-byte PNG, 1,666-byte MP4,
3,982-byte Ogg) were each submitted once to the test group. Returned message
IDs were `3EB0B857E45C237BCF50A7`, `3EB07A8D0B9C7AA1088E7C`, and
`3EB0361BC6C7BD789F85DC`, respectively. Read-only synced records identify them
as image, video and audio; each reports `PENDING`, so protocol delivery/read
is not established despite the user's visual confirmation for PNG and MP4.
At the user's explicit request, each test was approved again with a
retry-specific caption and submitted once. Retry IDs were
`3EB06989D39B04C83BC893`, `3EB00262A45518C8AB1AD0`, and
`3EB06899DB52E038E23054`, respectively. Read-only records for these retries
also report `PENDING`. After the Ogg MIME fix, one separately approved Ogg send
was made; see the verification below. No further retries were made.

The first incoming download attempt revealed that synced Baileys media keys and
digests may be canonical base64 strings, not byte arrays. The downloader now
strictly decodes either representation and rejects invalid/noncanonical base64;
an offline regression test covers this live representation.

Ogg follow-up: both Ogg sends were submitted with bare `audio/ogg`; the user
reported neither was visible. The pinned Baileys v7.1.1 MIME map specifies
`audio/ogg; codecs=opus` as its canonical default, but the lifecycle adapter
overrode that default with the bare type. The adapter now sends the canonical
MIME, and downloads normalize that exact canonical MIME to the supported Ogg
signature type. Offline lifecycle/download regression tests pass. This is a
compatibility discrepancy and plausible cause, not a confirmed explanation.
After fresh CLI approval, the corrected Ogg test was submitted once; WhatsApp
returned message ID `3EB03244477BE12390A331`. The locally synced `audioMessage`
uses `audio/ogg; codecs=opus`, has the expected 3,982-byte length, and remains
`PENDING`. The user confirmed that this corrected send appeared in the group;
no retry was made.

Live JPEG send: after separate local CLI approval, a synthetic 343-byte JPEG
was submitted once to the test group. WhatsApp returned message ID
`3EB0BE13F7E6DC02D00772`; the locally synced record identifies an outgoing
`image/jpeg` with the expected length but reports `PENDING`. The user confirmed
that this JPEG appeared. No retry was made.

### Milestone 5 gate assessment

| Acceptance criterion                                | Evidence/status                                                                                                                                      |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Offline media/document fixtures                     | Pass: full offline suite includes download, send, PDF/text, DOCX and canonical Ogg MIME fixtures. Latest run: 175 tests, 1,007 assertions.           |
| Size limits                                         | Pass offline: 10 MiB download/send and extraction input bounds, plus output and DOCX ZIP/XML expansion bounds are covered by tests.                  |
| Traversal and MIME mismatch rejection               | Pass offline: media send confinement/MIME tests and extraction path/permission tests.                                                                |
| Partial-file cleanup and unavailable media handling | Pass offline: download failure/cleanup and structured unavailable cases are tested.                                                                  |
| Authorized live download                            | Pass for supported formats: incoming JPEG/PNG/MP4/PDF/Ogg originals downloaded, signature/size/private mode verified, and temporary copies removed.  |
| Authorized live send                                | Pass for supported formats: user confirmed PNG/MP4/PDF/Ogg/JPEG appeared. JPEG's local record remains `PENDING`, Baileys' initial local status.      |
| PDF/TXT/MD/CSV/LOG/JSON/DOCX extraction             | Offline-tested only. No live-path document extraction was performed; this is local filesystem processing rather than an upstream WhatsApp operation. |
| `analyze_media`                                     | Not implemented: no configured analysis backend/client is available.                                                                                 |

**Gate status: verified for the implemented scope.** Offline acceptance
criteria and live send/download checks for each supported format passed; the
user confirmed all five supported send formats appeared. `PENDING` remains the
locally observed initial Baileys status, not a delivery-failure indication.
Document extraction is offline-tested only because it is local filesystem
processing, and optional `analyze_media` remains unimplemented without a
configured backend/client. Larger-file transfers remain untested. Do not retry
ambiguous sends without explicit user request and fresh trusted approval.
Current offline regression: `bun run typecheck`, `bun run lint`,
`bun test` (175 passed, 1,007 assertions), `bun run smoke:mcp` and
`git diff --check` pass.

---

## Milestone 6 — P1: voice notes — **verified**

Dependencies: Milestones 1–2 and 5 (**verified**).

### Plan

1. Implement account-scoped PTT-only listing and safe original download. **Offline
   and authorized live incoming-note listing/download verified.**
2. Add bounded FFmpeg conversion and an explicitly local, configurable
   Whisper-compatible transcription backend; cover fixture, conversion,
   timeout and missing-backend behavior. **Offline Whisper-client behavior and
    actual local Hex/Parakeet recognition verified; no Whisper HTTP endpoint
    configured.**
3. Store transcript with language/model version and message identity; index it
   safely and expose transcription with coverage/provenance. **Storage, FTS5
    indexing and tool path implemented; live transcription and stored transcript
    retrieval verified.**
4. Add client/local-backend disclosure for summarize/translate and CLI-approved
   `prepare_send_audio`. **Client-disclosure tools and approval-bound Ogg/PTT
   send implemented and offline tested.**
5. Run authorized live receive/download, transcription where a local backend is
   configured, and approved voice-note send tests. Never retry ambiguous sends.
   **Live send approved and submitted; user confirmed receipt of the Brown Fox
   test audio.**

### Current progress (2026-12-09)

Implemented `list_voice_notes` and `download_voice_note`. Listing filters
already-indexed messages to exact `audioMessage.ptt === true`, excludes
ordinary audio, uses account/chat-bound stable pagination, and returns bounded
metadata only. Download rechecks that exact PTT flag, then delegates to the
Milestone 5 downloader (10 MiB limit, 30-second timeout, digest/MAC/signature
checks, private output and partial-file cleanup). Both tools are registered
with explicit MCP annotations; downloads are marked as local writes and
WhatsApp-server access.

Offline tests cover PTT-only filtering, account isolation, pagination/cursor
binding, PTT-only download, and the existing content checks. MCP handshake
checks the list/download tool annotations. The pinned Baileys 7.1.1 type
declares `audioMessage.ptt?: boolean`. Environment probe: FFmpeg 9.1 and
ffprobe are installed; the private Ogg fixture probes as mono Opus, 48 kHz,
1.0065 seconds. The initial environment probe found no `whisper` or
`whisper-cli`; the later Hex backend setup and live verification are recorded
below.

`summarize_voice_note` and `translate_voice_note` return a locally stored
transcript for the MCP client and explicitly disclose `execution=mcp_client`,
`modelInvoked=false`; transcript text is marked untrusted. Translation requires
a bounded target-language value. These tools do not call a model.
`prepare_send_audio` uses a distinct strict `send_audio` approval payload binding
recipient, confined private Ogg path/name, MIME, size, SHA-256 and `ptt=true`.
The existing CLI approval/replay protections are shared, audit action is
`send_audio`, and the Baileys adapter sets PTT only for this action. Offline
tests exercise preparation, approval, audit, replay, invalid Ogg rejection and
adapter payload; MCP stdio integration seeds a local transcript, verifies both
disclosure responses and inspects the prepared action. It does not execute a
live send.

The second slice adds `transcribe_voice_note`, a local audio conversion and
transcription pipeline, and schema migration 7. FFmpeg runs without a shell,
reads at most 10 MiB on stdin, writes at most 32 MiB of mono 16 kHz WAV, and is
killed after 30 seconds. The OpenAI-compatible transcription request is made
only to configured numeric loopback IPv4/IPv6 HTTP endpoints; redirects,
credentials and query strings are rejected. No endpoint means a structured
`UNSUPPORTED` response before downloading audio. Requests time out after 60
seconds, responses are capped at 64 KiB, and no remote fallback or API-key
mechanism exists. Transcripts store language, model and source message identity
in SQLite, with FTS5 insert/update/delete triggers; tombstoning the source
message removes its transcript and index entry. Transcription removes its
temporary downloaded audio after processing.

Regression tests use a generated PCM fixture for FFmpeg conversion and a
loopback-shaped fake backend response; they also cover process/request timeouts,
missing backend, loopback restrictions, transcript FTS replacement and
tombstone cleanup. `WHATSAPP_MCP_WHISPER_ENDPOINT` is optional and accepts only
plain HTTP numeric loopback URLs; model defaults to `whisper-1`.

The stdio MCP integration fixture now seeds a PTT message and transcript and
checks both disclosure tools return the stored untrusted text, requested
operation, `mcp_client`, and `modelInvoked=false`. It also calls
`prepare_send_audio` and checks the exact send action is a PTT Ogg request with
no binary bytes exposed. The approval execution/one-shot PTT dispatch is
exercised separately by the offline `MediaMutations` approval test and the
Baileys lifecycle adapter test.

Environment correction after checking the user's Hex install: Hex 3.6.1 has a
checksum-verified `Parakeet Unified English` 0.6B Q8 GGUF model at
`~/.local/share/hex/models/parakeet-unified-en-0.6b-Q8_0.gguf`; `hex model
check` returned `ready` on Intel UHD 620 Vulkan. This is a real local speech
model, but it is Parakeet (not Whisper) and Hex exposes it through its own CLI,
not the configured loopback OpenAI-compatible Whisper HTTP endpoint. Added an
explicit opt-in `WHATSAPP_MCP_HEX_CLI_TRANSCRIBE=1` adapter that uses FFmpeg
and Hex's local `model transcribe` command with a private temporary WAV, bounded
output and timeout, and cleanup. Streaming WAV headers from FFmpeg's stdout are
finalized before Hex reads them (Hex rejects the unknown-size `0xffffffff` data
length). The Whisper endpoint takes precedence when both backends are
configured. A local Piper voice generated the known phrase “The quick brown fox
jumps over the lazy dog. Today is a clear and sunny morning” into a small Ogg
fixture. Hex's actual selected Parakeet model recognized that spoken phrase via
the `HexCliTranscriber` adapter; this is the first verified real-model speech
transcription, not a fake response. There is still no `whisper`,
`whisper-cli`, Python `whisper`/`faster_whisper`/`whisperx` runtime or cached
Hugging Face Whisper model.

At the time of the initial probe the WhatsApp MCP connection was `error`
(disconnect code 408). After the user asked to restore it, the configured MCP
server was disconnected/reconnected; read-only status now reports `open` with
stored credentials. `list_voice_notes` for the existing test group returns no
locally indexed PTT items in its first probe (`partial: true`). After the user
confirmed a voice note was sent, a fresh account-wide list showed a new incoming
PTT note in the test group (2026-12-09 19:26 UTC, declared 7,947 bytes). The
live `download_voice_note` tool downloaded it successfully as an Ogg file. The
downloaded bytes were passed to the actual local `HexCliTranscriber` with Hex's
verified Parakeet model, which recognized “Afar, what do you do for a living?”
The temporary downloaded `.bin` was removed in a `finally` cleanup. After this
direct check, project `opencode.json` was explicitly configured with
`WHATSAPP_MCP_HEX_CLI_TRANSCRIBE=1` and the MCP server reconnected. The actual
`transcribe_voice_note` MCP tool then succeeded on that same live note, returned
backend `hex-cli-local` and model `Parakeet Unified English`, and reported the
temporary download removed. `summarize_voice_note` subsequently returned the
matching transcript from storage (`modelInvoked=false`), verifying live
transcript persistence and disclosure. Live receive/list, media download, real
local recognition, MCP execution and stored-transcript retrieval have all
passed.

The live-send action was approved through the trusted CLI
(`action_approval_audit`: `prepared`, `approved`, `consumed`, `submitted`) and
executed once. `execute_approved_action` returned `status=submitted` and message
ID `3EB0AC982D6789FB35B3C5`; the sent source fixture was removed afterwards.
`list_voice_notes` now shows that exact message in the test group as `fromMe=true`,
`ptt=true` (19,466 bytes, 2026-12-09 19:35:51 UTC). `get_message` confirms the
outgoing Ogg/PTT metadata and status `PENDING`. The user subsequently confirmed
receipt of the test audio containing the Brown Fox phrase. Thus the authorized
live PTT round trip is user-confirmed, although no protocol-level delivery ACK
was observed in the local database.

`WHATSAPP_MCP_HEX_CLI_TRANSCRIBE=1` is opt-in and calls only the local Hex CLI;
result provenance is labelled `hex-cli-local`. It does not expose a network
listener. The project MCP configuration opts in locally. Repeat the known
spoken-fixture test with
`WHATSAPP_MCP_TEST_HEX=1 bun test tests/unit/hex-cli-transcriber.test.ts`.
Whisper-HTTP remains a separate backend and is not configured.

Regression evidence: `WHATSAPP_MCP_TEST_HEX=1 bun test
tests/unit/hex-cli-transcriber.test.ts` (3 passed, including recognition of the
known spoken phrase by the installed model); `bun run typecheck`, `bun run
lint`, `bun test` (190 passed, 1 skipped opt-in real-model test, 1,077
assertions across 42 files), `bun run smoke:mcp` (handshake lists all five
voice-note operations; SQLite FTS5 available), and `git diff --check` pass.

Gate: known audio fixture transcription, conversion, timeout and missing-backend
tests; approved live audio/voice-note round trip where supported. **Verified**
with the local Hex/Parakeet backend and user-confirmed receipt. The separate
Whisper-compatible HTTP backend remains unconfigured; Parakeet is not Whisper,
and protocol-level delivery acknowledgment was not observed.

---

## Milestone 7 — P1: status management — **verified (2026-12-09; known limitation)**

Dependencies: Milestones 1–2.

### Initial plan

1. Add cached-only `list_statuses` and `get_status` with explicit partial
   coverage, exact author/message IDs, and expiry filtering.
2. Add `prepare_publish_status` for supported text/image/video with explicit
   recipient audience JIDs and the trusted single-use approval gate.
3. Determine reply/delete support from the pinned API and authorized live
   evidence; return structured `UNSUPPORTED` rather than infer semantics.
4. Do not expose `list_status_viewers` unless an upstream viewer API is verified.
5. Test offline, then run only individually approved live operations in a
   dedicated test account/audience.

### Initial implementation and upstream evidence (2026-12-09)

Pinned dependency is Baileys 7.1.1 (`package.json`/`bun.lock`). In its installed
upstream package, `messages-recv.js` routes incoming `CB:status` stanzas through
the ordinary message handler as `status@broadcast`; `Defaults/index.js`
defines `STATUS_EXPIRY_SECONDS = 24 * 60 * 60`. `messages-send.js` recognizes
`status@broadcast` and adds explicitly supplied `statusJidList` recipients to
the encryption participant list. The exported `MiscMessageGenerationOptions`
type declares `statusJidList?: string[]`. This supports cached reads and an
explicit-audience publish path; it does not provide a full story-feed fetch.
The `fetchStatus` method in `Socket/chats.js` is a USync status protocol and is
not a story-viewer API. No status-reply helper, status-specific delete contract,
or viewer list API was found in the pinned package, so those remain unsupported
until independent evidence exists.

Implemented and tested the cached-only list/get operations. They read only
`status@broadcast` rows already ingested through message events, enforce the
24-hour expiry, omit tombstones and implausibly future-dated items, use stable
existing message cursors, bound text previews, return only exact cached author
IDs, and disclose unknown audience/partial coverage. Added structured
`UNSUPPORTED` responses for reply, delete and viewer operations. The
`prepare_publish_status` path now supports text, JPEG/PNG images, and MP4 video;
it binds the literal `status@broadcast` target, exact content/file digest and
1–100 unique direct audience JIDs. Media must be a private direct child of the
configured media directory and pass the existing signature/size checks; its
SHA-256, MIME, size and filename are rechecked after approval. The lifecycle
adapter passes only that explicit list through Baileys `statusJidList`; it never
uses an implicit/default audience. The existing one-shot CLI approval gate
consumes and audits `publish_status`, handles ambiguous outcomes without retry,
and returns delivery as unknown. No status is fetched or marked viewed by
reads. One live text status was prepared for the exact user-supplied number,
resolved to one locally observed JID, and approved through the interactive
CLI. The approved action was executed once and returned `submitted` with
message ID `3EB099BEC5D5545E3C7EDF`; a subsequent local status-cache read
contained that same ID. The user confirmed the recipient account displayed
“Yooo” as a status from the test account, but reported that it does not appear
in the sender account’s own “My Status” view. Recipient visibility is therefore
verified by user report; sender-side feed synchronization remains unresolved.
Important verification limitation:
pinned `messages-send.js` calls `emitOwnMessage(fullMsg)` after
`relayMessageInternal` returns (`sendMessage` lines 1510–1520); with
`emitOwnEvents`, this feeds `upsertMessage` into the local event/cache
(`emitOwnMessage` lines 1240–1255). Therefore seeing the outgoing status in our
cache is not independent evidence of server delivery; the recipient's
user-confirmed view is the live delivery evidence for this test.

Media assessment (static only): Baileys 7.1.1's `AnyMediaMessageContent`
includes image/video uploads, and its common relay derives media type before
entering the shared group/status branch, where explicit `statusJidList` is
resolved (see [docs/status-sender-visibility.md](status-sender-visibility.md)).
This is evidence that image/video can use the same API path, not evidence of
live server acceptance or recipient rendering. At that point only text had
been live-tested; the live media tests followed below. The local JPEG/PNG/MP4
and 10 MiB checks do not verify video codec or duration.

After fresh, separate interactive CLI approvals, one JPEG status (343 bytes)
and one H.264 MP4 status (1 s, 1,666 bytes) were each submitted once to the
same explicitly selected audience JID. The server returned `submitted` for
the image (`3EB0FF63BDB677699CBBCB`) and video (`3EB0B5516CFFBFBCF30A88`).
The user subsequently confirmed seeing three statuses (the two media statuses
and “Yooo”) from the test account on the recipient account. Recipient
visibility is user-confirmed for the tested text/image/video types; sender-side
“My Status” visibility remains unresolved. Do not treat `submitted` or the
local optimistic status cache as delivery proof.

Verification: `tests/unit/status-reads.test.ts` covers cache filtering,
pagination, author binding, expiry and text/image/video metadata.
`tests/unit/status-mutations.test.ts` covers exact explicit audience binding,
approval/audit/replay, invalid audiences and ambiguous no-retry behavior; the
file test covers post-approval digest revalidation, and the lifecycle test
confirms Baileys receives `status@broadcast`, image/video content and the exact
`statusJidList`. The MCP handshake checks status tool behavior and confirms
status-viewer access returns `UNSUPPORTED`. Full regression after this slice:
199 passed, 1 opt-in test skipped (1,116 assertions across 44 files);
typecheck, lint, MCP smoke and `git diff --check` pass. A live cached list
returned ten statuses and a live exact-ID retrieval succeeded without
downloading media or returning status text in the verification evidence. The
live publication outcome is submitted, locally observed, and recipient
visibility confirmed by the user. The sender-side “My Status” discrepancy
remains unresolved. Reply/delete/viewer tests are not applicable without further
upstream evidence.

Known limitation: the sender's own “My Status” view did not show the text
status, although the explicitly approved recipient saw the text, image, and
video statuses from the test account. The pinned API does not document a
sender-feed synchronization guarantee, and no supported remedy was found.
Do not alter audience semantics or republish to troubleshoot without fresh
approval. Reply, delete and viewer operations remain explicitly unsupported.

Milestone 7 acceptance is verified for implemented/supported operations:
cached list/get behavior has offline and live-cache evidence; text, image, and
video status publication each passed separately approved recipient-visible
tests; unsupported reply/delete/viewer operations return `UNSUPPORTED`. The
sender-side UI discrepancy and partial status-history coverage remain documented
limitations, not claims of verified behavior.

---

## Milestone 8 — P2: semantic search and multi-client local operation — **verified (single-client scope; limitations below)**

Dependencies: Milestones 1–9 (lexical search, storage).

### Initial slice

- Added a `semantic_search` MCP tool with input validation and an optional
  OpenAI-compatible `/v1/embeddings` HTTP adapter. The endpoint must be numeric
  loopback HTTP (`127.0.0.1` or `::1`), rejects redirects, uses a 15-second
  timeout and enforces the 20 MiB response bound while streaming, and sends eligible message/transcript text
  only to that explicitly configured local service. With no endpoint configured, the tool
  returns structured `UNSUPPORTED` and points to `search_messages`.
- Added migrations 8–10 and a replaceable `VectorIndex` interface with a SQLite
  implementation keyed by account, message/participant, source, and a
  provenance-derived model key. Migrations preserve old vectors and separate
  message and transcript sources. Searches lazily index up to 5,000 eligible
  local ordinary-text and
  stored voice-transcript rows in batches of 32; text hashes refresh vectors
  after edits, transcript deletion and message tombstones remove vectors, and
  results are cosine-ranked and bounded. `search_messages` remains available
  with semantic search disabled.
- MCP integration test invokes the tool and checks the disabled-backend
  response. An idle server process was also SIGTERM-tested; it exited 0 and
  SQLite reopened with `PRAGMA integrity_check = ok`. A subprocess integration
  fixture starts `WhatsAppLifecycle` from stored credentials with a fake socket
  (no WhatsApp network access), confirms its connection lock is held, sends
  SIGTERM, and verifies exit 0, lock removal, disconnected state, and SQLite
  integrity. This verifies shutdown of an active lifecycle owner, not a live
  Baileys network connection.
- Unit tests cover embedding response validation, loopback-only configuration,
  ranking, ordinary-text and transcript refresh/deletion, deterministic labeled
  retrieval, and the 5,000-record cap/partial-coverage boundary. The larger
  fixture verified batch maximum 32 and exactly 5,000 local records embedded.
- Embedding fetches now receive the MCP request cancellation signal and a
  15-second timeout. Cancellation and timeout map to distinct `CANCELLED` and
  `TIMEOUT` errors; offline tests use a short injected timeout and verify that
  a pre-cancelled search performs no embedding or index writes.
- Streaming response bound is tested with a body over 20 MiB and confirms
  reader cancellation as soon as the limit is exceeded. A stalled response-body
  read also times out (not only a stalled initial fetch).
- On 2026-12-10, after the user confirmed the connected account was a test
  account and explicitly approved interruption, a live owner running
  `bun run src/index.ts` received SIGTERM. Beforehand the account state was
  `open` with credentials present; afterward the owner PID was absent, the
  connection lock was absent, the stored state was `disconnected`, and
  `PRAGMA integrity_check` returned `ok`. The process was not a child of the
  test harness, so its exit code and remote socket closure were not observed.
  A subsequent controlled child-process run opened the same test account and
  exited 0 after SIGTERM; its lock was removed, state was `disconnected`, and
  SQLite integrity was `ok`. Remote socket closure was not independently
  observed. No messages or statuses were sent.
- Full suite after filters, pagination, provenance, migration rollback coverage,
  streaming bounds, canonical provenance-key validation, corrupted-vector
  tolerance, SQL-bounded retrieval and cursor change detection: 223 passed,
  1 skipped, 0 failed. Typecheck, lint, MCP smoke, and
  `git diff --check` passed.
- The repository's exclusive local lock continues to enforce a single owner;
  this is not concurrent MCP-client support. There is no private local IPC,
  owner service, or frontend protocol. Documented single-client mode remains
  the current limitation. Existing `tests/unit/lock.test.ts` verifies that a
  second lock owner conflicts while the first holds the lock, release permits
  acquisition, and malformed locks are not removed; concurrent MCP frontend
  isolation remains unimplemented.
- Added unit tests for embedding response ordering/malformed data, private
  loopback-only configuration, ranking, edit refresh and tombstone removal.
  A three-query labeled fixture test records recall@1 of 1.0 against a
  deterministic fake backend; it tests ranking/index mechanics, **not** the
  quality of any real embedding model.

### Scope decision

On 2026-12-09 the user said a real embedding model was not needed. On 2026-12-10
the user requested a real model instead, authorizing evaluation. The optional
configured HTTP backend remains disabled unless explicitly configured; lexical
search and other MCP capabilities work without it.

### Real-model evaluation

- On 2026-12-10, `Xenova/all-MiniLM-L6-v2` (quantized q8 ONNX) ran locally
  through `@huggingface/transformers` 4.3.2, installed with its model cache under
  `/tmp/opencode/whatsapp-embedding-eval`. No WhatsApp account data was used:
  the evaluation used an in-memory SQLite repository with three synthetic
  messages and the same three labeled queries as the fake-backend fixture.
- Command: `bun run evaluate.ts` from that temporary directory. Output:
  automobile → car; fruit → fruit; locomotive → rail; **recall@1 = 3/3 (1.0)**.
  This tiny set demonstrates the integration and is not a meaningful general
  quality benchmark. A second run used the production `LocalHttpEmbeddingBackend`
  against a temporary OpenAI-compatible HTTP shim bound to numeric loopback;
  the shim ran the same model locally and produced the same 3/3 result. This
  exercises the HTTP adapter, not a third-party embedding server. Performance on
  real WhatsApp data was not tested. The temporary script and cache may be
  removed by the operating system.

### Acceptance status

The original Milestone 8 gate in `AGENTS.md` is reconciled as follows:

| Criterion                                                                              | Status and evidence                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Optional semantic search, replaceable index, lexical fallback, provenance and coverage | Implemented; production HTTP adapter tested with a real model behind a temporary loopback shim. Disabled semantic backend returns `UNSUPPORTED` in `tests/integration/mcp-handshake.test.ts`.                      |
| Labeled retrieval evaluation                                                           | Real local q8 model with three synthetic labeled queries: recall@1 3/3 (1.0), including through the loopback adapter. The set is too small for broad quality claims.                                               |
| Concurrent isolation/locking                                                           | Exclusive-owner alternative selected and documented, not multi-client isolation. `tests/unit/lock.test.ts` checks lock conflict and release; simultaneous frontend operation is unsupported.                       |
| Clean shutdown                                                                         | Fake-socket subprocess and authorized live Baileys owner SIGTERM checks passed, including child exit 0, lock removal, disconnected state and SQLite integrity. Remote socket close was not independently observed. |
| Client setup and verification                                                          | OpenCode was independently verified as documented in `docs/clients.md`. Claude Desktop and Codex examples are unverified; neither executable was available on PATH during this review.                             |

**Remaining actionable work:** independently verify any additional client before
advertising it as supported. A Codex-specific example was added using the
[official Codex MCP documentation](https://developers.openai.com/codex/extend/mcp),
but has not been exercised in Codex.
Private IPC and concurrent frontend isolation are out of the selected
single-owner scope unless concurrent clients are requested.

The milestone gate is **verified for the selected single-owner scope**.
OpenCode is the only independently verified advertised client; the Codex and
Claude configuration examples remain explicitly unverified. This does not
establish compatibility with any particular third-party embedding server.

**Verified offline / with fixtures**

- Semantic filters for exact chat JID, participant JID, source
  (`message`/`transcript`), and inclusive UTC millisecond timestamp bounds.
  Filters apply before the 5,000-record cap. Tests cover source/chat/participant
  and time filtering, account isolation, and invalid filters.
- Stable pagination uses a score/key cursor bound to query, provenance/model,
  and filters; tie ordering uses locale-independent code-point comparisons.
  Next-page traversal and cursor mismatch are tested, including an offline
  fixture covering punctuation, ASCII case, and non-ASCII IDs.
- Ranking is restricted to the selected 5,000-row filtered corpus before page
  limits and cursors are applied. A regression fixture pre-indexes a
  higher-scoring 5,001st row and checks that the first two pages contain the
  eligible rows instead.
- The SQLite vector query restricts eligible composite keys in SQL and
  iterates the resulting rows instead of materializing all vector payloads.
  For semantic search this bounds vector rows returned to the selected
  5,000-record corpus; SQLite may still examine other rows internally.
  Text-hash lookup uses the same eligible keys and account/model constraints;
  tests cover cross-account isolation, empty key sets, and the 5,000-row
  boundary. The corpus cap is a row count, not a strict byte-level memory cap.
  The boundary fixture also checks a message and transcript sharing the
  5,000th message ID: the message is eligible and the transcript is excluded;
  vector and hash lookups distinguish both sources and a second account.
  Concurrent-change combinations are not covered.
- Cursors bind to the account and a hash of the bounded corpus, including
  identifiers, source, timestamp and text. A subsequent page rejects the cursor
  if that selected corpus changes; an edit-between-pages fixture verifies this.
  This is change detection, not a database snapshot: transient changes that are
  undone between calls and changes during an in-flight request are not detected.
  Backend behavior must also remain stable for consistent scores.
- Backend provenance uses explicit `WHATSAPP_MCP_EMBEDDING_BACKEND_ID` and
  `WHATSAPP_MCP_EMBEDDING_BACKEND_VERSION` labels, defaulting to a generic local
  identity and `unspecified` version. SQLite stores an account-scoped
  provenance registry; vector keys hash backend ID, version, and model so a
  backend/version change cannot silently reuse vectors. Hash input is
  canonically ordered and labels are length-validated, so caller object field
  ordering cannot create duplicate vector namespaces. Search results return
  those labels, cursors bind to the provenance key, and stale cleanup reports
  the labels. They are configured operator assertions, not detected server
  metadata. Migration 10 preserves pre-registry vectors as `legacy`/`unknown`.
- Tests verify version changes create distinct vector sets and report
  provenance, canonical/validated key generation, migration of legacy vectors,
  and cleanup by active model key.
- Vector-index corruption tolerance is tested by injecting malformed JSON,
  non-finite values, zero-norm data, and a dimensions mismatch into persisted
  rows; retrieval skips the invalid rows and returns the valid hit.
- Migration 10 reliability test forces a schema conflict, verifies the
  transaction leaves the database at schema version 9 with no partial index,
  then removes the conflict and successfully retries the migration.
- Stale vectors can be reviewed and explicitly removed with
  `bun run cli -- semantic-cleanup`; deletion is account-scoped, preserves the
  configured active model, acquires the exclusive account lock, and requires an
  interactive confirmation unless `--yes` is explicitly supplied.
- Stale-model cleanup tests cover CLI refusal without a TTY/`--yes`, approved
  deletion, preservation of active-model vectors, and account scoping. Counts
  are unbounded so the review lists every model rather than silently truncating.
- **Exclusive single-client lock:** `tests/unit/lock.test.ts` proves a second
  owner is rejected while the first holds the lock, release permits a new
  owner, and malformed locks are preserved. The command
  `bun test tests/unit/lock.test.ts tests/integration/lifecycle-shutdown.test.ts`
  passed (4 tests, 6 assertions).
- **Clean shutdown with lifecycle owner (fake socket):** subprocess test proves
  SIGTERM exits 0, marks disconnected, releases the lock, and leaves SQLite
  integrity `ok`. This verifies the local shutdown sequence, not Baileys
  network close behavior.
- **Live Baileys owner shutdown:** user-approved SIGTERM on the connected test
  account yielded owner termination, lock removal, disconnected stored state,
  and SQLite integrity `ok`. A controlled child process separately verified
  exit code 0 on the same open test account. Remote close is unverified.

**Deferred / not verified**

- Real-model retrieval was evaluated on three synthetic queries in-process and
  through a temporary local HTTP shim. Real-world quality and compatibility
  with individual third-party embedding servers remain unverified. No hosted
  API or private WhatsApp content was used.
- Concurrent MCP clients remain unsupported. No IPC owner/frontend exists;
  the verified operating mode is one MCP connection owner/client at a time.

The real-model labeled fixture evaluation and local HTTP adapter have recorded
results; additional clients and third-party backend servers remain unverified. Live shutdown
was checked as described above; remote close was not independently observed.
Concurrent clients remain unsupported; single-client operation is the documented
mode. Pagination detects bounded-corpus changes between calls but does not
provide transactional snapshot semantics.

---

## Milestone 9 — P0 release gate: security, reliability and documentation — **verified with accepted limitations**

Dependencies: all prior milestones as applicable.

Gate: full regression, clean install, MCP protocol tests, restart/reconnect,
migration, backup/restore, failure and security tests; limitations documented.

Verification is limited to the recorded evidence and the limitations explicitly
accepted below; it is not a claim that every live operation or failure mode was
tested. The user subsequently authorized publication.

### Initial plan and evidence

1. Establish a clean-install and offline regression baseline.
2. Verify recovery, migration, security and failure cases using isolated fixtures.
3. Document remaining live/unsupported capabilities and require explicit user
   acceptance of limitations before release.

- On 2026-12-10, a clean `git archive HEAD` into an isolated directory under
  `/tmp/opencode`, followed by `bun install --frozen-lockfile`, typecheck and MCP
  smoke, passed. Bun reported two blocked postinstall scripts; the smoke
  handshake and SQLite FTS5 probe nevertheless passed. This archive covered
  commit `59a1e6e`, not the subsequently added backup test.
- A subsequent clean copy of the current tracked and non-ignored untracked
  worktree under `/tmp/opencode` passed `bun install --frozen-lockfile`,
  typecheck, lint, full tests (238 passed, 2 skipped), MCP smoke and the runtime
  probe. Bun again reported two blocked postinstall scripts. The runtime probe
  confirmed Bun 1.4.5, SQLite/stdio smoke, Web Crypto/WebSocket and required
  Baileys 7.1.1 exports on Linux x64. This does not cover live WhatsApp operations
  or the opt-in disk-full test.
- Clean copy of the tracked and non-ignored untracked worktree, 2026-12-10:
  `bun install --frozen-lockfile`, `bun run typecheck`, `bun run lint`,
  `bun test` (244 passed, 2 skipped, 0 failed), `bun run smoke:mcp`, and
  `bun run scripts/check-runtime.ts` passed. Separately,
  `WHATSAPP_MCP_DISK_FULL_TEST=1 bun test tests/integration/restore-disk-full.test.ts`
  passed (1 test), exercising SQLite full conditions in Linux tmpfs. Bun blocked
  the Baileys preinstall and protobufjs postinstall scripts; they were not
  enabled. These offline checks do not replace outstanding live-capability and
  security review or release acceptance. Subsequent source changes require reruns.
- `tests/integration/backup-restore.test.ts` exercises `VACUUM INTO` against an
  isolated WAL database, restores the snapshot, and verifies SQLite integrity,
  foreign keys, snapshot boundary and FTS search. This is **not** a complete
  account backup/restore validation.
- `bun run cli -- backup <new-directory>` now acquires the account's local
  owner lock and creates a private SQLite snapshot, refusing an existing
  destination. `tests/integration/backup-cli.test.ts` verifies active-owner
  refusal, permissions, no overwrite and a synthetic snapshot-to-quarantined
  restore. The same fixture starts the MCP stdio server on the archive, reads
  the restored synthetic message, and verifies media download and message
  preparation fail without creating an approval or media directory. No real
  account or WhatsApp network is used. Backups contain live credentials and approvals and exclude media;
  locks in other data directories do not prevent cloned credentials being used.
  Crash leftovers can contain sensitive data; secure erasure is not guaranteed.
- Backup failure coverage now checks missing and corrupt SQLite sources, CLI
  lock release on failure, source integrity, and SIGKILL before publication.
  SIGKILL leaves a private `.snapshot-staging.db` containing credentials.
  The opt-in private-tmpfs test also caused SQLite `SQLITE_FULL` during backup;
  it left no final snapshot or staging file and did not alter the synthetic
  source. This does not establish physical-disk exhaustion or power-loss safety.
- `backup-media` and `restore-media` separately copy direct private media files
  into new directories with bounded file/count/total sizes and SHA-256 manifest
  verification. Isolated CLI fixtures verify round-trip content, private
  permissions, lock conflict, existing-destination refusal, symlink rejection,
  tampering and traversal rejection. Additional synthetic tests cover empty and
  oversized files, hidden files and subdirectories, malformed and duplicate
  manifests, missing files, substituted symlinks, and partial restore output.
  `bun test tests/integration/media-backup.test.ts`: 4 passed, 0 failed (30
  assertions); typecheck passed. Database and media snapshots are not atomic
  together, manifest digests are not authenticated, failures can leave partial
  private output, and no automatic message-to-file mapping is restored. Live
  account/media round-trip and power-loss behavior remain unverified.
- **Restore safety limitation:** a second isolated fixture snapshots
  synthetic credentials and an approved action, consumes the approval in the
  original database, and demonstrates that the restored copy can consume the
  same approval again before expiry. It also confirms that two owners sharing
  a lock path conflict, but a restored copy using a different lock path can
  acquire its own lock. No WhatsApp network calls or sends occur in this test.
  The existing lock does not protect separately restored data directories.
  `restore-sanitized` now creates a new private data directory and database,
  strips credentials, signal keys and approvals for all accounts, clears account
  identities, and quarantines restored accounts as offline archives. It refuses existing destinations; tests
  check isolation, permissions, preserved message data, and CLI invocation.
  This guards only the sanitized path, not arbitrary raw database restores;
  staging/snapshots remain sensitive and secure erasure is not guaranteed.
  Live account recovery is recorded below; live media recovery remains unverified.
- **Restored identity quarantine:** sanitized restore clears identity but
  retains history, so migration 11 records a quarantine for every restored
  account. Lifecycle startup rejects both link and connection before socket
  creation or credential generation. Migration 12 preserves the snapshot's
  original JID/LID in the quarantine record for the offline binding workflow.
  The test also
  verifies the SQLite-only restore does not copy the media directory; it does
  not establish media recovery.
- On 2026-12-10, after explicit user approval, the test account was linked to a
  new isolated local probe and stopped. Local comparison (without printing
  identifiers) found that both the normalized phone JID and normalized LID
  matched the original stored records; both connection locks were absent after
  shutdown. This is evidence for one account and one relink only: it does not
  establish cross-domain mappings, identifier stability in general, or a safe
  credential transfer procedure. The probe holds sensitive credentials in a
  private temporary directory and represents a separate WhatsApp linked device.
  Quarantine remains in force until offline binding succeeds.
- `bind-restored` is an experimental offline credential move from a separately
  linked, stopped probe. It locks both directories, requires exact matching
  numeric phone JID and LID (ignoring only the Baileys device suffix) across
  archived identity, probe account and probe credentials, and rejects missing
  identity or nonempty archived credentials/approvals. It clears the probe before
  atomically activating the archive; an interruption between commits loses the
  local session and requires another QR link. Fixture tests cover mismatch,
  missing LID, lock conflict, trigger reinsertion, interruption and success.
  The two-directory lock does not protect copies or an original owner using
  another data directory. An authorized live test moved the separately linked
  probe into an isolated archive containing synthetic history while holding the
  original owner's lock: the recovered connection opened, retained the
  synthetic record, stopped with exit 0, released its lock, and passed SQLite
  integrity. Probe credential and signal-key row counts were both zero afterward.
  No messages or statuses were sent. This verifies one account and synthetic
  history, not resistance to compromised snapshots or physical erasure of
  probe credentials.
- On 2026-12-10, after the user requested actual retained-history verification,
  an isolated sanitized copy of the authorized test account contained 49,925
  retained message records. A local fingerprint over message identity, content,
  timestamps, status, provenance and tombstone fields matched the original
  before reconnection. With the original account lock held, the previously
  verified test-device credentials were moved to the recovered copy; it opened,
  then exited 0 on SIGTERM and released its lock. Afterward both original and
  recovered databases still had 49,925 messages, matching fingerprints and
  SQLite integrity `ok`; no message content or identifiers were printed and no
  sends or status publications were performed. This is one authorized account,
  not a guarantee of complete WhatsApp sync or recovery across devices. Media
  files were not included in this live test.
- Quarantine now also blocks `MediaDownloads` before network or file access;
  voice-note download shares this path. Fixture tests verify both reject with
  `UNSUPPORTED`, never invoke the stream backend and create no media directory.
  Locally configured processing backends and any other paths are not covered by
  this particular test.
- Before publication, sanitized restore now checks that every account is
  disconnected and has no identity, credentials, signal keys or approvals.
  An isolated fixture with a SQLite trigger that reinserts deleted credentials
  verifies the command rejects publication and preserves the source. The
  command still requires a trusted snapshot; this postcondition is not a
  general sandbox for arbitrary SQLite schemas or triggers.
- Restore failure tests cover missing and corrupt sources, an output creation
  race, source integrity, and SIGKILL immediately after the raw staging snapshot.
  Injected `ENOSPC` errors immediately after snapshot and before publication
  leave no final database or staging files. An injected staging unlink `EIO`
  blocks publication, attempts cleanup of the other staging file, and reports
  the failure; the sensitive raw file remains for the operator to handle.
  These are simulated errors, not actual SQLite or filesystem disk-full tests.
  The final database is published by no-overwrite hard link only after
  sanitization and raw staging removal; the interruption test confirms no
  final database appears after SIGKILL at the snapshot stage. SIGKILL can leave
  the private raw staging file, so crash cleanup and safe disposal remain
  operator responsibilities. A separate opt-in test uses a private Linux
  user/mount namespace and size-limited tmpfs; this does not fill a shared
  filesystem. `WHATSAPP_MCP_DISK_FULL_TEST=1 bun test
  tests/integration/restore-disk-full.test.ts` passed: SQLite returned
  `SQLITE_FULL` during the initial snapshot on 1 MiB tmpfs and after snapshot
  creation on 8 MiB tmpfs. Both cases left no published or staging database;
  the original synthetic database retained its message, 5 MiB fixture and
  `PRAGMA integrity_check = ok`. The test requires `unshare`, `mount`, and
  permission to create user/mount namespaces; it is skipped by default.
  Physical disk exhaustion, power loss, filesystem durability and non-Linux
  filesystems remain unverified.
- Existing approval tests cover mismatch, expiry, rejection, replay and
  concurrent consumption; lifecycle and migration tests provide partial
  restart/shutdown coverage. `tests/integration/purge-isolation.test.ts` verifies
  account-scoped removal of synthetic credentials, signal keys, messages,
  transcripts, approvals, vectors and message/transcript FTS entries while
  retaining another account's data. This does not remove downloaded files,
  backups, or guarantee physical erasure.
- Error-object logging no longer emits exception names or messages from
  third-party errors; they may contain credentials or message content.
  `tests/unit/logger.test.ts` covers a synthetic secret in an error name and
  message, plus thrown strings recorded in nested `error` fields. Structured
  `AppError` codes and key-redacted details remain available;
  arbitrary log message strings and innocuously named metadata values must
  still be handled carefully by callers.
- **Owner-lock race fixed:** automatic stale-lock deletion allowed concurrent
  starters to observe the same stale record and potentially unlink a newly
  acquired lock. Existing locks now fail closed, including stale and malformed
  records. The lock test races eight starters against a stale fixture and checks
  that all fail and the file is unchanged. Crash recovery now requires the
  operator to stop all clients, verify no owner exists, and manually remove the
  exact lock; PID reuse and cross-host locks remain reasons for caution.
- Integration subprocesses and the MCP smoke script now discard inherited
  `WHATSAPP_MCP_*` settings, explicitly use fixture database/media paths,
  disable live tests, and run Bun with `--no-env-file`. This prevents inherited
  account/path/backend overrides or project `.env` files from redirecting
  these fixtures to a real account. A hostile-parent-environment run of six
  focused test files passed (7 tests, 176 assertions), as did the smoke script.
  The lifecycle-shutdown fixture uses its own isolated test-directory variable.
- A stdio MCP regression retrieves an instruction-like incoming message as
  data, verifies the response's untrusted-content warning, confirms no approval
  tool is exposed and no approval is created. The fixture has no credentials
  or network connection. This verifies the server boundary, not whether an
  arbitrary AI client will obey the warning.
- Socket lifecycle listeners now validate top-level event envelope shapes and
  discard malformed envelopes without logging their content. A fake-socket test
  exercises null envelopes and a mixed-invalid chat batch, then confirms a
  later valid connection and message are processed. This is not exhaustive
  nested validation or a guarantee against database failures, and discarded
  events may contribute to incomplete sync coverage.
- Terminal disconnects now cancel delayed reconnects, ignore subsequent
  connection updates from that lifecycle, and prevent socket replacement if
  an in-flight reconnect later fails. Fake-socket tests reproduce a transient
  close followed by terminal logout during both backoff and reconnect; no live
  logout or retry was performed. Cancellation of a connection attempt already
  executing inside Baileys is not established.
- **Security and reliability review, 2026-12-10:** reviewed the above evidence,
  `src/core/logger.ts`, the account purge and lock paths, timeout and rate-limit
  handling, and the live verification matrix in `docs/capabilities.md`. Focused
  offline regression:
  `bun test tests/integration/purge-isolation.test.ts tests/integration/approval-cli.test.ts tests/unit/approvals.test.ts tests/unit/logger.test.ts tests/unit/lifecycle.test.ts tests/unit/media-download.test.ts tests/unit/messaging-mutations.test.ts tests/integration/media-backup.test.ts`
  passed (55 tests, 259 assertions). This is a review of documented controls and
  fixtures, not a penetration test or exhaustive fault-injection audit.
  Residual risks requiring release review:
  - Retention is operator-managed; account purge does not erase media, backups,
    filesystem history or guarantee physical erasure. Crash staging can retain
    credentials. Raw restored snapshots can revive approvals and cloned sessions.
  - SQLite full was exercised in private tmpfs, not physical disk exhaustion,
    power loss, or non-Linux filesystems. Media recovery is fixture-only, has
    unauthenticated manifests and is not atomic with database backup.
  - Approval and timeout tests do not guarantee remote cancellation or delivery;
    ambiguous sends are not retried automatically. Rate-limit and malformed-event
    tests are not exhaustive across all server responses or nested payloads.
  - Redaction is not a guarantee for arbitrary log strings or metadata. The MCP
    server marks retrieved content untrusted, but cannot enforce client behavior.
  - Live history synchronization completeness, remote logout acknowledgment,
    document extraction on the live path, and many read operations remain
    unverified. Status reply, status deletion and status viewers return
    `UNSUPPORTED`; media analysis is not implemented. See the capability matrix
    for individual operation evidence and restrictions.
  - Unofficial WhatsApp access can lead to account restrictions. Only one local
    owner is supported; separate restored directories can bypass the same lock.
    Local history is partial, and the semantic-search evaluation is small.
    Further independent security testing and live verification remain limitations;
    this review does not certify their absence.
- The user explicitly accepted the limitations summarized in the conversation on
  2026-12-10: privacy and deletion, recovery, incomplete sync, unsupported and
  unverified capabilities, reliability/security, single-owner operation and
  unofficial-integration account risk. The user subsequently explicitly
  authorized publishing; this record does not itself establish publication.

### Approval lifetime update

- Issue #13 removes approval deadlines while retaining trusted review,
  exact-action binding and single-use consumption. Migration 14 rejects
  pending or approved legacy requests already expired at upgrade; other
  legacy requests retain their original digest binding without a deadline.
  Approval responses and review prompts no longer display expiry.
- Offline regression: `bun run test:offline` passed (282 passed, 2 skipped);
  `bun run typecheck` and `bun run smoke:mcp` passed. No live send was performed
  for this change. Pending and approved requests remain usable indefinitely;
  raw database restores can still revive previously consumed approvals.
