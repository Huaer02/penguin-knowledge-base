import { lookup } from "node:dns/promises";
import net from "node:net";

const MAX_HTML_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 4;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  copy: "©",
};

function isPrivateIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) {
    const parts = ip.split(".").map((part) => Number.parseInt(part, 10));
    const [a, b] = parts;
    if (a === undefined || b === undefined) return true;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (family === 6) {
    const lower = ip.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) return true;
    if (lower.startsWith("::ffff:")) {
      return isPrivateIp(lower.slice("::ffff:".length));
    }
    return false;
  }
  return true;
}

export async function validatePublicHttpUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid URL format");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported");
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Refusing local or internal hostname");
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error("Refusing private or loopback IP address");
    return parsed;
  }
  const resolved = await lookup(host, { all: true });
  if (resolved.length === 0) throw new Error(`Unable to resolve host: ${host}`);
  for (const entry of resolved) {
    if (isPrivateIp(entry.address)) {
      throw new Error("Refusing URL resolving to a private or loopback IP address");
    }
  }
  return parsed;
}

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&([a-zA-Z0-9#xX]+);/g, (whole, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : whole;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? whole;
  });
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/[ \t\r\f\v]+/g, " ")
    .trim();
}

export function htmlToMarkdown(html: string, fallbackTitle = ""): { title: string; markdown: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? stripTags(titleMatch[1] ?? "") : fallbackTitle;

  let body = html;
  const mainMatch = /<(?:main|article)\b[^>]*>([\s\S]*?)<\/(?:main|article)>/i.exec(html);
  if (mainMatch && (mainMatch[1]?.length ?? 0) > 200) {
    body = mainMatch[1] ?? html;
  }

  // Strip noise elements
  body = body.replace(
    /<(script|style|noscript|svg|template|nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi,
    "\n",
  );
  body = body.replace(/<!--[\s\S]*?-->/g, "");

  // Preserve fenced code blocks before stripping inline tags
  const codeBlocks: string[] = [];
  body = body.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_whole, inner: string) => {
    const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ""))
      .replace(/\r\n/g, "\n")
      .trim();
    const token = `\n\n@@CODE_BLOCK_${codeBlocks.length}@@\n\n`;
    codeBlocks.push(`\`\`\`\n${code}\n\`\`\``);
    return token;
  });

  // Headings
  for (let level = 1; level <= 6; level += 1) {
    const re = new RegExp(`<h${level}\\b[^>]*>([\\s\\S]*?)<\\/h${level}>`, "gi");
    body = body.replace(re, (_whole, inner: string) => {
      const text = stripTags(inner);
      return text ? `\n\n${"#".repeat(level)} ${text}\n\n` : "\n\n";
    });
  }

  // Lists, paragraphs, line breaks, blockquotes
  body = body
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/li>/gi, "")
    .replace(/<blockquote\b[^>]*>/gi, "\n> ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(?:p|div|section|header|tr|table|ul|ol|dl|dt|dd|hr)\b[^>]*>/gi, "\n\n")
    .replace(/<t[dh]\b[^>]*>/gi, " | ")
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_w, inner: string) => `\`${stripTags(inner)}\``)
    .replace(/<[^>]+>/g, "");

  let markdown = decodeHtmlEntities(body)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  markdown = markdown.replace(/@@CODE_BLOCK_(\d+)@@/g, (_w, idx: string) => {
    return codeBlocks[Number.parseInt(idx, 10)] ?? "";
  });

  return { title: title || fallbackTitle, markdown };
}

export async function fetchWebSource(
  rawUrl: string,
): Promise<{ url: string; title: string; markdown: string; fetchedAt: string; kind: "web" }> {
  let currentUrl = (await validatePublicHttpUrl(rawUrl)).toString();
  let response: Response | null = null;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    response = await fetch(currentUrl, {
      redirect: "manual",
      headers: {
        "user-agent": "PenguinKnowledgeBase/0.1 (+https://github.com/Huaer02/knowledge-base)",
        accept: "text/html,text/plain,text/markdown,application/xhtml+xml;q=0.9,*/*;q=0.1",
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) break;
      const next = new URL(location, currentUrl).toString();
      currentUrl = (await validatePublicHttpUrl(next)).toString();
      continue;
    }
    break;
  }

  if (!response) throw new Error("Failed to fetch URL");
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching ${currentUrl}`);
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (
    contentType &&
    !contentType.includes("text/") &&
    !contentType.includes("html") &&
    !contentType.includes("xml") &&
    !contentType.includes("json")
  ) {
    throw new Error(`Unsupported web content-type: ${contentType}`);
  }

  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty response body");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_HTML_BYTES) {
        await reader.cancel();
        throw new Error("Web page exceeds 5 MB limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const rawText = Buffer.concat(chunks).toString("utf8");
  const fetchedAt = new Date().toISOString();
  if (contentType.includes("text/plain") || contentType.includes("text/markdown")) {
    const firstHeading = /^#\s+(.+)$/m.exec(rawText)?.[1]?.trim();
    return {
      url: currentUrl,
      title: firstHeading || new URL(currentUrl).hostname,
      markdown: rawText.trim(),
      fetchedAt,
      kind: "web",
    };
  }

  const { title, markdown } = htmlToMarkdown(rawText, new URL(currentUrl).hostname);
  if (!markdown.trim()) {
    throw new Error("No readable text extracted from web page");
  }
  return {
    url: currentUrl,
    title: title || currentUrl,
    markdown,
    fetchedAt,
    kind: "web",
  };
}
