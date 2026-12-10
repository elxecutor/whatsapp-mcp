import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { AppError, ERROR_CODES } from "../core/errors";

const MAX_FILE = 10 * 1024 * 1024;
const MAX_TOTAL = 1024 * 1024 * 1024;
const MAX_FILES = 5_000;
const MAX_MANIFEST = 1024 * 1024;
const safeName = z
  .string()
  .min(1)
  .refine(
    (name) =>
      !name.startsWith(".") &&
      !name.includes("/") &&
      !name.includes("\\") &&
      !name.includes("\0") &&
      Buffer.byteLength(name, "utf8") <= 255,
  );
const entrySchema = z.strictObject({
  name: safeName,
  size: z.number().int().min(1).max(MAX_FILE),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const manifestSchema = z.strictObject({
  version: z.literal(1),
  files: z.array(entrySchema).max(MAX_FILES),
});
type Entry = z.infer<typeof entrySchema>;

async function checkPrivateDirectory(path: string): Promise<void> {
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (info.mode & 0o077) !== 0 ||
    (typeof process.getuid === "function" && info.uid !== process.getuid())
  ) {
    throw new AppError(ERROR_CODES.PERMISSION_DENIED, "Media directory must be private and owned");
  }
}

async function copyAndHash(input: FileHandle, output: FileHandle, originalSize: number) {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(64 * 1024);
  let total = 0;
  while (true) {
    const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
    if (!bytesRead) break;
    total += bytesRead;
    if (total > originalSize || total > MAX_FILE) {
      throw new AppError(ERROR_CODES.CONFLICT, "Media file changed during copying");
    }
    hash.update(buffer.subarray(0, bytesRead));
    let offset = 0;
    while (offset < bytesRead) {
      const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset);
      if (!bytesWritten) throw new Error("Unable to write media backup");
      offset += bytesWritten;
    }
  }
  return { total, digest: hash.digest("hex") };
}

async function copyPrivateFile(
  source: string,
  destination: string,
  expected?: Entry,
): Promise<Entry> {
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await input.stat();
    if (
      !before.isFile() ||
      (before.mode & 0o077) !== 0 ||
      (typeof process.getuid === "function" && before.uid !== process.getuid())
    ) {
      throw new AppError(
        ERROR_CODES.PERMISSION_DENIED,
        "Media must be a private owned regular file",
      );
    }
    if (before.size < 1 || before.size > MAX_FILE) {
      throw new AppError(ERROR_CODES.UNSUPPORTED, "Media file is empty or exceeds 10 MiB");
    }
    if (expected && before.size !== expected.size) {
      throw new AppError(ERROR_CODES.CONFLICT, "Media backup size does not match its manifest");
    }
    const output = await open(
      destination,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const { total, digest } = await copyAndHash(input, output, before.size);
      const after = await input.stat();
      if (
        total !== before.size ||
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs ||
        (expected && digest !== expected.sha256)
      ) {
        throw new AppError(ERROR_CODES.CONFLICT, "Media changed or failed digest verification");
      }
      await output.sync();
      return { name: expected?.name ?? "", size: total, sha256: digest };
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
}

/** Caller holds the owner lock. Incomplete new directories are never reused. */
export async function backupMedia(sourceDir: string, backupDir: string) {
  const source = resolve(sourceDir);
  const backup = resolve(backupDir);
  await checkPrivateDirectory(source);
  const entries = await readdir(source, { withFileTypes: true });
  if (entries.length > MAX_FILES) {
    throw new AppError(ERROR_CODES.UNSUPPORTED, "Media directory exceeds file count limit");
  }
  await mkdir(backup, { mode: 0o700 });
  const filesDir = join(backup, "files");
  await mkdir(filesDir, { mode: 0o700 });
  const files: Entry[] = [];
  let total = 0;
  for (const entry of entries) {
    if (!safeName.safeParse(entry.name).success || !entry.isFile() || entry.isSymbolicLink()) {
      throw new AppError(ERROR_CODES.UNSUPPORTED, "Media directory contains an unsupported entry");
    }
    const result = await copyPrivateFile(join(source, entry.name), join(filesDir, entry.name));
    total += result.size;
    if (total > MAX_TOTAL)
      throw new AppError(ERROR_CODES.UNSUPPORTED, "Media exceeds backup limit");
    files.push({ ...result, name: entry.name });
  }
  files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const manifest = JSON.stringify({ version: 1, files });
  if (Buffer.byteLength(manifest, "utf8") > MAX_MANIFEST)
    throw new AppError(ERROR_CODES.UNSUPPORTED, "Media manifest exceeds size limit");
  const file = await open(
    join(backup, "manifest.json"),
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(manifest);
    await file.sync();
  } finally {
    await file.close();
  }
  return { backupDir: backup, fileCount: files.length, totalBytes: total };
}

/** Restore into a new directory; failures leave it incomplete and unusable. */
export async function restoreMedia(backupDir: string, destinationDir: string) {
  const backup = resolve(backupDir);
  const destination = resolve(destinationDir);
  await checkPrivateDirectory(backup);
  await checkPrivateDirectory(join(backup, "files"));
  const manifestFile = await open(
    join(backup, "manifest.json"),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  let manifest: z.infer<typeof manifestSchema>;
  try {
    const info = await manifestFile.stat();
    if (
      !info.isFile() ||
      (info.mode & 0o077) !== 0 ||
      info.size > MAX_MANIFEST ||
      (typeof process.getuid === "function" && info.uid !== process.getuid())
    ) {
      throw new AppError(
        ERROR_CODES.PERMISSION_DENIED,
        "Media manifest must be private and bounded",
      );
    }
    const buffer = Buffer.alloc(MAX_MANIFEST + 1);
    let count = 0;
    while (count < buffer.length) {
      const { bytesRead } = await manifestFile.read(buffer, count, buffer.length - count, null);
      if (!bytesRead) break;
      count += bytesRead;
    }
    if (count > MAX_MANIFEST)
      throw new AppError(ERROR_CODES.UNSUPPORTED, "Media manifest is too large");
    let value: unknown;
    try {
      value = JSON.parse(buffer.subarray(0, count).toString("utf8"));
    } catch {
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid media backup manifest");
    }
    const parsed = manifestSchema.safeParse(value);
    if (!parsed.success)
      throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid media backup manifest");
    manifest = parsed.data;
  } finally {
    await manifestFile.close();
  }
  const names = new Set(manifest.files.map((entry) => entry.name));
  const total = manifest.files.reduce((sum, entry) => sum + entry.size, 0);
  if (names.size !== manifest.files.length || total > MAX_TOTAL)
    throw new AppError(ERROR_CODES.INVALID_INPUT, "Invalid media backup entries");
  await mkdir(destination, { mode: 0o700 });
  for (const entry of manifest.files) {
    await copyPrivateFile(join(backup, "files", entry.name), join(destination, entry.name), entry);
  }
  return { mediaDir: destination, fileCount: manifest.files.length, totalBytes: total };
}
