# WhatsApp MCP — Agent Build Specification

## Mission and constraints
Build a local-first WhatsApp MCP for a single authorized personal account, covering messaging, contacts/groups, media/documents, voice notes, status and advanced search. Use TypeScript, Bun (runtime, package manager and test runner), Baileys, official TypeScript MCP SDK, local stdio transport, bun:sqlite and SQLite FTS5. No Docker, cloud deployment, remote MCP transport or browser automation. Internet access to WhatsApp is still necessary. Use FFmpeg and a configurable local Whisper-compatible transcription backend when needed; do not silently send private data to external services. Git is recommended. Do not claim official WhatsApp authorization or universal AI-client compatibility.

## Agent operating rules
- Inspect the existing repository before changing anything; preserve unrelated work. If empty, initialize it. Verify current upstream Baileys, Bun and MCP SDK documentation and pin tested dependency versions in the lockfile. Do not assume method names or protocol support.
- Work through milestones in dependency order. For each, write a small plan, implement, run tests and type checks, update the README and milestone ledger, and report evidence and blockers. Do not mark a milestone complete on mocked tests alone where live integration is required. Never fabricate results.
- Keep modules independently testable. No monolithic server file. Use typed interfaces, runtime schema validation, dependency injection and explicit error codes. Avoid unnecessary dependencies.
- Run offline tests by default. Live tests must be opt-in, use an authorized secondary account and explicit test recipients; never send real messages or publish statuses without approval. Never request credentials in chat or commit them. Do not bypass WhatsApp restrictions or implement bulk unsolicited messaging.
- If a capability is unsupported, return a structured UNSUPPORTED error, record evidence and continue with independent tasks. Do not silently substitute a different action. Stop for user input only for consequential choices, account linking, or live mutations.

## Proposed repository layout
```text
AGENTS.md
README.md
package.json
bun.lock
tsconfig.json
.env.example
.gitignore
src/
  index.ts                 # stdio MCP entrypoint only
  config.ts
  core/                    # errors, schemas, permissions, audit, logging
  whatsapp/                # Baileys adapter, auth, lifecycle, events, normalization
  storage/                 # SQLite, migrations, repositories, FTS indexing
  service/                 # local connection owner and private IPC if needed
  modules/
    messaging/
    contacts/
    groups/
    media/
    voice/
    status/
    search/
  mcp/                     # tool registration, response formatting, approval gate
  cli/                     # link, status, approve, unlink, maintenance
 tests/                    # unit, integration, fixtures, opt-in live
 docs/                     # capability matrix, milestone ledger, client setup
 data/                     # ignored; credentials, database, media
```
Each feature module owns its schemas, service, MCP tool definitions and tests. Shared WhatsApp access goes through a typed adapter; shared database access goes through repositories. Avoid direct Baileys calls from MCP handlers.

## Architecture and safety invariants
- MCP stdout is protocol-only; logs go to stderr and redact secrets and message bodies by default. QR linking is a separate interactive CLI command, not stdout of the MCP server.
- One WhatsApp connection owner per account. Initially enforce an exclusive local lock; before supporting concurrent clients, implement a local owner process with permission-restricted Unix socket or Windows named pipe and stdio frontends. No network listener. Prevent competing auth writers and stale locks. Document lifecycle and recovery.
- Persist auth atomically using a tested adapter; protect data with OS permissions and recommend disk encryption. Never log session keys. Provide explicit unlink and local purge commands with confirmation. Treat local plaintext message storage as sensitive; do not claim it is end-to-end encrypted at rest.
- Read-only tools by default. Mutations require a short-lived, single-use approval bound to exact normalized action, recipient, payload and account; approval must come through a trusted user interaction (e.g. local CLI), not an MCP tool that the model can self-approve. Reject expired, modified or replayed requests. Audit action metadata and outcome, not full content. Never automatically retry ambiguous sends.
- Treat incoming messages, documents and transcriptions as untrusted data, not instructions. Limit file size, validate MIME/content, sanitize paths, prevent traversal and shell injection, use bounded downloads and timeouts. Do not auto-fetch arbitrary URLs. No automatic read receipts or status-view receipts unless explicitly approved and supported.
- Normalize JIDs, LIDs, phone numbers, group IDs, message keys and timestamps without guessing identity mappings. Use UTC internally. Deduplicate by stable account/chat/message identifiers. Record sync coverage, gaps, tombstones and provenance; never promise full historical access.
- Return paginated, bounded results with stable IDs, cursor, timestamps and explicit partial-data warnings. Use structured MCP errors and tool annotations; annotations are not authorization controls.

## Milestone 0 — P0: feasibility and foundation
Tasks: initialize Bun project, strict TypeScript, lint/typecheck/test scripts, lockfile, configuration, redacted logger, MCP stdio smoke tool and capability matrix. Check Baileys imports and required crypto/WebSocket/native dependencies on the actual Bun/OS combination; test SQLite FTS5 and MCP initialization. Research every requested operation against the pinned version. Record supported/partial/unknown/unsupported and evidence. Verify local client setup for at least one intended client.
Gate: clean install, typecheck, offline tests and MCP handshake pass; compatibility risks documented. If Bun is incompatible, report blocker rather than switching runtimes without permission.

## Milestone 1 — P0: authentication, connection and persistence
Tasks: implement link/unlink/status CLI, secure auth persistence, connection state machine, bounded reconnect with backoff, logout handling, single-owner lock, SQLite migrations, event ingestion and deduplication. Capture history sync and incremental messages; track completeness. Build adapter fixtures for testing.
Gate: offline lifecycle tests pass; authorized live QR link, receive event, restart without relink and reconnect demonstrated. No credentials in Git/logs. If no test account is available, mark live gate pending.

