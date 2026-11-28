import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { inflateSync } from "node:zlib";

const execFileAsync = promisify(execFile);

const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_PDF_PAGES = 500;
const MAX_EXTRACTED_CHARS = 2_000_000;

export interface PdfExtractionResult {
  pages: Array<{ page: number; text: string }>;
  text: string;
  extractor: "builtin" | "pdftotext" | "python";
  warning?: string;
}

interface PdfObject {
  id: number;
  gen: number;
  dict: string;
  raw: Uint8Array;
  streamStart: number;
  streamEnd: number;
}

const WINANSI_HIGH: Record<number, string> = {
  0x80: "\u20AC", 0x82: "\u201A", 0x83: "\u0192", 0x84: "\u201E", 0x85: "\u2026",
  0x86: "\u2020", 0x87: "\u2021", 0x88: "\u02C6", 0x89: "\u2030", 0x8a: "\u0160",
  0x8b: "\u2039", 0x8c: "\u0152", 0x8e: "\u017D", 0x91: "\u2018", 0x92: "\u2019",
  0x93: "\u201C", 0x94: "\u201D", 0x95: "\u2022", 0x96: "\u2013", 0x97: "\u2014",
  0x98: "\u02DC", 0x99: "\u2122", 0x9a: "\u0161", 0x9b: "\u203A", 0x9c: "\u0153",
  0x9e: "\u017E", 0x9f: "\u0178",
};

function decodeWinAnsi(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
    }
    return out;
  }
  let out = "";
  for (const byte of bytes) {
    if (byte >= 0x80 && byte <= 0x9f) {
      out += WINANSI_HIGH[byte] ?? String.fromCharCode(byte);
    } else {
      out += String.fromCharCode(byte);
    }
  }
  return out;
}

function parseObjects(latin: string, raw: Uint8Array): Map<number, PdfObject> {
  const objects = new Map<number, PdfObject>();
  const objHeader = /(\d+)\s+(\d+)\s+obj\b/g;
  let match: RegExpExecArray | null;
  while ((match = objHeader.exec(latin)) !== null) {
    const id = Number.parseInt(match[1]!, 10);
    const gen = Number.parseInt(match[2]!, 10);
    const bodyStart = match.index + match[0].length;
    const endObj = latin.indexOf("endobj", bodyStart);
    if (endObj === -1) continue;
    const body = latin.slice(bodyStart, endObj);
    const streamKw = /\bstream\r?\n/.exec(body);
    let dict = body;
    let streamStart = -1;
    let streamEnd = -1;
    if (streamKw) {
      dict = body.slice(0, streamKw.index);
      const absStart = bodyStart + streamKw.index + streamKw[0].length;
      const endStream = latin.indexOf("endstream", absStart);
      if (endStream !== -1) {
        streamStart = absStart;
        streamEnd = endStream;
        // Trim trailing newline before endstream
        if (raw[streamEnd - 1] === 0x0a) streamEnd -= 1;
        if (raw[streamEnd - 1] === 0x0d) streamEnd -= 1;
      }
    }
    objects.set(id, { id, gen, dict, raw, streamStart, streamEnd });
  }
  return objects;
}

function decompressStream(obj: PdfObject): Uint8Array | null {
  if (obj.streamStart < 0 || obj.streamEnd < obj.streamStart) return null;
  const slice = obj.raw.subarray(obj.streamStart, obj.streamEnd);
  if (/\/FlateDecode\b/.test(obj.dict)) {
    try {
      return inflateSync(slice);
    } catch {
      return null;
    }
  }
  if (!/\/Filter\b/.test(obj.dict)) {
    return slice;
  }
  return null;
}

function parseCMap(text: string): Map<number, string> {
  const map = new Map<number, string>();
  const decodeHex = (hex: string): string => {
    const clean = hex.replace(/\s+/g, "");
    let out = "";
    for (let i = 0; i + 3 < clean.length; i += 4) {
      out += String.fromCharCode(Number.parseInt(clean.slice(i, i + 4), 16));
    }
    if (!out && clean.length >= 2) {
      out = String.fromCharCode(Number.parseInt(clean, 16));
    }
    return out;
  };
  for (const section of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of section[1]!.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      map.set(Number.parseInt(pair[1]!, 16), decodeHex(pair[2]!));
    }
  }
  for (const section of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const line of section[1]!.split(/\r?\n/)) {
      const m = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/.exec(line);
      if (m) {
        const start = Number.parseInt(m[1]!, 16);
        const end = Number.parseInt(m[2]!, 16);
        let dst = Number.parseInt(m[3]!, 16);
        for (let code = start; code <= end && code - start < 512; code += 1) {
          map.set(code, String.fromCodePoint(dst++));
        }
      }
    }
  }
  return map;
}

