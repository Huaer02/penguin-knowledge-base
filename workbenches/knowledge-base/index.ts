import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  WorkbenchPackage,
  WorkbenchRequest,
  WorkbenchResponse,
} from "@prismshadow/penguin-server/plugin";
import { KnowledgeStore } from "./server/db.js";
import type { IngestInput, SearchMode } from "./server/types.js";

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

function json(body: unknown, status = 200): WorkbenchResponse {
  return { status, body };
}

function errorResponse(err: unknown): WorkbenchResponse {
  const message = err instanceof Error ? err.message : String(err);
  if (/not found/i.test(message)) return json({ error: { code: "not_found", message } }, 404);
  if (/conflict|already reviewed|cannot be reverted/i.test(message))
    return json({ error: { code: "conflict", message } }, 409);
  if (/cannot be deleted|archived/i.test(message))
    return json({ error: { code: "bad_request", message } }, 400);
  if (
    /invalid|must|exceeds|refusing|configure|empty|required|unsupported|no extractable text|no readable text|too many redirects|missing location|unable to resolve host|timed out/i.test(
      message,
    )
  ) {
    return json({ error: { code: "bad_request", message } }, 400);
  }
  return json({ error: { code: "internal_error", message } }, 500);
}

function asObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

function resolveGdpevoCorpusPath(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "ui/samples/gdpevo/corpus.json"),
    path.resolve(here, "../../ui/samples/gdpevo/corpus.json"),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

function citationBaseFromHeaders(headers: Record<string, string>): string {
  const referer = headers.referer ?? "";
  try {
    if (referer) {
      const u = new URL(referer);
      if (u.pathname.includes("/workbenches/")) {
        return `${u.pathname.replace(/\/[^/]*$/, "")}/index.html`;
      }
    }
  } catch {
    // Ignore malformed referer
  }
  return "ui/index.html";
}

