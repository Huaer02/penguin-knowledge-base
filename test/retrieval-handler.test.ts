import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import workbenchPkg from "../workbenches/knowledge-base/index.ts";

const tempRoots: string[] = [];

function makeHost() {
  const root = mkdtempSync(path.join(os.tmpdir(), "kb-workbench-test-"));
  tempRoots.push(root);
  const dirs = {
    dataDir: path.join(root, "app", "data", "knowledge-base"),
    cacheDir: path.join(root, "app", "cache", "knowledge-base"),
    stateDir: path.join(root, "app", "state", "knowledge-base"),
  };
  let state: unknown = null;
  const host = {
    listAgents: () => [{ agentId: "default_agent" }],
    createSession: async () => ({ sessionId: "s-1" }),
    run: async () => ({ sessionId: "s-1", queued: false }),
    sessionStatus: () => "idle",
    sessionTitle: () => null,
    sessionResult: async () => ({ status: "completed" as const, text: "", error: null }),
    subscribe: () => () => undefined,
    dataPaths: () => dirs,
    socketPath: (name: string) => path.join(dirs.stateDir, name),
    getState: () => state,
    setState: async (next: unknown) => {
      state = next;
    },
    log: () => undefined,
  };
  const disposers: Array<() => void> = [];
  const mod = workbenchPkg.modules.Workbench.create({
    use: { host } as never,
    effect: (fn: () => void) => disposers.push(fn),
  });
  return {
    root,
    dirs,
    handle: mod.api.main.handle,
    dispose: () => {
      for (const d of disposers) d();
    },
  };
}

