#!/usr/bin/env node
/**
 * Knowledge Base CLI for PenguinHarness Agents.
 * Talks to this Agent's Knowledge Base Workbench API using host-injected PENGUIN_API_* env vars.
 */
import fs from "node:fs";
import path from "node:path";

function envOrThrow(name) {
  const value = (process.env[name] ?? "").trim();
  if (!value) {
    throw new Error(
      `Missing ${name}. Run this script inside an active PenguinHarness Agent session.`,
    );
  }
  return value;
}

function parseFlags(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = "true";
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0] ?? "", positionals: positionals.slice(1), flags };
}

function apiContext() {
  const baseUrl = envOrThrow("PENGUIN_API_URL").replace(/\/+$/, "");
  const token = envOrThrow("PENGUIN_API_TOKEN");
  const projectId = envOrThrow("PENGUIN_PROJECT_ID");
  const agentId = envOrThrow("PENGUIN_AGENT_ID");
  const sessionId = (process.env.PENGUIN_SESSION_ID ?? "").trim();
  const wbPrefix = `/api/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/workbenches/knowledge-base`;
  return {
    baseUrl,
    token,
    projectId,
    agentId,
    sessionId,
    apiBase: `${baseUrl}${wbPrefix}/api`,
    citationBaseUrl: `${wbPrefix}/ui/index.html`,
  };
}

async function requestJson(ctx, route, { method = "GET", body } = {}) {
  const res = await fetch(`${ctx.apiBase}${route}`, {
    method,
    headers: {
      authorization: `Bearer ${ctx.token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text };
  }
  if (!res.ok) {
    const msg = parsed?.error?.message ?? `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return parsed;
}

async function requestBinary(ctx, route, bytes, filename, { source, title } = {}) {
  const qs = new URLSearchParams({ name: filename });
  if (source) qs.set("source", source);
  if (title) qs.set("title", title);
  const res = await fetch(`${ctx.apiBase}${route}?${qs.toString()}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ctx.token}`,
      "content-type": "application/octet-stream",
    },
    body: bytes,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text };
  }
  if (!res.ok) {
    const msg = parsed?.error?.message ?? `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return parsed;
}

function usage() {
  return [
    "Usage: node kb.mjs <command> [options]",
    "Commands:",
    "  collections                                              List collections and pending counts",
    "  sources --collection <id>                                List sources in a collection",
    "  ingest --file <path> [--collection default]              Ingest a local file (PDF/MD/TXT/code)",
    "  ingest-url --url <http(s)://...> [--collection default]  Fetch and ingest a public web page",
    "  ingest-text --source <uri> --title <t> --text <txt>      Ingest inline text",
    "  search --query <q> [--collections a,b] [--mode hybrid]   Search knowledge base",
    "  get --collection <id> --chunk <chunkId> [--window 600]   Inspect citation chunk and context",
    "  propose --task-id <id> --title <t> --conclusion <c> --conditions <cond> --evidence <e1;;e2>",
  ].join("\n");
}

async function main() {
  const { command, flags } = parseFlags(process.argv.slice(2));
  if (!command || command === "help" || flags.help === "true") {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  const ctx = apiContext();
  const collection = flags.collection ?? "default";
  let result;

  switch (command) {
    case "collections":
      result = await requestJson(ctx, "/collections");
      break;

    case "sources":
      result = await requestJson(ctx, `/collections/${encodeURIComponent(collection)}/sources`);
      break;

    case "ingest": {
      const filePath = flags.file;
      if (!filePath) throw new Error("--file is required");
      const resolved = path.resolve(filePath);
      const bytes = fs.readFileSync(resolved);
      const filename = path.basename(resolved);
      const source = flags.source ?? `file://${resolved}`;
      result = await requestBinary(
        ctx,
        `/collections/${encodeURIComponent(collection)}/upload`,
        bytes,
        filename,
        { source, title: flags.title ?? filename },
      );
      break;
    }

    case "ingest-url": {
      if (!flags.url) throw new Error("--url is required");
      result = await requestJson(
        ctx,
        `/collections/${encodeURIComponent(collection)}/ingest-url`,
        {
          method: "POST",
          body: {
            url: flags.url,
            ...(flags.title ? { title: flags.title } : {}),
          },
        },
      );
      break;
    }

    case "ingest-text": {
      if (!flags.source || !flags.title || !flags.text) {
        throw new Error("--source, --title, and --text are required");
      }
      result = await requestJson(ctx, `/collections/${encodeURIComponent(collection)}/ingest`, {
        method: "POST",
        body: {
          source: flags.source,
          title: flags.title,
          text: flags.text,
          ...(flags.kind ? { kind: flags.kind } : {}),
        },
      });
      break;
    }

    case "search": {
      if (!flags.query) throw new Error("--query is required");
      const collectionIds = flags.collections
        ? flags.collections
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : flags.collection
          ? [flags.collection]
          : undefined;
      const topK = flags["top-k"] ? Number.parseInt(flags["top-k"], 10) : 8;
      result = await requestJson(ctx, "/search", {
        method: "POST",
        body: {
          query: flags.query,
          ...(collectionIds ? { collectionIds } : {}),
          ...(flags.mode ? { mode: flags.mode } : {}),
          ...(Number.isFinite(topK) ? { topK } : {}),
          citationBaseUrl: ctx.citationBaseUrl,
        },
      });
      break;
    }

    case "get": {
      if (!flags.chunk) throw new Error("--chunk is required");
      const windowChars = flags.window ? Number.parseInt(flags.window, 10) : 600;
      const w = Number.isFinite(windowChars) ? windowChars : 600;
      result = await requestJson(
        ctx,
        `/collections/${encodeURIComponent(collection)}/chunks/${encodeURIComponent(flags.chunk)}?window=${w}&citationBaseUrl=${encodeURIComponent(ctx.citationBaseUrl)}`,
      );
      break;
    }

    case "propose": {
      if (!flags["task-id"] || !flags.title || !flags.conclusion || !flags.evidence) {
        throw new Error("--task-id, --title, --conclusion, and --evidence are required");
      }
      const evidence = flags.evidence
        .split(";;")
        .map((s) => s.trim())
        .filter(Boolean);
      result = await requestJson(
        ctx,
        `/collections/${encodeURIComponent(collection)}/candidates`,
        {
          method: "POST",
          body: {
            taskId: flags["task-id"],
            sessionId: ctx.sessionId,
            title: flags.title,
            conclusion: flags.conclusion,
            conditions: flags.conditions ?? "",
            evidence,
          },
        },
      );
      break;
    }

    default:
      throw new Error(`Unknown command: ${command}`);
  }

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