export default {
  modules: {
    Workbench: {
      create({ use, effect }) {
        let store: KnowledgeStore | null = null;
        let dataError: string | null = null;
        try {
          const { dataDir } = use.host.dataPaths();
          store = new KnowledgeStore(dataDir);
        } catch (err) {
          dataError = err instanceof Error ? err.message : String(err);
        }

        effect(() => {
          store?.close();
          store = null;
        });

        let queue = Promise.resolve();
        const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
          const next = queue.then(fn, fn);
          queue = next.then(
            () => undefined,
            () => undefined,
          );
          return next;
        };

        return {
          api: {
            main: {
              async handle(request: WorkbenchRequest): Promise<WorkbenchResponse> {
                if (!store) {
                  return json(
                    {
                      error: {
                        code: "data_unavailable",
                        message: dataError ?? "Workbench data folder unavailable",
                      },
                    },
                    503,
                  );
                }
                const db = store;
                const reqPath = request.path.replace(/\/+$/, "") || "/";
                const method = request.method.toUpperCase();

                try {
                  if (method === "GET" && reqPath === "/health") {
                    return json({ ok: true, dataDir: db.dataDir });
                  }

                  if (method === "GET" && reqPath === "/config") {
                    return json({ config: db.readPublicConfig() });
                  }

                  if (method === "PUT" && reqPath === "/config") {
                    const body = asObject(request.body);
                    return json({
                      config: await serialized(async () => db.updateConfig(body)),
                    });
                  }

                  if (method === "GET" && reqPath === "/collections") {
                    return json({ collections: db.listCollections() });
                  }

                  if (method === "POST" && reqPath === "/collections") {
                    const body = asObject(request.body);
                    const name = typeof body.name === "string" ? body.name : "";
                    const description =
                      typeof body.description === "string" ? body.description : "";
                    const id = typeof body.id === "string" ? body.id : undefined;
                    return json(
                      {
                        collection: await serialized(async () =>
                          db.createCollection(name, description, id),
                        ),
                      },
                      201,
                    );
                  }

                  let m = /^\/collections\/([^/]+)$/.exec(reqPath);
                  if (m) {
                    const collectionId = decodeURIComponent(m[1]!);
                    if (method === "PUT") {
                      const body = asObject(request.body);
                      return json({
                        collection: await serialized(async () =>
                          db.updateCollection(collectionId, {
                            ...(typeof body.name === "string" ? { name: body.name } : {}),
                            ...(typeof body.description === "string"
                              ? { description: body.description }
                              : {}),
                            ...(typeof body.archived === "boolean"
                              ? { archived: body.archived }
                              : {}),
                          }),
                        ),
                      });
                    }
                    if (method === "DELETE") {
                      await serialized(async () => db.deleteCollection(collectionId));
                      return json({ ok: true });
                    }
                  }

                  m = /^\/collections\/([^/]+)\/sources$/.exec(reqPath);
                  if (m && method === "GET") {
                    const collectionId = decodeURIComponent(m[1]!);
                    return json({ sources: db.listSources(collectionId) });
                  }

                  m = /^\/collections\/([^/]+)\/sources\/([^/]+)$/.exec(reqPath);
                  if (m) {
                    const collectionId = decodeURIComponent(m[1]!);
                    const sourceId = decodeURIComponent(m[2]!);
                    if (method === "GET") {
                      return json(db.getSourceDetail(collectionId, sourceId));
                    }
                    if (method === "PUT") {
                      const body = asObject(request.body);
                      if (typeof body.enabled !== "boolean") {
                        throw new Error("enabled must be boolean");
                      }
                      return json({
                        source: await serialized(async () =>
                          db.setSourceEnabled(collectionId, sourceId, body.enabled as boolean),
                        ),
                      });
                    }
                    if (method === "DELETE") {
                      await serialized(async () => db.deleteSource(collectionId, sourceId));
                      return json({ ok: true });
                    }
                  }

                  m = /^\/collections\/([^/]+)\/ingest$/.exec(reqPath);
                  if (m && method === "POST") {
                    const collectionId = decodeURIComponent(m[1]!);
                    const body = asObject(request.body);
                    const result = await serialized(() =>
                      db.ingest(collectionId, {
                        source: String(body.source ?? ""),
                        title: String(body.title ?? body.source ?? ""),
                        text: String(body.text ?? ""),
                        ...(typeof body.kind === "string"
                          ? { kind: body.kind as IngestInput["kind"] }
                          : {}),
                        ...(body.expectedVersion !== undefined
                          ? {
                              expectedVersion:
                                body.expectedVersion === null
                                  ? null
                                  : String(body.expectedVersion),
                            }
                          : {}),
                      }),
                    );
                    return json(result, 201);
                  }

                  m = /^\/collections\/([^/]+)\/ingest-batch$/.exec(reqPath);
                  if (m && method === "POST") {
                    const collectionId = decodeURIComponent(m[1]!);
                    const body = asObject(request.body);
                    if (!Array.isArray(body.items) || body.items.length === 0) {
                      throw new Error("items must be a non-empty array");
                    }
                    if (body.items.length > 50) {
                      throw new Error("Batch exceeds 50 items limit per request");
                    }
                    const items = body.items;
                    const outcomes = await serialized(async () => {
                      const out: Array<Record<string, unknown>> = [];
                      for (const raw of items) {
                        const item = asObject(raw);
                        try {
                          const res = await db.ingest(collectionId, {
                            source: String(item.source ?? ""),
                            title: String(item.title ?? item.source ?? ""),
                            text: String(item.text ?? ""),
                            ...(typeof item.kind === "string"
                              ? { kind: item.kind as IngestInput["kind"] }
                              : {}),
                          });
                          out.push({ source: item.source, status: "published", ...res });
                        } catch (err) {
                          out.push({
                            source: item.source,
                            status: "failed",
                            error: err instanceof Error ? err.message : String(err),
                          });
                        }
                      }
                      return out;
                    });
                    return json({ items: outcomes });
                  }

                  m = /^\/collections\/([^/]+)\/ingest-url$/.exec(reqPath);
                  if (m && method === "POST") {
                    const collectionId = decodeURIComponent(m[1]!);
                    const body = asObject(request.body);
                    const url = typeof body.url === "string" ? body.url : "";
                    const title = typeof body.title === "string" ? body.title : undefined;
                    const result = await serialized(() => db.ingestUrl(collectionId, url, title));
                    return json(result, 201);
                  }

                  m = /^\/collections\/([^/]+)\/upload$/.exec(reqPath);
                  if (m && method === "POST") {
                    const collectionId = decodeURIComponent(m[1]!);
                    const name = request.query.name ?? "";
                    if (!name || name.length > 200) throw new Error("Invalid file name");
                    const bytes =
                      request.bytes ??
                      (typeof request.body === "string"
                        ? new TextEncoder().encode(request.body)
                        : null);
                    if (!bytes || bytes.length === 0) throw new Error("Uploaded file is empty");
                    if (bytes.length > MAX_UPLOAD_BYTES) {
                      return json(
                        {
                          error: {
                            code: "payload_too_large",
                            message: "File exceeds 25 MB limit",
                          },
                        },
                        413,
                      );
                    }
                    const source =
                      typeof request.query.source === "string" ? request.query.source : undefined;
                    const title =
                      typeof request.query.title === "string" ? request.query.title : undefined;
                    const result = await serialized(() =>
                      db.ingestFile(collectionId, bytes, name, {
                        ...(source ? { source } : {}),
                        ...(title ? { title } : {}),
                      }),
                    );
                    return json(result, 201);
                  }

                  m = /^\/collections\/([^/]+)\/files\/([a-f0-9]{64})$/.exec(reqPath);
                  if (m && method === "GET") {
                    const collectionId = decodeURIComponent(m[1]!);
                    const hash = m[2]!;
                    const file = await db.readOriginalBytes(collectionId, hash);
                    const safeName = file.name.replace(/["\\\r\n]/g, "_");
                    return {
                      status: 200,
                      headers: {
                        "content-type": "application/octet-stream",
                        "content-disposition": `attachment; filename="${safeName}"`,
                        "x-content-type-options": "nosniff",
                      },
                      bytes: file.bytes,
                    };
                  }

                  m = /^\/collections\/([^/]+)\/rebuild-vectors$/.exec(reqPath);
                  if (m && method === "POST") {
                    const collectionId = decodeURIComponent(m[1]!);
                    const result = await serialized(() => db.rebuildVectors(collectionId));
                    return json(result);
                  }

                  if (method === "POST" && reqPath === "/search") {
                    const body = asObject(request.body);
                    const query = typeof body.query === "string" ? body.query : "";
                    const collectionIds = Array.isArray(body.collectionIds)
                      ? body.collectionIds.map(String)
                      : typeof body.collectionId === "string"
                        ? [body.collectionId]
                        : undefined;
                    let mode: SearchMode | undefined;
                    if (body.mode !== undefined) {
                      if (
                        body.mode !== "hybrid" &&
                        body.mode !== "lexical" &&
                        body.mode !== "semantic" &&
                        body.mode !== "contextual"
                      ) {
                        throw new Error("Invalid search mode");
                      }
                      mode = body.mode;
                    }
                    const topK = typeof body.topK === "number" ? body.topK : undefined;
                    const citationBaseUrl =
                      typeof body.citationBaseUrl === "string"
                        ? body.citationBaseUrl
                        : citationBaseFromHeaders(request.headers);
                    const result = await db.search(query, {
                      collectionIds,
                      mode,
                      topK,
                      citationBaseUrl,
                    });
                    return json(result);
                  }

                  m = /^\/collections\/([^/]+)\/chunks\/(.+)$/.exec(reqPath);
                  if (m && method === "GET") {
                    const collectionId = decodeURIComponent(m[1]!);
                    const chunkId = decodeURIComponent(m[2]!);
                    const windowChars = request.query.window
                      ? Number.parseInt(request.query.window, 10)
                      : 600;
                    const citationBaseUrl =
                      typeof request.query.citationBaseUrl === "string" &&
                      request.query.citationBaseUrl.trim()
                        ? request.query.citationBaseUrl.trim()
                        : citationBaseFromHeaders(request.headers);
                    const hit = db.getChunk(collectionId, chunkId, {
                      windowChars: Number.isFinite(windowChars) ? windowChars : 600,
                      citationBaseUrl,
                    });
                    return json(hit);
                  }

                  m = /^\/collections\/([^/]+)\/candidates$/.exec(reqPath);
                  if (m) {
                    const collectionId = decodeURIComponent(m[1]!);
                    if (method === "GET") {
                      return json({ candidates: db.listCandidates(collectionId) });
                    }
                    if (method === "POST") {
                      const body = asObject(request.body);
                      const result = await serialized(() =>
                        db.proposeCandidate(collectionId, {
                          taskId: String(body.taskId ?? ""),
                          sessionId:
                            typeof body.sessionId === "string" ? body.sessionId : undefined,
                          title: String(body.title ?? ""),
                          conclusion: String(body.conclusion ?? ""),
                          conditions: String(body.conditions ?? ""),
                          evidence: Array.isArray(body.evidence) ? body.evidence.map(String) : [],
                        }),
                      );
                      return json(result, result.deduplicated ? 200 : 201);
                    }
                  }

                  m = /^\/collections\/([^/]+)\/candidates\/ack$/.exec(reqPath);
                  if (m && method === "POST") {
                    const collectionId = decodeURIComponent(m[1]!);
                    await serialized(async () => db.acknowledgeCandidates(collectionId));
                    return json({ ok: true });
                  }

                  m = /^\/collections\/([^/]+)\/candidates\/([^/]+)\/revert$/.exec(reqPath);
                  if (m && method === "POST") {
                    const collectionId = decodeURIComponent(m[1]!);
                    const candidateId = decodeURIComponent(m[2]!);
                    const candidate = await serialized(async () =>
                      db.revertCandidate(collectionId, candidateId),
                    );
                    return json({ candidate });
                  }

                  m = /^\/collections\/([^/]+)\/candidates\/([^/]+)\/review$/.exec(reqPath);
                  if (m && method === "POST") {
                    const collectionId = decodeURIComponent(m[1]!);
                    const candidateId = decodeURIComponent(m[2]!);
                    const body = asObject(request.body);
                    if (body.decision !== "accept" && body.decision !== "reject") {
                      throw new Error("decision must be 'accept' or 'reject'");
                    }
                    const candidate = await serialized(() =>
                      db.reviewCandidate(
                        collectionId,
                        candidateId,
                        body.decision as "accept" | "reject",
                        {
                          ...(typeof body.title === "string" ? { title: body.title } : {}),
                          ...(typeof body.conclusion === "string"
                            ? { conclusion: body.conclusion }
                            : {}),
                          ...(typeof body.conditions === "string"
                            ? { conditions: body.conditions }
                            : {}),
                        },
                      ),
                    );
                    return json({ candidate });
                  }

                  if (method === "GET" && reqPath === "/backup") {
                    return json(db.exportBackup());
                  }

                  if (method === "POST" && reqPath === "/restore") {
                    const body = asObject(request.body);
                    const restored = await serialized(async () => db.restoreBackup(body));
                    return json({ restored });
                  }

                  if (method === "POST" && reqPath === "/samples/gdpevo") {
                    const corpusPath = resolveGdpevoCorpusPath();
                    let items: Array<{ source: string; title: string; text: string }> = [];
                    if (corpusPath) {
                      const parsed = JSON.parse(fs.readFileSync(corpusPath, "utf8")) as {
                        items?: Array<{ source: string; title: string; text: string }>;
                      };
                      items = parsed.items ?? [];
                    } else if (
                      request.body &&
                      typeof request.body === "object" &&
                      Array.isArray((request.body as { items?: unknown[] }).items)
                    ) {
                      items = (request.body as { items: Array<{ source: string; title: string; text: string }> }).items;
                    }
                    if (items.length === 0) {
                      throw new Error("GDPEvo sample corpus unavailable");
                    }
                    const result = await serialized(async () => {
                      const existing = db.listCollections().find((c) => c.id === "gdpevo-sample");
                      const col =
                        existing ??
                        db.createCollection(
                          "GDPEvo Sample",
                          "12 bundled GDPEvo Essential reference documents for retrieval and citation verification",
                          "gdpevo-sample",
                        );
                      let imported = 0;
                      let skipped = 0;
                      for (const item of items) {
                        const r = await db.ingest(col.id, {
                          source: item.source,
                          title: item.title,
                          text: item.text,
                          kind: "markdown",
                        });
                        if (r.unchanged) skipped += 1;
                        else imported += 1;
                      }
                      return { collection: db.requireCollection(col.id), imported, skipped };
                    });
                    return json(result, 201);
                  }

                  return json({ error: { code: "not_found", message: `Unknown route: ${method} ${reqPath}` } }, 404);
                } catch (err) {
                  return errorResponse(err);
                }
              },
            },
          },
        };
      },
    },
  },
} satisfies WorkbenchPackage;
