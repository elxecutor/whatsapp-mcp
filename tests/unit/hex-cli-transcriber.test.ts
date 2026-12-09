import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { HexCliTranscriber } from "../../src/modules/voice/hex-cli";

function silentWav(): Buffer {
  const samples = Buffer.alloc(1600 * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + samples.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

const hexModelAvailable = spawnSync("hex", ["model", "status"], { stdio: "ignore" }).status === 0;
const runRealHexFixture = process.env.WHATSAPP_MCP_TEST_HEX === "1" && hexModelAvailable;

describe("Hex local model adapter", () => {
  test.skipIf(!hexModelAvailable)(
    "runs the installed Hex-selected model locally on a WAV fixture",
    async () => {
      const transcriber = new HexCliTranscriber({ convert: async () => silentWav() });
      const result = await transcriber.transcribe(Buffer.from("synthetic fixture input"));
      expect(result).toMatchObject({
        text: "",
        language: "en",
        model: "Parakeet Unified English",
        backend: "hex-cli-local",
      });
    },
    120_000,
  );

  test("reports a missing Hex executable without leaking child process errors", async () => {
    const transcriber = new HexCliTranscriber({
      binary: "/tmp/opencode/no-such-hex",
      convert: async () => silentWav(),
    });
    await expect(transcriber.transcribe(Buffer.from("synthetic"))).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
  });

  test.skipIf(!runRealHexFixture)(
    "recognizes the local spoken-phrase fixture with the installed Hex model",
    async () => {
      const fixture = await readFile(resolve(import.meta.dir, "../fixtures/spoken-phrase.ogg"));
      const result = await new HexCliTranscriber().transcribe(fixture);
      expect(result.backend).toBe("hex-cli-local");
      expect(result.model).toBe("Parakeet Unified English");
      expect(result.text.toLowerCase()).toContain("quick brown fox");
    },
    120_000,
  );
});
