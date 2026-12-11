import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  chunkCodeDocument,
  chunkPdfDocument,
  chunkTextDocument,
  inferKindFromFilename,
} from "./chunker.js";
import { fetchWebSource } from "./fetch.js";
import { extractPdfText } from "./pdf.js";
import {
  cosine,
  embeddingModelKey,
  embedTexts,
  normalizeEmbeddingsEndpoint,
  rrfFuse,
  scoreBm25,
  serializeInvertedIndex,
  tokenize,
  type SerializedInvertedIndex,
} from "./retrieval.js";
import type {
  CandidateRecord,
  ChunkRecord,
  CollectionRecord,
  EmbeddingsConfig,
  EmbeddingsMode,
  EvidenceHit,
  IngestInput,
  KbConfig,
  PublicKbConfig,
  SearchMode,
  SearchResponse,
  SourceDetail,
  SourceKind,
  SourceSummary,
  SourceVersionSummary,
} from "./types.js";

const INDEX_REVISION = 1;
const MAX_TEXT_CHARS = 2_000_000;
const DEFAULT_COLLECTION_ID = "default";

const DEFAULT_CONFIG: KbConfig = {
  embeddingsMode: "inherit",
  embeddings: null,
  chunking: { targetChars: 1200, overlapChars: 150 },
  accumulation: {
    enabled: true,
    mode: "auto",
    turnsThreshold: 30,
    defaultCollectionId: DEFAULT_COLLECTION_ID,
  },
};