function unescapePdfLiteral(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    if (b !== 0x5c /* \ */) {
      out.push(b);
      continue;
    }
    const next = bytes[++i];
    if (next === undefined) break;
    if (next === 0x6e) out.push(0x0a);
    else if (next === 0x72) out.push(0x0d);
    else if (next === 0x74) out.push(0x09);
    else if (next === 0x62) out.push(0x08);
    else if (next === 0x66) out.push(0x0c);
    else if (next >= 0x30 && next <= 0x37) {
      let oct = next - 0x30;
      for (let k = 0; k < 2; k += 1) {
        const d = bytes[i + 1];
        if (d !== undefined && d >= 0x30 && d <= 0x37) {
          oct = oct * 8 + (d - 0x30);
          i += 1;
        } else {
          break;
        }
      }
      out.push(oct & 0xff);
    } else if (next === 0x0d || next === 0x0a) {
      if (next === 0x0d && bytes[i + 1] === 0x0a) i += 1;
    } else {
      out.push(next);
    }
  }
  return new Uint8Array(out);
}

function decodeHexBytes(hex: string, cmap: Map<number, string> | null): string {
  const clean = hex.replace(/\s+/g, "");
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  if (cmap && cmap.size > 0) {
    let out = "";
    // Try 2-byte codes first if keys > 255 exist
    const twoByte = [...cmap.keys()].some((k) => k > 0xff) && padded.length % 4 === 0;
    const step = twoByte ? 4 : 2;
    for (let i = 0; i < padded.length; i += step) {
      const code = Number.parseInt(padded.slice(i, i + step), 16);
      out += cmap.get(code) ?? (code >= 32 && code < 127 ? String.fromCharCode(code) : "");
    }
    return out;
  }
  const bytes = new Uint8Array(padded.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  }
  return decodeWinAnsi(bytes);
}

