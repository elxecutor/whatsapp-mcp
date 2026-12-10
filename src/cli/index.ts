import { join } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import qrcode from "qrcode-terminal";
import { loadConfig } from "../config";
import { ApprovalGate } from "../core/approvals";
import { ensurePrivateDir } from "../core/fs";
import { createLogger } from "../core/logger";
import { containsSensitiveMessageFields } from "../core/sensitive-message";
import { SqliteVectorIndex, semanticModelKey } from "../modules/search/semantic";
import { createPrivateSnapshot } from "../storage/backup";
import { backupMedia, restoreMedia } from "../storage/media-backup";
import { rebindRestoredAccount } from "../storage/rebind-restored";
import { openRepository } from "../storage/runtime";
import { restoreWithoutCredentials } from "../storage/safe-restore";
import { WhatsAppLifecycle } from "../whatsapp/lifecycle";
import { ConnectionLock } from "../whatsapp/lock";

function usage(): never {
  console.error(`Usage:
  bun run cli -- status
  bun run cli -- approve <request-id>
  bun run cli -- link [--timeout-seconds N]
  bun run cli -- unlink [--yes]
  bun run cli -- purge [--yes]
  bun run cli -- semantic-cleanup [--yes]
  bun run cli -- backup <new-backup-directory>
  bun run cli -- backup-media <new-media-backup-directory>
  bun run cli -- restore-media <media-backup-directory> <new-media-directory>
  bun run cli -- restore-sanitized <snapshot-db> <new-data-directory>
  bun run cli -- bind-restored <probe-data-directory> [--yes]

Linking and unlinking affect the authorized WhatsApp account. Link displays a
pairing QR in this terminal only. Purge permanently deletes local account data.`);
  process.exit(2);
}

