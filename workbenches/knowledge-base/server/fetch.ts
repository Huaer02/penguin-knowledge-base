import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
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

export type DnsLookupAll = (hostname: string) => Promise<LookupAddress[]>;

function isPrivateIpv4Parts(a: number, b: number, c: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved/broadcast
  return false;
}

function parseIpv6Hextets(ip: string): number[] | null {
  const clean = ip.replace(/^\[|\]$/g, "").split("%")[0]?.toLowerCase() ?? "";
  if (!clean) return null;
  const parts = clean.split("::");
  if (parts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1 || net.isIP(tok) !== 4) return null;
        const octets = tok.split(".").map((n) => Number.parseInt(n, 10));
        out.push(((octets[0]! << 8) | octets[1]!) >>> 0);
        out.push(((octets[2]! << 8) | octets[3]!) >>> 0);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parseSide(parts[0] ?? "");
  if (!left) return null;
  if (parts.length === 1) return left.length === 8 ? left : null;
  const right = parseSide(parts[1] ?? "");
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

export function isPrivateIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const family = net.isIP(clean);
  if (family === 4) {
    const parts = clean.split(".").map((part) => Number.parseInt(part, 10));
    const [a, b, c] = parts;
    if (a === undefined || b === undefined || c === undefined) return true;
    return isPrivateIpv4Parts(a, b, c);
  }
  if (family === 6) {
    const h = parseIpv6Hextets(clean);
    if (!h) return true;
    const isAllZero = h.every((x) => x === 0);
    const isLoopback = h.slice(0, 7).every((x) => x === 0) && h[7] === 1;
    if (isAllZero || isLoopback) return true;

    // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::/96)
    if (
      h.slice(0, 5).every((x) => x === 0) &&
      (h[5] === 0xffff || h[5] === 0x0000)
    ) {
      return isPrivateIpv4Parts((h[6]! >> 8) & 0xff, h[6]! & 0xff, (h[7]! >> 8) & 0xff);
    }
    // NAT64 well-known prefix (64:ff9b::/96)
    if (h[0] === 0x0064 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) {
      return isPrivateIpv4Parts((h[6]! >> 8) & 0xff, h[6]! & 0xff, (h[7]! >> 8) & 0xff);
    }
    // 6to4 (2002::/16) encapsulating IPv4 in h[1], h[2]
    if (h[0] === 0x2002) {
      return isPrivateIpv4Parts((h[1]! >> 8) & 0xff, h[1]! & 0xff, (h[2]! >> 8) & 0xff);
    }
    if ((h[0]! & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((h[0]! & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
    if ((h[0]! & 0xffc0) === 0xfec0) return true; // site-local fec0::/10
    if ((h[0]! & 0xff00) === 0xff00) return true; // multicast ff00::/8
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true; // discard 100::/64
    if (h[0] === 0x2001 && h[1] === 0x0db8) return true; // documentation 2001:db8::/32
    if (h[0] === 0x2001 && h[1] === 0x0000) return true; // Teredo 2001:0::/32
    return false;
  }
  return true;
}

const defaultLookupAll: DnsLookupAll = (hostname) => dnsLookup(hostname, { all: true });

export async function resolvePublicAddresses(
  hostname: string,
  lookupAll: DnsLookupAll = defaultLookupAll,
): Promise<LookupAddress[]> {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Refusing local or internal hostname");
  }
  const ipFamily = net.isIP(host);
  if (ipFamily !== 0) {
    if (isPrivateIp(host)) throw new Error("Refusing private or loopback IP address");
    return [{ address: host, family: ipFamily }];
  }
  const resolved = await lookupAll(host);
  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new Error(`Unable to resolve host: ${host}`);
  }
  for (const entry of resolved) {
    if (isPrivateIp(entry.address)) {
      throw new Error("Refusing URL resolving to a private or loopback IP address");
    }
  }
  return resolved;
}

export async function validatePublicHttpUrl(
  rawUrl: string,
  lookupAll: DnsLookupAll = defaultLookupAll,
): Promise<{ url: URL; addresses: LookupAddress[] }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid URL format");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Refusing URL with embedded credentials");
  }
  const addresses = await resolvePublicAddresses(parsed.hostname, lookupAll);
  return { url: parsed, addresses };
}

/**
 * Socket-level lookup hook for node:http / node:https: guarantees the actual TCP connection
 * only ever connects to addresses validated as public at connection time (preventing DNS rebinding).
 */
