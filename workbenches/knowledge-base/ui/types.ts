export type SourceKind = "markdown" | "text" | "code" | "web" | "pdf";
export type SearchMode = "hybrid" | "lexical" | "semantic" | "contextual";

export type EvidenceLocator =
  | { type: "text"; headingPath?: string[]; span: [number, number] }
  | {
      type: "code";
      language: string;
      symbol?: string;
      lineStart: number;
      lineEnd: number;
      span: [number, number];
    }
  | {
      type: "web";
      url: string;
      headingPath?: string[];
      fetchedAt: string;
      span: [number, number];
    }
  | { type: "pdf"; pageStart: number; pageEnd: number; span: [number, number] };

export interface CollectionRecord {
  id: string;
  name: string;
  description: string;
  archived: boolean;
  createdAt: string;
  sourceCount: number;
  pendingCount: number;
  unackedAutoCount: number;
}

export interface SourceSummary {
  sourceId: string;
  collectionId: string;
  source: string;
  title: string;
  kind: SourceKind;
  enabled: boolean;
  currentVersionId: string;
  chunkCount: number;
  hasVectors: boolean;
  vectorModel: string | null;
  vectorStatus: "ready" | "none" | "stale" | "failed";
  vectorError: string | null;
  originalHash: string | null;
  originalName: string | null;
  updatedAt: string;
}

export interface SourceVersionSummary {
  versionId: string;
  title: string;
  kind: SourceKind;
  hash: string;
  chunkCount: number;
  current: boolean;
  originalHash: string | null;
  originalName: string | null;
  createdAt: string;
  text?: string;
}

export interface SourceDetail {
  source: SourceSummary;
  versions: SourceVersionSummary[];
}

export interface EvidenceHit {
  chunkId: string;
  versionId: string;
  collectionId: string;
  sourceId: string;
  title: string;
  kind: SourceKind;
  heading?: string;
  span: [number, number];
  locator: EvidenceLocator;
  source: string;
  text: string;
  score: number;
  current: boolean;
  enabled: boolean;
  originalHash: string | null;
  citationUrl: string;
  contextBefore?: string;
  contextAfter?: string;
}

export interface SearchResponse {
  query: string;
  modeRequested: SearchMode;
  modeUsed: SearchMode;
  degradedReason?: string;
  results: EvidenceHit[];
  diagnostics: {
    collectionIds: string[];
    searchedVersions: number;
    searchedChunks: number;
    vectorMatchedChunks: number;
    activeEmbeddingModel: string | null;
  };
}

export interface CandidateRecord {
  id: string;
  collectionId: string;
  kind: "finding" | "import";
  taskId: string;
  sessionId: string;
  title: string;
  conclusion: string;
  conditions: string;
  evidence: string[];
  status: "pending" | "accepted" | "rejected" | "auto_published" | "reverted";
  acknowledged: boolean;
  publishedVersionId: string | null;
  reviewedAt: string | null;
  createdAt: string;
}

export interface PublicKbConfig {
  embeddingsMode: "inherit" | "custom" | "disabled";
  embeddingsSource: "env" | "custom" | "disabled";
  hasEnvEmbeddings: boolean;
  embeddings: {
    url: string;
    hasApiKey: boolean;
    apiKeyPreview: string;
    model: string;
    dimensions?: number;
  } | null;
  chunking: { targetChars: number; overlapChars: number };
  accumulation: {
    enabled: boolean;
    mode: "auto" | "review";
    turnsThreshold: number;
    defaultCollectionId: string;
  };
}