async function askConfirmation(message: string, yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!stdin.isTTY || !stdout.isTTY) {
    console.error("Refusing destructive operation without an interactive terminal or --yes.");
    return false;
  }
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = await rl.question(`${message} [y/N] `);
    return answer.trim().toLowerCase() === "y" || answer.trim().toLowerCase() === "yes";
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const [, , command, ...args] = process.argv;
  if (
    !command ||
    ![
      "status",
      "link",
      "unlink",
      "purge",
      "approve",
      "semantic-cleanup",
      "backup",
      "backup-media",
      "restore-media",
      "restore-sanitized",
      "bind-restored",
    ].includes(command)
  )
    usage();

  if (command === "restore-sanitized") {
    if (args.length !== 2 || !args[0] || !args[1]) usage();
    const result = await restoreWithoutCredentials(args[0], args[1]);
    console.log(JSON.stringify(result));
    return;
  }

  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, name: "whatsapp-mcp-cli" });
  if (command === "bind-restored") {
    const probe = args.filter((arg) => arg !== "--yes");
    if (probe.length !== 1 || !probe[0] || args.filter((arg) => arg === "--yes").length > 1)
      usage();
    if (config.dbPath !== join(config.dataDir, "whatsapp.db")) {
      throw new Error(
        "bind-restored requires the default database path inside the data directory.",
      );
    }
    const accepted = await askConfirmation(
      "Move the probe's linked-device credentials into this restored account? A failure after removal may require a new QR link.",
      args.includes("--yes"),
    );
    if (!accepted) {
      process.exitCode = 1;
      return;
    }
    console.log(
      JSON.stringify(await rebindRestoredAccount(config.dataDir, probe[0], config.accountId)),
    );
    return;
  }
  await ensurePrivateDir(config.dataDir);
  if (command === "backup" || command === "backup-media" || command === "restore-media") {
    if (
      command === "restore-media"
        ? args.length !== 2 || !args[0] || !args[1]
        : args.length !== 1 || !args[0]
    )
      usage();
    const lock = new ConnectionLock(`${config.dataDir}/connection.lock`, config.accountId);
    await lock.acquire();
    try {
      if (command === "backup")
        console.log(JSON.stringify(await createPrivateSnapshot(config.dbPath, args[0] as string)));
      else if (command === "backup-media")
        console.log(JSON.stringify(await backupMedia(config.mediaDir, args[0] as string)));
      else console.log(JSON.stringify(await restoreMedia(args[0] as string, args[1] as string)));
    } finally {
      await lock.release();
    }
    return;
  }
  const { repository, close } = await openRepository({
    dbPath: config.dbPath,
    accountId: config.accountId,
    logger,
  });

  const yes = args.includes("--yes");
  try {
    if (command === "approve") {
      if (!stdin.isTTY || !stdout.isTTY || args.length !== 1 || !args[0]) {
        throw new Error(
          "Approval requires one request ID and an interactive terminal; no --yes option is accepted.",
        );
      }
      const gate = new ApprovalGate(repository);
      const request = gate.review(args[0]);
      if (request.state !== "pending") throw new Error("Approval is no longer pending.");
      // Older pending requests may embed raw source snapshots in the payload.
      // Never print their private protocol fields, even to a local terminal.
      for (const field of ["quotedJson", "sourceJson", "originalJson"]) {
        const snapshot = request.payload[field];
        if (typeof snapshot !== "string") continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(snapshot);
        } catch {
          throw new Error("Stored source snapshot is malformed; prepare the action again.");
        }
        if (containsSensitiveMessageFields(parsed)) {
          throw new Error(
            "Stored source contains private protocol fields and cannot be reviewed safely; prepare the action again after it is supported.",
          );
        }
      }
      // Escape non-ASCII as well as JSON control characters, so untrusted
      // bidirectional text cannot visually reorder the approval prompt.
      console.log(
        JSON.stringify(request, null, 2).replace(
          /[\u007f-\uffff]/g,
          (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
        ),
      );
      const rl = createInterface({ input: stdin, output: stdout });
      try {
        const answer = await rl.question(
          "Type APPROVE to approve this exact action, or REJECT to reject it: ",
        );
        if (answer !== "APPROVE" && answer !== "REJECT") {
          console.error("No decision recorded.");
          process.exitCode = 1;
          return;
        }
        gate.decide(request.id, request.digest, answer === "APPROVE" ? "approve" : "reject");
        console.log(answer === "APPROVE" ? "Approved once." : "Rejected.");
      } finally {
        rl.close();
      }
      return;
    }
    if (command === "status") {
      console.log(
        JSON.stringify(
          {
            accountId: config.accountId,
            connectionState: repository.getConnectionState(),
            restoredAccountQuarantined: repository.isRestoredAccountQuarantined(),
            identity: repository.getIdentity(),
            syncCoverage: repository.listSyncCoverage(),
            credentialsPresent: repository.loadCreds() !== undefined,
          },
          null,
          2,
        ),
      );
      return;
    }

    if (command === "purge") {
      const accepted = await askConfirmation(
        `Permanently delete all local WhatsApp data for account '${config.accountId}'?`,
        yes,
      );
      if (!accepted) {
        console.error("Purge cancelled.");
        process.exitCode = 1;
        return;
      }
      const purgeLock = new ConnectionLock(`${config.dataDir}/connection.lock`, config.accountId);
      await purgeLock.acquire();
      try {
        repository.purgeAccount();
      } finally {
        await purgeLock.release();
      }
      console.log(`Purged local data for account '${config.accountId}'.`);
      return;
    }

    if (command === "semantic-cleanup") {
      if (
        args.some((argument) => argument !== "--yes") ||
        args.filter((argument) => argument === "--yes").length > 1
      ) {
        usage();
      }
      if (!config.embeddingEndpoint) {
        throw new Error(
          "Configure WHATSAPP_MCP_EMBEDDING_ENDPOINT and model before stale-vector cleanup.",
        );
      }
      const cleanupLock = new ConnectionLock(`${config.dataDir}/connection.lock`, config.accountId);
      await cleanupLock.acquire();
      try {
        const index = new SqliteVectorIndex(repository.db, repository.accountId);
        const activeModelKey = semanticModelKey({
          backendId: config.embeddingBackendId,
          backendVersion: config.embeddingBackendVersion,
          model: config.embeddingModel,
        });
        const stale = index.staleModelCounts(activeModelKey);
        if (stale.length === 0) {
          console.log(
            `No stale semantic vectors; active model is ${JSON.stringify(config.embeddingModel)}.`,
          );
          return;
        }
        const details = JSON.stringify(stale);
        const accepted = await askConfirmation(
          `Delete ${stale.reduce((sum, entry) => sum + entry.vectors, 0)} derived semantic vectors for models other than ${JSON.stringify(config.embeddingModel)}? Stale models: ${details}`,
          yes,
        );
        if (!accepted) {
          console.error("Semantic vector cleanup cancelled.");
          process.exitCode = 1;
          return;
        }
        const deletedVectors = index.deleteStaleModels(activeModelKey);
        console.log(
          JSON.stringify({
            activeBackendId: config.embeddingBackendId,
            activeBackendVersion: config.embeddingBackendVersion,
            activeModel: config.embeddingModel,
            deletedVectors,
          }),
        );
      } finally {
        await cleanupLock.release();
      }
      return;
    }

    const lockPath = `${config.dataDir}/connection.lock`;
    const lifecycle = new WhatsAppLifecycle({
      accountId: config.accountId,
      lockPath,
      repository,
      logger,
      ...(command === "link"
        ? {
            onQr: (qr: string) => {
              console.error("Scan this QR code using WhatsApp → Linked devices → Link a device:");
              qrcode.generate(qr, { small: true }, (terminalQr) => console.error(terminalQr));
            },
          }
        : {}),
    });

    if (command === "unlink") {
      const accepted = await askConfirmation(
        `Unlink WhatsApp account '${config.accountId}' and delete its local credentials?`,
        yes,
      );
      if (!accepted) {
        console.error("Unlink cancelled.");
        process.exitCode = 1;
        return;
      }
      if (repository.loadCreds()) {
        await lifecycle.start(false);
        try {
          const state = await lifecycle.waitForState(["open", "logged_out", "error"], 30_000);
          if (state === "open") {
            await lifecycle.unlink(() =>
              askConfirmation(
                "Check WhatsApp Linked Devices. Confirm this device is no longer listed?",
                false,
              ),
            );
            console.log("Remote removal confirmed by user; local credentials removed.");
          } else if (state === "logged_out") {
            await lifecycle.unlink(() =>
              askConfirmation(
                "Check WhatsApp Linked Devices. Confirm this device is no longer listed?",
                false,
              ),
            );
            console.log("Remote removal confirmed by user; local credentials removed.");
          } else {
            console.error(
              "Could not connect to WhatsApp. Local credentials were retained; retry while online or remove the device from WhatsApp → Linked devices.",
            );
            process.exitCode = 1;
          }
        } catch {
          console.error(
            "Could not confirm device removal. Local credentials were retained; inspect WhatsApp Linked Devices.",
          );
          process.exitCode = 1;
        } finally {
          await lifecycle.stop();
        }
      } else {
        console.log("No local credentials are present.");
      }
      return;
    }

    if (command === "link") {
      if (!stdin.isTTY || !stdout.isTTY) {
        throw new Error(
          "QR linking requires an interactive terminal so the pairing code cannot be captured in logs.",
        );
      }
      const timeoutIndex = args.indexOf("--timeout-seconds");
      const timeoutSeconds = timeoutIndex >= 0 ? Number(args[timeoutIndex + 1]) : 120;
      if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 600) {
        throw new Error("--timeout-seconds must be an integer from 1 to 600");
      }
      try {
        await lifecycle.start(true);
        console.error("Waiting for WhatsApp QR. Scan only with your authorized account.");
        const state = await lifecycle.waitForState(
          ["open", "logged_out", "error"],
          timeoutSeconds * 1000,
        );
        if (state === "open") {
          console.error("WhatsApp linked. Keep this process running to own the connection.");
          await new Promise<void>((resolve) => {
            process.once("SIGINT", () => resolve());
            process.once("SIGTERM", () => resolve());
          });
        } else {
          console.error(`Link ended with state: ${state}`);
          process.exitCode = 1;
        }
      } finally {
        await lifecycle.stop();
      }
      return;
    }
  } finally {
    close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Unexpected CLI failure");
  process.exitCode = 1;
});
