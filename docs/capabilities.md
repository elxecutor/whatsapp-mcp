# Capability matrix

Researched against the pinned upstream packages at Milestone 0:

- `@whiskeysockets/baileys@7.1.1` (`lib/Socket/index.d.ts`,
  `lib/Types/Message.d.ts`, `lib/Types/Events.d.ts`,
  `lib/Types/GroupMetadata.d.ts`, `lib/Types/Chat.d.ts`)
- `@modelcontextprotocol/sdk@1.32.2`
- `bun:sqlite` on Bun 1.4.5 (SQLite 3.54.1, FTS5 enabled)

Status legend for **Upstream**:

- **Supported** — a documented public method/type covers the operation.
- **Partial** — possible, but data is event/history-dependent or has server-side
  limits outside Baileys' control.
- **Unknown** — no documented path found; requires live verification before use.
- **Unsupported** — no upstream capability identified; must return a structured
  `UNSUPPORTED` error rather than simulate it.

**Implementation** is the project status (`not started (Mx)` until that milestone).
**Live verification** is separate: no live WhatsApp account was used in Milestone
0, so every WhatsApp operation below is unverified against the live service.

## Foundation

| Operation           | Upstream mechanism         | Upstream | Implementation  | Live verification                  | Notes                                       |
| ------------------- | -------------------------- | -------- | --------------- | ---------------------------------- | ------------------------------------------- |
| `server_health`     | Local MCP tool             | n/a      | **Implemented** | MCP SDK + OpenCode call verified   | Reports runtime probes; no WhatsApp access. |
| `connection_status` | Local account/sync records | n/a      | **Implemented** | Offline repository + MCP handshake | Read-only; no network call.                 |

## Authentication, connection and persistence (Milestone 1)

| Operation                   | Upstream mechanism                                               | Upstream  | Implementation                  | Live verification                                                           | Notes                                                                                 |
| --------------------------- | ---------------------------------------------------------------- | --------- | ------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| QR linking                  | `makeWASocket`, `connection.update.qr`, `initAuthCreds`          | Supported | Implemented; live exercised     | Linked test account; open reached (2026-12-08)                              | QR requires explicit interactive CLI.                                                 |
| Auth persistence            | Baileys `AuthenticationState` / `SignalKeyStore`; SQLite adapter | Supported | Implemented; offline tests pass | New MCP process resumed existing creds (2026-12-08)                         | Binary values use Baileys `BufferJSON`; local plaintext.                              |
| Connection lifecycle        | Baileys `connection.update`, `connect`, `end`, `logout`          | Supported | Implemented; partial live check | Pairing restart-required path and process restart reached open (2026-12-08) | Bounded retries; remote logout not tested.                                            |
| Exclusive local owner       | OS exclusive-create lock file                                    | n/a       | Implemented; offline tests pass | Local process tests                                                         | Single owner per account; no IPC/concurrent-client support.                           |
| History sync ingestion      | `messaging-history.set`, `messaging-history.status`              | Partial   | Implemented; live gate pending  | Fixture only                                                                | Coverage is limited to events observed.                                               |
| Incremental event ingestion | Baileys message/chat/contact/receipt events                      | Partial   | Implemented; live exercised     | One user-sent incoming event observed (2026-12-08)                          | Stable account/chat/message/participant key; history still partial.                   |
| Deletion handling           | `messages.delete`, `chats.delete`                                | Partial   | Implemented; live gate pending  | Fixture only                                                                | Local tombstones prevent replay resurrection.                                         |
| `link` CLI                  | local Baileys socket + terminal QR                               | Supported | Implemented; live exercised     | Authorized test account linked                                              | Explicit user action; interactive TTY required.                                       |
| `status` CLI                | local SQLite state                                               | n/a       | Implemented                     | Offline available                                                           | Does not expose credentials.                                                          |
| `unlink` CLI                | Baileys `logout()` when connected                                | Partial   | Late-event race fixed offline   | Device removal user-confirmed; relinked and MCP reopened                    | Revised confirmation flow offline-only; Baileys does not await logout acknowledgment. |
| `purge` CLI                 | Account-scoped SQLite cascade delete                             | n/a       | Implemented                     | Offline available                                                           | Confirmation required; does not broadly delete the data directory.                    |

