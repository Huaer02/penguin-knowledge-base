import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  chunkCodeDocument,
  chunkPdfDocument,
  chunkTextDocument,
  inferKindFromFilename,
} from "../workbenches/knowledge-base/server/chunker.js";
import { htmlToMarkdown, validatePublicHttpUrl } from "../workbenches/knowledge-base/server/fetch.js";
import { extractPdfText } from "../workbenches/knowledge-base/server/pdf.js";

function buildMinimalPdf(pageTexts: string[], compressed = false): Uint8Array {
  const objs: string[] = [];
  const pageIds: number[] = [];
  // 1: Catalog, 2: Pages
  let nextId = 3;
  const contentEntries: Array<{ pageId: number; contentId: number; body: string }> = [];
  for (const txt of pageTexts) {
    const pageId = nextId++;
    const contentId = nextId++;
    pageIds.push(pageId);
    const escaped = txt.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    contentEntries.push({
      pageId,
      contentId,
      body: `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET`,
    });
  }
  const fontId = nextId++;
  objs.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  objs.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>\nendobj\n`,
  );
  for (const entry of contentEntries) {
    objs.push(
      `${entry.pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${entry.contentId} 0 R >>\nendobj\n`,
    );
    const rawStream = Buffer.from(entry.body, "latin1");
    const streamBytes = compressed ? deflateSync(rawStream) : rawStream;
    const filter = compressed ? "/Filter /FlateDecode " : "";
    objs.push(
      `${entry.contentId} 0 obj\n<< ${filter}/Length ${streamBytes.length} >>\nstream\n${streamBytes.toString("latin1")}\nendstream\nendobj\n`,
    );
  }
  objs.push(
    `${fontId} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`,
  );
  return Buffer.from(`%PDF-1.4\n${objs.join("")}%%EOF\n`, "latin1");
}

describe("multi-source parsers and chunkers", () => {
  it("preserves heading paths, intact code fences, and exact spans in Markdown", () => {
    const md = [
      "# Guide",
      "",
      "Intro paragraph.",
      "",
      "## Setup",
      "",
      "```ts",
      "const x = 1;",
      "const y = 2;",
      "```",
      "",
      "Closing line.",
    ].join("\n");

    const chunks = chunkTextDocument("v1", md, { targetChars: 80, overlapChars: 10, kind: "markdown" });
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const c of chunks) {
      expect(md.slice(c.span[0], c.span[1])).toBe(c.text);
    }
    const setupChunk = chunks.find((c) => c.text.includes("const x = 1;"));
    expect(setupChunk?.locator).toMatchObject({
      type: "text",
      headingPath: ["# Guide", "## Setup"],
    });
  });

  it("splits code files by symbols with accurate 1-based line numbers", () => {
    const code = [
      "// header comment",
      "export function alpha(a: number): number {",
      "  const doubled = a * 2;",
      "  return doubled + 1;",
      "}",
      "",
      "export class BetaService {",
      "  run(): string {",
      '    return "ok";',
      "  }",
      "}",
    ].join("\n");

    expect(inferKindFromFilename("service.ts")).toBe("code");
    const chunks = chunkCodeDocument("v-code", code, "service.ts", { targetChars: 150, overlapChars: 20 });
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    for (const c of chunks) {
      expect(code.slice(c.span[0], c.span[1])).toBe(c.text);
      expect(c.locator.type).toBe("code");
      if (c.locator.type === "code") {
        expect(c.locator.language).toBe("typescript");
        expect(c.locator.lineStart).toBeGreaterThanOrEqual(1);
        expect(c.locator.lineEnd).toBeGreaterThanOrEqual(c.locator.lineStart);
      }
    }
  });

  it("converts HTML to structured Markdown and blocks private/loopback URLs", async () => {
    const html = `
      <html><head><title>API Docs &amp; Guide</title></head>
      <body>
        <nav>Menu</nav>
        <main>
          <h1>Authentication</h1>
          <p>Use Bearer tokens.</p>
          <pre><code>curl -H "Authorization: Bearer tok" https://api.example.com</code></pre>
        </main>
        <script>alert(1)</script>
      </body></html>
    `;
    const { title, markdown } = htmlToMarkdown(html);
    expect(title).toBe("API Docs & Guide");
    expect(markdown).toContain("# Authentication");
    expect(markdown).toContain("Use Bearer tokens.");
    expect(markdown).toContain("```");
    expect(markdown).not.toContain("alert(1)");
    expect(markdown).not.toContain("Menu");

    await expect(validatePublicHttpUrl("http://127.0.0.1:7368/secret")).rejects.toThrow(/Refusing/);
    await expect(validatePublicHttpUrl("http://169.254.169.254/latest")).rejects.toThrow(/Refusing/);
    await expect(validatePublicHttpUrl("file:///etc/passwd")).rejects.toThrow(/http/);
  });

  it("extracts text and page locators from FlateDecode PDFs and rejects invalid PDFs", async () => {
    const pdfBytes = buildMinimalPdf(
      ["First page knowledge content", "Second page retrieval evidence"],
      true,
    );
    const extracted = await extractPdfText(pdfBytes);
    expect(extracted.pages.length).toBe(2);
    expect(extracted.text).toContain("[Page 1]");
    expect(extracted.text).toContain("First page knowledge content");
    expect(extracted.text).toContain("Second page retrieval evidence");

    const chunks = chunkPdfDocument("v-pdf", extracted.pages, extracted.text);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.locator).toMatchObject({ type: "pdf", pageStart: 1, pageEnd: 1 });
    expect(chunks[1]?.locator).toMatchObject({ type: "pdf", pageStart: 2, pageEnd: 2 });

    await expect(extractPdfText(new TextEncoder().encode("not a pdf"))).rejects.toThrow(/Invalid PDF/);
  });
});
