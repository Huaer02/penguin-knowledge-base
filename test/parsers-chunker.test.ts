import http from "node:http";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  chunkCodeDocument,
  chunkPdfDocument,
  chunkTextDocument,
  inferKindFromFilename,
} from "../workbenches/knowledge-base/server/chunker.js";
import {
  createPublicSocketLookup,
  fetchWebSource,
  htmlToMarkdown,
  isPrivateIp,
  validatePublicHttpUrl,
} from "../workbenches/knowledge-base/server/fetch.js";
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
    await expect(validatePublicHttpUrl("http://user:pass@example.com/")).rejects.toThrow(/credentials/);
    await expect(validatePublicHttpUrl("file:///etc/passwd")).rejects.toThrow(/http/);
    expect(isPrivateIp("::ffff:7f00:1")).toBe(true);
    expect(isPrivateIp("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isPrivateIp("0:0:0:0:0:ffff:7f00:1")).toBe(true);
    expect(isPrivateIp("2001:0db8::1")).toBe(true);
    expect(isPrivateIp("2002:7f00:0001::")).toBe(true);
    expect(isPrivateIp("64:ff9b::127.0.0.1")).toBe(true);
    expect(isPrivateIp("100.64.0.1")).toBe(true);
    expect(isPrivateIp("fe80::1")).toBe(true);
    expect(isPrivateIp("93.184.216.34")).toBe(false);
    expect(isPrivateIp("2606:4700:4700::1111")).toBe(false);
  });

  it("enforces public IP checks at the connection layer across initial requests and redirects", async () => {
    let privateServerHits = 0;
    const privateServer = http.createServer((_req, res) => {
      privateServerHits += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("internal secret");
    });
    await new Promise<void>((resolve) => privateServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (privateServer.address() as { port: number }).port;

    try {
      // 1. Hostname resolving to loopback is blocked before opening socket
      await expect(
        fetchWebSource(`http://internal.example:${port}/secret`, {
          lookupAll: async () => [{ address: "127.0.0.1", family: 4 }],
        }),
      ).rejects.toThrow(/Refusing/);
      expect(privateServerHits).toBe(0);

      // 2. DNS rebinding: initial validation sees public IP, socket connect sees 127.0.0.1 -> blocked!
      let lookupCalls = 0;
      await expect(
        fetchWebSource(`http://rebind.example:${port}/secret`, {
          lookupAll: async () => {
            lookupCalls += 1;
            return lookupCalls === 1
              ? [{ address: "93.184.216.34", family: 4 }]
              : [{ address: "127.0.0.1", family: 4 }];
          },
        }),
      ).rejects.toThrow(/Refusing/);
      expect(privateServerHits).toBe(0);

      // Direct socket lookup helper check (both single and all:true)
      const sockLookup = createPublicSocketLookup(async () => [
        { address: "10.0.0.5", family: 4 },
      ])!;
      await new Promise<void>((resolve) => {
        sockLookup("rebind.example", { all: true } as never, (err) => {
          expect(err?.message).toMatch(/Refusing/);
          resolve();
        });
      });

      // 3. Redirect to loopback IP literal or domain resolving to private IP is blocked before connecting
      await expect(
        fetchWebSource("https://public.example/start", {
          lookupAll: async (host) =>
            host === "public.example"
              ? [{ address: "93.184.216.34", family: 4 }]
              : [{ address: "10.1.2.3", family: 4 }],
          transport: async () => ({
            status: 302,
            headers: { location: `http://127.0.0.1:${port}/admin` },
            body: Buffer.alloc(0),
          }),
        }),
      ).rejects.toThrow(/Refusing/);
      expect(privateServerHits).toBe(0);

      await expect(
        fetchWebSource("https://public.example/start", {
          lookupAll: async (host) =>
            host === "public.example"
              ? [{ address: "93.184.216.34", family: 4 }]
              : [{ address: "192.168.1.10", family: 4 }],
          transport: async () => ({
            status: 302,
            headers: { location: "https://sneaky-internal.example/admin" },
            body: Buffer.alloc(0),
          }),
        }),
      ).rejects.toThrow(/Refusing/);

      // 4. Mixed public+private DNS answer, protocol-relative redirect //127.0.0.1, and > MAX_REDIRECTS all rejected
      await expect(
        fetchWebSource("https://mixed.example/", {
          lookupAll: async () => [
            { address: "93.184.216.34", family: 4 },
            { address: "127.0.0.1", family: 4 },
          ],
        }),
      ).rejects.toThrow(/Refusing/);
      expect(privateServerHits).toBe(0);

      await expect(
        fetchWebSource("https://public.example/start", {
          lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
          transport: async () => ({
            status: 302,
            headers: { location: `//127.0.0.1:${port}/admin` },
            body: Buffer.alloc(0),
          }),
        }),
      ).rejects.toThrow(/Refusing/);
      expect(privateServerHits).toBe(0);

      await expect(
        fetchWebSource("https://loop.example/0", {
          maxRedirects: 2,
          lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
          transport: async (url) => ({
            status: 302,
            headers: { location: `https://loop.example/${Number(url.pathname.slice(1)) + 1}` },
            body: Buffer.alloc(0),
          }),
        }),
      ).rejects.toThrow(/Too many redirects/);

      // 5. Valid public-to-public redirect succeeds and preserves final URL
      const ok = await fetchWebSource("https://a.example/old", {
        lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
        transport: async (url) => {
          if (url.hostname === "a.example") {
            return {
              status: 302,
              headers: { location: "https://b.example/final" },
              body: Buffer.alloc(0),
            };
          }
          return {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
            body: Buffer.from("<html><head><title>Final Page</title></head><body><p>Hello world</p></body></html>"),
          };
        },
      });
      expect(ok.url).toBe("https://b.example/final");
      expect(ok.title).toBe("Final Page");
      expect(ok.markdown).toContain("Hello world");
    } finally {
      await new Promise<void>((resolve) => privateServer.close(() => resolve()));
    }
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

  it("extracts Skia/Chrome-style PDFs with ActualText, same-line Td, TJ CMap literals, and inherited Resources", async () => {
    const cmap1 = [
      "/CIDInit /ProcSet findresource begin",
      "begincmap",
      "1 begincodespacerange",
      "<00> <FF>",
      "endcodespacerange",
      "2 beginbfchar",
      "<03> <0020>",
      "<E2> <2F00>",
      "endbfchar",
      "1 beginbfrange",
      "<50> <52> [<0050> <0065> <006E>]",
      "endbfrange",
      "endcmap",
    ].join("\n");

    const page1Stream = [
      "BT",
      "/F1 20 Tf",
      "1 0 0 -1 32 80 Tm",
      "/Span<</ActualText <FEFF4E00> >> BDC",
      "<E2> Tj",
      "EMC",
      "<50> Tj",
      "12.5 0 Td <51> Tj",
      "10.0 0 Td <52> Tj",
      "/G3 gs",
      "/Span<</ActualText (fi) >> BDC",
      "8.0 0 Td <03> Tj",
      "EMC",
      "[(P) -150 (Q)] TJ",
      "ET",
      "BT",
      "/F1 12 Tf",
      "1 0 0 -1 39 140 Tm",
      "(<\\120>) Tj",
      "ET",
      "BT",
      "/F1 12 Tf",
      "1 0 0 -1 200 140 Tm",
      "(\\121\\122) Tj",
      "ET",
    ].join("\n");

    const objs = [
      "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
      "2 0 obj\n<< /Type /Pages /Resources << /Font << /F1 4 0 R >> >> /Kids [3 0 R] /Count 1 >>\nendobj\n",
      "3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>\nendobj\n",
      "4 0 obj\n<< /Type /Font /Subtype /Type3 /ToUnicode 5 0 R >>\nendobj\n",
      `5 0 obj\n<< /Length ${Buffer.byteLength(cmap1, "latin1")} >>\nstream\n${cmap1}\nendstream\nendobj\n`,
    ];
    const compressed = deflateSync(Buffer.from(page1Stream, "latin1"));
    objs.push(
      `6 0 obj\n<< /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n${compressed.toString("latin1")}\nendstream\nendobj\n`,
    );
    const pdf = Buffer.from(`%PDF-1.4\n${objs.join("")}%%EOF\n`, "latin1");

    const extracted = await extractPdfText(pdf);
    expect(extracted.pages).toHaveLength(1);
    const pageText = extracted.pages[0]!.text;
    expect(pageText).toContain("一PenfiP");
    expect(pageText).not.toContain("þÿ");
    expect(pageText).not.toContain("P\ne\nn");
    expect(pageText).toContain("<P>\ten");
  });

  it("extracts PDFs using /ObjStm object streams, Form XObjects (Do), and 2-byte CMaps", async () => {
    const cmap2 = [
      "begincmap",
      "1 begincodespacerange",
      "<0000> <FFFF>",
      "endcodespacerange",
      "2 beginbfchar",
      "<0001> <4E2D>",
      "<0002> <6587>",
      "endbfchar",
      "endcmap",
    ].join("\n");

    const formStream = Buffer.from("BT\n/F2 12 Tf\n1 0 0 1 20 680 Tm\n<00010002> Tj\nET", "latin1");
    const pageStream = Buffer.from("/Fm1 Do", "latin1");

    // Pack object 2 (Pages) and object 3 (Page) inside an /ObjStm (obj 7)
    const obj2Body = "<< /Type /Pages /Kids [3 0 R] /Count 1 >>";
    const obj3Body =
      "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F2 4 0 R >> /XObject << /Fm1 6 0 R >> >> /Contents 8 0 R >>";
    const headerStr = `2 0 3 ${obj2Body.length + 1} `;
    const objStmRaw = deflateSync(Buffer.from(`${headerStr}${obj2Body} ${obj3Body}`, "latin1"));

    const cmapCompressed = deflateSync(Buffer.from(cmap2, "latin1"));
    const formCompressed = deflateSync(formStream);
    const pageCompressed = deflateSync(pageStream);

    const objs = [
      "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
      "4 0 obj\n<< /Type /Font /Subtype /Type0 /ToUnicode 5 0 R >>\nendobj\n",
      `5 0 obj\n<< /Filter /FlateDecode /Length ${cmapCompressed.length} >>\nstream\n${cmapCompressed.toString("latin1")}\nendstream\nendobj\n`,
      `6 0 obj\n<< /Type /XObject /Subtype /Form /Filter /FlateDecode /Length ${formCompressed.length} >>\nstream\n${formCompressed.toString("latin1")}\nendstream\nendobj\n`,
      `7 0 obj\n<< /Type /ObjStm /N 2 /First ${headerStr.length} /Filter /FlateDecode /Length ${objStmRaw.length} >>\nstream\n${objStmRaw.toString("latin1")}\nendstream\nendobj\n`,
      `8 0 obj\n<< /Filter /FlateDecode /Length ${pageCompressed.length} >>\nstream\n${pageCompressed.toString("latin1")}\nendstream\nendobj\n`,
    ];
    const pdf = Buffer.from(`%PDF-1.5\n${objs.join("")}%%EOF\n`, "latin1");

    const extracted = await extractPdfText(pdf);
    expect(extracted.pages).toHaveLength(1);
    expect(extracted.pages[0]!.text).toBe("中文");
  });
});