## Messaging (Milestone 2)

| Operation                 | Upstream mechanism (Baileys 7.1.1)                                                                  | Upstream  | Implementation                                         | Live verification                                                          | Notes                                                                                            |
| ------------------------- | --------------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------ | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `list_chats`              | `chats.upsert` / `chats.update`, `messaging-history.set` events; local persistence                  | Partial   | read-only implemented (M2)                             | None                                                                       | No "fetch every chat" RPC; coverage depends on sync.                                             |
| `get_chat`                | Same local chat records                                                                             | Partial   | read-only implemented (M2)                             | None                                                                       | Unread state and metadata may lag app-state sync.                                                |
| `list_messages`           | `messages.upsert`, `messaging-history.set`, `fetchMessageHistory(count, oldestKey, ts)`             | Partial   | bounded read-only; offline tested                      | None                                                                       | 8 KiB per-message and 64 KiB page JSON budgets; omissions flagged; history partial.              |
| `get_message`             | Local message store keyed by account/chat/message ID                                                | Partial   | bounded read-only; offline tested                      | None                                                                       | JSON above 8 KiB is omitted with a warning; full retrieval is not available yet.                 |
| `list_unread`             | `Chat.unreadCount` from app-state sync                                                              | Partial   | read-only implemented (M2)                             | None                                                                       | May not match the phone exactly.                                                                 |
| `prepare_send_message`    | `sendMessage(jid, { text })`                                                                        | Supported | implemented; offline tested                            | One approved live submission; user reported receipt                        | Local CLI approval; protocol delivery receipt not independently confirmed.                       |
| `prepare_reply`           | `sendMessage(..., { quoted })` (`MiscMessageGenerationOptions.quoted`)                              | Supported | plain text only; offline tested                        | One-to-one and incoming group replies user-confirmed                       | Snapshot hash and plain-text preview bound; raw protocol fields withheld.                        |
| `prepare_forward`         | `sendMessage(..., { forward })`                                                                     | Supported | plain text only; offline tested                        | Incoming forward arrived with label; own forward arrived without, per user | Snapshot hash and text preview bound; Baileys omits the label on own messages without force.     |
| `prepare_edit`            | `sendMessage(..., { text, edit: WAMessageKey })`                                                    | Partial   | plain own text only; offline tested                    | One edit submitted; user confirmed edited text and label                   | Snapshot hash and text preview bound; 15-minute local check and server restrictions.             |
| `prepare_delete`          | `sendMessage(..., { delete: WAMessageKey })`; local delete-for-me via `chatModify({ deleteForMe })` | Partial   | plain text, separate scopes; offline tested            | Both scopes user-confirmed in separate live tests                          | Hash and text preview bound; local group deletion rejected; conservative one-hour revoke cutoff. |
| `prepare_reaction`        | `sendMessage(..., { react: { text, key } })`                                                        | Supported | implemented; offline tested                            | One-to-one reaction/removal and incoming group reaction user-confirmed     | Exact observed key and emoji bound; empty text removes a reaction.                               |
| `execute_approved_action` | Local approval store plus typed adapter call                                                        | n/a       | messaging mutations including deletion; offline tested | Text, reply, reaction, forward, edit and both deletion scopes submitted    | One dispatch; timeout/error is ambiguous and never retried.                                      |

## Contacts and groups (Milestone 3)

