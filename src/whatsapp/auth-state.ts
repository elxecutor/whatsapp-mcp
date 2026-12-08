import {
  type AuthenticationCreds,
  type AuthenticationState,
  proto,
  type SignalDataSet,
  type SignalDataType,
} from "@whiskeysockets/baileys";
import type { WhatsAppRepository } from "../storage/repository";

/** SQLite-backed, transactionally persisted Baileys auth state. */
export function createAuthState(repository: WhatsAppRepository): {
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
} {
  const creds = repository.loadCreds();
  if (!creds) {
    throw new Error("No persisted credentials. Start an explicit link operation first.");
  }

  return {
    state: {
      creds,
      keys: {
        get: async <T extends SignalDataType>(
          type: T,
          ids: string[],
        ): Promise<Record<string, import("@whiskeysockets/baileys").SignalDataTypeMap[T]>> => {
          const raw = repository.getKeys(type, ids);
          const result: Record<string, import("@whiskeysockets/baileys").SignalDataTypeMap[T]> = {};
          for (const [id, value] of Object.entries(raw)) {
            result[id] =
              type === "app-state-sync-key" && value
                ? (proto.Message.AppStateSyncKeyData.fromObject(
                    value,
                  ) as unknown as import("@whiskeysockets/baileys").SignalDataTypeMap[T])
                : (value as import("@whiskeysockets/baileys").SignalDataTypeMap[T]);
          }
          return result;
        },
        set: async (data: SignalDataSet): Promise<void> => repository.setKeys(data),
        clear: async (): Promise<void> => repository.clearSignalKeys(),
        listIds: <T extends SignalDataType>(type: T) =>
          repository.listKeyIds(type) as AsyncIterable<string>,
        list: async function* <T extends SignalDataType>(type: T) {
          for await (const [id, value] of repository.listKeys(type)) {
            const decoded =
              type === "app-state-sync-key" && value
                ? proto.Message.AppStateSyncKeyData.fromObject(value)
                : value;
            yield [
              id,
              decoded as unknown as import("@whiskeysockets/baileys").SignalDataTypeMap[T],
            ] as const;
          }
        },
      },
    },
    saveCreds: async () => {
      repository.saveCreds(creds as AuthenticationCreds);
    },
  };
}

/** Save creds after a Baileys creds.update event has mutated the shared object. */
export function persistAuthCreds(repository: WhatsAppRepository, creds: AuthenticationCreds): void {
  repository.saveCreds(creds);
}