function extractTextFromContentStream(
  contentBytes: Uint8Array,
  fontCmaps: Map<string, Map<number, string>>,
): string {
  const src = Buffer.from(contentBytes).toString("latin1");
  const out: string[] = [];
  let activeFont = "";
  let inText = false;

  // Tokenize lightly around BT/ET, /Font Tf, (...), <...>, [...] TJ, Tj, Td, TD, T*, Tm
  let i = 0;
  const len = src.length;
  const readLiteral = (): Uint8Array => {
    i += 1; // skip '('
    let depth = 1;
    const start = i;
    while (i < len && depth > 0) {
      const ch = src.charCodeAt(i);
      if (ch === 0x5c) {
        i += 2;
        continue;
      }
      if (ch === 0x28) depth += 1;
      else if (ch === 0x29) depth -= 1;
      i += 1;
    }
    const end = depth === 0 ? i - 1 : i;
    return unescapePdfLiteral(contentBytes.subarray(start, end));
  };

  let pendingStrings: string[] = [];
  const flushLine = () => {
    if (out.length > 0 && !out[out.length - 1]!.endsWith("\n")) {
      out.push("\n");
    }
  };

  while (i < len) {
    const ch = src[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "%") {
      const nl = src.indexOf("\n", i);
      i = nl === -1 ? len : nl + 1;
      continue;
    }
    if (ch === "(") {
      const rawBytes = readLiteral();
      const cmap = fontCmaps.get(activeFont) ?? null;
      if (cmap && cmap.size > 0) {
        let s = "";
        for (const b of rawBytes) s += cmap.get(b) ?? String.fromCharCode(b);
        pendingStrings.push(s);
      } else {
        pendingStrings.push(decodeWinAnsi(rawBytes));
      }
      continue;
    }
    if (ch === "<" && src[i + 1] !== "<") {
      const close = src.indexOf(">", i + 1);
      if (close === -1) break;
      const hex = src.slice(i + 1, close);
      pendingStrings.push(decodeHexBytes(hex, fontCmaps.get(activeFont) ?? null));
      i = close + 1;
      continue;
    }
    if (ch === "[") {
      i += 1;
      const parts: string[] = [];
      while (i < len && src[i] !== "]") {
        if (src[i] === "(") {
          const rawBytes = readLiteral();
          parts.push(decodeWinAnsi(rawBytes));
        } else if (src[i] === "<" && src[i + 1] !== "<") {
          const close = src.indexOf(">", i + 1);
          if (close === -1) break;
          parts.push(decodeHexBytes(src.slice(i + 1, close), fontCmaps.get(activeFont) ?? null));
          i = close + 1;
        } else {
          const num = /^-?\d+(?:\.\d+)?/.exec(src.slice(i));
          if (num) {
            if (Number.parseFloat(num[0]) <= -120) parts.push(" ");
            i += num[0].length;
          } else {
            i += 1;
          }
        }
      }
      if (src[i] === "]") i += 1;
      pendingStrings.push(parts.join(""));
      continue;
    }
    if (ch === "/") {
      const nameMatch = /^\/([A-Za-z0-9_+.-]+)/.exec(src.slice(i));
      if (nameMatch) {
        activeFont = nameMatch[1]!;
        i += nameMatch[0].length;
        continue;
      }
    }
    const word = /^[A-Za-z0-9_.*'"-]+/.exec(src.slice(i));
    if (word) {
      const tok = word[0];
      i += tok.length;
      if (tok === "BT") {
        inText = true;
        pendingStrings = [];
      } else if (tok === "ET") {
        inText = false;
        flushLine();
      } else if (inText && (tok === "Tj" || tok === "TJ" || tok === "'" || tok === '"')) {
        if (tok === "'" || tok === '"') flushLine();
        if (pendingStrings.length > 0) {
          out.push(pendingStrings.join(""));
          pendingStrings = [];
        }
      } else if (inText && (tok === "Td" || tok === "TD" || tok === "T*" || tok === "Tm")) {
        flushLine();
        pendingStrings = [];
      } else if (tok !== "Tf") {
        if (pendingStrings.length > 8) pendingStrings = [];
      }
      continue;
    }
    i += 1;
  }

  return out
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractBuiltinPdf(bytes: Uint8Array): { pages: Array<{ page: number; text: string }> } | null {
  const latin = Buffer.from(bytes).toString("latin1");
  if (!latin.startsWith("%PDF-")) throw new Error("Invalid PDF header");
  const objects = parseObjects(latin, bytes);
  if (objects.size === 0) return null;

  // Build CMap lookup for font objects carrying /ToUnicode
  const fontCmaps = new Map<string, Map<number, string>>();
  const cmapsByObjId = new Map<number, Map<number, string>>();
  for (const obj of objects.values()) {
    const decompressed = decompressStream(obj);
    if (!decompressed) continue;
    const txt = Buffer.from(decompressed).toString("latin1");
    if (txt.includes("begincmap") && (txt.includes("beginbfchar") || txt.includes("beginbfrange"))) {
      cmapsByObjId.set(obj.id, parseCMap(txt));
    }
  }
  for (const obj of objects.values()) {
    if (!/\/Type\s*\/Font\b/.test(obj.dict)) continue;
    const toUni = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(obj.dict);
    if (toUni) {
      const cmap = cmapsByObjId.get(Number.parseInt(toUni[1]!, 10));
      if (cmap) fontCmaps.set(String(obj.id), cmap);
    }
  }

  const pageObjs = [...objects.values()].filter(
    (obj) => /\/Type\s*\/Page\b(?!s)/.test(obj.dict),
  );
  if (pageObjs.length > MAX_PDF_PAGES) {
    throw new Error(`PDF exceeds ${MAX_PDF_PAGES} pages limit`);
  }

  const resolvePageCmaps = (pageObj: PdfObject): Map<string, Map<number, string>> => {
    const local = new Map<string, Map<number, string>>();
    const fontPairs = pageObj.dict.matchAll(/\/([A-Za-z0-9_+.-]+)\s+(\d+)\s+\d+\s+R/g);
    for (const pair of fontPairs) {
      const cmap = fontCmaps.get(pair[2]!);
      if (cmap) local.set(pair[1]!, cmap);
    }
    // Check /Resources ref
    const resRef = /\/Resources\s+(\d+)\s+\d+\s+R/.exec(pageObj.dict);
    if (resRef) {
      const resObj = objects.get(Number.parseInt(resRef[1]!, 10));
      if (resObj) {
        for (const pair of resObj.dict.matchAll(/\/([A-Za-z0-9_+.-]+)\s+(\d+)\s+\d+\s+R/g)) {
          const cmap = fontCmaps.get(pair[2]!);
          if (cmap) local.set(pair[1]!, cmap);
        }
      }
    }
    return local;
  };

  const pages: Array<{ page: number; text: string }> = [];
  for (let idx = 0; idx < pageObjs.length; idx += 1) {
    const pageObj = pageObjs[idx]!;
    const refs: number[] = [];
    const arrMatch = /\/Contents\s*\[([\s\S]*?)\]/.exec(pageObj.dict);
    if (arrMatch) {
      for (const r of arrMatch[1]!.matchAll(/(\d+)\s+\d+\s+R/g)) {
        refs.push(Number.parseInt(r[1]!, 10));
      }
    } else {
      const single = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(pageObj.dict);
      if (single) refs.push(Number.parseInt(single[1]!, 10));
    }
    const cmaps = resolvePageCmaps(pageObj);
    const parts: string[] = [];
    for (const refId of refs) {
      const contentObj = objects.get(refId);
      if (!contentObj) continue;
      const decompressed = decompressStream(contentObj);
      if (!decompressed) continue;
      const t = extractTextFromContentStream(decompressed, cmaps);
      if (t) parts.push(t);
    }
    pages.push({ page: idx + 1, text: parts.join("\n") });
  }
  return pages.length > 0 ? { pages } : null;
}

async function tryPdftotext(bytes: Uint8Array): Promise<Array<{ page: number; text: string }> | null> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kb-pdf-"));
  const file = path.join(dir, "input.pdf");
  try {
    await fs.writeFile(file, bytes);
    const { stdout } = await execFileAsync("pdftotext", ["-layout", file, "-"], {
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const rawPages = stdout.split("\f");
    const pages = rawPages
      .map((t, i) => ({ page: i + 1, text: t.trim() }))
      .filter((p, i, arr) => i < arr.length - 1 || p.text.length > 0);
    return pages.length > 0 ? pages : null;
  } catch {
    return null;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function tryPythonPdf(bytes: Uint8Array): Promise<Array<{ page: number; text: string }> | null> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kb-pdf-py-"));
  const file = path.join(dir, "input.pdf");
  const script = `
import json, sys
path = sys.argv[1]
pages = []
try:
    import fitz
    doc = fitz.open(path)
    for i, page in enumerate(doc):
        pages.append({"page": i + 1, "text": page.get_text("text").strip()})
except Exception:
    try:
        from pypdf import PdfReader
        reader = PdfReader(path)
        for i, page in enumerate(reader.pages):
            pages.append({"page": i + 1, "text": (page.extract_text() or "").strip()})
    except Exception:
        sys.exit(2)
print(json.dumps(pages))
`;
  try {
    await fs.writeFile(file, bytes);
    const { stdout } = await execFileAsync("python3", ["-c", script, file], {
      timeout: 20_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as Array<{ page: number; text: string }>;
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
  } catch {
    return null;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function looksReadable(pages: Array<{ page: number; text: string }>): boolean {
  const combined = pages.map((p) => p.text).join("").trim();
  if (combined.length === 0) return false;
  let printable = 0;
  for (const ch of combined) {
    const code = ch.charCodeAt(0);
    if (
      (code >= 32 && code <= 126) ||
      code === 9 ||
      code === 10 ||
      code >= 0x4e00 ||
      code >= 0x00a0
    ) {
      printable += 1;
    }
  }
  return printable / combined.length >= 0.8;
}

export async function extractPdfText(bytes: Uint8Array): Promise<PdfExtractionResult> {
  if (bytes.length > MAX_PDF_BYTES) {
    throw new Error("PDF exceeds 25 MB limit; split the file before importing.");
  }
  const header = Buffer.from(bytes.subarray(0, 8)).toString("latin1");
  if (!header.startsWith("%PDF-")) {
    throw new Error("Invalid PDF file.");
  }

  let extractor: PdfExtractionResult["extractor"] = "pdftotext";
  let pages = await tryPdftotext(bytes);
  if (!pages || !looksReadable(pages)) {
    const pyPages = await tryPythonPdf(bytes);
    if (pyPages && looksReadable(pyPages)) {
      pages = pyPages;
      extractor = "python";
    } else {
      const builtin = extractBuiltinPdf(bytes);
      if (builtin && looksReadable(builtin.pages)) {
        pages = builtin.pages;
        extractor = "builtin";
      } else {
        pages = null;
      }
    }
  }

  if (!pages || !pages.some((p) => p.text.trim().length > 0)) {
    throw new Error(
      "PDF has no extractable text (scanned PDFs require OCR before ingestion).",
    );
  }
  if (pages.length > MAX_PDF_PAGES) {
    throw new Error(`PDF exceeds ${MAX_PDF_PAGES} pages limit.`);
  }

  const formatted = pages.map((p) => `[Page ${p.page}]\n${p.text.trim()}`).join("\n\n");
  if (formatted.length > MAX_EXTRACTED_CHARS) {
    throw new Error("Extracted PDF text exceeds 2,000,000 characters limit.");
  }

  return {
    pages,
    text: formatted,
    extractor,
    warning: "Extracted PDF text with page markers; images and formulas are not OCR'd.",
  };
}