| Operation                | Upstream mechanism                                        | Upstream  | Implementation              | Live verification                                           | Notes                                                                             |
| ------------------------ | --------------------------------------------------------- | --------- | --------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `list_contacts`          | `contacts.upsert` / `contacts.update` events; local store | Partial   | local reads; offline tested | Linked-account consistency check                            | No fetch-all address book API; coverage depends on sync.                          |
| `search_contacts`        | Local literal search over synced contacts                 | Partial   | local reads; offline tested | One exact ID found in local search                          | Parameterized substring search; no network lookup.                                |
| `get_contact`            | Exact local contact record                                | Partial   | local reads; offline tested | One local ID matched list result                            | Exact observed ID only; no inferred alias resolution.                             |
| `list_groups`            | Locally synced chats                                      | Partial   | local reads; offline tested | Authorized test group observed                              | Locally observed group chats only; membership not guaranteed.                     |
| `get_group`              | `groupMetadata(jid)`                                      | Supported | live fetch; offline tested  | Test group subject matched                                  | Only locally observed groups; no invite codes returned.                           |
| `list_group_members`     | `GroupMetadata.participants` with admin roles             | Supported | live fetch; offline tested  | Two distinct member pages retrieved                         | Snapshot-bound pagination; roles as observed.                                     |
| `prepare_create_group`   | `groupCreate(subject, participants)`                      | Supported | implemented; offline tested | Submitted; group and participant user-confirmed             | Single-use approval; returned group ID does not confirm member joins.             |
| `prepare_add_members`    | `groupParticipantsUpdate(jid, participants, 'add')`       | Supported | implemented; offline tested | Add submitted and user confirmed; status unmatched          | Exact IDs; up to 10; unmatched server statuses retained without inferred aliases. |
| `prepare_remove_members` | `groupParticipantsUpdate(jid, participants, 'remove')`    | Supported | implemented; offline tested | New authorized attempt returned 200; removal user-confirmed | Exact IDs; up to 10; server enforces permissions.                                 |
| `prepare_archive_chat`   | `chatModify({ archive: true, lastMessages }, jid)`        | Supported | implemented; offline tested | Accepted and user-confirmed                                 | Explicit bound message reference; sync may be incomplete.                         |
| `prepare_unarchive_chat` | `chatModify({ archive: false, ... })`                     | Supported | implemented; offline tested | Accepted and user-confirmed                                 | Explicit bound message reference; sync may be incomplete.                         |
| `prepare_mute_chat`      | `chatModify({ mute }, jid)`                               | Partial   | implemented; offline tested | User confirmed mute before and unmuted after timed end      | Epoch milliseconds or null; no permanent mute; exact expiry instant not measured. |

## Lexical search (Milestone 4)

| Operation              | Upstream mechanism                         | Upstream          | Implementation          | Live verification                                           | Notes                                                                     |
| ---------------------- | ------------------------------------------ | ----------------- | ----------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------- |
| `search_messages`      | Local SQLite FTS5 (`bun:sqlite`)           | Supported locally | partial; offline tested | Controlled live records, pagination and exact time boundary | Literal-phrase text only; bounded indexing and transactional edit/delete. |
| `search_attachments`   | Local FTS5 over synced attachment metadata | Supported locally | partial; offline tested | Live document result checked against source message         | Direct filenames/captions only; no file download or extracted text.       |
| `search_conversations` | Local FTS5 over chat/contact metadata      | Supported locally | partial; offline tested | Live test-group chat found                                  | Exact local records; no identity merging.                                 |

## Media and documents (Milestone 5)

| Operation               | Upstream mechanism                                                              | Upstream             | Implementation                            | Live verification                                                                                        | Notes                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------- | -------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `list_media`            | Local message metadata (`imageMessage`, `videoMessage`, `documentMessage`, ...) | Partial              | implemented; offline tested               | None                                                                                                     | Only safely indexed synced messages; no download.                                                                          |
| `get_media_metadata`    | Local message content fields                                                    | Partial              | implemented; offline tested               | None                                                                                                     | Sender-declared fields and thumbnail presence only; original availability not checked.                                     |
| `download_media`        | `downloadContentFromMessage(...)` full stream                                   | Partial              | implemented; offline and live tested      | Incoming JPEG/PNG/MP4/PDF/Ogg originals downloaded, signature/size verified, private test copies removed | Originals only; 10 MiB, 30 seconds, SHA-256, MAC and limited MIME signature checks; no reupload/retry.                     |
| `prepare_send_media`    | `sendMessage` with validated `image`/`video`/`document`/`audio` content         | Supported            | implemented; offline and live tested      | User confirmed PNG/MP4/PDF/Ogg/JPEG appeared; JPEG's local record remains `PENDING`                      | Ogg uses canonical `audio/ogg; codecs=opus`; `PENDING` is Baileys' initial local status, not a failure signal.             |
| `extract_document_text` | Local `pdfjs-dist`, bounded ZIP/XML and UTF-8 readers (no Baileys capability)   | Unsupported upstream | PDF/text/DOCX implemented; offline tested | No live-path extraction performed                                                                        | Private PDFs, TXT, MD, CSV, LOG, valid JSON and DOCX main body; ZIP 256 entries/20 MiB expanded, XML 5 MiB, output 48 KiB. |
| `analyze_media`         | No Baileys analysis; optional configured local backend or MCP client            | Unsupported upstream | not started (M5)                          | None                                                                                                     | Never present binary retrieval as AI analysis.                                                                             |