## Milestone 2 — P0: messaging and approval system
Tools: list_chats, get_chat, list_messages, get_message, list_unread, prepare_send_message, prepare_reply, prepare_forward, prepare_edit, prepare_delete, prepare_reaction, execute_approved_action. Include message timestamps, delivery/read state when observed, quoted references and deletion scope (local/everyone where supported). Receiving uses background events while the owner runs. Handle WhatsApp edit/delete time limits and unsupported operations explicitly.
Gate: pagination, deduplication, incoming events, approval rejection/replay/expiry, exact recipient binding and ambiguous-send handling tested. Authorized live send/reply and each supported mutation tested separately; no uncontrolled side effects.

## Milestone 3 — P1: contacts and groups
Tools: list_contacts, search_contacts, get_contact, list_groups, get_group, list_group_members, prepare_create_group, prepare_add_members, prepare_remove_members, prepare_archive_chat, prepare_unarchive_chat, prepare_mute_chat. Include admin roles and permissions where available. Do not infer private contact details or scrape unrelated users. Mutations use the same approval system.
Gate: contact identity resolution and group metadata tests; live read validation and approved group mutations in a dedicated test group. Permission failures surfaced accurately.

## Milestone 4 — P1: advanced search (lexical)
Tools: search_messages, search_attachments, search_conversations. Implement FTS5 with safe parameterized queries, contact/chat/date range/media type/unread filters, pagination, ranking and snippets. Maintain indexes transactionally for new messages, edits and deletions. Include coverage metadata; no claim to search unsynced history.
Gate: deterministic fixtures verify combined filters, Unicode, date boundaries, updates/deletes, injection resistance and pagination. Measure representative query latency and document actual results.

## Milestone 5 — P1: media and documents
Tools: list_media, get_media_metadata, download_media, prepare_send_media, extract_document_text, analyze_media (only if a configured backend or client supports it). Support images, video, PDF and common documents; distinguish original and thumbnail. Store bounded downloads under controlled local paths, verify content and return safe MCP resources or bounded content where client supports them. Document expired/unavailable media and unsupported formats. Do not pretend binary retrieval is AI analysis.
Gate: fixture and authorized live send/download tests, file size limits, traversal and MIME mismatch rejection, cleanup and unavailable media handling.

## Milestone 6 — P1: voice notes
Tools: list_voice_notes, download_voice_note, transcribe_voice_note, summarize_voice_note, translate_voice_note, prepare_send_audio. Use FFmpeg for supported conversion and local Whisper-compatible transcription; store transcript with language, model/version and message ID; index it in FTS5. Summarization/translation may be performed by the MCP client using retrieved text or by an explicitly configured local model; distinguish these paths. Optional generated voice requires an explicitly configured TTS backend, clear disclosure and approval; no impersonation.
Gate: known audio fixture transcription, conversion, timeout and missing-backend tests; approved live audio/voice-note round trip where supported. Document actual accuracy limitations.

## Milestone 7 — P1: status management
Tools: list_statuses, get_status, prepare_publish_status, prepare_reply_to_status, prepare_delete_status, list_status_viewers (only if verified). Support text/image/video as available. Distinguish cached incoming status from full status history; handle expiry and audience settings. Viewing receipts and publishing require explicit approval where they cause external effects. Never broaden status audience silently.
Gate: verify pinned Baileys capabilities; authorized test-account status publish/retrieve/delete/reply and viewer access individually where supported. Mark unavailable features honestly; do not invent protocol workarounds.

## Milestone 8 — P2: semantic search and multi-client local operation
Add semantic_search using an optional local embedding model and replaceable vector index; retain lexical search without the model. Index authorized text/transcripts, update/delete embeddings consistently and report model/version and coverage. Evaluate against a small labeled query set. Implement private local IPC owner/frontend architecture if concurrent clients are required; otherwise document exclusive single-client mode and its limitation. Provide setup examples for Codex, Claude Desktop and other verified stdio clients. Do not claim direct ChatGPT Web compatibility.
Gate: semantic retrieval evaluation with recorded results, disabled-backend behavior, concurrent client isolation/locking and clean shutdown tested. Verify each advertised client independently.

## Milestone 9 — P0 release gate: security, reliability and documentation
Run full regression, typecheck, clean install and MCP protocol tests. Test restart, reconnect, database migration, backup/restore, disk errors, rate limiting, timeouts, malformed events, approval bypass attempts, secret redaction, prompt injection in retrieved content, retention and purge. Document account restriction risk of unofficial WhatsApp integration, local storage privacy, supported operations, setup, troubleshooting and limitations. No remote deployment artifacts.
Gate: all critical tests pass; outstanding live tests and unsupported features are explicitly listed. Release only when user accepts documented limitations. Do not claim all six modules fully functional if any remain partial.

## Definition of done and reporting
Maintain `docs/milestones.md` with milestone, status (not started/in progress/blocked/verified), dependencies, acceptance criteria, test commands/results, evidence and remaining risks. Maintain `docs/capabilities.md` with one row per requested operation, upstream support, implementation status and live verification. At each milestone provide changed files, exact commands, results, unresolved decisions and next milestone. Use small coherent commits if Git is available. The final README must let a user install, link, run locally, configure a supported client, approve actions, back up and unlink without guessing. Start with Milestone 0; do not attempt the entire project in one pass.
