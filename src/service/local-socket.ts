import { chmod, lstat, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, resolve } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AppError, ERROR_CODES } from "../core/errors";

const identities = new WeakMap<Server, { dev: number; ino: number }>();

/** Listen only inside an existing private, owner-controlled directory.
 * Existing socket paths are never removed automatically.
 */
export async function listenLocal(
  directory: string,
  socketPath: string,
  accept: (transport: StdioServerTransport, socket: Socket) => Promise<void>,
): Promise<Server> {
  const info = await lstat(directory);
  if (
    dirname(resolve(socketPath)) !== resolve(directory) ||
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (info.mode & 0o077) !== 0 ||
    (process.getuid && info.uid !== process.getuid())
  ) {
    throw new AppError(
      ERROR_CODES.CONFIG_INVALID,
      "IPC directory must be private and owned by the current user",
    );
  }
  const server = createServer((socket) => {
    const transport = new StdioServerTransport(socket, socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => void transport.close());
    void accept(transport, socket).catch(() => socket.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  try {
    await chmod(socketPath, 0o600);
    const socketInfo = await lstat(socketPath);
    identities.set(server, { dev: socketInfo.dev, ino: socketInfo.ino });
  } catch (error) {
    server.close();
    throw error;
  }
  return server;
}

/** Remove only the socket created by this listener, never a replacement. */
export async function closeLocal(server: Server, socketPath: string): Promise<void> {
  const identity = identities.get(server);
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  const after = await lstat(socketPath).catch(() => undefined);
  if (identity && after?.isSocket() && after.ino === identity.ino && after.dev === identity.dev) {
    await unlink(socketPath);
  }
  identities.delete(server);
}
