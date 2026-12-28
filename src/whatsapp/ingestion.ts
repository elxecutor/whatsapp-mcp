import type { Logger } from "../core/logger";
import type { EventProvenance, WhatsAppRepository } from "../storage/repository";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function arrayOfRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.map(asRecord).filter((entry): entry is Record<string, unknown> => entry !== undefined)
    : [];
}

/** Idempotent event/history normalization shared by lifecycle and tests. */
export class EventIngestion {
  // Baileys can emit completion before delivering buffered history batches.
  readonly #completed = new Map<string, boolean>();

  resetHistorySession(): void {
    this.#completed.clear();
  }
  readonly #repository: WhatsAppRepository;
  readonly #logger: Logger | undefined;

  constructor(repository: WhatsAppRepository, logger?: Logger) {
    this.#repository = repository;
    this.#logger = logger;
  }

  history(data: Record<string, unknown>): void {
    for (const chat of arrayOfRecords(data.chats)) this.#repository.saveChat(chat);
    for (const contact of arrayOfRecords(data.contacts)) this.#repository.saveContact(contact);
    for (const message of arrayOfRecords(data.messages))
      this.#repository.saveMessage(message, "history");
    const syncType = String(data.syncType ?? "unknown");
    const progress = typeof data.progress === "number" ? data.progress : undefined;
    const completion = this.#completed.get(syncType);
    this.#repository.setSyncCoverage({
      syncType,
      // A history batch flag such as `isLatest` identifies the batch position,
      // not a server-confirmed completion of all history synchronization.
      status: completion === undefined ? "in_progress" : "complete",
      explicit: completion ?? false,
      ...(progress === undefined ? {} : { progress }),
    });
    this.#repository.recordEvent("history_set", syncType, "history");
    this.#logger?.debug("history batch ingested", {
      chatCount: arrayOfRecords(data.chats).length,
      contactCount: arrayOfRecords(data.contacts).length,
      messageCount: arrayOfRecords(data.messages).length,
      syncType,
    });
  }

  historyStatus(data: Record<string, unknown>): void {
    const syncType = String(data.syncType ?? "unknown");
    const status = data.status === "complete" ? "complete" : "paused";
    if (status === "complete") this.#completed.set(syncType, data.explicit === true);
    else this.#completed.delete(syncType);
    this.#repository.setSyncCoverage({
      syncType,
      status,
      explicit: data.explicit === true,
      ...(status === "complete" ? { completedAt: new Date().toISOString() } : {}),
    });
  }

  private saveChats(chats: Record<string, unknown>[]): void {
    for (const chat of chats) this.#repository.saveChat(chat);
  }

  chatsUpsert(chats: Record<string, unknown>[]): void {
    this.saveChats(chats);
  }

  chatsUpdate(chats: Record<string, unknown>[]): void {
    this.saveChats(chats);
  }

  chatsDelete(jids: string[]): void {
    for (const jid of jids) this.#repository.tombstoneChat(jid);
  }

  private saveContacts(contacts: Record<string, unknown>[]): void {
    for (const contact of contacts) this.#repository.saveContact(contact);
  }

  contactsUpsert(contacts: Record<string, unknown>[]): void {
    this.saveContacts(contacts);
  }

  contactsUpdate(contacts: Record<string, unknown>[]): void {
    this.saveContacts(contacts);
  }

  messagesUpsert(data: Record<string, unknown>): void {
    const provenance: EventProvenance = data.type === "append" ? "history_request" : "event";
    for (const message of arrayOfRecords(data.messages)) {
      this.#repository.saveMessage(message, provenance);
    }
  }

  messagesUpdate(updates: Record<string, unknown>[]): void {
    for (const update of updates) {
      const key = asRecord(update.key);
      const patch = asRecord(update.update);
      if (key && patch) this.#repository.updateMessage(key, patch);
    }
  }

  messagesDelete(data: Record<string, unknown>): void {
    const keys = Array.isArray(data.keys) ? data.keys : [];
    for (const candidate of keys) {
      const key = asRecord(candidate);
      if (key) this.#repository.tombstoneMessage(key, "everyone");
    }
    if (data.all === true && typeof data.jid === "string") {
      this.#repository.tombstoneChat(data.jid);
    }
  }

  receipts(updates: Record<string, unknown>[]): void {
    for (const update of updates) {
      const key = asRecord(update.key);
      const receipt = asRecord(update.receipt);
      if (key && receipt) this.#repository.saveReceipt(key, receipt);
    }
  }
}
