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

interface ParsedCMap {
  map: Map<number, string>;
  codeBytes: 1 | 2;
}

interface PageResourceInfo {
  cmaps: Map<string, ParsedCMap>;
  xobjects: Map<string, number>;
}

const WINANSI_HIGH: Record<number, string> = {
  0x80: "\u20AC", 0x82: "\u201A", 0x83: "\u0192", 0x84: "\u201E", 0x85: "\u2026",
  0x86: "\u2020", 0x87: "\u2021", 0x88: "\u02C6", 0x89: "\u2030", 0x8a: "\u0160",
  0x8b: "\u2039", 0x8c: "\u0152", 0x8e: "\u017D", 0x91: "\u2018", 0x92: "\u2019",
  0x93: "\u201C", 0x94: "\u201D", 0x95: "\u2022", 0x96: "\u2013", 0x97: "\u2014",
  0x98: "\u02DC", 0x99: "\u2122", 0x9a: "\u0161", 0x9b: "\u203A", 0x9c: "\u0153",
  0x9e: "\u017E", 0x9f: "\u0178",
};

function decodeUtf16Be(bytes: Uint8Array, start = 0): string {
  let out = "";
  for (let i = start; i + 1 < bytes.length; i += 2) {
    out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
  }
  return out;
}

function decodeWinAnsi(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return decodeUtf16Be(bytes, 2);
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

function parseHexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, "");
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = new Uint8Array(padded.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function parseObjects(latin: string, raw: Uint8Array): Map<number, PdfObject> {
  const objects = new Map<number, PdfObject>();
  const objHeader = /(\d+)\s+(\d+)\s+obj\b/g;
  let match: RegExpExecArray | null;
  while ((match = objHeader.exec(latin)) !== null) {
    const id = Number.parseInt(match[1]!, 10);
    const gen = Number.parseInt(match[2]!, 10);
    const bodyStart = match.index + match[0].length;
    const nextEndObj = latin.indexOf("endobj", bodyStart);
    const searchLimit = nextEndObj === -1 ? latin.length : nextEndObj;
    const headerSlice = latin.slice(bodyStart, searchLimit);
    const streamKw = /\bstream(?:\r\n|\r|\n)/.exec(headerSlice);
    let dict = headerSlice;
    let streamStart = -1;
    let streamEnd = -1;
    if (streamKw) {
      dict = headerSlice.slice(0, streamKw.index);
      const absStart = bodyStart + streamKw.index + streamKw[0].length;
      const lenMatch = /\/Length\s+(\d+)\b(?!\s+\d+\s+R)/.exec(dict);
      const declaredLen = lenMatch ? Number.parseInt(lenMatch[1]!, 10) : -1;
      if (declaredLen >= 0 && absStart + declaredLen <= raw.length) {
        const probe = latin.slice(absStart + declaredLen, Math.min(latin.length, absStart + declaredLen + 20));
        if (/^\s*endstream\b/.test(probe)) {
          streamStart = absStart;
          streamEnd = absStart + declaredLen;
        }
      }
      if (streamStart === -1) {
        const endStream = latin.indexOf("endstream", absStart);
        if (endStream !== -1) {
          streamStart = absStart;
          streamEnd = endStream;
          if (raw[streamEnd - 1] === 0x0a && raw[streamEnd - 2] === 0x0d) {
            streamEnd -= 2;
          } else if (raw[streamEnd - 1] === 0x0a || raw[streamEnd - 1] === 0x0d) {
            streamEnd -= 1;
          }
        }
      }
      if (streamEnd !== -1) {
        const realEndObj = latin.indexOf("endobj", streamEnd);
        if (realEndObj !== -1) {
          objHeader.lastIndex = realEndObj + 6;
        }
      }
    } else if (nextEndObj === -1) {
      continue;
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

function unpackObjectStreams(objects: Map<number, PdfObject>): void {
  for (const obj of [...objects.values()]) {
    if (!/\/Type\s*\/ObjStm\b/.test(obj.dict)) continue;
    const nMatch = /\/N\s+(\d+)/.exec(obj.dict);
    const firstMatch = /\/First\s+(\d+)/.exec(obj.dict);
    if (!nMatch || !firstMatch) continue;
    const count = Number.parseInt(nMatch[1]!, 10);
    const first = Number.parseInt(firstMatch[1]!, 10);
    const raw = decompressStream(obj);
    if (!raw || first > raw.length) continue;
    const header = Buffer.from(raw.subarray(0, first)).toString("latin1");
    const nums = header.trim().split(/\s+/).map((v) => Number.parseInt(v, 10));
    const entries: Array<{ id: number; offset: number }> = [];
    for (let i = 0; i + 1 < nums.length && entries.length < count; i += 2) {
      const id = nums[i]!;
      const rel = nums[i + 1]!;
      if (Number.isFinite(id) && Number.isFinite(rel)) {
        entries.push({ id, offset: first + rel });
      }
    }
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      const end = i + 1 < entries.length ? entries[i + 1]!.offset : raw.length;
      if (entry.offset < first || end <= entry.offset || end > raw.length) continue;
      if (!objects.has(entry.id)) {
        const dict = Buffer.from(raw.subarray(entry.offset, end)).toString("latin1");
        objects.set(entry.id, {
          id: entry.id,
          gen: 0,
          dict,
          raw,
          streamStart: -1,
          streamEnd: -1,
        });
      }
    }
  }
}

function decodeCMapUnicodeHex(hex: string): string {
  const bytes = parseHexToBytes(hex);
  if (bytes.length >= 2 && bytes.length % 2 === 0) {
    return decodeUtf16Be(bytes, bytes[0] === 0xfe && bytes[1] === 0xff ? 2 : 0);
  }
  return bytes.length === 1 ? String.fromCharCode(bytes[0]!) : "";
}

function parseCMap(text: string): ParsedCMap {
  const map = new Map<number, string>();
  let codeBytes: 1 | 2 = 1;

  for (const section of text.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    for (const pair of section[1]!.matchAll(/<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>/g)) {
      const cleanStart = pair[1]!.replace(/\s+/g, "");
      if (cleanStart.length >= 4) codeBytes = 2;
    }
  }

  for (const section of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of section[1]!.matchAll(/<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>/g)) {
      const srcHex = pair[1]!.replace(/\s+/g, "");
      if (srcHex.length >= 4) codeBytes = 2;
      map.set(Number.parseInt(srcHex, 16), decodeCMapUnicodeHex(pair[2]!));
    }
  }

  for (const section of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of section[1]!.matchAll(
      /<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>\s*(?:<([0-9a-fA-F\s]+)>|\[([^\]]+)\])/g,
    )) {
      const srcStartHex = m[1]!.replace(/\s+/g, "");
      if (srcStartHex.length >= 4) codeBytes = 2;
      const start = Number.parseInt(srcStartHex, 16);
      const end = Number.parseInt(m[2]!.replace(/\s+/g, ""), 16);
      if (m[3]) {
        const dstHex = m[3].replace(/\s+/g, "");
        if (dstHex.length <= 4) {
          let dst = Number.parseInt(dstHex, 16);
          for (let code = start; code <= end && code - start < 2048; code += 1) {
            map.set(code, String.fromCodePoint(dst++));
          }
        } else {
          // Multi-code-unit UTF-16BE base where last code unit increments
          const prefix = dstHex.slice(0, -4);
          let tail = Number.parseInt(dstHex.slice(-4), 16);
          for (let code = start; code <= end && code - start < 2048; code += 1) {
            map.set(code, decodeCMapUnicodeHex(`${prefix}${(tail++).toString(16).padStart(4, "0")}`));
          }
        }
      } else if (m[4]) {
        const targets = [...m[4].matchAll(/<([0-9a-fA-F\s]+)>/g)];
        for (let offset = 0; start + offset <= end && offset < targets.length; offset += 1) {
          map.set(start + offset, decodeCMapUnicodeHex(targets[offset]![1]!));
        }
      }
    }
  }

  if ([...map.keys()].some((k) => k > 0xff)) {
    codeBytes = 2;
  }
  return { map, codeBytes };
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

function decodeHexBytes(hex: string, cmap: ParsedCMap | null): string {
  const clean = hex.replace(/\s+/g, "");
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  if (cmap && cmap.map.size > 0) {
    let out = "";
    const step = cmap.codeBytes === 2 && padded.length % 4 === 0 ? 4 : 2;
    for (let i = 0; i < padded.length; i += step) {
      const code = Number.parseInt(padded.slice(i, i + step), 16);
      out += cmap.map.get(code) ?? (code >= 32 && code < 127 ? String.fromCharCode(code) : "");
    }
    return out;
  }
  return decodeWinAnsi(parseHexToBytes(padded));
}

function decodeLiteralBytes(rawBytes: Uint8Array, cmap: ParsedCMap | null): string {
  if (cmap && cmap.map.size > 0) {
    let out = "";
    if (cmap.codeBytes === 2 && rawBytes.length % 2 === 0) {
      for (let i = 0; i + 1 < rawBytes.length; i += 2) {
        const code = (rawBytes[i]! << 8) | rawBytes[i + 1]!;
        out += cmap.map.get(code) ?? (code >= 32 && code < 127 ? String.fromCharCode(code) : "");
      }
      return out;
    }
    for (const b of rawBytes) {
      out += cmap.map.get(b) ?? String.fromCharCode(b);
    }
    return out;
  }
  return decodeWinAnsi(rawBytes);
}

function extractActualTextFromDict(dictRaw: string): string | null {
  const keyMatch = /\/ActualText\s*/.exec(dictRaw);
  if (!keyMatch) return null;
  let idx = keyMatch.index + keyMatch[0].length;
  const ch = dictRaw[idx];
  if (ch === "(") {
    idx += 1;
    let depth = 1;
    const start = idx;
    while (idx < dictRaw.length && depth > 0) {
      const c = dictRaw.charCodeAt(idx);
      if (c === 0x5c) {
        idx += 2;
        continue;
      }
      if (c === 0x28) depth += 1;
      else if (c === 0x29) depth -= 1;
      idx += 1;
    }
    const end = depth === 0 ? idx - 1 : idx;
    const raw = Uint8Array.from(Buffer.from(dictRaw.slice(start, end), "latin1"));
    return decodeWinAnsi(unescapePdfLiteral(raw));
  }
  if (ch === "<" && dictRaw[idx + 1] !== "<") {
    const close = dictRaw.indexOf(">", idx + 1);
    if (close === -1) return null;
    return decodeWinAnsi(parseHexToBytes(dictRaw.slice(idx + 1, close)));
  }
  return null;
}

type Matrix6 = [number, number, number, number, number, number];

function mulMatrix(m1: Matrix6, m2: Matrix6): Matrix6 {
  return [
    m1[0] * m2[0] + m1[1] * m2[2],
    m1[0] * m2[1] + m1[1] * m2[3],
    m1[2] * m2[0] + m1[3] * m2[2],
    m1[2] * m2[1] + m1[3] * m2[3],
    m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
    m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
  ];
}

function extractTextFromContentStream(
  contentBytes: Uint8Array,
  resources: PageResourceInfo,
  resolveFormXObject?: (objId: number, depth: number) => string,
  depth = 0,
): string {
  const src = Buffer.from(contentBytes).toString("latin1");
  const out: string[] = [];
  let activeFont = "";
  let lastName = "";
  let lastDict: string | null = null;
  let inText = false;
  let justEnteredBT = false;
  let leading = 0;

  let ctm: Matrix6 = [1, 0, 0, 1, 0, 0];
  const ctmStack: Matrix6[] = [];
  let tlm: Matrix6 = [1, 0, 0, 1, 0, 0];
  let lastLineY: number | null = null;
  let lastLineX: number | null = null;
  let pendingSep: "" | " " | "\t" | "\n" = "";
  const markedStack: Array<{ hasActualText: boolean; actualText?: string }> = [];
  const numOperands: number[] = [];

  let i = 0;
  const len = src.length;

  const readLiteral = (): Uint8Array => {
    i += 1; // skip '('
    let depthParen = 1;
    const start = i;
    while (i < len && depthParen > 0) {
      const ch = src.charCodeAt(i);
      if (ch === 0x5c) {
        i += 2;
        continue;
      }
      if (ch === 0x28) depthParen += 1;
      else if (ch === 0x29) depthParen -= 1;
      i += 1;
    }
    const end = depthParen === 0 ? i - 1 : i;
    return unescapePdfLiteral(contentBytes.subarray(start, end));
  };

  const skipDict = (): string => {
    const start = i;
    i += 2; // skip '<<'
    let dictDepth = 1;
    while (i < len && dictDepth > 0) {
      if (src[i] === "(") {
        readLiteral();
        continue;
      }
      if (src[i] === "<" && src[i + 1] === "<") {
        dictDepth += 1;
        i += 2;
        continue;
      }
      if (src[i] === ">" && src[i + 1] === ">") {
        dictDepth -= 1;
        i += 2;
        continue;
      }
      i += 1;
    }
    return src.slice(start, i);
  };

  let pendingStrings: string[] = [];

  const currentUserPos = (): { x: number; y: number } => {
    const m = mulMatrix(tlm, ctm);
    return { x: m[4], y: m[5] };
  };

  const markMoveTo = (explicitBreak: boolean) => {
    justEnteredBT = false;
    const { x, y } = currentUserPos();
    if (explicitBreak) {
      pendingSep = "\n";
      return;
    }
    if (lastLineY === null) return;
    if (Math.abs(y - lastLineY) > 1.5) {
      pendingSep = "\n";
    } else if (out.length > 0 && !/\s$/.test(out[out.length - 1]!) && pendingSep !== "\n") {
      pendingSep = lastLineX !== null && Math.abs(x - lastLineX) > 30 ? "\t" : " ";
    }
  };

  const appendOutputText = (text: string) => {
    if (!text) return;
    if (justEnteredBT && out.length > 0 && !/\s$/.test(out[out.length - 1]!)) {
      pendingSep = "\n";
    }
    justEnteredBT = false;
    if (pendingSep) {
      if (out.length > 0 && !((pendingSep === " " || pendingSep === "\t") && /\s$/.test(out[out.length - 1]!))) {
        if (!(pendingSep === "\n" && out[out.length - 1]!.endsWith("\n"))) {
          out.push(pendingSep);
        }
      }
      pendingSep = "";
    }
    out.push(text);
    const pos = currentUserPos();
    lastLineY = pos.y;
    lastLineX = pos.x;
  };

  const isSuppressedByActualText = (): boolean => markedStack.some((m) => m.hasActualText);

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
      if (!isSuppressedByActualText()) {
        pendingStrings.push(decodeLiteralBytes(rawBytes, resources.cmaps.get(activeFont) ?? null));
      }
      continue;
    }
    if (ch === "<" && src[i + 1] === "<") {
      lastDict = skipDict();
      continue;
    }
    if (ch === "<") {
      const close = src.indexOf(">", i + 1);
      if (close === -1) break;
      const hex = src.slice(i + 1, close);
      if (!isSuppressedByActualText()) {
        pendingStrings.push(decodeHexBytes(hex, resources.cmaps.get(activeFont) ?? null));
      }
      i = close + 1;
      continue;
    }
    if (ch === "[") {
      i += 1;
      const parts: string[] = [];
      const cmap = resources.cmaps.get(activeFont) ?? null;
      while (i < len && src[i] !== "]") {
        if (src[i] === "(") {
          const rawBytes = readLiteral();
          if (!isSuppressedByActualText()) {
            parts.push(decodeLiteralBytes(rawBytes, cmap));
          }
        } else if (src[i] === "<" && src[i + 1] !== "<") {
          const close = src.indexOf(">", i + 1);
          if (close === -1) break;
          if (!isSuppressedByActualText()) {
            parts.push(decodeHexBytes(src.slice(i + 1, close), cmap));
          }
          i = close + 1;
        } else if (src[i] === "<" && src[i + 1] === "<") {
          skipDict();
        } else {
          const num = /^-?\d+(?:\.\d+)?/.exec(src.slice(i));
          if (num) {
            if (!isSuppressedByActualText() && Number.parseFloat(num[0]) <= -120) {
              parts.push(" ");
            }
            i += num[0].length;
          } else {
            i += 1;
          }
        }
      }
      if (src[i] === "]") i += 1;
      if (!isSuppressedByActualText()) {
        pendingStrings.push(parts.join(""));
      }
      continue;
    }
    if (ch === "/") {
      const nameMatch = /^\/([A-Za-z0-9_+.-]+)/.exec(src.slice(i));
      if (nameMatch) {
        lastName = nameMatch[1]!;
        i += nameMatch[0].length;
        continue;
      }
    }
    const numMatch = /^(?:[+-]?\d+(?:\.\d+)?|[+-]?\.\d+)(?=\s|$|[\[\]()<>\/%])/.exec(src.slice(i));
    if (numMatch) {
      numOperands.push(Number.parseFloat(numMatch[0]));
      if (numOperands.length > 16) numOperands.shift();
      i += numMatch[0].length;
      continue;
    }
    const word = /^[A-Za-z0-9_.*'"-]+/.exec(src.slice(i));
    if (word) {
      const tok = word[0];
      i += tok.length;
      if (tok === "q") {
        ctmStack.push([...ctm] as Matrix6);
      } else if (tok === "Q") {
        ctm = ctmStack.pop() ?? [1, 0, 0, 1, 0, 0];
      } else if (tok === "cm" && numOperands.length >= 6) {
        const f = numOperands.pop()!;
        const e = numOperands.pop()!;
        const d = numOperands.pop()!;
        const c = numOperands.pop()!;
        const b = numOperands.pop()!;
        const a = numOperands.pop()!;
        ctm = mulMatrix([a, b, c, d, e, f], ctm);
      } else if (tok === "BDC") {
        const actual = lastDict ? extractActualTextFromDict(lastDict) : null;
        markedStack.push({
          hasActualText: actual !== null,
          ...(actual !== null ? { actualText: actual } : {}),
        });
        lastDict = null;
      } else if (tok === "BMC") {
        markedStack.push({ hasActualText: false });
        lastDict = null;
      } else if (tok === "EMC") {
        const popped = markedStack.pop();
        if (popped?.hasActualText && popped.actualText && !isSuppressedByActualText()) {
          appendOutputText(popped.actualText);
        }
      } else if (tok === "BT") {
        inText = true;
        justEnteredBT = true;
        tlm = [1, 0, 0, 1, 0, 0];
        pendingStrings = [];
      } else if (tok === "ET") {
        inText = false;
        justEnteredBT = false;
      } else if (tok === "Tf") {
        if (lastName) activeFont = lastName;
      } else if (tok === "TL" && numOperands.length >= 1) {
        leading = numOperands.pop()!;
      } else if (tok === "Do" && lastName && resolveFormXObject && depth < 5) {
        const xobjId = resources.xobjects.get(lastName);
        if (xobjId !== undefined) {
          const nested = resolveFormXObject(xobjId, depth + 1);
          if (nested) appendOutputText(nested);
        }
      } else if (inText && (tok === "Tj" || tok === "TJ" || tok === "'" || tok === '"')) {
        if (tok === "'" || tok === '"') {
          tlm[4] -= leading * tlm[2];
          tlm[5] -= leading * tlm[3];
          markMoveTo(true);
        }
        if (!isSuppressedByActualText() && pendingStrings.length > 0) {
          appendOutputText(pendingStrings.join(""));
        }
        pendingStrings = [];
      } else if (inText && (tok === "Td" || tok === "TD")) {
        const ty = numOperands.length >= 1 ? numOperands.pop()! : 0;
        const tx = numOperands.length >= 1 ? numOperands.pop()! : 0;
        if (tok === "TD") leading = -ty;
        const prevY = currentUserPos().y;
        tlm[4] += tx * tlm[0] + ty * tlm[2];
        tlm[5] += tx * tlm[1] + ty * tlm[3];
        justEnteredBT = false;
        const newY = currentUserPos().y;
        if (Math.abs(ty) > 0.5 && (lastLineY === null || Math.abs(newY - prevY) > 1.5)) {
          if (lastLineY !== null && Math.abs(newY - lastLineY) > 1.5) {
            pendingSep = "\n";
          }
        }
        pendingStrings = [];
      } else if (inText && tok === "T*") {
        tlm[4] -= leading * tlm[2];
        tlm[5] -= leading * tlm[3];
        markMoveTo(true);
        pendingStrings = [];
      } else if (inText && tok === "Tm") {
        if (numOperands.length >= 6) {
          const f = numOperands.pop()!;
          const e = numOperands.pop()!;
          const d = numOperands.pop()!;
          const c = numOperands.pop()!;
          const b = numOperands.pop()!;
          const a = numOperands.pop()!;
          tlm = [a, b, c, d, e, f];
        }
        markMoveTo(false);
        pendingStrings = [];
      } else {
        if (pendingStrings.length > 8) pendingStrings = [];
      }
      if (tok !== "Tf" && tok !== "BDC" && tok !== "BMC" && tok !== "Do") {
        lastDict = null;
      }
      numOperands.length = 0;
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

function extractBalancedSubdict(dict: string, key: string): string {
  const keyMatch = new RegExp(`\\/${key}\\s*<<`).exec(dict);
  if (!keyMatch) return "";
  let idx = keyMatch.index + keyMatch[0].length;
  let depth = 1;
  const start = idx;
  while (idx < dict.length && depth > 0) {
    if (dict[idx] === "<" && dict[idx + 1] === "<") {
      depth += 1;
      idx += 2;
    } else if (dict[idx] === ">" && dict[idx + 1] === ">") {
      depth -= 1;
      idx += 2;
    } else {
      idx += 1;
    }
  }
  return dict.slice(start, Math.max(start, idx - 2));
}

function extractBuiltinPdf(bytes: Uint8Array): { pages: Array<{ page: number; text: string }> } | null {
  const latin = Buffer.from(bytes).toString("latin1");
  if (!latin.startsWith("%PDF-")) throw new Error("Invalid PDF header");
  const objects = parseObjects(latin, bytes);
  if (objects.size === 0) return null;
  unpackObjectStreams(objects);

  // Build CMap lookup for font objects carrying /ToUnicode
  const fontCmaps = new Map<string, ParsedCMap>();
  const cmapsByObjId = new Map<number, ParsedCMap>();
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

  const resolveResourcesDict = (dict: string, inherited?: PageResourceInfo): PageResourceInfo => {
    const cmaps = new Map<string, ParsedCMap>(inherited?.cmaps ?? []);
    const xobjects = new Map<string, number>(inherited?.xobjects ?? []);

    const collectFromResourceDict = (resDict: string) => {
      let fontDict = extractBalancedSubdict(resDict, "Font");
      if (!fontDict) {
        const fontRef = /\/Font\s+(\d+)\s+\d+\s+R/.exec(resDict);
        if (fontRef) fontDict = objects.get(Number.parseInt(fontRef[1]!, 10))?.dict ?? "";
      }
      for (const pair of (fontDict || resDict).matchAll(/\/([A-Za-z0-9_+.-]+)\s+(\d+)\s+\d+\s+R/g)) {
        const cmap = fontCmaps.get(pair[2]!);
        if (cmap) cmaps.set(pair[1]!, cmap);
      }

      let xobjDict = extractBalancedSubdict(resDict, "XObject");
      if (!xobjDict) {
        const xobjRef = /\/XObject\s+(\d+)\s+\d+\s+R/.exec(resDict);
        if (xobjRef) xobjDict = objects.get(Number.parseInt(xobjRef[1]!, 10))?.dict ?? "";
      }
      if (xobjDict) {
        for (const pair of xobjDict.matchAll(/\/([A-Za-z0-9_+.-]+)\s+(\d+)\s+\d+\s+R/g)) {
          xobjects.set(pair[1]!, Number.parseInt(pair[2]!, 10));
        }
      }
    };

    const inlineRes = extractBalancedSubdict(dict, "Resources");
    if (inlineRes) {
      collectFromResourceDict(inlineRes);
    }
    const resRef = /\/Resources\s+(\d+)\s+\d+\s+R/.exec(dict);
    if (resRef) {
      const resObj = objects.get(Number.parseInt(resRef[1]!, 10));
      if (resObj) collectFromResourceDict(resObj.dict);
    }
    if (!inlineRes && !resRef) {
      collectFromResourceDict(dict);
    }
    return { cmaps, xobjects };
  };

  // Walk /Catalog -> /Pages -> /Kids for document-order pages and inherited /Resources
  const orderedPages: Array<{ obj: PdfObject; resources: PageResourceInfo }> = [];
  const visitedNodes = new Set<number>();
  const walkPageTree = (nodeId: number, inherited: PageResourceInfo) => {
    if (visitedNodes.has(nodeId) || orderedPages.length > MAX_PDF_PAGES) return;
    visitedNodes.add(nodeId);
    const node = objects.get(nodeId);
    if (!node) return;
    const mergedRes = resolveResourcesDict(node.dict, inherited);
    if (/\/Type\s*\/Pages\b/.test(node.dict) || /\/Kids\s*\[/.test(node.dict)) {
      const kidsMatch = /\/Kids\s*\[([\s\S]*?)\]/.exec(node.dict);
      if (kidsMatch) {
        for (const ref of kidsMatch[1]!.matchAll(/(\d+)\s+\d+\s+R/g)) {
          walkPageTree(Number.parseInt(ref[1]!, 10), mergedRes);
        }
        return;
      }
    }
    if (/\/Type\s*\/Page\b(?!s)/.test(node.dict)) {
      orderedPages.push({ obj: node, resources: mergedRes });
    }
  };

  const catalogObj = [...objects.values()].find((o) => /\/Type\s*\/Catalog\b/.test(o.dict));
  const pagesRootRef = catalogObj ? /\/Pages\s+(\d+)\s+\d+\s+R/.exec(catalogObj.dict) : null;
  if (pagesRootRef) {
    walkPageTree(Number.parseInt(pagesRootRef[1]!, 10), {
      cmaps: new Map(),
      xobjects: new Map(),
    });
  }

  if (orderedPages.length === 0) {
    for (const obj of objects.values()) {
      if (/\/Type\s*\/Page\b(?!s)/.test(obj.dict)) {
        orderedPages.push({ obj, resources: resolveResourcesDict(obj.dict) });
      }
    }
  }

  if (orderedPages.length > MAX_PDF_PAGES) {
    throw new Error(`PDF exceeds ${MAX_PDF_PAGES} pages limit`);
  }

  const resolveFormXObject = (
    xobjId: number,
    parentResources: PageResourceInfo,
    depth: number,
  ): string => {
    const xobj = objects.get(xobjId);
    if (!xobj || !/\/Subtype\s*\/Form\b/.test(xobj.dict)) return "";
    const decompressed = decompressStream(xobj);
    if (!decompressed) return "";
    const childRes = resolveResourcesDict(xobj.dict, parentResources);
    return extractTextFromContentStream(
      decompressed,
      childRes,
      (id, d) => resolveFormXObject(id, childRes, d),
      depth,
    );
  };

  const pages: Array<{ page: number; text: string }> = [];
  for (let idx = 0; idx < orderedPages.length; idx += 1) {
    const { obj: pageObj, resources } = orderedPages[idx]!;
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
    const parts: string[] = [];
    for (const refId of refs) {
      const contentObj = objects.get(refId);
      if (!contentObj) continue;
      const decompressed = decompressStream(contentObj);
      if (!decompressed) continue;
      const t = extractTextFromContentStream(
        decompressed,
        resources,
        (id, d) => resolveFormXObject(id, resources, d),
        0,
      );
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
