import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppError } from "../../src/core/errors";
import { convertAudioToWav } from "../../src/modules/voice/ffmpeg";
import { LocalWhisperTranscriber } from "../../src/modules/voice/transcribe";

function pcmWav(): Buffer {
  const samples = Buffer.alloc(1600 * 2);
  for (let i = 0; i < 1600; i++) samples.writeInt16LE(Math.round(Math.sin(i / 8) * 12_000), i * 2);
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

const ffmpegAvailable = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

describe("local voice transcription", () => {
  test.skipIf(!ffmpegAvailable)(
    "converts a known audio fixture to bounded mono 16 kHz WAV when FFmpeg is available",
    async () => {
      const wav = await convertAudioToWav(pcmWav());
      expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
      expect(wav.readUInt16LE(22)).toBe(1);
      expect(wav.readUInt32LE(24)).toBe(16_000);
      expect(wav.length).toBeLessThan(32 * 1024 * 1024);
    },
  );

  test("enforces the FFmpeg conversion timeout and missing executable error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wa-ffmpeg-timeout-"));
    const sleeper = join(dir, "slow-ffmpeg");
    try {
      await writeFile(sleeper, "#!/bin/sh\nexec /usr/bin/sleep 2\n", { mode: 0o700 });
      await chmod(sleeper, 0o700);
      await expect(
        convertAudioToWav(pcmWav(), { ffmpegPath: sleeper, timeoutMs: 20 }),
      ).rejects.toMatchObject({ code: "TIMEOUT" });
      await expect(
        convertAudioToWav(pcmWav(), { ffmpegPath: join(dir, "missing-ffmpeg") }),
      ).rejects.toMatchObject({ code: "UNSUPPORTED" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("returns a structured missing-backend error without converting or uploading audio", async () => {
    let converted = false;
    const transcriber = new LocalWhisperTranscriber({
      convert: async () => {
        converted = true;
        return pcmWav();
      },
      fetcher: async () => {
        throw new Error("must not call network");
      },
    });
    await expect(transcriber.transcribe(pcmWav())).rejects.toMatchObject({
      code: "UNSUPPORTED",
    } satisfies Partial<AppError>);
    expect(converted).toBe(false);
  });

  test("posts WAV only to numeric loopback and validates Whisper-compatible result", async () => {
    let sawWav = false;
    const transcriber = new LocalWhisperTranscriber({
      endpoint: "http://127.0.0.1:8080/v1/audio/transcriptions",
      model: "test-local-model",
      convert: async () => pcmWav(),
      fetcher: async (input, init) => {
        expect(new URL(String(input)).hostname).toBe("127.0.0.1");
        expect(init?.redirect).toBe("error");
        const form = init?.body as FormData;
        expect(form.get("model")).toBe("test-local-model");
        const file = form.get("file") as File;
        sawWav = file.type === "audio/wav" && file.name === "voice-note.wav";
        return Response.json({ text: "fixture transcript", language: "en", model: "tiny-local" });
      },
    });
    expect(await transcriber.transcribe(pcmWav())).toEqual({
      text: "fixture transcript",
      language: "en",
      model: "tiny-local",
      backend: "local-whisper-compatible",
    });
    expect(sawWav).toBe(true);
  });

  test("times out a hanging local transcription request", async () => {
    const transcriber = new LocalWhisperTranscriber({
      endpoint: "http://127.0.0.1:8080/v1/audio/transcriptions",
      timeoutMs: 15,
      convert: async () => pcmWav(),
      fetcher: async (_input, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    });
    await expect(transcriber.transcribe(pcmWav())).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  test("rejects transcription endpoints that are not numeric loopback", () => {
    expect(
      () =>
        new LocalWhisperTranscriber({
          endpoint: "http://example.com/v1/audio/transcriptions",
        }),
    ).toThrow(expect.objectContaining({ code: "CONFIG_INVALID" }));
  });
});
