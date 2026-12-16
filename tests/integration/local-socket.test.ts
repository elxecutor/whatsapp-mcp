import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeLocal, listenLocal } from "../../src/service/local-socket";

test("local socket isolates connections and refuses an existing path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "whatsapp-ipc-"));
  const path = join(dir, "owner.sock");
  const sockets = new Set<ReturnType<typeof connect>>();
  try {
    const server = await listenLocal(dir, path, async (_transport, socket) => {
      socket.on("data", (data) => socket.write(data));
    });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const exchange = async (message: string) => {
      const socket = connect(path);
      sockets.add(socket);
      return await new Promise<string>((resolve, reject) => {
        socket.once("error", reject);
        socket.once("connect", () => socket.write(message));
        socket.once("data", (data) => {
          socket.destroy();
          sockets.delete(socket);
          resolve(data.toString());
        });
      });
    };
    expect(await Promise.all([exchange("first"), exchange("second")])).toEqual(["first", "second"]);
    await expect(listenLocal(dir, path, async () => {})).rejects.toThrow();
    await closeLocal(server, path);
    await writeFile(path, "do not overwrite");
    await expect(listenLocal(dir, path, async () => {})).rejects.toThrow();
  } finally {
    for (const socket of sockets) socket.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

test("local socket rejects public directories and paths outside its directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "whatsapp-ipc-"));
  try {
    await chmod(dir, 0o755);
    await expect(listenLocal(dir, join(dir, "owner.sock"), async () => {})).rejects.toThrow(
      "IPC directory must be private",
    );
    await chmod(dir, 0o700);
    await expect(listenLocal(dir, join(dir, "..", "owner.sock"), async () => {})).rejects.toThrow(
      "IPC directory must be private",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
