import {
  type AuthenticationCreds,
  type AuthenticationState,
  proto,
  type SignalDataSet,
  type SignalDataType,
  type SignalDataTypeMap,
} from "@whiskeysockets/baileys";
import type { WhatsAppRepository } from "../storage/repository";

function decodeSignalKey<T extends SignalDataType>(type: T, value: unknown): SignalDataTypeMap[T] {
  const decoded =
    type === "app-state-sync-key" && value
      ? proto.Message.AppStateSyncKeyData.fromObject(value)
      : value;
  return decoded as SignalDataTypeMap[T];
}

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
        ): Promise<Record<string, SignalDataTypeMap[T]>> => {
          const raw = repository.getKeys(type, ids);
          const result: Record<string, SignalDataTypeMap[T]> = {};
          for (const [id, value] of Object.entries(raw)) {
            result[id] = decodeSignalKey(type, value);
          }
          return result;
        },
        set: async (data: SignalDataSet): Promise<void> => repository.setKeys(data),
        clear: async (): Promise<void> => repository.clearSignalKeys(),
        listIds: <T extends SignalDataType>(type: T) =>
          repository.listKeyIds(type) as AsyncIterable<string>,
        list: async function* <T extends SignalDataType>(type: T) {
          for await (const [id, value] of repository.listKeys(type)) {
            yield [id, decodeSignalKey(type, value)] as const;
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
