import {
  type AnyMessageContent,
  type AuthenticationState,
  DisconnectReason,
  type GroupMetadata,
  initAuthCreds,
  makeCacheableSignalKeyStore,
  type WAMessage,
  type WAMessageKey,
} from "@whiskeysockets/baileys";
import { AppError, ERROR_CODES } from "../core/errors";
import type { Logger } from "../core/logger";
import type { ConnectionState, WhatsAppRepository } from "../storage/repository";
import { baileysSocketFactory, type SocketAdapter, type SocketFactory } from "./adapter";
import { createAuthState, persistAuthCreds } from "./auth-state";
import { EventIngestion } from "./ingestion";
import { ConnectionLock } from "./lock";

export interface LifecycleOptions {
  readonly accountId: string;
  readonly lockPath: string;
  readonly repository: WhatsAppRepository;
  readonly logger: Logger;
  readonly socketFactory?: SocketFactory;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
  readonly maxReconnectAttempts?: number;
  readonly baseReconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  readonly onQr?: (qr: string) => void;
}

export interface ConnectionSnapshot {
  readonly state: ConnectionState;
  readonly reconnectAttempt: number;
  readonly nextReconnectAt?: string;
  readonly lastDisconnectCode?: number;
  readonly syncCoverage: Array<Record<string, unknown>>;
}

const TERMINAL_DISCONNECTS = new Set<number>([
  DisconnectReason.loggedOut,
  DisconnectReason.badSession,
  DisconnectReason.forbidden,
  DisconnectReason.multideviceMismatch,
]);

function statusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if ("output" in error) {
    const output = (error as { output?: { statusCode?: unknown } }).output;
    if (typeof output?.statusCode === "number") return output.statusCode;
  }
  if ("statusCode" in error && typeof (error as { statusCode?: unknown }).statusCode === "number") {
    return (error as { statusCode: number }).statusCode;
  }
  return undefined;
}

function waitFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Single-account lifecycle owner. No network access occurs until start(). */
export class WhatsAppLifecycle {
  readonly #options: LifecycleOptions;
  readonly #lock: ConnectionLock;
  readonly #ingestion: EventIngestion;
  readonly #socketFactory: SocketFactory;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #random: () => number;
  readonly #maxAttempts: number;
  readonly #baseDelay: number;
  readonly #maxDelay: number;
  #socket: SocketAdapter | undefined;
  #auth: AuthenticationState | undefined;
  #started = false;
  #stopping = false;
  #terminalDisconnect = false;
  #reconnectAttempt = 0;
  #nextReconnectAt: string | undefined;
  #lastDisconnectCode: number | undefined;
  #reconnectTask: Promise<void> | undefined;
  #retryRequested = false;
  #cancelDelay: (() => void) | undefined;

  constructor(options: LifecycleOptions) {
    this.#options = options;
    this.#lock = new ConnectionLock(options.lockPath, options.accountId);
    this.#ingestion = new EventIngestion(options.repository, options.logger);
    this.#socketFactory = options.socketFactory ?? baileysSocketFactory;
    this.#sleep = options.sleep ?? waitFor;
    this.#random = options.random ?? Math.random;
    this.#maxAttempts = options.maxReconnectAttempts ?? 8;
    this.#baseDelay = options.baseReconnectDelayMs ?? 1_000;
    this.#maxDelay = options.maxReconnectDelayMs ?? 60_000;
  }

  async getGroupMetadata(jid: string): Promise<GroupMetadata> {
    if (this.#options.repository.getConnectionState() !== "open" || !this.#socket?.groupMetadata) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Group metadata connection is not available");
    }
    try {
      return await this.#socket.groupMetadata(jid);
    } catch (error) {
      const code = statusCode(error);
      if (code === 401 || code === 403) {
        throw new AppError(ERROR_CODES.PERMISSION_DENIED, "Group metadata access was denied");
      }
      if (code === 404) throw new AppError(ERROR_CODES.NOT_FOUND, "Group metadata was not found");
      if (code === 429)
        throw new AppError(ERROR_CODES.RATE_LIMITED, "Group metadata was rate limited");
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Group metadata could not be retrieved");
    }
  }

