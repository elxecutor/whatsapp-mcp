import { spawn } from "node:child_process";
import { closeSync, constants, fchmodSync, fstatSync, openSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { loadConfig } from "../config";
import { ensurePrivateDir } from "../core/fs";
import { ownerSocketPath } from "./paths";

const START_TIMEOUT_MS = 15_000;

function connect(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.once("connect", () => {
      socket.off("error", reject);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

function startOwner(dataDir: string): void {
  // Logs contain metadata only. Do not follow a pre-existing symlink.
  const fd = openSync(
    join(dataDir, "owner.log"),
    constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) {
      throw new Error("Owner log must be a regular file owned by the current user");
    }
    fchmodSync(fd, 0o600);
    const child = spawn(
      process.execPath,
      ["--no-env-file", "run", join(import.meta.dir, "owner.ts")],
      {
        cwd: process.cwd(),
        env: process.env,
        detached: true,
        stdio: ["ignore", fd, fd],
      },
    );
    child.on("error", (error) => console.error("Unable to start WhatsApp owner:", error.message));
    child.unref();
  } finally {
    closeSync(fd);
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  await ensurePrivateDir(config.dataDir);
  const directory = await lstat(config.dataDir);
  if (
    !directory.isDirectory() ||
    directory.isSymbolicLink() ||
    (directory.mode & 0o077) !== 0 ||
    (process.getuid && directory.uid !== process.getuid())
  ) {
    throw new Error("WhatsApp data directory must be private and owned by the current user");
  }
  const path = ownerSocketPath(config);
  try {
    const info = await lstat(path);
    if (!info.isSocket() || (process.getuid && info.uid !== process.getuid())) {
      throw new Error("Owner socket path is not an owner-controlled socket");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    startOwner(config.dataDir);
  }

  const deadline = Date.now() + START_TIMEOUT_MS;
  let socket: Socket | undefined;
  while (!socket && Date.now() < deadline) {
    try {
      socket = await connect(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ECONNREFUSED") throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  if (!socket) {
    throw new Error("Unable to connect to the local owner; check owner.log and existing locks");
  }
  socket.on("error", (error) => console.error("WhatsApp owner connection failed:", error.message));
  socket.on("close", () => {
    process.stdin.unpipe(socket);
    process.stdin.pause();
  });
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
}

main().catch((error: unknown) => {
  console.error(
    "WhatsApp MCP frontend:",
    error instanceof Error ? error.message : "startup failed",
  );
  process.exitCode = 1;
});