export function createPublicSocketLookup(
  lookupAll: DnsLookupAll = defaultLookupAll,
): http.RequestOptions["lookup"] {
  return ((
    hostname: string,
    options: { all?: boolean } | ((err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void),
    cb?: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
  ) => {
    const callback = typeof options === "function" ? options : cb!;
    const wantAll = typeof options === "object" && options !== null && options.all === true;
    resolvePublicAddresses(hostname, lookupAll).then(
      (addresses) => {
        if (wantAll) {
          callback(null, addresses);
        } else {
          const first = addresses[0]!;
          callback(null, first.address, first.family);
        }
      },
      (err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        callback(error as NodeJS.ErrnoException, wantAll ? [] : "", 4);
      },
    );
  }) as http.RequestOptions["lookup"];
}

export interface HttpResponseData {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

export type PinnedTransport = (
  url: URL,
  options: {
    headers: Record<string, string>;
    timeoutMs: number;
    maxBytes: number;
    lookupAll: DnsLookupAll;
  },
) => Promise<HttpResponseData>;

export const defaultPinnedTransport: PinnedTransport = (
  url,
  { headers, timeoutMs, maxBytes, lookupAll },
) =>
  new Promise((resolve, reject) => {
    const mod = url.protocol === "https:" ? https : http;
    let settled = false;
    const finishErr = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const req = mod.request(
      url,
      {
        method: "GET",
        headers,
        timeout: timeoutMs,
        lookup: createPublicSocketLookup(lookupAll),
        ...(url.protocol === "https:"
          ? { servername: url.hostname.replace(/^\[|\]$/g, "") }
          : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const outHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === "string") outHeaders[k.toLowerCase()] = v;
          else if (Array.isArray(v) && v.length > 0) outHeaders[k.toLowerCase()] = v.join(", ");
        }
        if (status >= 300 && status < 400) {
          res.resume();
          if (!settled) {
            settled = true;
            resolve({ status, headers: outHeaders, body: Buffer.alloc(0) });
          }
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy();
            finishErr(new Error("Web page exceeds 5 MB limit"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (!settled) {
            settled = true;
            resolve({ status, headers: outHeaders, body: Buffer.concat(chunks) });
          }
        });
        res.on("error", finishErr);
      },
    );

    req.on("socket", (socket) => {
      socket.on("connect", () => {
        if (socket.remoteAddress && isPrivateIp(socket.remoteAddress)) {
          req.destroy(new Error("Refusing private or loopback IP address"));
        }
      });
    });

    req.on("timeout", () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.on("error", finishErr);
    req.end();
  });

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
  deps: {
    lookupAll?: DnsLookupAll;
    transport?: PinnedTransport;
    maxRedirects?: number;
  } = {},
): Promise<{ url: string; title: string; markdown: string; fetchedAt: string; kind: "web" }> {
  const lookupAll = deps.lookupAll ?? defaultLookupAll;
  const transport = deps.transport ?? defaultPinnedTransport;
  const maxRedirects = deps.maxRedirects ?? MAX_REDIRECTS;

  let current = (await validatePublicHttpUrl(rawUrl, lookupAll)).url;
  let response: HttpResponseData | null = null;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    response = await transport(current, {
      headers: {
        "user-agent": "PenguinKnowledgeBase/0.1 (+https://github.com/Huaer02/penguin-knowledge-base)",
        accept: "text/html,text/plain,text/markdown,application/xhtml+xml;q=0.9,*/*;q=0.1",
      },
      timeoutMs: FETCH_TIMEOUT_MS,
      maxBytes: MAX_HTML_BYTES,
      lookupAll,
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.location;
      if (!location) {
        throw new Error(`HTTP ${response.status} redirect missing Location header`);
      }
      if (hop === maxRedirects) {
        throw new Error(`Too many redirects (exceeded ${maxRedirects})`);
      }
      const next = new URL(location, current).toString();
      current = (await validatePublicHttpUrl(next, lookupAll)).url;
      continue;
    }
    break;
  }

  const finalUrl = current.toString();
  if (!response) throw new Error("Failed to fetch URL");
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HTTP ${response.status} fetching ${finalUrl}`);
  }

  const contentType = (response.headers["content-type"] ?? "").toLowerCase();
  if (
    contentType &&
    !contentType.includes("text/") &&
    !contentType.includes("html") &&
    !contentType.includes("xml") &&
    !contentType.includes("json")
  ) {
    throw new Error(`Unsupported web content-type: ${contentType}`);
  }

  const rawText = response.body.toString("utf8");
  const fetchedAt = new Date().toISOString();
  if (contentType.includes("text/plain") || contentType.includes("text/markdown")) {
    const firstHeading = /^#\s+(.+)$/m.exec(rawText)?.[1]?.trim();
    return {
      url: finalUrl,
      title: firstHeading || current.hostname,
      markdown: rawText.trim(),
      fetchedAt,
      kind: "web",
    };
  }

  const { title, markdown } = htmlToMarkdown(rawText, current.hostname);
  if (!markdown.trim()) {
    throw new Error("No readable text extracted from web page");
  }
  return {
    url: finalUrl,
    title: title || finalUrl,
    markdown,
    fetchedAt,
    kind: "web",
  };
}