  canUpdateGroupParticipants(): boolean {
    return (
      this.#options.repository.getConnectionState() === "open" &&
      typeof this.#socket?.groupParticipantsUpdate === "function"
    );
  }

  canCreateGroup(): boolean {
    return (
      this.#options.repository.getConnectionState() === "open" &&
      typeof this.#socket?.groupCreate === "function"
    );
  }

  async createGroup(subject: string, participants: string[]): Promise<GroupMetadata> {
    if (!this.canCreateGroup() || !this.#socket?.groupCreate) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Group creation is unavailable");
    }
    return this.#socket.groupCreate(subject, participants);
  }

  async updateGroupParticipants(
    jid: string,
    participants: string[],
    action: "add" | "remove",
  ): Promise<Array<{ status: string; jid: string | undefined }>> {
    if (!this.canUpdateGroupParticipants() || !this.#socket?.groupParticipantsUpdate) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Group participant updates are unavailable");
    }
    return this.#socket.groupParticipantsUpdate(jid, participants, action);
  }

  async start(link = false): Promise<void> {
    if (this.#started) return;
    await this.#lock.acquire();
    this.#started = true;
    this.#stopping = false;
    this.#terminalDisconnect = false;
    this.#reconnectAttempt = 0;
    this.#nextReconnectAt = undefined;
    this.#retryRequested = false;
    try {
      if (this.#options.repository.isRestoredAccountQuarantined()) {
        throw new AppError(
          ERROR_CODES.CONFLICT,
          "Restored account history is quarantined and cannot be linked or connected",
        );
      }
      if (link) {
        const existingCreds = this.#options.repository.loadCreds();
        if (existingCreds?.me || existingCreds?.registered) {
          throw new AppError(
            ERROR_CODES.CONFLICT,
            this.#options.repository.getConnectionState() === "logged_out"
              ? "Logged out with saved credentials. Run bun run cli -- unlink, verify removal in WhatsApp → Linked devices, then bun run cli -- link with the same account. Message history is retained."
              : "A linked account already exists; unlink explicitly before linking a different account",
          );
        }
        if (existingCreds) {
          // An interrupted first-time QR flow may have already persisted
          // ephemeral pairing keys. Resume those rather than wiping them.
          this.#auth = createAuthState(this.#options.repository).state;
        } else {
          this.#options.repository.clearSignalKeys();
          const creds = initAuthCreds();
          this.#options.repository.saveCreds(creds);
          this.#auth = createAuthState(this.#options.repository).state;
        }
      } else {
        this.#auth = createAuthState(this.#options.repository).state;
      }
      this.#options.repository.setConnectionState("connecting");
      this.#createSocket();
    } catch (error) {
      await this.#lock.release();
      this.#started = false;
      throw error;
    }
  }

  private freshAuthState(): AuthenticationState {
    const creds = this.#options.repository.loadCreds();
    if (!creds) {
      throw new Error("Link mode must provide initialized Baileys credentials");
    }
    return createAuthState(this.#options.repository).state;
  }

  #createSocket(): void {
    if (this.#stopping || this.#terminalDisconnect) return;
    let auth: AuthenticationState;
    try {
      auth = this.#auth ?? this.freshAuthState();
    } catch (error) {
      this.#options.repository.setConnectionState("error");
      this.#options.logger.error("unable to load authentication state", { error });
      return;
    }
    // Cache only the signal-key access layer. Credentials object remains the
    // persistent source, and is saved on each creds.update event.
    const cachedAuth: AuthenticationState = {
      creds: auth.creds,
      keys: makeCacheableSignalKeyStore(auth.keys, undefined),
    };
    this.#auth = auth;
    const socket = this.#socketFactory(cachedAuth);
    this.#socket = socket;
    this.#bindEvents(socket);
  }

  #bindEvents(socket: SocketAdapter): void {
    this.#ingestion.resetHistorySession();
    // Event buffers can flush after end/logout or after a replacement socket
    // exists. Never let stale events access a closed DB or resurrect auth.
    const active = () => this.#started && !this.#stopping && this.#socket === socket;
    const record = (value: unknown): value is Record<string, unknown> =>
      typeof value === "object" && value !== null && !Array.isArray(value);
    const records = (value: unknown): value is Record<string, unknown>[] =>
      Array.isArray(value) && value.every(record);
    const strings = (value: unknown): value is string[] =>
      Array.isArray(value) && value.every((item) => typeof item === "string");
    const invalid = (event: string) =>
      this.#options.logger.warn("invalid event envelope", { event });
    const dispatch = <T>(
      event: string,
      value: unknown,
      validate: (input: unknown) => input is T,
      handle: (data: T) => void,
    ) => {
      if (!active()) return;
      if (validate(value)) handle(value);
      else invalid(event);
    };
    socket.ev.on("connection.update", (value) => {
      dispatch("connection.update", value, record, (data) => this.#onConnectionUpdate(data));
    });
    socket.ev.on("creds.update", () => {
      if (active() && this.#auth) persistAuthCreds(this.#options.repository, this.#auth.creds);
    });
    socket.ev.on("messaging-history.set", (data) => {
      dispatch("messaging-history.set", data, record, (value) => this.#ingestion.history(value));
    });
    socket.ev.on("messaging-history.status", (data) => {
      dispatch("messaging-history.status", data, record, (value) =>
        this.#ingestion.historyStatus(value),
      );
    });
    socket.ev.on("chats.upsert", (data) => {
      dispatch("chats.upsert", data, records, (value) => this.#ingestion.chatsUpsert(value));
    });
    socket.ev.on("chats.update", (data) => {
      dispatch("chats.update", data, records, (value) => this.#ingestion.chatsUpdate(value));
    });
    socket.ev.on("chats.delete", (data) => {
      dispatch("chats.delete", data, strings, (value) => this.#ingestion.chatsDelete(value));
    });
    socket.ev.on("contacts.upsert", (data) => {
      dispatch("contacts.upsert", data, records, (value) => this.#ingestion.contactsUpsert(value));
    });
    socket.ev.on("contacts.update", (data) => {
      dispatch("contacts.update", data, records, (value) => this.#ingestion.contactsUpdate(value));
    });
    socket.ev.on("messages.upsert", (data) => {
      dispatch("messages.upsert", data, record, (value) => this.#ingestion.messagesUpsert(value));
    });
    socket.ev.on("messages.update", (data) => {
      dispatch("messages.update", data, records, (value) => this.#ingestion.messagesUpdate(value));
    });
    socket.ev.on("messages.delete", (data) => {
      dispatch("messages.delete", data, record, (value) => this.#ingestion.messagesDelete(value));
    });
    socket.ev.on("message-receipt.update", (data) => {
      dispatch("message-receipt.update", data, records, (value) => this.#ingestion.receipts(value));
    });
  }

  #onConnectionUpdate(update: Record<string, unknown>): void {
    const state = this.#options.repository;
    if (this.#terminalDisconnect) return;
    if (typeof update.qr === "string") {
      state.setConnectionState("qr");
      this.#options.onQr?.(update.qr);
      return;
    }
    if (update.connection === "open") {
      this.#retryRequested = false;
      this.#cancelDelay?.();
      this.#reconnectAttempt = 0;
      this.#nextReconnectAt = undefined;
      this.#lastDisconnectCode = undefined;
      state.setConnectionState("open", this.#socket?.user?.id, this.#socket?.user?.lid);
      this.#options.logger.info("WhatsApp connection opened");
      return;
    }
    if (update.connection !== "close") return;
    this.#ingestion.resetHistorySession();

    const disconnect = update.lastDisconnect as { error?: unknown } | undefined;
    const code = statusCode(disconnect?.error);
    this.#lastDisconnectCode = code;
    if (code !== undefined && TERMINAL_DISCONNECTS.has(code)) {
      this.#terminalDisconnect = true;
      this.#retryRequested = false;
      this.#cancelDelay?.();
      this.#nextReconnectAt = undefined;
      state.setConnectionState("logged_out");
      this.#options.logger.warn("WhatsApp session is no longer valid; explicit relink required", {
        code,
      });
      return;
    }
    if (this.#stopping) {
      state.setConnectionState("disconnected");
      return;
    }
    void this.#scheduleReconnect();
  }

  async #scheduleReconnect(): Promise<void> {
    if (this.#stopping || this.#terminalDisconnect) return;
    if (this.#reconnectTask) {
      if (!this.#nextReconnectAt) this.#retryRequested = true;
      return;
    }
    this.#reconnectTask = this.reconnectOnce()
      .catch((error) => {
        this.#options.logger.error("Unable to schedule reconnect", { error });
        this.#nextReconnectAt = undefined;
      })
      .finally(() => {
        this.#reconnectTask = undefined;
        if (this.#retryRequested) {
          this.#retryRequested = false;
          void this.#scheduleReconnect();
        }
      });
    await this.#reconnectTask;
  }

  private reconnectDelayMs(): number {
    if (this.#reconnectAttempt >= this.#maxAttempts) return this.#maxDelay;
    const exponent = Math.min(this.#reconnectAttempt, 20);
    const cap = Math.min(this.#maxDelay, this.#baseDelay * 2 ** exponent);
    return Math.floor(cap * (0.5 + this.#random() * 0.5));
  }

  private waitForReconnect(delay: number): Promise<void> {
    if (this.#options.sleep) return this.#sleep(delay);
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delay);
      this.#cancelDelay = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  private reconnectCancelled(): boolean {
    return this.#stopping || this.#terminalDisconnect || this.#reconnectAttempt === 0;
  }

  private async reconnectOnce(): Promise<void> {
    if (this.#stopping || this.#terminalDisconnect) return;
    const delay = this.reconnectDelayMs();
    this.#reconnectAttempt = Math.min(this.#reconnectAttempt + 1, this.#maxAttempts);
    this.#nextReconnectAt = new Date(Date.now() + delay).toISOString();
    this.#options.repository.setConnectionState("reconnecting");
    this.#options.logger.warn("WhatsApp connection lost; reconnecting with bounded backoff", {
      attempt: this.#reconnectAttempt,
      maxAttempts: this.#maxAttempts,
      delayMs: delay,
    });
    await this.waitForReconnect(delay);
    this.#cancelDelay = undefined;
    this.#nextReconnectAt = undefined;
    if (this.reconnectCancelled()) return;
    if (this.#socket?.connect) {
      try {
        await this.#socket.connect();
        return;
      } catch (error) {
        this.#options.logger.warn("reconnect attempt failed", { error });
        if (this.reconnectCancelled()) return;
        this.#retryRequested = false;
      }
    }
    this.#socket = undefined;
    try {
      this.#createSocket();
    } catch (error) {
      this.#options.logger.warn("Socket creation failed; retrying with backoff", { error });
      this.#retryRequested = true;
    }
  }

  async stop(): Promise<void> {
    if (!this.#started) return;
    this.#stopping = true;
    this.#cancelDelay?.();
    this.#nextReconnectAt = undefined;
    const socket = this.#socket;
    this.#socket = undefined;
    try {
      await socket?.end();
    } finally {
      if (this.#options.repository.getConnectionState() !== "logged_out") {
        this.#options.repository.setConnectionState("disconnected");
      }
      await this.#lock.release();
      this.#started = false;
    }
  }

  async unlink(confirmRemoteLogout: () => Promise<boolean>): Promise<void> {
    const acquiredHere = !this.#started;
    if (acquiredHere) await this.#lock.acquire();
    this.#stopping = true;
    try {
      const state = this.#options.repository.getConnectionState();
      if (state !== "logged_out") {
        if (!this.#socket || state !== "open") {
          throw new AppError(ERROR_CODES.UNAVAILABLE, "Cannot confirm logout while disconnected");
        }
        await this.#socket.logout();
      }
      // Baileys logout() sends a node but does not await a server response.
      // A trusted interactive user must verify the companion device was removed.
      if (!(await confirmRemoteLogout())) {
        throw new AppError(
          ERROR_CODES.UNAVAILABLE,
          "Remote logout was not confirmed; local credentials were retained",
        );
      }
      this.#options.repository.db
        .transaction(() => {
          this.#options.repository.clearSignalKeys();
          this.#options.repository.db
            .query("DELETE FROM auth_creds WHERE account_id=?")
            .run(this.#options.accountId);
          this.#options.repository.setConnectionState("logged_out");
        })
        .immediate();
      this.#socket = undefined;
    } finally {
      if (acquiredHere) await this.#lock.release();
    }
  }

  async waitForState(
    targets: readonly ConnectionState[],
    timeoutMs = 120_000,
  ): Promise<ConnectionState> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const state = this.#options.repository.getConnectionState();
      if (targets.includes(state)) return state;
      await this.#sleep(100);
    }
    throw new Error("Timed out waiting for WhatsApp connection state");
  }

  snapshot(): ConnectionSnapshot {
    return {
      state: this.#options.repository.getConnectionState(),
      reconnectAttempt: this.#reconnectAttempt,
      ...(this.#nextReconnectAt === undefined ? {} : { nextReconnectAt: this.#nextReconnectAt }),
      ...(this.#lastDisconnectCode === undefined
        ? {}
        : { lastDisconnectCode: this.#lastDisconnectCode }),
      syncCoverage: this.#options.repository.listSyncCoverage(),
    };
  }

  /** Does not reconnect, retry, fetch previews, or return message contents. */
  async sendText(recipient: string, text: string): Promise<string | undefined> {
    if (this.#options.repository.getConnectionState() !== "open" || !this.#socket?.sendMessage) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "WhatsApp connection is not open");
    }
    const sent = await this.#socket.sendMessage(recipient, { text, linkPreview: null });
    return sent?.key.id ?? undefined;
  }

  /** Send a single explicitly approved group mention; never expand to mention-all. */
  async sendMention(
    recipient: string,
    wireText: string,
    participant: string,
  ): Promise<string | undefined> {
    if (this.#options.repository.getConnectionState() !== "open" || !this.#socket?.sendMessage) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "WhatsApp connection is not open");
    }
    const sent = await this.#socket.sendMessage(recipient, {
      text: wireText,
      mentions: [participant],
      linkPreview: null,
    });
    return sent?.key.id ?? undefined;
  }

  /** Sends only already validated bytes supplied by the media mutation service. */
  async sendMedia(
    recipient: string,
    media: { mime: string; bytes: Buffer; fileName: string; caption: string; ptt?: boolean },
  ): Promise<string | undefined> {
    if (this.#options.repository.getConnectionState() !== "open" || !this.#socket?.sendMessage) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "WhatsApp connection is not open");
    }
    let content: AnyMessageContent;
    if (media.mime.startsWith("image/")) {
      content = {
        image: media.bytes,
        mimetype: media.mime,
        ...(media.caption ? { caption: media.caption } : {}),
      };
    } else if (media.mime.startsWith("video/")) {
      content = {
        video: media.bytes,
        mimetype: media.mime,
        ...(media.caption ? { caption: media.caption } : {}),
      };
    } else if (media.mime.startsWith("audio/")) {
      // Match Baileys' own MIME default for Opus in Ogg containers.
      content = {
        audio: media.bytes,
        mimetype: "audio/ogg; codecs=opus",
        ...(media.ptt === true ? { ptt: true } : {}),
      };
    } else {
      content = {
        document: media.bytes,
        mimetype: media.mime,
        fileName: media.fileName,
        ...(media.caption ? { caption: media.caption } : {}),
      };
    }
    const sent = await this.#socket.sendMessage(recipient, content);
    return sent?.key.id ?? undefined;
  }

  /** Publishes a text status to the explicitly supplied audience only. */
  async publishTextStatus(text: string, audienceJids: string[]): Promise<string | undefined> {
    if (this.#options.repository.getConnectionState() !== "open" || !this.#socket?.sendMessage) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "WhatsApp connection is not open");
    }
    const sent = await this.#socket.sendMessage(
      "status@broadcast",
      { text },
      { statusJidList: audienceJids },
    );
    return sent?.key.id ?? undefined;
  }

  /** Publishes validated image/video bytes to the explicitly supplied audience only. */
  async publishMediaStatus(
    type: "image" | "video",
    bytes: Buffer,
    mime: string,
    caption: string,
    audienceJids: string[],
  ): Promise<string | undefined> {
    if (this.#options.repository.getConnectionState() !== "open" || !this.#socket?.sendMessage) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "WhatsApp connection is not open");
    }
    const content: AnyMessageContent =
      type === "image"
        ? { image: bytes, mimetype: mime, ...(caption ? { caption } : {}) }
        : { video: bytes, mimetype: mime, ...(caption ? { caption } : {}) };
    const sent = await this.#socket.sendMessage("status@broadcast", content, {
      statusJidList: audienceJids,
    });
    return sent?.key.id ?? undefined;
  }

  /** Quote only the approved message snapshot; never fetch a link preview. */
  async sendReply(recipient: string, text: string, quoted: WAMessage): Promise<string | undefined> {
    if (this.#options.repository.getConnectionState() !== "open" || !this.#socket?.sendMessage) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "WhatsApp connection is not open");
    }
    const sent = await this.#socket.sendMessage(recipient, { text, linkPreview: null }, { quoted });
    return sent?.key.id ?? undefined;
  }

  /** Forward the approved snapshot using Baileys' native forwarding semantics. */
  async forwardMessage(recipient: string, source: WAMessage): Promise<string | undefined> {
    if (this.#options.repository.getConnectionState() !== "open" || !this.#socket?.sendMessage) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "WhatsApp connection is not open");
    }
    const sent = await this.#socket.sendMessage(recipient, { forward: source });
    return sent?.key.id ?? undefined;
  }

  /** Send the approved reaction key and emoji once; empty text removes it. */
  async sendReaction(
    recipient: string,
    key: WAMessageKey,
    text: string,
  ): Promise<string | undefined> {
    if (this.#options.repository.getConnectionState() !== "open" || !this.#socket?.sendMessage) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "WhatsApp connection is not open");
    }
    const sent = await this.#socket.sendMessage(recipient, { react: { key, text } });
    return sent?.key.id ?? undefined;
  }

  /** Submit a single native Baileys edit; no link preview fetch or retry. */
  async editText(recipient: string, key: WAMessageKey, text: string): Promise<string | undefined> {
    if (this.#options.repository.getConnectionState() !== "open" || !this.#socket?.sendMessage) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "WhatsApp connection is not open");
    }
    const sent = await this.#socket.sendMessage(recipient, { text, edit: key, linkPreview: null });
    return sent?.key.id ?? undefined;
  }

  /** Account-scoped deletion uses Baileys app-state patch, not a revoke message. */
  async deleteForMe(recipient: string, key: WAMessageKey, timestampSeconds: number): Promise<void> {
    if (this.#options.repository.getConnectionState() !== "open" || !this.#socket?.chatModify) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "WhatsApp local deletion is unavailable");
    }
    await this.#socket.chatModify(
      { deleteForMe: { key, timestamp: timestampSeconds, deleteMedia: false } },
      recipient,
    );
  }

  canDeleteForMe(): boolean {
    return (
      this.#options.repository.getConnectionState() === "open" &&
      typeof this.#socket?.chatModify === "function"
    );
  }

  canArchiveChat(): boolean {
    return (
      this.#options.repository.getConnectionState() === "open" &&
      typeof this.#socket?.chatModify === "function"
    );
  }

  async archiveChat(
    jid: string,
    archive: boolean,
    message: { key: WAMessageKey; messageTimestamp: number },
  ): Promise<void> {
    if (!this.canArchiveChat() || !this.#socket?.chatModify) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Chat archive is unavailable");
    }
    await this.#socket.chatModify({ archive, lastMessages: [message] }, jid);
  }

  canMuteChat(): boolean {
    return (
      this.#options.repository.getConnectionState() === "open" &&
      typeof this.#socket?.chatModify === "function"
    );
  }

  async muteChat(jid: string, muteUntilMs: number | null): Promise<void> {
    if (!this.canMuteChat() || !this.#socket?.chatModify) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "Chat mute is unavailable");
    }
    await this.#socket.chatModify({ mute: muteUntilMs }, jid);
  }

  /** A revoke is distinct from delete-for-me; the server decides whether it applies. */
  async deleteForEveryone(recipient: string, key: WAMessageKey): Promise<string | undefined> {
    if (this.#options.repository.getConnectionState() !== "open" || !this.#socket?.sendMessage) {
      throw new AppError(ERROR_CODES.UNAVAILABLE, "WhatsApp deletion is unavailable");
    }
    const sent = await this.#socket.sendMessage(recipient, { delete: key });
    return sent?.key.id ?? undefined;
  }

  canSend(): boolean {
    return (
      this.#options.repository.getConnectionState() === "open" &&
      typeof this.#socket?.sendMessage === "function"
    );
  }

  canPublishStatus(): boolean {
    return this.canSend();
  }
}
