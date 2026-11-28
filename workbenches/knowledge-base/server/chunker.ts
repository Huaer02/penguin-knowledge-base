import path from "node:path";
import type { ChunkRecord, EvidenceLocator, SourceKind } from "./types.js";

const HEADING = /^#{1,6}\s+\S/;
const FENCE = /^\s*(```|~~~)/;

const CODE_EXTENSIONS: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".kt": "kotlin",
  ".c": "c",
  ".h": "c",
  ".cpp": "cpp",
  ".hpp": "cpp",
  ".cs": "csharp",
  ".rb": "ruby",
  ".php": "php",
  ".sh": "bash",
  ".bash": "bash",
  ".zsh": "zsh",
  ".sql": "sql",
  ".css": "css",
  ".scss": "scss",
  ".html": "html",
  ".xml": "xml",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
};

export function inferKindFromFilename(filename: string): SourceKind {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".pdf") return "pdf";
  if (ext === ".md" || ext === ".markdown" || ext === ".mdx") return "markdown";
  if (ext in CODE_EXTENSIONS) return "code";
  return "text";
}

export function inferLanguageFromFilename(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return CODE_EXTENSIONS[ext] ?? "text";
}

interface TextBlock {
  text: string;
  heading: string;
  headingPath: string[];
  start: number;
  end: number;
}

function blocksOfMarkdown(text: string): TextBlock[] {
  const blocks: TextBlock[] = [];
  const stack: Array<{ level: number; text: string }> = [];
  let currentHeading = "";
  let currentPath: string[] = [];
  let fence: string | null = null;
  let current: string[] = [];
  let currentStart = 0;
  let blockHeading = "";
  let blockPath: string[] = [];
  let offset = 0;

  const flush = (end: number) => {
    const blockText = current.join("\n");
    if (blockText.trim()) {
      blocks.push({
        text: blockText,
        heading: blockHeading,
        headingPath: blockPath,
        start: currentStart,
        end,
      });
    }
    current = [];
  };

  for (const line of text.split("\n")) {
    const lineStart = offset;
    const lineEnd = offset + line.length;
    offset = lineEnd + 1;

    if (fence !== null) {
      current.push(line);
      if (line.trim().startsWith(fence)) fence = null;
      continue;
    }
    const fenceMatch = FENCE.exec(line);
    if (fenceMatch) {
      flush(lineStart);
      currentStart = lineStart;
      blockHeading = currentHeading;
      blockPath = currentPath;
      current = [line];
      fence = fenceMatch[1]!;
      continue;
    }
    if (HEADING.test(line)) {
      flush(lineStart);
      const trimmed = line.trim();
      const level = trimmed.match(/^#+/)?.[0].length ?? 1;
      while (stack.length > 0 && stack[stack.length - 1]!.level >= level) {
        stack.pop();
      }
      stack.push({ level, text: trimmed });
      currentHeading = trimmed;
      currentPath = stack.map((s) => s.text);
      currentStart = lineStart;
      blockHeading = currentHeading;
      blockPath = currentPath;
      current = [line];
      continue;
    }
    if (line.trim() === "") {
      flush(lineStart);
      continue;
    }
    if (current.length === 0) {
      currentStart = lineStart;
      blockHeading = currentHeading;
      blockPath = currentPath;
    }
    current.push(line);
  }
  flush(text.length);
  return blocks;
}

function splitOversizedWindow(
  text: string,
  startBound: number,
  endBound: number,
  targetChars: number,
  overlapChars: number,
): Array<{ text: string; start: number; end: number }> {
  const out: Array<{ text: string; start: number; end: number }> = [];
  const overlap = Math.min(Math.max(0, overlapChars), Math.max(0, targetChars - 1));
  for (let start = startBound; start < endBound; ) {
    let end = Math.min(start + targetChars, endBound);
    if (end < endBound) {
      const newline = text.lastIndexOf("\n", end - 1);
      if (newline > start + overlap) end = newline + 1;
    }
    out.push({ text: text.slice(start, end), start, end });
    if (end === endBound) break;
    start = Math.max(start + 1, end - overlap);
  }
  return out;
}

export function chunkTextDocument(
  versionId: string,
  text: string,
  opts: {
    targetChars?: number;
    overlapChars?: number;
    kind?: "markdown" | "text" | "web";
    url?: string;
    fetchedAt?: string;
  } = {},
): ChunkRecord[] {
  if (typeof text !== "string" || !text.trim()) return [];
  const targetChars = opts.targetChars ?? 1200;
  const overlapChars = opts.overlapChars ?? 150;
  const rawChunks: Array<{
    text: string;
    heading: string;
    headingPath: string[];
    start: number;
    end: number;
  }> = [];

  let pack: { heading: string; headingPath: string[]; start: number; end: number } | null = null;
  const flushPack = () => {
    if (!pack) return;
    rawChunks.push({
      text: text.slice(pack.start, pack.end),
      heading: pack.heading,
      headingPath: pack.headingPath,
      start: pack.start,
      end: pack.end,
    });
    pack = null;
  };

  for (const block of blocksOfMarkdown(text)) {
    const size = block.end - block.start;
    if (size > targetChars) {
      flushPack();
      for (const piece of splitOversizedWindow(
        text,
        block.start,
        block.end,
        targetChars,
        overlapChars,
      )) {
        rawChunks.push({
          text: piece.text,
          heading: block.heading,
          headingPath: block.headingPath,
          start: piece.start,
          end: piece.end,
        });
      }
      continue;
    }
    if (pack && (pack.heading !== block.heading || block.end - pack.start > targetChars)) {
      flushPack();
    }
    if (!pack) {
      pack = {
        heading: block.heading,
        headingPath: block.headingPath,
        start: block.start,
        end: block.start,
      };
    }
    pack.end = block.end;
  }
  flushPack();

  return rawChunks.map((chunk, index) => {
    const span: [number, number] = [chunk.start, chunk.end];
    const locator: EvidenceLocator =
      opts.kind === "web" && opts.url
        ? {
            type: "web",
            url: opts.url,
            ...(chunk.headingPath.length > 0 ? { headingPath: chunk.headingPath } : {}),
            fetchedAt: opts.fetchedAt ?? new Date().toISOString(),
            span,
          }
        : {
            type: "text",
            ...(chunk.headingPath.length > 0 ? { headingPath: chunk.headingPath } : {}),
            span,
          };
    return {
      index,
      chunkId: `${versionId}:${index}`,
      text: chunk.text,
      heading: chunk.heading,
      span,
      locator,
    };
  });
}

const CODE_BOUNDARY =
  /^(?:export\s+(?:default\s+)?(?:async\s+)?)?(?:function|class|interface|type|enum|const\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?\(|def\s+|async\s+def\s+|func\s+|pub\s+(?:async\s+)?fn\s+|fn\s+|impl\b|struct\s+|CREATE\s+(?:TABLE|VIEW|INDEX|FUNCTION)\b)/;

function symbolFromLine(line: string): string | undefined {
  const m =
    /(?:function|class|interface|type|enum|def|func|fn|struct|impl)\s+([A-Za-z_][A-Za-z0-9_.:<>]*)/.exec(
      line,
    ) ?? /(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(line);
  return m?.[1];
}

export function chunkCodeDocument(
  versionId: string,
  text: string,
  filename: string,
  opts: { targetChars?: number; overlapChars?: number } = {},
): ChunkRecord[] {
  if (typeof text !== "string" || !text.trim()) return [];
  const targetChars = opts.targetChars ?? 1400;
  const overlapChars = opts.overlapChars ?? 160;
  const language = inferLanguageFromFilename(filename);

  const lines = text.split("\n");
  const lineOffsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineOffsets.push(offset);
    offset += line.length + 1;
  }

  const lineStartAt = (charPos: number): number => {
    let low = 0;
    let high = lineOffsets.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (lineOffsets[mid]! <= charPos) low = mid + 1;
      else high = mid - 1;
    }
    return Math.max(1, high + 1);
  };

  const segments: Array<{ startLine: number; endLine: number; symbol?: string }> = [];
  let segStart = 0;
  let currentSymbol: string | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    const isTopLevel = lines[i]!.length > 0 && !/^\s/.test(lines[i]!);
    if (isTopLevel && CODE_BOUNDARY.test(trimmed)) {
      if (i > segStart) {
        const startOffset = lineOffsets[segStart]!;
        const endOffset = lineOffsets[i]! - 1;
        if (endOffset - startOffset >= 120) {
          segments.push({
            startLine: segStart + 1,
            endLine: i,
            ...(currentSymbol ? { symbol: currentSymbol } : {}),
          });
          segStart = i;
        }
      }
      currentSymbol = symbolFromLine(trimmed) ?? currentSymbol;
    }
  }
  if (segStart < lines.length) {
    segments.push({
      startLine: segStart + 1,
      endLine: lines.length,
      ...(currentSymbol ? { symbol: currentSymbol } : {}),
    });
  }

  const chunks: ChunkRecord[] = [];
  const pushChunk = (start: number, end: number, symbol?: string) => {
    const slice = text.slice(start, end);
    if (!slice.trim()) return;
    const lineStart = lineStartAt(start);
    const lineEnd = lineStartAt(Math.max(start, end - 1));
    const idx = chunks.length;
    const heading = symbol ? `${symbol} (L${lineStart}-L${lineEnd})` : `L${lineStart}-L${lineEnd}`;
    chunks.push({
      index: idx,
      chunkId: `${versionId}:${idx}`,
      text: slice,
      heading,
      span: [start, end],
      locator: {
        type: "code",
        language,
        ...(symbol ? { symbol } : {}),
        lineStart,
        lineEnd,
        span: [start, end],
      },
    });
  };

  let packStart = -1;
  let packEnd = -1;
  let packSymbol: string | undefined;
  const flushPack = () => {
    if (packStart >= 0 && packEnd > packStart) {
      pushChunk(packStart, packEnd, packSymbol);
    }
    packStart = -1;
    packEnd = -1;
    packSymbol = undefined;
  };

  for (const seg of segments) {
    const start = lineOffsets[seg.startLine - 1]!;
    const end =
      seg.endLine < lines.length ? lineOffsets[seg.endLine]! - 1 : text.length;
    const size = end - start;
    if (size > targetChars) {
      flushPack();
      for (const piece of splitOversizedWindow(text, start, end, targetChars, overlapChars)) {
        pushChunk(piece.start, piece.end, seg.symbol);
      }
      continue;
    }
    if (packStart >= 0 && end - packStart > targetChars) {
      flushPack();
    }
    if (packStart < 0) {
      packStart = start;
      packSymbol = seg.symbol;
    }
    packEnd = end;
  }
  flushPack();

  return chunks;
}

export function chunkPdfDocument(
  versionId: string,
  pages: Array<{ page: number; text: string }>,
  fullText: string,
  opts: { targetChars?: number; overlapChars?: number } = {},
): ChunkRecord[] {
  const targetChars = opts.targetChars ?? 1200;
  const overlapChars = opts.overlapChars ?? 150;
  const chunks: ChunkRecord[] = [];
  let cursor = 0;

  for (const pageObj of pages) {
    const trimmed = pageObj.text.trim();
    if (!trimmed) continue;
    const marker = `[Page ${pageObj.page}]\n`;
    const foundAt = fullText.indexOf(marker, cursor);
    const pageStartChar = foundAt >= 0 ? foundAt + marker.length : cursor;
    const pageEndChar = Math.min(fullText.length, pageStartChar + trimmed.length);
    cursor = pageEndChar;

    const pieces =
      pageEndChar - pageStartChar > targetChars
        ? splitOversizedWindow(fullText, pageStartChar, pageEndChar, targetChars, overlapChars)
        : [{ text: fullText.slice(pageStartChar, pageEndChar), start: pageStartChar, end: pageEndChar }];

    for (const piece of pieces) {
      if (!piece.text.trim()) continue;
      const idx = chunks.length;
      chunks.push({
        index: idx,
        chunkId: `${versionId}:${idx}`,
        text: piece.text,
        heading: `Page ${pageObj.page}`,
        span: [piece.start, piece.end],
        locator: {
          type: "pdf",
          pageStart: pageObj.page,
          pageEnd: pageObj.page,
          span: [piece.start, piece.end],
        },
      });
    }
  }

  return chunks;
}