## Voice notes (Milestone 6)

| Operation               | Upstream mechanism                                               | Upstream             | Implementation                              | Live verification          | Notes                                                                                                                      |
| ----------------------- | ---------------------------------------------------------------- | -------------------- | ------------------------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `list_voice_notes`      | Local messages with `audioMessage.ptt === true`                  | Partial              | implemented; offline tested (M6)            | None                       | Account-scoped, paginated synced records only; ordinary audio excluded.                                                    |
| `download_voice_note`   | `downloadContentFromMessage(...)` for audio                      | Partial              | implemented; offline tested (M6)            | None                       | PTT flag required; inherits media expiry, signature, size and timeout checks.                                              |
| `transcribe_voice_note` | FFmpeg normalization + loopback Whisper-compatible HTTP endpoint | Unsupported upstream | implemented; offline tested (M6)            | No real backend configured | Missing-backend error; numeric loopback only; stores language/model/message ID and FTS-indexes transcript.                 |
| `summarize_voice_note`  | MCP client receives stored transcript; no model call in tool     | Unsupported upstream | client-disclosure tool; offline tested (M6) | None                       | Explicitly returns `execution=mcp_client`, `modelInvoked=false`; transcript is untrusted.                                  |
| `translate_voice_note`  | MCP client receives stored transcript; no model call in tool     | Unsupported upstream | client-disclosure tool; offline tested (M6) | None                       | Target language included; explicitly no model invoked by tool.                                                             |
| `prepare_send_audio`    | `sendMessage` with `audio` and `ptt: true`                       | Supported            | implemented; offline tested (M6)            | No live send               | Distinct `send_audio` approval binds recipient, path, Ogg MIME, size, digest and PTT=true; one-shot CLI approval required. |

## Status (Milestone 7)

| Operation                 | Upstream mechanism                                                                      | Upstream    | Implementation   | Live verification | Notes                                                                                          |
| ------------------------- | --------------------------------------------------------------------------------------- | ----------- | ---------------- | ----------------- | ---------------------------------------------------------------------------------------------- |
| `list_statuses`           | Incoming `status@broadcast` messages via `messages.upsert`; history sync                | Partial     | not started (M7) | None              | No full status-feed fetch API; cached incoming status only.                                    |
| `get_status`              | Local cached status message                                                             | Partial     | not started (M7) | None              | Respect expiry and audience metadata where available.                                          |
| `prepare_publish_status`  | `sendMessage('status@broadcast', content, { statusJidList })`; text/image/video content | Partial     | not started (M7) | None              | Caller must supply audience JIDs; no audience-resolution helper found. Never broaden silently. |
| `prepare_reply_to_status` | No dedicated API; send a quoted direct message to the status author                     | Partial     | not started (M7) | None              | Requires live verification; no automatic read receipt.                                         |
| `prepare_delete_status`   | Generic revoke (`{ delete: key }`) may apply to `status@broadcast`                      | Unknown     | not started (M7) | None              | Not documented for status; verify live or return `UNSUPPORTED`.                                |
| `list_status_viewers`     | No viewer API found in Baileys 7.1.1                                                    | Unsupported | not started (M7) | None              | Must return `UNSUPPORTED`; do not fabricate viewers.                                           |

## Semantic search (Milestone 8)

| Operation         | Upstream mechanism                                                                | Upstream             | Implementation   | Live verification | Notes                                                                |
| ----------------- | --------------------------------------------------------------------------------- | -------------------- | ---------------- | ----------------- | -------------------------------------------------------------------- |
| `semantic_search` | Optional local embedding model + replaceable vector index; lexical search remains | Unsupported upstream | not started (M8) | None              | Must report model/version and coverage; works with backend disabled. |
