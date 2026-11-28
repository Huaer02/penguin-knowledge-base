import type { EmbeddingsConfig } from "./types.js";

/** Lowercase Latin/digit identifier runs plus single CJK characters. */
export function tokenize(text: string): string[] {
  const lower = String(text).toLowerCase();
  const tokens: string[] = [];
  for (const match of lower.matchAll(
    /[a-z0-9_]+|[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/g,
  )) {
    tokens.push(match[0]);
  }
  return tokens;
}

export interface SerializedInvertedIndex {
  docLen: number[];
  postings: Record<string, Array<[number, number]>>;
}

export function serializeInvertedIndex(texts: string[]): SerializedInvertedIndex {
  const docLen: number[] = [];
  const postings = new Map<string, Map<number, number>>();
  for (let i = 0; i < texts.length; i += 1) {
    const tokens = tokenize(texts[i] ?? "");
    docLen.push(tokens.length);
    const seen = new Map<string, number>();
    for (const token of tokens) {
      seen.set(token, (seen.get(token) ?? 0) + 1);
    }
    for (const [term, tf] of seen) {
      let posting = postings.get(term);
      if (!posting) {
        posting = new Map<number, number>();
        postings.set(term, posting);
      }
      posting.set(i, tf);
    }
  }
  return {
    docLen,
    postings: Object.fromEntries([...postings].map(([term, p]) => [term, [...p.entries()]])),
  };
}

export function scoreBm25(
  entries: Array<{ chunkIndex: number; docLen: number; tfByTerm: Map<string, number> }>,
  queryTerms: string[],
  { k1 = 1.2, b = 0.75, limit = 20 } = {},
): Array<{ index: number; score: number }> {
  const n = entries.length;
  if (n === 0 || queryTerms.length === 0) return [];
  let totalLen = 0;
  const df = new Map<string, number>();
  for (const entry of entries) {
    totalLen += entry.docLen;
    for (const term of queryTerms) {
      if (entry.tfByTerm.has(term)) {
        df.set(term, (df.get(term) ?? 0) + 1);
      }
    }
  }
  const avgdl = totalLen / n || 1;
  const scores: Array<{ index: number; score: number }> = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    let totalScore = 0;
    for (const term of queryTerms) {
      const tf = entry.tfByTerm.get(term);
      if (!tf) continue;
      const docFreq = df.get(term) ?? 0;
      const idf = Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5));
      const weight = (tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * entry.docLen) / avgdl));
      totalScore += idf * weight;
    }
    if (totalScore > 0) scores.push({ index: i, score: totalScore });
  }

  return scores.sort((a, z) => z.score - a.score).slice(0, limit);
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

export function rrfFuse(
  lexical: Array<{ index: number; score: number }>,
  semantic: Array<{ index: number; score: number }>,
  { k = 60, limit = 8 } = {},
): Array<{ index: number; score: number }> {
  const scores = new Map<number, number>();
  const add = (list: Array<{ index: number; score: number }>) => {
    list.forEach((entry, rank) => {
      scores.set(entry.index, (scores.get(entry.index) ?? 0) + 1 / (k + rank + 1));
    });
  };
  add(lexical);
  add(semantic);
  return [...scores.entries()]
    .sort((a, z) => z[1] - a[1])
    .slice(0, limit)
    .map(([index, score]) => ({ index, score }));
}

export function normalizeEmbeddingsEndpoint(url: string): string {
  const clean = url.trim().replace(/\/+$/, "");
  return /\/embeddings$/i.test(clean) ? clean : `${clean}/embeddings`;
}

export function embeddingModelKey(cfg: EmbeddingsConfig): string {
  return `${cfg.model}@${normalizeEmbeddingsEndpoint(cfg.url)}#${cfg.dimensions ?? "default"}`;
}

export async function embedTexts(
  texts: string[],
  cfg: EmbeddingsConfig,
  { batchSize = 64, timeoutMs = 30_000 } = {},
): Promise<number[][]> {
  const url = normalizeEmbeddingsEndpoint(cfg.url);
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);
    const body: Record<string, unknown> = { model: cfg.model, input: batch };
    if (cfg.dimensions && cfg.dimensions > 0) body.dimensions = cfg.dimensions;

    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const redacted = cfg.apiKey ? text.replaceAll(cfg.apiKey, "[redacted]") : text;
      throw new Error(`Embeddings request failed: HTTP ${res.status} ${redacted.slice(0, 240)}`);
    }

    const payload = (await res.json()) as {
      data?: Array<{ index?: number; embedding?: unknown }>;
    };
    const rows = (payload.data ?? []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (rows.length !== batch.length) {
      throw new Error(
        `Embeddings endpoint returned ${rows.length} vectors for ${batch.length} inputs`,
      );
    }
    for (const row of rows) {
      if (
        !Array.isArray(row.embedding) ||
        row.embedding.length === 0 ||
        !row.embedding.every((n) => typeof n === "number" && Number.isFinite(n))
      ) {
        throw new Error("Invalid embedding vector returned by upstream endpoint");
      }
      vectors.push(row.embedding as number[]);
    }
  }
  return vectors;
}
