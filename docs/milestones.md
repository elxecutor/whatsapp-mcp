# Milestone ledger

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

## Milestone 1 — P0: authentication, connection and persistence — **not started**

Dependencies: Milestone 0.

Gate: offline lifecycle tests pass; authorized live QR link, receive event,
restart without relink and reconnect demonstrated. No credentials in Git/logs.
If no test account is available, mark live gate pending.

---

## Milestone 2 — P0: messaging and approval system — **not started**

Dependencies: Milestone 1.

Gate: pagination, deduplication, incoming events, approval rejection/replay/
expiry, exact recipient binding and ambiguous-send handling tested. Authorized
live send/reply and each supported mutation tested separately.

---

## Milestone 3 — P1: contacts and groups — **not started**

Dependencies: Milestones 1–2 (approval system).

Gate: contact identity resolution and group metadata tests; live read validation
and approved group mutations in a dedicated test group.

---

## Milestone 4 — P1: advanced search (lexical) — **not started**

Dependencies: Milestones 1–2.

Gate: deterministic fixtures verify combined filters, Unicode, date boundaries,
updates/deletes, injection resistance and pagination; latency measured.

---

## Milestone 5 — P1: media and documents — **not started**

Dependencies: Milestones 1–2.

Gate: fixture and authorized live send/download tests, file size limits,
traversal and MIME mismatch rejection, cleanup and unavailable media handling.

---

## Milestone 6 — P1: voice notes — **not started**

Dependencies: Milestones 1–2, 5.

Gate: known audio fixture transcription, conversion, timeout and missing-backend
tests; approved live audio/voice-note round trip where supported.

---

## Milestone 7 — P1: status management — **not started**

Dependencies: Milestones 1–2.

Gate: verify pinned Baileys capabilities; authorized test-account status
publish/retrieve/delete/reply and viewer access individually where supported.

---

## Milestone 8 — P2: semantic search and multi-client local operation — **not started**

Dependencies: Milestones 1–9 (lexical search, storage).

Gate: semantic retrieval evaluation, disabled-backend behavior, concurrent client
isolation/locking and clean shutdown tested.

---

## Milestone 9 — P0 release gate: security, reliability and documentation — **not started**

Dependencies: all prior milestones as applicable.

Gate: full regression, clean install, MCP protocol tests, restart/reconnect,
migration, backup/restore, failure and security tests; limitations documented.
