import makeWASocket, {
  type AnyMessageContent,
  type AuthenticationState,
  type ChatModification,
  type GroupMetadata,
  type MiscMessageGenerationOptions,
  type WAMessage,
} from "@whiskeysockets/baileys";
import { silentBaileysLogger } from "./baileys-logger";

export interface SocketEvents {
  on(event: "connection.update", listener: (update: Record<string, unknown>) => void): void;
  on(event: "creds.update", listener: (update: Record<string, unknown>) => void): void;
  on(event: "messaging-history.set", listener: (data: Record<string, unknown>) => void): void;
  on(event: "messaging-history.status", listener: (data: Record<string, unknown>) => void): void;
  on(event: "chats.upsert", listener: (data: Record<string, unknown>[]) => void): void;
  on(event: "chats.update", listener: (data: Record<string, unknown>[]) => void): void;
  on(event: "chats.delete", listener: (data: string[]) => void): void;
  on(event: "contacts.upsert", listener: (data: Record<string, unknown>[]) => void): void;
  on(event: "contacts.update", listener: (data: Record<string, unknown>[]) => void): void;
  on(event: "messages.upsert", listener: (data: Record<string, unknown>) => void): void;
  on(event: "messages.update", listener: (data: Record<string, unknown>[]) => void): void;
  on(event: "messages.delete", listener: (data: Record<string, unknown>) => void): void;
  on(event: "message-receipt.update", listener: (data: Record<string, unknown>[]) => void): void;
}

export interface SocketAdapter {
  readonly ev: SocketEvents;
  readonly user?: { id?: string; lid?: string };
  end(error?: Error): Promise<void> | void;
  logout(): Promise<void>;
  connect?(): Promise<void>;
  sendMessage?(
    jid: string,
    content: AnyMessageContent,
    options?: MiscMessageGenerationOptions,
  ): Promise<WAMessage | undefined>;
  chatModify?(mod: ChatModification, jid: string): Promise<void>;
  groupMetadata?(jid: string): Promise<GroupMetadata>;
  groupCreate?(subject: string, participants: string[]): Promise<GroupMetadata>;
  groupParticipantsUpdate?(
    jid: string,
    participants: string[],
    action: "add" | "remove",
  ): Promise<Array<{ status: string; jid: string | undefined }>>;
}

export type SocketFactory = (auth: AuthenticationState) => SocketAdapter;

/** Concrete Baileys factory isolated behind an injectable adapter interface. */
export const baileysSocketFactory: SocketFactory = (auth) => {
  return makeWASocket({
    auth,
    logger: silentBaileysLogger,
    printQRInTerminal: false,
    markOnlineOnConnect: false,
  }) as unknown as SocketAdapter;
};