async function req(
  handle: ReturnType<typeof makeHost>["handle"],
  method: string,
  reqPath: string,
  body?: unknown,
  extra: { bytes?: Uint8Array; query?: Record<string, string>; headers?: Record<string, string> } = {},
) {
  return handle({
    method,
    path: reqPath,
    query: extra.query ?? {},
    headers: extra.headers ?? {},
    body: body ?? null,
    ...(extra.bytes ? { bytes: extra.bytes } : {}),
  });
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("knowledge-base workbench handler", () => {
  it("handles collections, multi-source uploads, versioned citations, and backup/restore", async () => {
    const wb = makeHost();
    try {
      const cols = await req(wb.handle, "GET", "/collections");
      expect(cols.status).toBe(200);
      expect((cols.body as { collections: Array<{ id: string }> }).collections[0]?.id).toBe(
        "default",
      );

      // Upload a TypeScript code file
      const codeBytes = new TextEncoder().encode(
        [
          "export function computeFee(amount: number): number {",
          "  const rate = 0.025;",
          "  return Math.round(amount * rate * 100) / 100;",
          "}",
        ].join("\n"),
      );
      const uploaded = await req(wb.handle, "POST", "/collections/default/upload", null, {
        bytes: codeBytes,
        query: { name: "billing.ts" },
      });
      expect(uploaded.status).toBe(201);
      const upBody = uploaded.body as { sourceId: string; versionId: string; chunkCount: number };
      expect(upBody.chunkCount).toBe(1);

      // Ingest v1 then v2 of a Markdown policy doc
      const v1 = await req(wb.handle, "POST", "/collections/default/ingest", {
        source: "policy/refund.md",
        title: "Refund Policy",
        kind: "markdown",
        text: "# Refund Policy\n\nLegacy rule: 14 days refund window for digital goods.",
      });
      expect(v1.status).toBe(201);
      const v1Id = (v1.body as { versionId: string }).versionId;

      const s1 = await req(wb.handle, "POST", "/search", {
        query: "14 days refund window",
        collectionId: "default",
      });
      const hitV1 = (s1.body as { results: Array<{ chunkId: string }> }).results[0]!;
      expect(hitV1.chunkId).toBe(`${v1Id}:0`);

      // Update to v2
      const v2 = await req(wb.handle, "POST", "/collections/default/ingest", {
        source: "policy/refund.md",
        title: "Refund Policy",
        kind: "markdown",
        text: "# Refund Policy\n\nUpdated rule: 30 days refund window for all plans.",
      });
      expect(v2.status).toBe(201);

      // Old citation still resolves as historical
      const oldCitation = await req(
        wb.handle,
        "GET",
        `/collections/default/chunks/${encodeURIComponent(hitV1.chunkId)}`,
      );
      expect(oldCitation.status).toBe(200);
      expect((oldCitation.body as { current: boolean; text: string }).current).toBe(false);
      expect((oldCitation.body as { text: string }).text).toContain("14 days");

      // Search returns current v2 and code file
      const s2 = await req(wb.handle, "POST", "/search", {
        query: "computeFee",
        mode: "contextual",
      });
      const codeHit = (s2.body as { results: Array<{ locator: { type: string; lineStart?: number } }> })
        .results[0]!;
      expect(codeHit.locator.type).toBe("code");
      expect(codeHit.locator.lineStart).toBe(1);

      // Download preserved original code file
      const srcDetail = await req(
        wb.handle,
        "GET",
        `/collections/default/sources/${upBody.sourceId}`,
      );
      const origHash = (srcDetail.body as { source: { originalHash: string } }).source.originalHash;
      const dl = await req(wb.handle, "GET", `/collections/default/files/${origHash}`);
      expect(dl.status).toBe(200);
      expect(new TextDecoder().decode(dl.bytes)).toContain("computeFee");

      // Upload v1 then edited v2 of the same filename -> must update same sourceId (v1 -> v2)
      const upV1 = await req(wb.handle, "POST", "/collections/default/upload", null, {
        bytes: new TextEncoder().encode("# Runbook v1\n\nInitial step."),
        query: { name: "runbook.md" },
      });
      const upV2 = await req(wb.handle, "POST", "/collections/default/upload", null, {
        bytes: new TextEncoder().encode("# Runbook v2\n\nUpdated step."),
        query: { name: "runbook.md" },
      });
      const v1Meta = upV1.body as { sourceId: string; versionId: string };
      const v2Meta = upV2.body as { sourceId: string; versionId: string };
      expect(v2Meta.sourceId).toBe(v1Meta.sourceId);
      expect(v2Meta.versionId).not.toBe(v1Meta.versionId);
      const oldRunbookHit = await req(
        wb.handle,
        "GET",
        `/collections/default/chunks/${encodeURIComponent(`${v1Meta.versionId}:0`)}`,
      );
      expect((oldRunbookHit.body as { current: boolean }).current).toBe(false);

      const runbookDetail = await req(
        wb.handle,
        "GET",
        `/collections/default/sources/${v1Meta.sourceId}`,
      );
      const runbookVersions = (
        runbookDetail.body as {
          versions: Array<{ current: boolean; originalHash: string }>;
        }
      ).versions;
      const v2OrigHash = runbookVersions.find((v) => v.current)!.originalHash;
      const v1OrigHash = runbookVersions.find((v) => !v.current)!.originalHash;

      // Export and restore into a fresh workbench, verifying both v1 and v2 original files download
      const backup = await req(wb.handle, "GET", "/backup");
      expect(backup.status).toBe(200);
      expect(
        Object.keys((backup.body as { originals: Record<string, string> }).originals),
      ).toContain(v1OrigHash);
      expect(
        Object.keys((backup.body as { originals: Record<string, string> }).originals),
      ).toContain(v2OrigHash);

      const wb2 = makeHost();
      try {
        const restored = await req(wb2.handle, "POST", "/restore", backup.body);
        expect(restored.status).toBe(200);
        expect((restored.body as { restored: { originals: number } }).restored.originals).toBeGreaterThanOrEqual(3);

        const dlV1 = await req(wb2.handle, "GET", `/collections/default/files/${v1OrigHash}`);
        expect(dlV1.status).toBe(200);
        expect(new TextDecoder().decode(dlV1.bytes)).toBe("# Runbook v1\n\nInitial step.");

        const dlV2 = await req(wb2.handle, "GET", `/collections/default/files/${v2OrigHash}`);
        expect(dlV2.status).toBe(200);
        expect(new TextDecoder().decode(dlV2.bytes)).toBe("# Runbook v2\n\nUpdated step.");

        const restoredSearch = await req(wb2.handle, "POST", "/search", {
          query: "30 days refund",
        });
        expect((restoredSearch.body as { results: unknown[] }).results.length).toBeGreaterThan(0);
      } finally {
        wb2.dispose();
      }
    } finally {
      wb.dispose();
    }
  });

  it("auto-publishes findings by default with notice/ack/revert, and supports optional review mode", async () => {
    const wb = makeHost();
    try {
      // Default mode is "auto": immediately searchable + unacked notice + revertible
      const autoRes = await req(wb.handle, "POST", "/collections/default/candidates", {
        taskId: "session-98:trace:0",
        sessionId: "session-98",
        title: "Auto finding on connection pooling",
        conclusion: "Reuse HTTP keep-alive agents for upstream embeddings.",
        conditions: "High-throughput batch ingestion.",
        evidence: ["session-98 benchmark run"],
      });
      expect(autoRes.status).toBe(201);
      const autoBody = autoRes.body as {
        candidate: { id: string; status: string; acknowledged: boolean };
        autoPublished: boolean;
      };
      expect(autoBody.autoPublished).toBe(true);
      expect(autoBody.candidate.status).toBe("auto_published");
      expect(autoBody.candidate.acknowledged).toBe(false);

      const colsBeforeAck = await req(wb.handle, "GET", "/collections");
      expect(
        (colsBeforeAck.body as { collections: Array<{ unackedAutoCount: number }> }).collections[0]!
          .unackedAutoCount,
      ).toBe(1);

      const autoSearch = await req(wb.handle, "POST", "/search", {
        query: "keep-alive agents",
      });
      expect((autoSearch.body as { results: unknown[] }).results.length).toBeGreaterThanOrEqual(1);

      // Acknowledge notice -> clears unread count without deleting knowledge
      await req(wb.handle, "POST", "/collections/default/candidates/ack");
      const colsAfterAck = await req(wb.handle, "GET", "/collections");
      expect(
        (colsAfterAck.body as { collections: Array<{ unackedAutoCount: number }> }).collections[0]!
          .unackedAutoCount,
      ).toBe(0);

      // Revert -> removes from search index and marks reverted
      const reverted = await req(
        wb.handle,
        "POST",
        `/collections/default/candidates/${autoBody.candidate.id}/revert`,
      );
      expect(reverted.status).toBe(200);
      expect((reverted.body as { candidate: { status: string } }).candidate.status).toBe("reverted");
      const afterRevertSearch = await req(wb.handle, "POST", "/search", {
        query: "keep-alive agents",
      });
      expect((afterRevertSearch.body as { results: unknown[] }).results).toHaveLength(0);

      // Switch to explicit review mode
      await req(wb.handle, "PUT", "/config", { accumulation: { mode: "review" } });

      const p1 = await req(wb.handle, "POST", "/collections/default/candidates", {
        taskId: "session-99:trace:0",
        sessionId: "session-99",
        title: "Use WAL mode for concurrent reads",
        conclusion: "SQLite WAL mode prevents reader starvation during background indexing.",
        conditions: "Local node:sqlite storage on single host.",
        evidence: ["session-99 tool_call db.ts WAL pragma"],
      });
      expect(p1.status).toBe(201);
      const candId = (p1.body as { candidate: { id: string } }).candidate.id;

      // Deduplicated repeat proposal
      const pDup = await req(wb.handle, "POST", "/collections/default/candidates", {
        taskId: "session-99:trace:0",
        title: "Duplicate",
        conclusion: "Should deduplicate",
        conditions: "",
        evidence: ["ref"],
      });
      expect(pDup.status).toBe(200);
      expect((pDup.body as { deduplicated: boolean }).deduplicated).toBe(true);

      // Pending candidate must not appear in search before review
      const preSearch = await req(wb.handle, "POST", "/search", { query: "WAL mode starvation" });
      expect((preSearch.body as { results: unknown[] }).results).toHaveLength(0);

      // Accept candidate -> becomes searchable
      const accepted = await req(
        wb.handle,
        "POST",
        `/collections/default/candidates/${candId}/review`,
        { decision: "accept" },
      );
      expect(accepted.status).toBe(200);

      const postSearch = await req(wb.handle, "POST", "/search", { query: "WAL mode starvation" });
      const hits = (postSearch.body as { results: Array<{ source: string }> }).results;
      expect(hits.length).toBeGreaterThanOrEqual(1);
      expect(hits.every((h) => h.source.startsWith("finding://"))).toBe(true);
    } finally {
      wb.dispose();
    }
  });

  it("supports hybrid search with OpenAI-compatible embeddings and model-switch vector rebuilds", async () => {
    const server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (c) => chunks.push(c));
      request.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { input: string[] };
        const data = parsed.input.map((text, index) => ({
          index,
          embedding: text.toLowerCase().includes("kubernetes") || text.toLowerCase().includes("cluster")
            ? [1, 0, 0]
            : [0, 1, 0],
        }));
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;

    const wb = makeHost();
    try {
      // Ingest first without embeddings (BM25 only)
      const doc = await req(wb.handle, "POST", "/collections/default/ingest", {
        source: "ops/k8s.md",
        title: "Container Orchestration",
        text: "Pod scheduling across Kubernetes worker nodes uses taints and tolerations.",
      });
      expect((doc.body as { vectorStatus: string }).vectorStatus).toBe("none");

      // Configure embeddings dynamically (secret masked in GET)
      const cfgRes = await req(wb.handle, "PUT", "/config", {
        embeddings: {
          url: `http://127.0.0.1:${port}/v1`,
          apiKey: "secret-embedding-key-1234",
          model: "text-embedding-test",
        },
      });
      expect(cfgRes.status).toBe(200);
      expect(JSON.stringify(cfgRes.body)).not.toContain("secret-embedding-key-1234");

      // Rebuild vectors without creating a new document version
      const rebuilt = await req(wb.handle, "POST", "/collections/default/rebuild-vectors");
      expect(rebuilt.status).toBe(200);
      expect((rebuilt.body as { updated: number }).updated).toBe(1);

      const sourcesAfter = await req(wb.handle, "GET", "/collections/default/sources");
      const src = (sourcesAfter.body as { sources: Array<{ currentVersionId: string; vectorStatus: string }> })
        .sources[0]!;
      expect(src.currentVersionId).toBe((doc.body as { versionId: string }).versionId);
      expect(src.vectorStatus).toBe("ready");

      // Hybrid search hits via semantic vector even with synonym "cluster"
      const hybrid = await req(wb.handle, "POST", "/search", {
        query: "cluster",
        mode: "hybrid",
      });
      expect((hybrid.body as { modeUsed: string; results: unknown[] }).modeUsed).toBe("hybrid");
      expect((hybrid.body as { results: unknown[] }).results.length).toBe(1);
    } finally {
      wb.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("supports Google Gemini /api/google batchEmbedContents endpoints with x-goog-api-key", async () => {
    const seenHeaders: Array<string | undefined> = [];
    const seenPaths: string[] = [];
    const googleServer = http.createServer((request, response) => {
      seenHeaders.push(
        typeof request.headers["x-goog-api-key"] === "string"
          ? request.headers["x-goog-api-key"]
          : undefined,
      );
      seenPaths.push(request.url ?? "");
      const chunks: Buffer[] = [];
      request.on("data", (c) => chunks.push(c));
      request.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          requests?: Array<{ content: { parts: Array<{ text: string }> } }>;
          content?: { parts: Array<{ text: string }> };
        };
        if (parsed.requests) {
          const embeddings = parsed.requests.map((r) => {
            const text = r.content.parts[0]?.text ?? "";
            return {
              values: text.toLowerCase().includes("gemini") || text.toLowerCase().includes("google")
                ? [1, 0, 0]
                : [0, 1, 0],
            };
          });
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ embeddings }));
          return;
        }
        const text = parsed.content?.parts[0]?.text ?? "";
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            embedding: {
              values: text.toLowerCase().includes("gemini") || text.toLowerCase().includes("google")
                ? [1, 0, 0]
                : [0, 1, 0],
            },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => googleServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (googleServer.address() as { port: number }).port;

    const wb = makeHost();
    try {
      const cfgRes = await req(wb.handle, "PUT", "/config", {
        embeddings: {
          url: `http://127.0.0.1:${port}/api/google`,
          apiKey: "goog-relay-key",
          model: "gemini-embedding-001",
          dimensions: 3,
        },
      });
      expect(cfgRes.status).toBe(200);

      const ing = await req(wb.handle, "POST", "/collections/default/ingest", {
        source: "doc/gemini.md",
        title: "Gemini Relay",
        text: `# Intro\n\n${"Google Gemini embedding model works over /api/google. ".repeat(40)}\n\n# Part 2\n\n${"Second chunk for batchEmbedContents. ".repeat(40)}`,
      });
      expect(ing.status).toBe(201);
      expect((ing.body as { vectorStatus: string }).vectorStatus).toBe("ready");

      const search = await req(wb.handle, "POST", "/search", {
        query: "gemini",
        mode: "hybrid",
      });
      expect((search.body as { modeUsed: string; results: unknown[] }).modeUsed).toBe("hybrid");
      expect((search.body as { results: unknown[] }).results.length).toBeGreaterThanOrEqual(1);
      expect(seenHeaders.every((h) => h === "goog-relay-key")).toBe(true);
      expect(seenPaths.every((p) => p === "/api/google/v1beta/models/gemini-embedding-001:batchEmbedContents")).toBe(true);

      // Simulate Vertex AI single-content-per-request 400 fallback to 1-item :batchEmbedContents
      const singleFallbackCounts: number[] = [];
      const vertexServer = http.createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (c) => chunks.push(c));
        request.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            requests: Array<{ content: { parts: Array<{ text: string }> } }>;
          };
          if (parsed.requests.length > 1) {
            response.writeHead(400, { "content-type": "application/json" });
            response.end(
              JSON.stringify({
                error: "Relay upstream request failed",
                detail: "Vertex AI gemini-embedding-001 supports one embedding content per request",
              }),
            );
            return;
          }
          singleFallbackCounts.push(parsed.requests.length);
          const text = parsed.requests[0]?.content.parts[0]?.text ?? "";
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              embeddings: [
                {
                  values: text.toLowerCase().includes("vertex") ? [1, 0, 0] : [0, 1, 0],
                },
              ],
            }),
          );
        });
      });
      await new Promise<void>((resolve) => vertexServer.listen(0, "127.0.0.1", () => resolve()));
      const vPort = (vertexServer.address() as { port: number }).port;
      try {
        await req(wb.handle, "PUT", "/config", {
          embeddings: {
            url: `http://127.0.0.1:${vPort}/api/google`,
            apiKey: "vertex-key",
            model: "gemini-embedding-001",
          },
        });
        const multiChunkIng = await req(wb.handle, "POST", "/collections/default/ingest", {
          source: "doc/vertex-multi.md",
          title: "Vertex Multi",
          text: `# Part 1\n\n${"Vertex AI part one. ".repeat(80)}\n\n# Part 2\n\n${"Vertex AI part two. ".repeat(80)}`,
        });
        expect(multiChunkIng.status).toBe(201);
        expect((multiChunkIng.body as { chunkCount: number; vectorStatus: string })).toMatchObject({
          vectorStatus: "ready",
        });
        expect((multiChunkIng.body as { chunkCount: number }).chunkCount).toBeGreaterThan(1);
        expect(singleFallbackCounts.length).toBe((multiChunkIng.body as { chunkCount: number }).chunkCount);
        expect(singleFallbackCounts.every((c) => c === 1)).toBe(true);
      } finally {
        await new Promise<void>((resolve) => vertexServer.close(() => resolve()));
      }
    } finally {
      wb.dispose();
      await new Promise<void>((resolve) => googleServer.close(() => resolve()));
    }
  });

  it("imports the 12-document GDPEvo sample corpus", async () => {
    const wb = makeHost();
    try {
      const corpus = JSON.parse(
        readFileSync(path.resolve(import.meta.dirname, "../fixtures/gdpevo/corpus.json"), "utf8"),
      );
      const res = await req(wb.handle, "POST", "/samples/gdpevo", corpus);
      expect(res.status).toBe(201);
      expect((res.body as { imported: number }).imported).toBe(12);

      const search = await req(wb.handle, "POST", "/search", {
        query: "coverage-review payment integrity",
        collectionId: "gdpevo-sample",
        mode: "contextual",
      });
      expect((search.body as { results: unknown[] }).results.length).toBeGreaterThan(0);
    } finally {
      wb.dispose();
    }
  });

  it("refuses symlinks inside dataDir", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "kb-symlink-"));
    tempRoots.push(root);
    const dataDir = path.join(root, "data");
    const target = path.join(root, "outside.db");
    writeFileSync(target, "");
    mkdirSync(dataDir);
    symlinkSync(target, path.join(dataDir, "kb.db"));

    const wb = workbenchPkg.modules.Workbench.create({
      use: {
        host: {
          dataPaths: () => ({ dataDir, cacheDir: dataDir, stateDir: dataDir }),
        },
      } as never,
      effect: () => undefined,
    });
    const res = await req(wb.api.main.handle, "GET", "/collections");
    expect(res.status).toBe(503);
    expect((res.body as { error: { code: string } }).error.code).toBe("data_unavailable");
  });

  it("distinguishes env inheritance from explicit disable, blocks key reuse across endpoints, and flags vector rebuild on restore", async () => {
    const authHeadersA: string[] = [];
    const authHeadersB: string[] = [];
    const makeEmbServer = (headersOut: string[]) =>
      http.createServer((request, response) => {
        headersOut.push(String(request.headers.authorization ?? ""));
        const chunks: Buffer[] = [];
        request.on("data", (c) => chunks.push(c));
        request.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { input: string[] };
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              data: parsed.input.map((_t, index) => ({ index, embedding: [1, 0, 0] })),
            }),
          );
        });
      });

    const srvA = makeEmbServer(authHeadersA);
    const srvB = makeEmbServer(authHeadersB);
    await new Promise<void>((r) => srvA.listen(0, "127.0.0.1", () => r()));
    await new Promise<void>((r) => srvB.listen(0, "127.0.0.1", () => r()));
    const portA = (srvA.address() as { port: number }).port;
    const portB = (srvB.address() as { port: number }).port;

    const prevEnv = {
      url: process.env.KB_EMBEDDINGS_URL,
      key: process.env.KB_EMBEDDINGS_KEY,
      model: process.env.KB_EMBEDDINGS_MODEL,
    };
    process.env.KB_EMBEDDINGS_URL = `http://127.0.0.1:${portA}/v1`;
    process.env.KB_EMBEDDINGS_KEY = "env-secret-key";
    process.env.KB_EMBEDDINGS_MODEL = "env-embed-model";

    const wb = makeHost();
    const wbRestoreTarget = makeHost();
    try {
      // 1. Fresh instance inherits env embeddings
      const cfg0 = await req(wb.handle, "GET", "/config");
      expect((cfg0.body as { config: { embeddingsSource: string } }).config.embeddingsSource).toBe(
        "env",
      );

      await req(wb.handle, "POST", "/collections/default/ingest", {
        source: "doc/a.md",
        title: "Doc A",
        text: "Vector embedding enabled initially via env.",
      });
      expect(authHeadersA).toEqual(["Bearer env-secret-key"]);

      // 2. Explicitly disabling embeddings overrides env fallback for both ingest and search
      const cfgOff = await req(wb.handle, "PUT", "/config", { embeddings: null });
      expect(cfgOff.status).toBe(200);
      expect(
        (cfgOff.body as { config: { embeddingsSource: string; embeddings: unknown } }).config,
      ).toMatchObject({
        embeddingsSource: "disabled",
        embeddings: null,
      });

      const callsBeforeDisable = authHeadersA.length;
      const docOff = await req(wb.handle, "POST", "/collections/default/ingest", {
        source: "doc/b.md",
        title: "Doc B",
        text: "Local BM25 only after explicit disable.",
      });
      expect((docOff.body as { vectorStatus: string }).vectorStatus).toBe("none");
      const searchOff = await req(wb.handle, "POST", "/search", {
        query: "explicit disable",
        mode: "hybrid",
      });
      expect((searchOff.body as { modeUsed: string }).modeUsed).toBe("lexical");
      expect(authHeadersA.length).toBe(callsBeforeDisable);

      // 3. Custom config A -> switching URL to B refuses __KEEP__ / empty key
      await req(wb.handle, "PUT", "/config", {
        embeddings: {
          url: `http://127.0.0.1:${portA}/v1`,
          apiKey: "custom-key-A",
          model: "model-a",
        },
      });
      const switchWithoutKey = await req(wb.handle, "PUT", "/config", {
        embeddings: {
          url: `http://127.0.0.1:${portB}/v1`,
          apiKey: "__KEEP__",
          model: "model-b",
        },
      });
      expect(switchWithoutKey.status).toBe(400);
      expect(authHeadersB).toHaveLength(0);

      // Switching URL with explicit new key succeeds and uses key B only
      const switchWithNewKey = await req(wb.handle, "PUT", "/config", {
        embeddings: {
          url: `http://127.0.0.1:${portB}/v1`,
          apiKey: "custom-key-B",
          model: "model-b",
        },
      });
      expect(switchWithNewKey.status).toBe(200);
      await req(wb.handle, "POST", "/collections/default/ingest", {
        source: "doc/c.md",
        title: "Doc C",
        text: "Uses new endpoint key B.",
      });
      expect(authHeadersB).toEqual(["Bearer custom-key-B"]);

      // 4. Restore into an instance with env embeddings flags needsVectorRebuild=true and falls back to BM25 until rebuilt
      const backup = await req(wb.handle, "GET", "/backup");
      const restored = await req(wbRestoreTarget.handle, "POST", "/restore", backup.body);
      expect(restored.status).toBe(200);
      expect(
        (restored.body as { restored: { needsVectorRebuild: boolean } }).restored.needsVectorRebuild,
      ).toBe(true);

      const preRebuildSearch = await req(wbRestoreTarget.handle, "POST", "/search", {
        query: "endpoint key B",
        mode: "hybrid",
      });
      expect((preRebuildSearch.body as { modeUsed: string }).modeUsed).toBe("lexical");

      await req(wbRestoreTarget.handle, "POST", "/collections/default/rebuild-vectors");
      const postRebuildSearch = await req(wbRestoreTarget.handle, "POST", "/search", {
        query: "endpoint key B",
        mode: "hybrid",
      });
      expect((postRebuildSearch.body as { modeUsed: string }).modeUsed).toBe("hybrid");
    } finally {
      wb.dispose();
      wbRestoreTarget.dispose();
      if (prevEnv.url === undefined) delete process.env.KB_EMBEDDINGS_URL;
      else process.env.KB_EMBEDDINGS_URL = prevEnv.url;
      if (prevEnv.key === undefined) delete process.env.KB_EMBEDDINGS_KEY;
      else process.env.KB_EMBEDDINGS_KEY = prevEnv.key;
      if (prevEnv.model === undefined) delete process.env.KB_EMBEDDINGS_MODEL;
      else process.env.KB_EMBEDDINGS_MODEL = prevEnv.model;
      await new Promise<void>((r) => srvA.close(() => r()));
      await new Promise<void>((r) => srvB.close(() => r()));
    }
  });
});
