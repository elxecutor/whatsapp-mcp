import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync } from "fflate";
import { DocumentExtraction, type PdfLoader } from "../../src/modules/media/extract";

function makePdf(pages: string[]) {
  const objects: string[] = [];
  const pageIds = pages.map((_, i) => 3 + i * 2);
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`,
  );
  pages.forEach((text, i) => {
    const pageId = pageIds[i];
    if (pageId === undefined) throw new Error("fixture page index is missing");
    const contentId = pageId + 1;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${3 + pages.length * 2} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    const stream = `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/g, "\\$&")}) Tj ET`;
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  });
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

async function withDir(run: (directory: string) => Promise<void>) {
  const parent = await mkdtemp(join(tmpdir(), "wa-extract-test-"));
  const directory = join(parent, "media");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(directory, { mode: 0o700 }));
  try {
    await run(directory);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}

function makeDocx(xml: string, extra: Record<string, string> = {}) {
  return zipSync({
    "[Content_Types].xml": Buffer.from(
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    ),
    "word/document.xml": Buffer.from(xml),
    ...Object.fromEntries(Object.entries(extra).map(([name, value]) => [name, Buffer.from(value)])),
  });
}

describe("bounded local document extraction", () => {
  test("extracts local text, returns page coverage and marks document content untrusted", async () => {
    await withDir(async (directory) => {
      const path = join(directory, "fixture.pdf");
      await writeFile(path, makePdf(["First fixture page", "Second fixture page"]), {
        mode: 0o600,
      });
      const result = await new DocumentExtraction(directory).extract(path);
      expect(result.text).toContain("First fixture page");
      expect(result.text).toContain("Second fixture page");
      expect(result).toMatchObject({
        pageCount: 2,
        pagesExtracted: 2,
        truncated: false,
        partial: true,
      });
      expect(result.warning).toContain("untrusted");
    });
  });

  test("rejects traversal, symlinks, non-private files, malformed PDFs and oversized input", async () => {
    await withDir(async (directory) => {
      const parent = join(directory, "..");
      await expect(
        new DocumentExtraction(directory).extract(join(parent, "outside.pdf")),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      const outside = join(parent, "outside.pdf");
      await writeFile(outside, makePdf(["outside"]), { mode: 0o600 });
      const link = join(directory, "linked.pdf");
      await symlink(outside, link);
      await expect(new DocumentExtraction(directory).extract(link)).rejects.toBeDefined();
      const path = join(directory, "invalid.pdf");
      await writeFile(path, Buffer.from("%PDF-not-valid"), { mode: 0o600 });
      await expect(new DocumentExtraction(directory).extract(path)).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
      await writeFile(path, Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(10 * 1024 * 1024)]), {
        mode: 0o600,
      });
      await expect(new DocumentExtraction(directory).extract(path)).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
      await writeFile(path, makePdf(["private"]), { mode: 0o644 });
      await chmod(path, 0o644);
      await expect(new DocumentExtraction(directory).extract(path)).rejects.toMatchObject({
        code: "PERMISSION_DENIED",
      });
    });
  });

  test("caps returned text and page work", async () => {
    await withDir(async (directory) => {
      const path = join(directory, "large.pdf");
      await writeFile(
        path,
        makePdf(Array.from({ length: 45 }, (_, i) => `Page ${i + 1} ${"x".repeat(1800)}`)),
        { mode: 0o600 },
      );
      const result = await new DocumentExtraction(directory).extract(path);
      expect(result.pageCount).toBe(45);
      expect(result.pagesExtracted).toBeLessThanOrEqual(40);
      expect(result.truncated).toBe(true);
      expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(48 * 1024);
    });
  });

  test("returns a structured timeout for parser work exceeding the deadline", async () => {
    await withDir(async (directory) => {
      const path = join(directory, "fixture.pdf");
      await writeFile(path, makePdf(["timeout fixture"]), { mode: 0o600 });
      const stalledLoader: PdfLoader = () => ({
        promise: new Promise<never>(() => {}),
        destroy: async () => {},
      });
      await expect(
        new DocumentExtraction(directory, 1, stalledLoader).extract(path),
      ).rejects.toMatchObject({
        code: "TIMEOUT",
      });
    });
  });

  test("extracts bounded UTF-8 text, Markdown, CSV, logs and valid JSON locally", async () => {
    await withDir(async (directory) => {
      for (const [name, value, format] of [
        ["notes.txt", "Plain text fixture", "txt"],
        ["notes.md", "# Markdown fixture", "md"],
        ["table.csv", "name,value\nalpha,1", "csv"],
        ["events.log", "event fixture", "log"],
        ["data.json", '{"kind":"fixture"}', "json"],
      ] as const) {
        const path = join(directory, name);
        await writeFile(path, value, { mode: 0o600 });
        const result = await new DocumentExtraction(directory).extract(path);
        expect(result.text).toContain(value);
        expect(result.format).toBe(format);
        expect(result.partial).toBe(true);
      }
    });
  });

  test("rejects binary, invalid UTF-8 and malformed JSON text files", async () => {
    await withDir(async (directory) => {
      for (const [name, bytes] of [
        ["binary.txt", Buffer.from([0x41, 0, 0x42])],
        ["invalid.txt", Buffer.from([0xc3, 0x28])],
        ["invalid.json", Buffer.from("{ malformed }")],
      ] as const) {
        const path = join(directory, name);
        await writeFile(path, bytes, { mode: 0o600 });
        await expect(new DocumentExtraction(directory).extract(path)).rejects.toMatchObject({
          code: "UNSUPPORTED",
        });
      }
    });
  });

  test("caps text-document output at 48 KiB", async () => {
    await withDir(async (directory) => {
      const path = join(directory, "large.txt");
      await writeFile(path, "x".repeat(60 * 1024), { mode: 0o600 });
      const result = await new DocumentExtraction(directory).extract(path);
      expect(result.format).toBe("txt");
      expect(result.truncated).toBe(true);
      expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(48 * 1024);
    });
  });

  test("extracts DOCX paragraphs, tabs and XML entities locally", async () => {
    await withDir(async (directory) => {
      const path = join(directory, "fixture.docx");
      await writeFile(
        path,
        makeDocx(
          '<?xml version="1.0"?><w:document xmlns:w="urn:test"><w:body><w:p><w:r><w:t>Safe &amp; bounded</w:t></w:r><w:tab/><w:r><w:t>DOCX</w:t></w:r></w:p><w:p><w:r><w:t>Second paragraph &#x1F4AC;</w:t></w:r></w:p></w:body></w:document>',
        ),
        { mode: 0o600 },
      );
      const result = await new DocumentExtraction(directory).extract(path);
      expect(result.format).toBe("docx");
      expect(result.text).toContain("Safe & bounded");
      expect(result.text).toContain("DOCX");
      expect(result.text).toContain("Second paragraph 💬");
      expect(result.text).toContain("\n");
      expect(result.warning).toContain("untrusted");
    });
  });

  test("rejects DOCX without the required part, DTD/entity XML, malformed ZIP and expanded XML bombs", async () => {
    await withDir(async (directory) => {
      const cases = [
        ["missing.docx", zipSync({ "word/styles.xml": Buffer.from("<styles/>") })],
        [
          "doctype.docx",
          makeDocx(
            '<!DOCTYPE w:document [<!ENTITY x "unsafe">]><w:document><w:body><w:t>&x;</w:t></w:body></w:document>',
          ),
        ],
        ["malformed.docx", Buffer.from("not a ZIP archive")],
        ["bomb.docx", makeDocx(`<w:document>${"x".repeat(5 * 1024 * 1024 + 1)}</w:document>`)],
      ] as const;
      for (const [name, bytes] of cases) {
        const path = join(directory, name);
        await writeFile(path, bytes, { mode: 0o600 });
        await expect(new DocumentExtraction(directory).extract(path)).rejects.toMatchObject({
          code: "UNSUPPORTED",
        });
      }
    });
  });

  test("rejects DOCX archives with excessive entry counts and caps extracted output", async () => {
    await withDir(async (directory) => {
      const manyEntries = Object.fromEntries(
        Array.from({ length: 257 }, (_, index) => [`extra/${index}.xml`, Buffer.from("x")]),
      );
      const excessive = join(directory, "entries.docx");
      await writeFile(
        excessive,
        zipSync({ "word/document.xml": Buffer.from("<w:document/>"), ...manyEntries }),
        { mode: 0o600 },
      );
      await expect(new DocumentExtraction(directory).extract(excessive)).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });

      const large = join(directory, "large.docx");
      await writeFile(
        large,
        makeDocx(`<w:document><w:t>${"z".repeat(60 * 1024)}</w:t></w:document>`),
        { mode: 0o600 },
      );
      const result = await new DocumentExtraction(directory).extract(large);
      expect(result.format).toBe("docx");
      expect(result.truncated).toBe(true);
      expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(48 * 1024);
    });
  });
});
