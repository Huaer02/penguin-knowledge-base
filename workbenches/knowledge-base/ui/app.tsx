import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Badge, Button, Segmented, Select, Skeleton } from "@prismshadow/penguin-ui";
import { apiJson } from "./api.js";
import { DocumentsView } from "./documents.js";
import { ImportModal, SettingsModal } from "./modals.js";
import { ReviewView } from "./review.js";
import { SearchView } from "./search.js";
import type {
  CandidateRecord,
  CollectionRecord,
  EvidenceHit,
  PublicKbConfig,
  SourceSummary,
} from "./types.js";

type ViewTab = "documents" | "search" | "review";

function detectLang(): "zh" | "en" {
  const htmlLang = document.documentElement.lang?.toLowerCase() ?? "";
  if (htmlLang.startsWith("en")) return "en";
  if (htmlLang.startsWith("zh")) return "zh";
  return navigator.language.toLowerCase().startsWith("en") ? "en" : "zh";
}

function App() {
  const [lang, setLang] = useState<"zh" | "en">(detectLang);
  const zh = lang === "zh";

  const params = useMemo(() => new URLSearchParams(location.search), []);
  const initialChunk = params.get("chunk") ?? "";
  const initialCollection = params.get("collection") ?? "default";

  const [tab, setTab] = useState<ViewTab>(initialChunk ? "search" : "documents");
  const [collections, setCollections] = useState<CollectionRecord[]>([]);
  const [collectionId, setCollectionId] = useState(initialCollection);
  const [sources, setSources] = useState<SourceSummary[]>([]);
  const [candidates, setCandidates] = useState<CandidateRecord[]>([]);
  const [config, setConfig] = useState<PublicKbConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [deepHit, setDeepHit] = useState<EvidenceHit | null>(null);
  const [deepError, setDeepError] = useState("");
  const seenAutoIdsRef = useRef<Set<string>>(new Set());

  const notify = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(""), 5000);
    return () => clearTimeout(id);
  }, [toast]);

  const applyCandidatesWithToast = useCallback(
    (nextCandidates: CandidateRecord[]) => {
      setCandidates(nextCandidates);
      const unacked = nextCandidates.filter(
        (c) => c.status === "auto_published" && !c.acknowledged,
      );
      const fresh = unacked.filter((c) => !seenAutoIdsRef.current.has(c.id));
      for (const c of unacked) seenAutoIdsRef.current.add(c.id);
      if (fresh.length === 1) {
        notify(
          zh
            ? `已自动沉淀新知识「${fresh[0]!.title}」（可直接检索，可在沉淀记录中撤销）`
            : `Auto-published "${fresh[0]!.title}" (searchable now; revertible in Findings)`,
        );
      } else if (fresh.length > 1) {
        notify(
          zh
            ? `Agent 已自动沉淀 ${fresh.length} 条新经验（可直接检索）`
            : `Auto-published ${fresh.length} new findings into knowledge base`,
        );
      }
    },
    [notify, zh],
  );

  const loadCollectionData = useCallback(
    async (colId: string) => {
      const [srcRes, candRes] = await Promise.all([
        apiJson<{ sources: SourceSummary[] }>(
          `/collections/${encodeURIComponent(colId)}/sources`,
        ),
        apiJson<{ candidates: CandidateRecord[] }>(
          `/collections/${encodeURIComponent(colId)}/candidates`,
        ),
      ]);
      setSources(srcRes.sources);
      applyCandidatesWithToast(candRes.candidates);
    },
    [applyCandidatesWithToast],
  );

  const refreshAll = useCallback(
    async (targetColId?: string) => {
      setError("");
      try {
        const [colRes, cfgRes] = await Promise.all([
          apiJson<{ collections: CollectionRecord[] }>("/collections"),
          apiJson<{ config: PublicKbConfig }>("/config"),
        ]);
        setCollections(colRes.collections);
        setConfig(cfgRes.config);
        const chosen =
          targetColId && colRes.collections.some((c) => c.id === targetColId)
            ? targetColId
            : colRes.collections.some((c) => c.id === collectionId)
              ? collectionId
              : (colRes.collections[0]?.id ?? "default");
        setCollectionId(chosen);
        await loadCollectionData(chosen);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [collectionId, loadCollectionData],
  );

  useEffect(() => {
    void refreshAll(initialCollection);
  }, []);

  useEffect(() => {
    if (importOpen || settingsOpen) return;
    const syncQuietly = () => {
      if (document.visibilityState !== "visible") return;
      void refreshAll(collectionId);
    };
    const timer = setInterval(syncQuietly, 15_000);
    document.addEventListener("visibilitychange", syncQuietly);
    window.addEventListener("focus", syncQuietly);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", syncQuietly);
      window.removeEventListener("focus", syncQuietly);
    };
  }, [collectionId, importOpen, refreshAll, settingsOpen]);

  useEffect(() => {
    if (!initialChunk) return;
    apiJson<EvidenceHit>(
      `/collections/${encodeURIComponent(initialCollection)}/chunks/${encodeURIComponent(initialChunk)}?window=600`,
    )
      .then((hit) => setDeepHit(hit))
      .catch((err) => setDeepError(err instanceof Error ? err.message : String(err)));
  }, [initialChunk, initialCollection]);

  async function handleSelectCollection(nextId: string) {
    setCollectionId(nextId);
    try {
      await loadCollectionData(nextId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleLoadSample() {
    setLoading(true);
    try {
      const res = await apiJson<{ collection: CollectionRecord; imported: number; skipped: number }>(
        "/samples/gdpevo",
        "POST",
      );
      await refreshAll(res.collection.id);
      notify(
        zh
          ? `已导入 GDPEvo 样例（新增 ${res.imported}，跳过 ${res.skipped}）`
          : `Loaded GDPEvo sample (${res.imported} imported, ${res.skipped} skipped)`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setLoading(false);
    }
  }

  const activeCollection = collections.find((c) => c.id === collectionId) ?? null;
  const pendingCount = candidates.filter((c) => c.status === "pending").length;
  const unackedAutoCount = candidates.filter(
    (c) => c.status === "auto_published" && !c.acknowledged,
  ).length;
  const findingsBadgeCount = pendingCount + unackedAutoCount;

  async function dismissAutoNotice() {
    try {
      await apiJson(`/collections/${encodeURIComponent(collectionId)}/candidates/ack`, "POST");
      await refreshAll(collectionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <main className="kb-shell">
      <header className="kb-header">
        <div className="kb-title-group">
          <p className="kb-eyebrow">AGENT KNOWLEDGE BASE</p>
          <h1 className="kb-title">{zh ? "知识库" : "Knowledge Base"}</h1>
        </div>
        <div className="kb-toolbar">
          <Badge tone={config?.embeddings ? "done" : "neutral"} size="sm">
            {config?.embeddings
              ? `Embedding: ${config.embeddings.model}`
              : zh
                ? "BM25 离线检索"
                : "BM25 offline"}
          </Badge>
          <Button variant="secondary" size="sm" onClick={() => setImportOpen(true)}>
            {zh ? "导入 / 新建" : "Import / New"}
          </Button>
          <Button variant="secondary" size="sm" onClick={() => setSettingsOpen(true)}>
            {zh ? "设置" : "Settings"}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setLang((v) => (v === "zh" ? "en" : "zh"))}
          >
            {zh ? "EN" : "中文"}
          </Button>
        </div>
      </header>

      <div className="kb-nav-row">
        <div className="kb-collection-picker">
          <Select
            aria-label={zh ? "选择知识集合" : "Select collection"}
            value={collectionId}
            onChange={(e) => void handleSelectCollection(e.target.value)}
          >
            {collections.map((col) => (
              <option key={col.id} value={col.id}>
                {col.name} ({col.sourceCount})
              </option>
            ))}
          </Select>
        </div>
        <Segmented
          cols={3}
          value={tab}
          onChange={setTab}
          options={[
            { value: "documents", label: zh ? `资料 (${sources.length})` : `Docs (${sources.length})` },
            { value: "search", label: zh ? "检索试查" : "Search" },
            {
              value: "review",
              label: zh ? "沉淀记录" : "Findings",
              ...(findingsBadgeCount > 0
                ? {
                    badge: {
                      node: (
                        <Badge tone="attention" size="sm">
                          {findingsBadgeCount}
                        </Badge>
                      ),
                      name: `${findingsBadgeCount} new`,
                    },
                  }
                : {}),
            },
          ]}
        />
      </div>

      {unackedAutoCount > 0 && tab !== "review" && (
        <div
          className="kb-warn-banner kb-row"
          role="status"
          style={{ justifyContent: "space-between", marginBottom: "16px" }}
        >
          <span>
            {zh
              ? `Agent 已自动沉淀 ${unackedAutoCount} 条新经验到当前知识库，现已可直接检索。`
              : `Agent auto-published ${unackedAutoCount} new finding(s) into this collection.`}
          </span>
          <div className="kb-row">
            <Button variant="secondary" size="sm" onClick={() => setTab("review")}>
              {zh ? "查看详情" : "View"}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void dismissAutoNotice()}>
              {zh ? "知道了" : "Dismiss"}
            </Button>
          </div>
        </div>
      )}

      {error && (
        <div className="kb-error-banner" role="alert" style={{ marginBottom: "16px" }}>
          <span>{error}</span>
          <Button variant="secondary" size="sm" onClick={() => void refreshAll()}>
            {zh ? "重试" : "Retry"}
          </Button>
        </div>
      )}

      {loading ? (
        <div className="kb-panel kb-stack" aria-busy="true">
          <Skeleton className="h-8 w-64" />
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : (
        <>
          {tab === "documents" && (
            <DocumentsView
              collectionId={collectionId}
              sources={sources}
              lang={lang}
              onOpenImport={() => setImportOpen(true)}
              onLoadSample={() => void handleLoadSample()}
              onChanged={() => refreshAll(collectionId)}
              onNotify={notify}
            />
          )}
          {tab === "search" && (
            <SearchView
              collectionId={collectionId}
              lang={lang}
              deepHit={deepHit}
              deepError={deepError}
              onClearDeepHit={() => {
                setDeepHit(null);
                setDeepError("");
              }}
            />
          )}
          {tab === "review" && (
            <ReviewView
              collectionId={collectionId}
              candidates={candidates}
              lang={lang}
              onChanged={() => refreshAll(collectionId)}
              onNotify={notify}
            />
          )}
        </>
      )}

      <ImportModal
        open={importOpen}
        collectionId={collectionId}
        lang={lang}
        onClose={() => setImportOpen(false)}
        onDone={() => refreshAll(collectionId)}
        onCollectionCreated={(id) => void refreshAll(id)}
        onNotify={notify}
      />

      <SettingsModal
        open={settingsOpen}
        config={config}
        collections={collections}
        activeCollection={activeCollection}
        lang={lang}
        onClose={() => setSettingsOpen(false)}
        onSaved={() => refreshAll(collectionId)}
        onNotify={notify}
      />

      {toast && (
        <div className="kb-toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