function assertNoSymlinkPath(baseDir: string, relSegments: string[]): string {
  let cur = baseDir;
  for (const seg of relSegments) {
    if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\")) {
      throw new Error(`Invalid path segment: ${seg}`);
    }
    cur = path.join(cur, seg);
    if (fs.existsSync(cur)) {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink in data directory: ${cur}`);
      }
    }
  }
  return cur;
}

function maskSecret(secret: string): string {
  if (!secret) return "";
  if (secret.length <= 8) return "••••";
  return `${secret.slice(0, 4)}••••${secret.slice(-4)}`;
}

function envFallbackEmbeddings(): EmbeddingsConfig | null {
  const url = (process.env.KB_EMBEDDINGS_URL ?? "").trim();
  const apiKey = (process.env.KB_EMBEDDINGS_KEY ?? "").trim();
  const model = (process.env.KB_EMBEDDINGS_MODEL ?? "").trim();
  if (!url || !apiKey || !model) return null;
  const dims = Number.parseInt(process.env.KB_EMBEDDINGS_DIMENSIONS ?? "", 10);
  return {
    url,
    apiKey,
    model,
    ...(Number.isFinite(dims) && dims > 0 ? { dimensions: dims } : {}),
  };
}

function sanitizeSourceUri(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new Error("source must contain 1 to 2048 characters");
  }
  return trimmed;
}

function sanitizeTitle(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed || trimmed.length > 240) {
    throw new Error("title must contain 1 to 240 characters");
  }
  return trimmed;
}

function normalizeCollectionId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (!slug) throw new Error("Collection ID must contain letters or digits");
  return slug;
}

export class KnowledgeStore {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly originalsDir: string;
  readonly configPath: string;
  #db: DatabaseSync;
  #indexCache = new Map<
    string,
    { revision: number; lexical: SerializedInvertedIndex; contextual: SerializedInvertedIndex }
  >();

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.dbPath = assertNoSymlinkPath(this.dataDir, ["kb.db"]);
    this.originalsDir = assertNoSymlinkPath(this.dataDir, ["originals"]);
    fs.mkdirSync(this.originalsDir, { recursive: true });
    this.configPath = assertNoSymlinkPath(this.dataDir, ["config.json"]);

    this.#db = new DatabaseSync(this.dbPath);
    this.#db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS collections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK(length(trim(name)) > 0),
        description TEXT NOT NULL DEFAULT '',
        archived INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY,
        collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'text',
        enabled INTEGER NOT NULL DEFAULT 1,
        current_version_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(collection_id, source)
      );

      CREATE TABLE IF NOT EXISTS versions (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
        source TEXT NOT NULL,
        title TEXT NOT NULL,
        kind TEXT NOT NULL,
        hash TEXT NOT NULL,
        body TEXT NOT NULL,
        chunks_json TEXT NOT NULL,
        original_hash TEXT,
        original_name TEXT,
        current INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_versions_lookup
        ON versions(collection_id, source, current);

      CREATE TABLE IF NOT EXISTS text_index (
        version_id TEXT PRIMARY KEY REFERENCES versions(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        lexical_json TEXT NOT NULL,
        contextual_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS vectors (
        version_id TEXT PRIMARY KEY REFERENCES versions(id) ON DELETE CASCADE,
        model_key TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        vectors_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS build_jobs (
        version_id TEXT PRIMARY KEY REFERENCES versions(id) ON DELETE CASCADE,
        collection_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        status TEXT NOT NULL,
        model_key TEXT,
        error TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS candidates (
        id TEXT PRIMARY KEY,
        collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
        kind TEXT NOT NULL DEFAULT 'finding',
        task_id TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        conclusion TEXT NOT NULL,
        conditions TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        source TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        acknowledged INTEGER NOT NULL DEFAULT 0,
        published_version_id TEXT,
        reviewed_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(collection_id, task_id)
      );
    `);

    const candCols = this.#db.prepare("PRAGMA table_info(candidates)").all() as Array<{
      name: string;
    }>;
    if (!candCols.some((c) => c.name === "acknowledged")) {
      this.#db.exec("ALTER TABLE candidates ADD COLUMN acknowledged INTEGER NOT NULL DEFAULT 0");
    }

    this.#ensureDefaultCollection();
    this.#ensureConfigExists();
  }

  close(): void {
    this.#db.close();
  }

  #ensureDefaultCollection(): void {
    const existing = this.#db
      .prepare("SELECT id FROM collections WHERE id = ?")
      .get(DEFAULT_COLLECTION_ID);
    if (!existing) {
      this.#db
        .prepare(
          "INSERT INTO collections(id, name, description, archived, created_at) VALUES (?, ?, ?, 0, ?)",
        )
        .run(
          DEFAULT_COLLECTION_ID,
          "Default",
          "Agent knowledge base default collection",
          new Date().toISOString(),
        );
    }
  }

  #ensureConfigExists(): void {
    if (!fs.existsSync(this.configPath)) {
      this.#writeConfigSync(DEFAULT_CONFIG);
    }
  }

  #writeConfigSync(cfg: KbConfig): void {
    const tmp = `${this.configPath}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, this.configPath);
  }

  #readConfigState(): {
    config: KbConfig;
    embeddingsSource: "env" | "custom" | "disabled";
    hasEnvEmbeddings: boolean;
  } {
    let raw: Partial<KbConfig> = {};
    try {
      raw = JSON.parse(fs.readFileSync(this.configPath, "utf8")) as Partial<KbConfig>;
    } catch {
      raw = {};
    }
    const envEmb = envFallbackEmbeddings();
    const hasValidCustom = Boolean(
      raw.embeddings &&
        typeof raw.embeddings.url === "string" &&
        typeof raw.embeddings.apiKey === "string" &&
        typeof raw.embeddings.model === "string" &&
        raw.embeddings.url.trim() &&
        raw.embeddings.apiKey.trim() &&
        raw.embeddings.model.trim(),
    );

    const rawMode = raw.embeddingsMode;
    let embeddingsMode: EmbeddingsMode;
    if (rawMode === "disabled" || rawMode === "custom" || rawMode === "inherit") {
      embeddingsMode = rawMode;
    } else {
      embeddingsMode = hasValidCustom ? "custom" : "inherit";
    }

    let emb: EmbeddingsConfig | null = null;
    let embeddingsSource: "env" | "custom" | "disabled" = "disabled";
    if (embeddingsMode === "disabled") {
      emb = null;
      embeddingsSource = "disabled";
    } else if (embeddingsMode === "custom" && hasValidCustom && raw.embeddings) {
      emb = {
        url: raw.embeddings.url.trim(),
        apiKey: raw.embeddings.apiKey.trim(),
        model: raw.embeddings.model.trim(),
        ...(typeof raw.embeddings.dimensions === "number" && raw.embeddings.dimensions > 0
          ? { dimensions: Math.floor(raw.embeddings.dimensions) }
          : {}),
      };
      embeddingsSource = "custom";
    } else if (embeddingsMode === "inherit" && envEmb) {
      emb = envEmb;
      embeddingsSource = "env";
    } else {
      emb = null;
      embeddingsSource = "disabled";
    }

    const targetChars =
      typeof raw.chunking?.targetChars === "number" &&
      raw.chunking.targetChars >= 200 &&
      raw.chunking.targetChars <= 8000
        ? Math.floor(raw.chunking.targetChars)
        : DEFAULT_CONFIG.chunking.targetChars;
    const overlapChars =
      typeof raw.chunking?.overlapChars === "number" &&
      raw.chunking.overlapChars >= 0 &&
      raw.chunking.overlapChars < targetChars
        ? Math.floor(raw.chunking.overlapChars)
        : DEFAULT_CONFIG.chunking.overlapChars;

    return {
      config: {
        embeddingsMode,
        embeddings: emb,
        chunking: { targetChars, overlapChars },
        accumulation: {
          enabled:
            typeof raw.accumulation?.enabled === "boolean"
              ? raw.accumulation.enabled
              : DEFAULT_CONFIG.accumulation.enabled,
          mode:
            raw.accumulation?.mode === "review" || raw.accumulation?.mode === "auto"
              ? raw.accumulation.mode
              : DEFAULT_CONFIG.accumulation.mode,
          turnsThreshold:
            typeof raw.accumulation?.turnsThreshold === "number" &&
            raw.accumulation.turnsThreshold >= 1 &&
            raw.accumulation.turnsThreshold <= 500
              ? Math.floor(raw.accumulation.turnsThreshold)
              : DEFAULT_CONFIG.accumulation.turnsThreshold,
          defaultCollectionId:
            typeof raw.accumulation?.defaultCollectionId === "string" &&
            raw.accumulation.defaultCollectionId.trim()
              ? raw.accumulation.defaultCollectionId.trim()
              : DEFAULT_COLLECTION_ID,
        },
      },
      embeddingsSource,
      hasEnvEmbeddings: envEmb !== null,
    };
  }

  readConfig(): KbConfig {
    return this.#readConfigState().config;
  }

  readPublicConfig(): PublicKbConfig {
    const state = this.#readConfigState();
    const cfg = state.config;
    return {
      embeddingsMode: cfg.embeddingsMode,
      embeddingsSource: state.embeddingsSource,
      hasEnvEmbeddings: state.hasEnvEmbeddings,
      embeddings: cfg.embeddings
        ? {
            url: cfg.embeddings.url,
            hasApiKey: Boolean(cfg.embeddings.apiKey),
            apiKeyPreview: maskSecret(cfg.embeddings.apiKey),
            model: cfg.embeddings.model,
            ...(cfg.embeddings.dimensions ? { dimensions: cfg.embeddings.dimensions } : {}),
          }
        : null,
      chunking: cfg.chunking,
      accumulation: cfg.accumulation,
    };
  }

  updateConfig(patch: {
    embeddingsMode?: EmbeddingsMode;
    embeddings?: {
      url: string;
      apiKey?: string;
      model: string;
      dimensions?: number | null;
    } | null;
    chunking?: Partial<KbConfig["chunking"]>;
    accumulation?: Partial<KbConfig["accumulation"]>;
  }): PublicKbConfig {
    const state = this.#readConfigState();
    const current = state.config;
    let nextMode: EmbeddingsMode = current.embeddingsMode;
    let nextStoredEmbeddings: EmbeddingsConfig | null =
      state.embeddingsSource === "custom" ? current.embeddings : null;

    if (patch.embeddingsMode === "disabled" || patch.embeddings === null) {
      nextMode = "disabled";
      nextStoredEmbeddings = null;
    } else if (patch.embeddingsMode === "inherit" && patch.embeddings === undefined) {
      nextMode = "inherit";
      nextStoredEmbeddings = null;
    } else if (patch.embeddings !== undefined) {
      const url = patch.embeddings.url.trim();
      const model = patch.embeddings.model.trim();
      const incomingKey = (patch.embeddings.apiKey ?? "").trim();
      if (!url || !model) {
        throw new Error("Embeddings configuration requires url, model, and apiKey");
      }

      const prevCustom = state.embeddingsSource === "custom" ? current.embeddings : null;
      const sameEndpoint =
        prevCustom !== null &&
        normalizeEmbeddingsEndpoint(prevCustom.url) === normalizeEmbeddingsEndpoint(url);

      let apiKey = "";
      if (incomingKey !== "" && incomingKey !== "__KEEP__") {
        apiKey = incomingKey;
      } else if (sameEndpoint && prevCustom) {
        apiKey = prevCustom.apiKey;
      } else {
        throw new Error(
          "Embedding service changed or no stored key for this endpoint; an API key is required",
        );
      }

      const dims = patch.embeddings.dimensions;
      nextMode = "custom";
      nextStoredEmbeddings = {
        url,
        apiKey,
        model,
        ...(typeof dims === "number" && Number.isFinite(dims) && dims > 0
          ? { dimensions: Math.floor(dims) }
          : {}),
      };
    }

    const nextTarget =
      typeof patch.chunking?.targetChars === "number"
        ? Math.min(8000, Math.max(200, Math.floor(patch.chunking.targetChars)))
        : current.chunking.targetChars;
    const nextOverlap =
      typeof patch.chunking?.overlapChars === "number"
        ? Math.min(nextTarget - 1, Math.max(0, Math.floor(patch.chunking.overlapChars)))
        : Math.min(current.chunking.overlapChars, nextTarget - 1);

    let nextDefaultCollection = current.accumulation.defaultCollectionId;
    if (typeof patch.accumulation?.defaultCollectionId === "string") {
      const colId = patch.accumulation.defaultCollectionId.trim();
      this.requireCollection(colId);
      nextDefaultCollection = colId;
    }

    const next: KbConfig = {
      embeddingsMode: nextMode,
      embeddings: nextStoredEmbeddings,
      chunking: { targetChars: nextTarget, overlapChars: nextOverlap },
      accumulation: {
        enabled:
          typeof patch.accumulation?.enabled === "boolean"
            ? patch.accumulation.enabled
            : current.accumulation.enabled,
        mode:
          patch.accumulation?.mode === "review" || patch.accumulation?.mode === "auto"
            ? patch.accumulation.mode
            : current.accumulation.mode,
        turnsThreshold:
          typeof patch.accumulation?.turnsThreshold === "number"
            ? Math.min(500, Math.max(1, Math.floor(patch.accumulation.turnsThreshold)))
            : current.accumulation.turnsThreshold,
        defaultCollectionId: nextDefaultCollection,
      },
    };
    this.#writeConfigSync(next);
    return this.readPublicConfig();
  }

  listCollections(): CollectionRecord[] {
    const rows = this.#db
      .prepare(
        `
      SELECT c.id, c.name, c.description, c.archived, c.created_at,
        (SELECT COUNT(*) FROM sources s WHERE s.collection_id = c.id) AS source_count,
        (SELECT COUNT(*) FROM candidates p WHERE p.collection_id = c.id AND p.status = 'pending') AS pending_count,
        (SELECT COUNT(*) FROM candidates p WHERE p.collection_id = c.id AND p.status = 'auto_published' AND p.acknowledged = 0) AS unacked_auto_count
      FROM collections c
      ORDER BY CASE WHEN c.id = 'default' THEN 0 ELSE 1 END, c.created_at ASC
    `,
      )
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: String(r.description),
      archived: Boolean(r.archived),
      createdAt: String(r.created_at),
      sourceCount: Number(r.source_count ?? 0),
      pendingCount: Number(r.pending_count ?? 0),
      unackedAutoCount: Number(r.unacked_auto_count ?? 0),
    }));
  }

  requireCollection(id: string): CollectionRecord {
    const col = this.listCollections().find((c) => c.id === id);
    if (!col) throw new Error(`Collection not found: ${id}`);
    return col;
  }

  createCollection(name: string, description = "", customId?: string): CollectionRecord {
    const cleanName = sanitizeTitle(name);
    const id = customId ? normalizeCollectionId(customId) : normalizeCollectionId(cleanName);
    const existing = this.#db.prepare("SELECT id FROM collections WHERE id = ?").get(id);
    const finalId = existing ? `${id}-${randomUUID().slice(0, 6)}` : id;
    this.#db
      .prepare(
        "INSERT INTO collections(id, name, description, archived, created_at) VALUES (?, ?, ?, 0, ?)",
      )
      .run(finalId, cleanName, String(description ?? "").slice(0, 2000), new Date().toISOString());
    return this.requireCollection(finalId);
  }

  updateCollection(
    id: string,
    patch: { name?: string; description?: string; archived?: boolean },
  ): CollectionRecord {
    this.requireCollection(id);
    if (patch.name !== undefined) {
      this.#db
        .prepare("UPDATE collections SET name = ? WHERE id = ?")
        .run(sanitizeTitle(patch.name), id);
    }
    if (patch.description !== undefined) {
      this.#db
        .prepare("UPDATE collections SET description = ? WHERE id = ?")
        .run(String(patch.description).slice(0, 2000), id);
    }
    if (patch.archived !== undefined) {
      this.#db
        .prepare("UPDATE collections SET archived = ? WHERE id = ?")
        .run(patch.archived ? 1 : 0, id);
    }
    return this.requireCollection(id);
  }

  deleteCollection(id: string): void {
    if (id === DEFAULT_COLLECTION_ID) {
      throw new Error("The default collection cannot be deleted");
    }
    this.requireCollection(id);
    this.#db.prepare("DELETE FROM collections WHERE id = ?").run(id);
    this.#indexCache.clear();
    void this.#gcUnreferencedOriginals();
  }

  listSources(collectionId: string): SourceSummary[] {
    this.requireCollection(collectionId);
    const cfg = this.readConfig();
    const activeModelKey = cfg.embeddings ? embeddingModelKey(cfg.embeddings) : null;
    const rows = this.#db
      .prepare(
        `
      SELECT s.id AS source_id, s.collection_id, s.source, s.title, s.kind, s.enabled,
             s.current_version_id, s.updated_at,
             v.chunks_json, v.original_hash, v.original_name,
             vec.model_key AS vec_model,
             job.status AS job_status, job.error AS job_error
      FROM sources s
      JOIN versions v ON v.id = s.current_version_id
      LEFT JOIN vectors vec ON vec.version_id = v.id
      LEFT JOIN build_jobs job ON job.version_id = v.id
      WHERE s.collection_id = ?
      ORDER BY s.updated_at DESC
    `,
      )
      .all(collectionId) as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const chunks = JSON.parse(String(r.chunks_json ?? "[]")) as ChunkRecord[];
      const vecModel = r.vec_model ? String(r.vec_model) : null;
      const jobStatus = r.job_status ? String(r.job_status) : null;
      const jobError = r.job_error ? String(r.job_error) : null;
      let vectorStatus: SourceSummary["vectorStatus"] = "none";
      if (jobStatus === "failed") vectorStatus = "failed";
      else if (vecModel && (!activeModelKey || vecModel === activeModelKey)) vectorStatus = "ready";
      else if (vecModel && activeModelKey && vecModel !== activeModelKey) vectorStatus = "stale";
      return {
        sourceId: String(r.source_id),
        collectionId: String(r.collection_id),
        source: String(r.source),
        title: String(r.title),
        kind: String(r.kind) as SourceKind,
        enabled: Boolean(r.enabled),
        currentVersionId: String(r.current_version_id),
        chunkCount: chunks.length,
        hasVectors: Boolean(vecModel),
        vectorModel: vecModel,
        vectorStatus,
        vectorError: jobError,
        originalHash: r.original_hash ? String(r.original_hash) : null,
        originalName: r.original_name ? String(r.original_name) : null,
        updatedAt: String(r.updated_at),
      };
    });
  }

  getSourceDetail(collectionId: string, sourceId: string): SourceDetail {
    const summary = this.listSources(collectionId).find((s) => s.sourceId === sourceId);
    if (!summary) throw new Error("Source not found");
    const rows = this.#db
      .prepare(
        `
      SELECT id, title, kind, hash, chunks_json, original_hash, original_name, current, created_at, body
      FROM versions
      WHERE collection_id = ? AND source_id = ?
      ORDER BY created_at DESC
    `,
      )
      .all(collectionId, sourceId) as Array<Record<string, unknown>>;

    const versions: SourceVersionSummary[] = rows.map((r) => {
      const chunks = JSON.parse(String(r.chunks_json ?? "[]")) as ChunkRecord[];
      return {
        versionId: String(r.id),
        title: String(r.title),
        kind: String(r.kind) as SourceKind,
        hash: String(r.hash),
        chunkCount: chunks.length,
        current: Boolean(r.current),
        originalHash: r.original_hash ? String(r.original_hash) : null,
        originalName: r.original_name ? String(r.original_name) : null,
        createdAt: String(r.created_at),
        text: String(r.body),
      };
    });

    return { source: summary, versions };
  }

  setSourceEnabled(collectionId: string, sourceId: string, enabled: boolean): SourceSummary {
    const res = this.#db
      .prepare("UPDATE sources SET enabled = ?, updated_at = ? WHERE collection_id = ? AND id = ?")
      .run(enabled ? 1 : 0, new Date().toISOString(), collectionId, sourceId);
    if (res.changes === 0) throw new Error("Source not found");
    return this.listSources(collectionId).find((s) => s.sourceId === sourceId)!;
  }

  deleteSource(collectionId: string, sourceId: string): void {
    const versionIds = (
      this.#db
        .prepare("SELECT id FROM versions WHERE collection_id = ? AND source_id = ?")
        .all(collectionId, sourceId) as Array<{ id: string }>
    ).map((r) => r.id);
    const res = this.#db
      .prepare("DELETE FROM sources WHERE collection_id = ? AND id = ?")
      .run(collectionId, sourceId);
    if (res.changes === 0) throw new Error("Source not found");
    for (const vid of versionIds) this.#indexCache.delete(vid);
    void this.#gcUnreferencedOriginals();
  }

  async #gcUnreferencedOriginals(): Promise<void> {
    try {
      const referenced = new Set(
        (
          this.#db
            .prepare("SELECT DISTINCT original_hash FROM versions WHERE original_hash IS NOT NULL")
            .all() as Array<{ original_hash: string }>
        ).map((r) => r.original_hash),
      );
      const entries = await fsp.readdir(this.originalsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || referenced.has(entry.name)) continue;
        await fsp.rm(path.join(this.originalsDir, entry.name), { force: true }).catch(() => undefined);
      }
    } catch {
      // Best-effort GC
    }
  }

  async saveOriginalBytes(bytes: Uint8Array): Promise<string> {
    const hash = createHash("sha256").update(bytes).digest("hex");
    const target = assertNoSymlinkPath(this.originalsDir, [hash]);
    if (!fs.existsSync(target)) {
      const tmp = `${target}.${randomUUID().slice(0, 6)}.tmp`;
      await fsp.writeFile(tmp, bytes);
      await fsp.rename(tmp, target);
    }
    return hash;
  }

  async readOriginalBytes(collectionId: string, hash: string): Promise<{ bytes: Uint8Array; name: string }> {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid file hash");
    const row = this.#db
      .prepare(
        `
      SELECT original_name FROM versions
      WHERE collection_id = ? AND original_hash = ?
      ORDER BY current DESC, created_at DESC LIMIT 1
    `,
      )
      .get(collectionId, hash) as { original_name?: string } | undefined;
    if (!row) throw new Error("Original file not found in collection");
    const target = assertNoSymlinkPath(this.originalsDir, [hash]);
    let bytes: Uint8Array;
    try {
      bytes = await fsp.readFile(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error("Original file not found on disk");
      }
      throw err;
    }
    return { bytes, name: row.original_name || `${hash}.bin` };
  }

  #buildChunks(
    versionId: string,
    kind: SourceKind,
    input: IngestInput,
    cfg: KbConfig,
  ): ChunkRecord[] {
    if (kind === "pdf" && input.pages && input.pages.length > 0) {
      return chunkPdfDocument(versionId, input.pages, input.text, cfg.chunking);
    }
    if (kind === "code") {
      return chunkCodeDocument(versionId, input.text, input.title || input.source, cfg.chunking);
    }
    if (kind === "web") {
      return chunkTextDocument(versionId, input.text, {
        ...cfg.chunking,
        kind: "web",
        url: input.source,
        fetchedAt: input.fetchedAt,
      });
    }
    return chunkTextDocument(versionId, input.text, {
      ...cfg.chunking,
      kind: kind === "markdown" ? "markdown" : "text",
    });
  }

  #indexVersionText(versionId: string, title: string, chunks: ChunkRecord[]): void {
    const lexical = serializeInvertedIndex(chunks.map((c) => c.text));
    const contextual = serializeInvertedIndex(
      chunks.map((c) => [title.slice(0, 200), c.heading.slice(0, 200), c.text].filter(Boolean).join("\n")),
    );
    this.#db
      .prepare(
        `INSERT INTO text_index(version_id, revision, lexical_json, contextual_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(version_id) DO UPDATE SET
           revision = excluded.revision,
           lexical_json = excluded.lexical_json,
           contextual_json = excluded.contextual_json`,
      )
      .run(versionId, INDEX_REVISION, JSON.stringify(lexical), JSON.stringify(contextual));
    this.#indexCache.set(versionId, { revision: INDEX_REVISION, lexical, contextual });
  }

  async #embedVersion(
    versionId: string,
    collectionId: string,
    sourceId: string,
    chunks: ChunkRecord[],
    emb: EmbeddingsConfig,
  ): Promise<{ vectorStatus: "ready" | "failed"; vectorError: string | null }> {
    const modelKey = embeddingModelKey(emb);
    const now = new Date().toISOString();
    if (chunks.length === 0) return { vectorStatus: "ready", vectorError: null };
    try {
      const vectors = await embedTexts(
        chunks.map((c) => c.text),
        emb,
      );
      const dims = vectors[0]?.length ?? 0;
      this.#db
        .prepare(
          `INSERT INTO vectors(version_id, model_key, dimensions, vectors_json, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(version_id) DO UPDATE SET
             model_key = excluded.model_key,
             dimensions = excluded.dimensions,
             vectors_json = excluded.vectors_json,
             updated_at = excluded.updated_at`,
        )
        .run(versionId, modelKey, dims, JSON.stringify(vectors), now);
      this.#db
        .prepare(
          `INSERT INTO build_jobs(version_id, collection_id, source_id, stage, status, model_key, error, updated_at)
           VALUES (?, ?, ?, 'embeddings', 'ready', ?, NULL, ?)
           ON CONFLICT(version_id) DO UPDATE SET
             stage = 'embeddings', status = 'ready', model_key = excluded.model_key, error = NULL, updated_at = excluded.updated_at`,
        )
        .run(versionId, collectionId, sourceId, modelKey, now);
      return { vectorStatus: "ready", vectorError: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#db
        .prepare(
          `INSERT INTO build_jobs(version_id, collection_id, source_id, stage, status, model_key, error, updated_at)
           VALUES (?, ?, ?, 'embeddings', 'failed', ?, ?, ?)
           ON CONFLICT(version_id) DO UPDATE SET
             stage = 'embeddings', status = 'failed', model_key = excluded.model_key, error = excluded.error, updated_at = excluded.updated_at`,
        )
        .run(versionId, collectionId, sourceId, modelKey, msg, now);
      return { vectorStatus: "failed", vectorError: msg };
    }
  }

  async ingest(
    collectionId: string,
    input: IngestInput,
  ): Promise<{
    sourceId: string;
    versionId: string;
    chunkCount: number;
    unchanged: boolean;
    vectorStatus: "ready" | "none" | "failed";
    vectorError: string | null;
  }> {
    const col = this.requireCollection(collectionId);
    if (col.archived) throw new Error("Collection is archived");

    const source = sanitizeSourceUri(input.source);
    const title = sanitizeTitle(input.title || source);
    const text = String(input.text ?? "").trim();
    if (!text) throw new Error("Document text must be non-empty");
    if (text.length > MAX_TEXT_CHARS) {
      throw new Error(`Document text exceeds ${MAX_TEXT_CHARS} characters limit`);
    }
    const kind: SourceKind = input.kind ?? inferKindFromFilename(title || source);
    const hash = createHash("sha256").update(text).digest("hex");
    const cfg = this.readConfig();

    const existing = this.#db
      .prepare(
        `
      SELECT s.id AS source_id, s.current_version_id, v.hash, v.title, v.kind, v.chunks_json,
             vec.model_key AS vec_model
      FROM sources s
      JOIN versions v ON v.id = s.current_version_id
      LEFT JOIN vectors vec ON vec.version_id = v.id
      WHERE s.collection_id = ? AND s.source = ?
    `,
      )
      .get(collectionId, source) as
      | {
          source_id: string;
          current_version_id: string;
          hash: string;
          title: string;
          kind: string;
          chunks_json: string;
          vec_model: string | null;
        }
      | undefined;

    if (
      existing &&
      existing.hash === hash &&
      existing.title === title &&
      existing.kind === kind
    ) {
      const existingChunks = JSON.parse(existing.chunks_json) as ChunkRecord[];
      const activeKey = cfg.embeddings ? embeddingModelKey(cfg.embeddings) : null;
      if (cfg.embeddings && activeKey && existing.vec_model !== activeKey) {
        const embedded = await this.#embedVersion(
          existing.current_version_id,
          collectionId,
          existing.source_id,
          existingChunks,
          cfg.embeddings,
        );
        return {
          sourceId: existing.source_id,
          versionId: existing.current_version_id,
          chunkCount: existingChunks.length,
          unchanged: true,
          vectorStatus: embedded.vectorStatus,
          vectorError: embedded.vectorError,
        };
      }
      return {
        sourceId: existing.source_id,
        versionId: existing.current_version_id,
        chunkCount: existingChunks.length,
        unchanged: true,
        vectorStatus: existing.vec_model ? "ready" : "none",
        vectorError: null,
      };
    }

    if (
      input.expectedVersion !== undefined &&
      (existing?.current_version_id ?? null) !== input.expectedVersion
    ) {
      throw new Error("Source version conflict: reload the document and retry");
    }

    const now = new Date().toISOString();
    const sourceId =
      existing?.source_id ??
      createHash("sha256").update(`${collectionId}\0${source}`).digest("hex").slice(0, 24);
    const versionId = randomUUID();
    const chunks = this.#buildChunks(versionId, kind, { ...input, text, title, source }, cfg);

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      if (!existing) {
        this.#db
          .prepare(
            `INSERT INTO sources(id, collection_id, source, title, kind, enabled, current_version_id, updated_at)
             VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
          )
          .run(sourceId, collectionId, source, title, kind, versionId, now);
      } else {
        this.#db
          .prepare("UPDATE versions SET current = 0 WHERE collection_id = ? AND source_id = ?")
          .run(collectionId, sourceId);
        this.#db
          .prepare(
            `UPDATE sources SET title = ?, kind = ?, current_version_id = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(title, kind, versionId, now, sourceId);
      }

      this.#db
        .prepare(
          `INSERT INTO versions(
            id, source_id, collection_id, source, title, kind, hash, body, chunks_json,
            original_hash, original_name, current, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        )
        .run(
          versionId,
          sourceId,
          collectionId,
          source,
          title,
          kind,
          hash,
          text,
          JSON.stringify(chunks),
          input.originalHash ?? null,
          input.originalName ?? null,
          now,
        );

      this.#indexVersionText(versionId, title, chunks);
      this.#db.exec("COMMIT");
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }

    if (cfg.embeddings) {
      const embedded = await this.#embedVersion(
        versionId,
        collectionId,
        sourceId,
        chunks,
        cfg.embeddings,
      );
      return {
        sourceId,
        versionId,
        chunkCount: chunks.length,
        unchanged: false,
        vectorStatus: embedded.vectorStatus,
        vectorError: embedded.vectorError,
      };
    }

    return {
      sourceId,
      versionId,
      chunkCount: chunks.length,
      unchanged: false,
      vectorStatus: "none",
      vectorError: null,
    };
  }

  async ingestFile(
    collectionId: string,
    bytes: Uint8Array,
    filename: string,
    opts?: { source?: string; title?: string },
  ): Promise<{
    sourceId: string;
    versionId: string;
    chunkCount: number;
    unchanged: boolean;
    vectorStatus: "ready" | "none" | "failed";
    vectorError: string | null;
    warning?: string;
  }> {
    const col = this.requireCollection(collectionId);
    if (col.archived) throw new Error("Collection is archived");
    const cleanName = path.basename(filename.trim()) || "upload.txt";
    const kind = inferKindFromFilename(cleanName);
    let text = "";
    let pages: Array<{ page: number; text: string }> | undefined;
    let warning: string | undefined;

    if (kind === "pdf") {
      const extracted = await extractPdfText(bytes);
      text = extracted.text;
      pages = extracted.pages;
      warning = extracted.warning;
    } else {
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new Error("File must be valid UTF-8 text");
      }
    }
    if (!text.trim()) throw new Error("Document text must be non-empty");
    if (text.trim().length > MAX_TEXT_CHARS) {
      throw new Error(`Document text exceeds ${MAX_TEXT_CHARS} characters limit`);
    }

    const originalHash = await this.saveOriginalBytes(bytes);

    const stableSource = opts?.source?.trim() || `file://${encodeURIComponent(cleanName)}`;
    const displayTitle = opts?.title?.trim() || cleanName;
    const res = await this.ingest(collectionId, {
      source: stableSource,
      title: displayTitle,
      text,
      kind,
      originalHash,
      originalName: cleanName,
      ...(pages ? { pages } : {}),
    });
    return { ...res, ...(warning ? { warning } : {}) };
  }

  async ingestUrl(
    collectionId: string,
    rawUrl: string,
    customTitle?: string,
  ): Promise<{
    sourceId: string;
    versionId: string;
    chunkCount: number;
    unchanged: boolean;
    title: string;
    url: string;
    vectorStatus: "ready" | "none" | "failed";
    vectorError: string | null;
  }> {
    const fetched = await fetchWebSource(rawUrl);
    const title = customTitle?.trim() || fetched.title;
    const res = await this.ingest(collectionId, {
      source: fetched.url,
      title,
      text: fetched.markdown,
      kind: "web",
      fetchedAt: fetched.fetchedAt,
    });
    return { ...res, title, url: fetched.url };
  }

  async rebuildVectors(collectionId?: string): Promise<{
    processed: number;
    updated: number;
    failed: number;
    errors: Array<{ sourceId: string; title: string; error: string }>;
  }> {
    const cfg = this.readConfig();
    if (!cfg.embeddings) {
      throw new Error("Configure an embeddings endpoint first before rebuilding vectors");
    }
    const targetModelKey = embeddingModelKey(cfg.embeddings);
    const whereClause = collectionId ? "AND s.collection_id = ?" : "";
    const params = collectionId ? [collectionId] : [];
    const rows = this.#db
      .prepare(
        `
      SELECT s.id AS source_id, s.collection_id, s.title, v.id AS version_id, v.chunks_json,
             vec.model_key AS vec_model
      FROM sources s
      JOIN collections c ON c.id = s.collection_id
      JOIN versions v ON v.id = s.current_version_id
      LEFT JOIN vectors vec ON vec.version_id = v.id
      WHERE c.archived = 0 AND s.enabled = 1 ${whereClause}
    `,
      )
      .all(...params) as Array<{
      source_id: string;
      collection_id: string;
      title: string;
      version_id: string;
      chunks_json: string;
      vec_model: string | null;
    }>;

    let processed = 0;
    let updated = 0;
    let failed = 0;
    const errors: Array<{ sourceId: string; title: string; error: string }> = [];

    for (const row of rows) {
      if (row.vec_model === targetModelKey) continue;
      processed += 1;
      const chunks = JSON.parse(row.chunks_json) as ChunkRecord[];
      const outcome = await this.#embedVersion(
        row.version_id,
        row.collection_id,
        row.source_id,
        chunks,
        cfg.embeddings,
      );
      if (outcome.vectorStatus === "ready") updated += 1;
      else {
        failed += 1;
        errors.push({
          sourceId: row.source_id,
          title: row.title,
          error: outcome.vectorError ?? "Unknown error",
        });
      }
    }

    return { processed, updated, failed, errors };
  }

  #getIndexForVersion(
    versionId: string,
    lexicalJson: string,
    contextualJson: string,
    revision: number,
  ): { lexical: SerializedInvertedIndex; contextual: SerializedInvertedIndex } {
    const cached = this.#indexCache.get(versionId);
    if (cached && cached.revision === revision) {
      return cached;
    }
    const parsed = {
      revision,
      lexical: JSON.parse(lexicalJson) as SerializedInvertedIndex,
      contextual: JSON.parse(contextualJson) as SerializedInvertedIndex,
    };
    this.#indexCache.set(versionId, parsed);
    return parsed;
  }

  async search(
    query: string,
    opts: {
      collectionIds?: string[];
      mode?: SearchMode;
      topK?: number;
      citationBaseUrl?: string;
    } = {},
  ): Promise<SearchResponse> {
    const q = String(query ?? "").trim();
    if (!q) throw new Error("Search query must be non-empty");
    const modeRequested: SearchMode = opts.mode ?? "hybrid";
    const topK = Math.min(30, Math.max(1, Math.floor(opts.topK ?? 8)));
    const collectionIds =
      opts.collectionIds && opts.collectionIds.length > 0
        ? opts.collectionIds
        : this.listCollections()
            .filter((c) => !c.archived)
            .map((c) => c.id);

    const cfg = this.readConfig();
    const activeModelKey = cfg.embeddings ? embeddingModelKey(cfg.embeddings) : null;

    if (collectionIds.length === 0) {
      return {
        query: q,
        modeRequested,
        modeUsed: modeRequested === "contextual" ? "contextual" : "lexical",
        results: [],
        diagnostics: {
          collectionIds: [],
          searchedVersions: 0,
          searchedChunks: 0,
          vectorMatchedChunks: 0,
          activeEmbeddingModel: cfg.embeddings?.model ?? null,
        },
      };
    }

    const placeholders = collectionIds.map(() => "?").join(",");
    const rows = this.#db
      .prepare(
        `
      SELECT s.id AS source_id, s.collection_id, s.source, s.title, s.kind, s.enabled,
             v.id AS version_id, v.chunks_json, v.original_hash,
             ti.revision, ti.lexical_json, ti.contextual_json,
             vec.model_key AS vec_model, vec.vectors_json
      FROM sources s
      JOIN collections c ON c.id = s.collection_id
      JOIN versions v ON v.id = s.current_version_id
      JOIN text_index ti ON ti.version_id = v.id
      LEFT JOIN vectors vec ON vec.version_id = v.id
      WHERE s.collection_id IN (${placeholders})
        AND c.archived = 0
        AND s.enabled = 1
    `,
      )
      .all(...collectionIds) as Array<{
      source_id: string;
      collection_id: string;
      source: string;
      title: string;
      kind: string;
      enabled: number;
      version_id: string;
      chunks_json: string;
      original_hash: string | null;
      revision: number;
      lexical_json: string;
      contextual_json: string;
      vec_model: string | null;
      vectors_json: string | null;
    }>;

    const queryTerms = [...new Set(tokenize(q))];
    const flatChunks: Array<{
      row: (typeof rows)[number];
      chunk: ChunkRecord;
      docLen: number;
      tfByTerm: Map<string, number>;
      vector: number[] | null;
    }> = [];

    for (const row of rows) {
      const chunks = JSON.parse(row.chunks_json) as ChunkRecord[];
      const idx = this.#getIndexForVersion(
        row.version_id,
        row.lexical_json,
        row.contextual_json,
        row.revision,
      );
      const chosenIndex = modeRequested === "contextual" ? idx.contextual : idx.lexical;
      const vecs =
        activeModelKey && row.vec_model === activeModelKey && row.vectors_json
          ? (JSON.parse(row.vectors_json) as number[][])
          : null;

      // Build sparse per-chunk term frequency maps for query terms only
      const perChunkTf: Map<string, number>[] = chunks.map(() => new Map<string, number>());
      for (const term of queryTerms) {
        const postings = chosenIndex.postings[term];
        if (!postings) continue;
        for (const [chunkPos, tf] of postings) {
          perChunkTf[chunkPos]?.set(term, tf);
        }
      }

      for (let i = 0; i < chunks.length; i += 1) {
        flatChunks.push({
          row,
          chunk: chunks[i]!,
          docLen: chosenIndex.docLen[i] ?? 0,
          tfByTerm: perChunkTf[i]!,
          vector: vecs?.[i] ?? null,
        });
      }
    }

    const vectorChunksCount = flatChunks.filter((c) => c.vector !== null).length;
    const bm25Hits = scoreBm25(
      flatChunks.map((entry, idx) => ({
        chunkIndex: idx,
        docLen: entry.docLen,
        tfByTerm: entry.tfByTerm,
      })),
      queryTerms,
      { limit: Math.max(topK * 3, 24) },
    );

    let modeUsed: SearchMode =
      modeRequested === "contextual" ? "contextual" : "lexical";
    let degradedReason: string | undefined;
    let ranked = bm25Hits.slice(0, topK);

    const wantsSemantic = modeRequested === "hybrid" || modeRequested === "semantic";
    if (wantsSemantic) {
      if (!cfg.embeddings) {
        degradedReason = "No embedding model configured; using lexical BM25.";
      } else if (vectorChunksCount === 0) {
        degradedReason = "No compatible vectors indexed for the active model; using lexical BM25.";
      } else {
        try {
          const [qVec] = await embedTexts([q], cfg.embeddings);
          if (qVec) {
            const semHits = flatChunks
              .map((entry, idx) => ({
                index: idx,
                score: entry.vector ? cosine(qVec, entry.vector) : 0,
              }))
              .filter((h) => h.score > 0)
              .sort((a, z) => z.score - a.score)
              .slice(0, Math.max(topK * 3, 24));

            if (modeRequested === "semantic") {
              ranked = semHits.slice(0, topK);
              modeUsed = "semantic";
            } else {
              ranked = rrfFuse(bm25Hits, semHits, { k: 60, limit: topK });
              modeUsed = "hybrid";
            }
          }
        } catch (err) {
          degradedReason = `Embedding query failed (${err instanceof Error ? err.message : String(err)}); fell back to lexical BM25.`;
        }
      }
    }

    const base = opts.citationBaseUrl ?? "ui/index.html";
    const results: EvidenceHit[] = ranked.map(({ index, score }) => {
      const entry = flatChunks[index]!;
      const sep = base.includes("?") ? "&" : "?";
      const citationUrl = `${base}${sep}collection=${encodeURIComponent(entry.row.collection_id)}&chunk=${encodeURIComponent(entry.chunk.chunkId)}`;
      return {
        chunkId: entry.chunk.chunkId,
        versionId: entry.row.version_id,
        collectionId: entry.row.collection_id,
        sourceId: entry.row.source_id,
        title: entry.row.title,
        kind: entry.row.kind as SourceKind,
        ...(entry.chunk.heading ? { heading: entry.chunk.heading } : {}),
        span: entry.chunk.span,
        locator: entry.chunk.locator,
        source: entry.row.source,
        text: entry.chunk.text,
        score: Number(score.toFixed(6)),
        current: true,
        enabled: Boolean(entry.row.enabled),
        originalHash: entry.row.original_hash,
        citationUrl,
      };
    });

    return {
      query: q,
      modeRequested,
      modeUsed,
      ...(degradedReason ? { degradedReason } : {}),
      results,
      diagnostics: {
        collectionIds,
        searchedVersions: rows.length,
        searchedChunks: flatChunks.length,
        vectorMatchedChunks: vectorChunksCount,
        activeEmbeddingModel: cfg.embeddings?.model ?? null,
      },
    };
  }

  getChunk(
    collectionId: string,
    chunkId: string,
    opts: { windowChars?: number; citationBaseUrl?: string } = {},
  ): EvidenceHit {
    this.requireCollection(collectionId);
    const sepIdx = chunkId.lastIndexOf(":");
    if (sepIdx <= 0) throw new Error("Invalid chunkId format");
    const versionId = chunkId.slice(0, sepIdx);
    const chunkIndex = Number.parseInt(chunkId.slice(sepIdx + 1), 10);
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0) throw new Error("Invalid chunk index");

    const row = this.#db
      .prepare(
        `
      SELECT v.id AS version_id, v.source_id, v.collection_id, v.source, v.title, v.kind,
             v.body, v.chunks_json, v.original_hash, v.current, s.enabled
      FROM versions v
      JOIN sources s ON s.id = v.source_id
      WHERE v.collection_id = ? AND v.id = ?
    `,
      )
      .get(collectionId, versionId) as
      | {
          version_id: string;
          source_id: string;
          collection_id: string;
          source: string;
          title: string;
          kind: string;
          body: string;
          chunks_json: string;
          original_hash: string | null;
          current: number;
          enabled: number;
        }
      | undefined;

    if (!row) throw new Error("Evidence version not found");
    const chunks = JSON.parse(row.chunks_json) as ChunkRecord[];
    const chunk = chunks[chunkIndex];
    if (!chunk) throw new Error("Evidence chunk not found");

    const windowChars = Math.min(3000, Math.max(0, Math.floor(opts.windowChars ?? 600)));
    const [start, end] = chunk.span;
    const beforeStart = Math.max(0, start - windowChars);
    const afterEnd = Math.min(row.body.length, end + windowChars);
    const base = opts.citationBaseUrl ?? "ui/index.html";
    const sep = base.includes("?") ? "&" : "?";

    return {
      chunkId: chunk.chunkId,
      versionId: row.version_id,
      collectionId: row.collection_id,
      sourceId: row.source_id,
      title: row.title,
      kind: row.kind as SourceKind,
      ...(chunk.heading ? { heading: chunk.heading } : {}),
      span: chunk.span,
      locator: chunk.locator,
      source: row.source,
      text: chunk.text,
      score: 1,
      current: Boolean(row.current),
      enabled: Boolean(row.enabled),
      originalHash: row.original_hash,
      citationUrl: `${base}${sep}collection=${encodeURIComponent(row.collection_id)}&chunk=${encodeURIComponent(chunk.chunkId)}`,
      ...(windowChars > 0
        ? {
            contextBefore: `${beforeStart > 0 ? "…\n" : ""}${row.body.slice(beforeStart, start)}`,
            contextAfter: `${row.body.slice(end, afterEnd)}${afterEnd < row.body.length ? "\n…" : ""}`,
          }
        : {}),
    };
  }

  listCandidates(collectionId: string): CandidateRecord[] {
    this.requireCollection(collectionId);
    const rows = this.#db
      .prepare(
        `
      SELECT id, collection_id, kind, task_id, session_id, title, conclusion, conditions,
             evidence_json, source, status, acknowledged, published_version_id, reviewed_at, created_at
      FROM candidates
      WHERE collection_id = ?
      ORDER BY
        CASE WHEN status = 'pending' THEN 0 WHEN status = 'auto_published' AND acknowledged = 0 THEN 1 ELSE 2 END,
        created_at DESC
    `,
      )
      .all(collectionId) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      collectionId: String(r.collection_id),
      kind: (String(r.kind) === "import" ? "import" : "finding") as "finding" | "import",
      taskId: String(r.task_id),
      sessionId: String(r.session_id),
      title: String(r.title),
      conclusion: String(r.conclusion),
      conditions: String(r.conditions),
      evidence: JSON.parse(String(r.evidence_json ?? "[]")) as string[],
      ...(r.source ? { source: String(r.source) } : {}),
      status: String(r.status) as CandidateRecord["status"],
      acknowledged: Boolean(r.acknowledged),
      publishedVersionId: r.published_version_id ? String(r.published_version_id) : null,
      reviewedAt: r.reviewed_at ? String(r.reviewed_at) : null,
      createdAt: String(r.created_at),
    }));
  }

  #formatFindingBody(input: {
    title: string;
    conclusion: string;
    conditions: string;
    evidence: string[];
    taskId: string;
    sessionId?: string;
  }): string {
    return [
      `# ${input.title}`,
      "",
      input.conclusion,
      "",
      "## Applicable Conditions",
      input.conditions || "General applicability within task scope.",
      "",
      "## Supporting Evidence",
      ...input.evidence.map((item) => `- ${item}`),
      "",
      `> Source task: \`${input.taskId}\`${input.sessionId ? ` (session \`${input.sessionId}\`)` : ""}`,
    ].join("\n");
  }

  async proposeCandidate(
    collectionId: string,
    input: {
      taskId: string;
      sessionId?: string;
      title: string;
      conclusion: string;
      conditions: string;
      evidence: string[];
    },
  ): Promise<{ candidate: CandidateRecord; deduplicated: boolean; autoPublished: boolean }> {
    const col = this.requireCollection(collectionId);
    if (col.archived) throw new Error("Collection is archived");
    const taskId = sanitizeSourceUri(input.taskId);
    const title = sanitizeTitle(input.title);
    const conclusion = String(input.conclusion ?? "").trim();
    const conditions = String(input.conditions ?? "").trim();
    if (!conclusion) throw new Error("conclusion must be non-empty");
    const evidence = Array.isArray(input.evidence)
      ? input.evidence.map((e) => String(e).trim()).filter(Boolean)
      : [];
    if (evidence.length === 0) throw new Error("evidence must contain at least one item");

    const existing = this.listCandidates(collectionId).find((c) => c.taskId === taskId);
    if (existing) {
      return {
        candidate: existing,
        deduplicated: true,
        autoPublished: existing.status === "auto_published",
      };
    }

    const cfg = this.readConfig();
    const autoPublish = cfg.accumulation.mode === "auto";
    const id = randomUUID();
    const now = new Date().toISOString();
    const sessionId = String(input.sessionId ?? "");
    const findingSource = `finding://${encodeURIComponent(taskId)}`;

    let publishedVersionId: string | null = null;
    if (autoPublish) {
      const ingested = await this.ingest(collectionId, {
        source: findingSource,
        title,
        text: this.#formatFindingBody({
          title,
          conclusion,
          conditions,
          evidence,
          taskId,
          sessionId,
        }),
        kind: "markdown",
      });
      publishedVersionId = ingested.versionId;
    }

    this.#db
      .prepare(
        `INSERT INTO candidates(
          id, collection_id, kind, task_id, session_id, title, conclusion, conditions,
          evidence_json, source, status, acknowledged, published_version_id, reviewed_at, created_at
        ) VALUES (?, ?, 'finding', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(
        id,
        collectionId,
        taskId,
        sessionId,
        title,
        conclusion,
        conditions,
        JSON.stringify(evidence),
        autoPublish ? findingSource : null,
        autoPublish ? "auto_published" : "pending",
        publishedVersionId,
        autoPublish ? now : null,
        now,
      );

    return {
      candidate: this.listCandidates(collectionId).find((c) => c.id === id)!,
      deduplicated: false,
      autoPublished: autoPublish,
    };
  }

  acknowledgeCandidates(collectionId: string): void {
    this.requireCollection(collectionId);
    this.#db
      .prepare(
        "UPDATE candidates SET acknowledged = 1 WHERE collection_id = ? AND status = 'auto_published' AND acknowledged = 0",
      )
      .run(collectionId);
  }

  revertCandidate(collectionId: string, candidateId: string): CandidateRecord {
    const candidate = this.listCandidates(collectionId).find((c) => c.id === candidateId);
    if (!candidate) throw new Error("Candidate not found");
    if (candidate.status !== "auto_published" && candidate.status !== "accepted") {
      throw new Error(`Candidate cannot be reverted (${candidate.status})`);
    }
    const findingSource = candidate.source || `finding://${encodeURIComponent(candidate.taskId)}`;
    const src = this.listSources(collectionId).find((s) => s.source === findingSource);
    if (src) {
      this.deleteSource(collectionId, src.sourceId);
    }
    this.#db
      .prepare(
        "UPDATE candidates SET status = 'reverted', acknowledged = 1, reviewed_at = ? WHERE id = ?",
      )
      .run(new Date().toISOString(), candidateId);
    return this.listCandidates(collectionId).find((c) => c.id === candidateId)!;
  }

  async reviewCandidate(
    collectionId: string,
    candidateId: string,
    decision: "accept" | "reject",
    edits?: { title?: string; conclusion?: string; conditions?: string },
  ): Promise<CandidateRecord> {
    const candidate = this.listCandidates(collectionId).find((c) => c.id === candidateId);
    if (!candidate) throw new Error("Candidate not found");
    if (candidate.status !== "pending") {
      throw new Error(`Candidate already reviewed (${candidate.status})`);
    }
    const now = new Date().toISOString();

    if (decision === "reject") {
      this.#db
        .prepare(
          "UPDATE candidates SET status = 'rejected', acknowledged = 1, reviewed_at = ? WHERE id = ?",
        )
        .run(now, candidateId);
      return this.listCandidates(collectionId).find((c) => c.id === candidateId)!;
    }

    const finalTitle = edits?.title?.trim() || candidate.title;
    const finalConclusion = edits?.conclusion?.trim() || candidate.conclusion;
    const finalConditions = edits?.conditions?.trim() ?? candidate.conditions;
    const findingSource = `finding://${encodeURIComponent(candidate.taskId)}`;

    const ingested = await this.ingest(collectionId, {
      source: findingSource,
      title: finalTitle,
      text: this.#formatFindingBody({
        title: finalTitle,
        conclusion: finalConclusion,
        conditions: finalConditions,
        evidence: candidate.evidence,
        taskId: candidate.taskId,
        sessionId: candidate.sessionId,
      }),
      kind: "markdown",
    });

    this.#db
      .prepare(
        `UPDATE candidates
         SET title = ?, conclusion = ?, conditions = ?, source = ?, status = 'accepted',
             acknowledged = 1, published_version_id = ?, reviewed_at = ?
         WHERE id = ?`,
      )
      .run(
        finalTitle,
        finalConclusion,
        finalConditions,
        findingSource,
        ingested.versionId,
        now,
        candidateId,
      );

    return this.listCandidates(collectionId).find((c) => c.id === candidateId)!;
  }

  exportBackup(): {
    format: 2;
    exportedAt: string;
    collections: Array<Record<string, unknown>>;
    sources: Array<Record<string, unknown>>;
    versions: Array<Record<string, unknown>>;
    candidates: Array<Record<string, unknown>>;
    originals: Record<string, string>;
  } {
    const versions = this.#db.prepare("SELECT * FROM versions").all() as Array<
      Record<string, unknown>
    >;
    const originals: Record<string, string> = {};
    for (const v of versions) {
      const hash = v.original_hash ? String(v.original_hash) : "";
      if (!/^[a-f0-9]{64}$/.test(hash) || hash in originals) continue;
      const target = assertNoSymlinkPath(this.originalsDir, [hash]);
      if (fs.existsSync(target)) {
        originals[hash] = fs.readFileSync(target).toString("base64");
      }
    }
    return {
      format: 2,
      exportedAt: new Date().toISOString(),
      collections: this.#db.prepare("SELECT * FROM collections").all() as Array<
        Record<string, unknown>
      >,
      sources: this.#db.prepare("SELECT * FROM sources").all() as Array<Record<string, unknown>>,
      versions,
      candidates: this.#db.prepare("SELECT * FROM candidates").all() as Array<
        Record<string, unknown>
      >,
      originals,
    };
  }

  restoreBackup(snapshot: unknown): {
    collections: number;
    sources: number;
    versions: number;
    candidates: number;
    originals: number;
    needsVectorRebuild: boolean;
  } {
    if (!snapshot || typeof snapshot !== "object") throw new Error("Invalid backup payload");
    const doc = snapshot as {
      format?: number;
      collections?: Array<Record<string, unknown>>;
      sources?: Array<Record<string, unknown>>;
      versions?: Array<Record<string, unknown>>;
      candidates?: Array<Record<string, unknown>>;
      originals?: Record<string, unknown>;
    };
    if (
      doc.format !== 2 ||
      !Array.isArray(doc.collections) ||
      !Array.isArray(doc.sources) ||
      !Array.isArray(doc.versions)
    ) {
      throw new Error("Unsupported backup format");
    }

    const decodedOriginals: Array<{ hash: string; bytes: Buffer }> = [];
    if (doc.originals !== undefined) {
      if (!doc.originals || typeof doc.originals !== "object" || Array.isArray(doc.originals)) {
        throw new Error("Invalid backup originals map");
      }
      for (const [hash, rawB64] of Object.entries(doc.originals)) {
        if (!/^[a-f0-9]{64}$/.test(hash)) {
          throw new Error(`Invalid original file hash in backup: ${hash}`);
        }
        if (typeof rawB64 !== "string") {
          throw new Error(`Invalid original file payload for ${hash}`);
        }
        const bytes = Buffer.from(rawB64, "base64");
        const actual = createHash("sha256").update(bytes).digest("hex");
        if (actual !== hash) {
          throw new Error(`Invalid backup original file checksum for ${hash}`);
        }
        decodedOriginals.push({ hash, bytes });
      }
    }

    const writtenTargets: string[] = [];
    for (const item of decodedOriginals) {
      const target = assertNoSymlinkPath(this.originalsDir, [item.hash]);
      if (!fs.existsSync(target)) {
        const tmp = `${target}.${randomUUID().slice(0, 6)}.tmp`;
        fs.writeFileSync(tmp, item.bytes);
        fs.renameSync(tmp, target);
        writtenTargets.push(target);
      }
    }

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      for (const c of doc.collections) {
        this.#db
          .prepare(
            `INSERT INTO collections(id, name, description, archived, created_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, archived = excluded.archived`,
          )
          .run(
            String(c.id),
            String(c.name),
            String(c.description ?? ""),
            Number(c.archived ?? 0),
            String(c.created_at ?? new Date().toISOString()),
          );
      }
      for (const s of doc.sources) {
        this.#db
          .prepare(
            `INSERT OR REPLACE INTO sources(id, collection_id, source, title, kind, enabled, current_version_id, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            String(s.id),
            String(s.collection_id),
            String(s.source),
            String(s.title),
            String(s.kind ?? "text"),
            Number(s.enabled ?? 1),
            String(s.current_version_id),
            String(s.updated_at ?? new Date().toISOString()),
          );
      }
      for (const v of doc.versions) {
        const versionId = String(v.id);
        const title = String(v.title);
        const chunks = JSON.parse(String(v.chunks_json ?? "[]")) as ChunkRecord[];
        this.#db
          .prepare(
            `INSERT OR REPLACE INTO versions(
              id, source_id, collection_id, source, title, kind, hash, body, chunks_json,
              original_hash, original_name, current, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            versionId,
            String(v.source_id),
            String(v.collection_id),
            String(v.source),
            title,
            String(v.kind ?? "text"),
            String(v.hash),
            String(v.body),
            JSON.stringify(chunks),
            v.original_hash ? String(v.original_hash) : null,
            v.original_name ? String(v.original_name) : null,
            Number(v.current ?? 0),
            String(v.created_at ?? new Date().toISOString()),
          );
        this.#indexVersionText(versionId, title, chunks);
      }
      for (const cand of doc.candidates ?? []) {
        this.#db
          .prepare(
            `INSERT OR REPLACE INTO candidates(
              id, collection_id, kind, task_id, session_id, title, conclusion, conditions,
              evidence_json, source, status, acknowledged, published_version_id, reviewed_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            String(cand.id),
            String(cand.collection_id),
            String(cand.kind ?? "finding"),
            String(cand.task_id),
            String(cand.session_id ?? ""),
            String(cand.title),
            String(cand.conclusion),
            String(cand.conditions ?? ""),
            String(cand.evidence_json ?? "[]"),
            cand.source ? String(cand.source) : null,
            String(cand.status ?? "pending"),
            Number(cand.acknowledged ?? 0),
            cand.published_version_id ? String(cand.published_version_id) : null,
            cand.reviewed_at ? String(cand.reviewed_at) : null,
            String(cand.created_at ?? new Date().toISOString()),
          );
      }
      this.#db.exec("COMMIT");
    } catch (err) {
      this.#db.exec("ROLLBACK");
      for (const target of writtenTargets) {
        fs.rmSync(target, { force: true });
      }
      throw err;
    }

    const cfg = this.readConfig();
    const needsVectorRebuild = cfg.embeddings !== null && doc.versions.length > 0;
    return {
      collections: doc.collections.length,
      sources: doc.sources.length,
      versions: doc.versions.length,
      candidates: (doc.candidates ?? []).length,
      originals: decodedOriginals.length,
      needsVectorRebuild,
    };
  }
}
