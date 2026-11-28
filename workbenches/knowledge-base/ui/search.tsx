import { useState } from "react";
import type { KeyboardEvent } from "react";
import { Button, EmptyState, Input, Select, Skeleton } from "@prismshadow/penguin-ui";
import { apiJson } from "./api.js";
import { EvidenceCard } from "./citation.js";
import type { EvidenceHit, SearchMode, SearchResponse } from "./types.js";

export function SearchView({
  collectionId,
  lang,
  deepHit,
  deepError,
  onClearDeepHit,
}: {
  collectionId: string;
  lang: "zh" | "en";
  deepHit: EvidenceHit | null;
  deepError: string;
  onClearDeepHit: () => void;
}) {
  const zh = lang === "zh";
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<SearchMode>("hybrid");
  const [scopeAll, setScopeAll] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [response, setResponse] = useState<SearchResponse | null>(null);

  async function runSearch(nextQuery = query) {
    const q = nextQuery.trim();
    if (!q || loading) return;
    setLoading(true);
    setError("");
    try {
      const data = await apiJson<SearchResponse>("/search", "POST", {
        query: q,
        mode,
        ...(scopeAll ? {} : { collectionId }),
      });
      setResponse(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      void runSearch();
    }
  }

  return (
    <div className="kb-stack">
      {deepError && (
        <div className="kb-error-banner" role="alert">
          <span>{deepError}</span>
          <Button variant="ghost" size="sm" onClick={onClearDeepHit}>
            {zh ? "关闭" : "Dismiss"}
          </Button>
        </div>
      )}

      {deepHit && (
        <section className="kb-panel kb-stack" aria-label={zh ? "定位到的引用证据" : "Cited evidence"}>
          <div className="kb-row" style={{ justifyContent: "space-between" }}>
            <h2 className="kb-section-title" style={{ margin: 0 }}>
              {zh ? "行内引用核验" : "Cited Evidence"}
            </h2>
            <Button variant="ghost" size="sm" onClick={onClearDeepHit}>
              {zh ? "返回检索" : "Close"}
            </Button>
          </div>
          <EvidenceCard hit={deepHit} defaultExpanded lang={lang} />
        </section>
      )}

      <div className="kb-panel kb-stack">
        <div className="kb-row" style={{ alignItems: "flex-end" }}>
          <div className="kb-grow">
            <Input
              label={zh ? "检索问题或关键词" : "Query or keywords"}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={
                zh
                  ? "输入问题、术语、函数名或报错关键词（Enter 检索）…"
                  : "Enter question, term, or symbol (Enter to search)…"
              }
            />
          </div>
          <div style={{ width: "160px" }}>
            <Select
              label={zh ? "检索模式" : "Mode"}
              value={mode}
              onChange={(e) => setMode(e.target.value as SearchMode)}
            >
              <option value="hybrid">{zh ? "混合 (RRF)" : "Hybrid (RRF)"}</option>
              <option value="contextual">{zh ? "上下文增强" : "Contextual"}</option>
              <option value="lexical">{zh ? "词法 (BM25)" : "Lexical (BM25)"}</option>
              <option value="semantic">{zh ? "向量语义" : "Semantic"}</option>
            </Select>
          </div>
          <div style={{ width: "140px" }}>
            <Select
              label={zh ? "范围" : "Scope"}
              value={scopeAll ? "all" : "current"}
              onChange={(e) => setScopeAll(e.target.value === "all")}
            >
              <option value="current">{zh ? "当前集合" : "Current collection"}</option>
              <option value="all">{zh ? "全部未归档" : "All active"}</option>
            </Select>
          </div>
          <Button
            variant="primary"
            size="sm"
            disabled={loading || !query.trim()}
            loading={loading}
            onClick={() => void runSearch()}
          >
            {zh ? "检索" : "Search"}
          </Button>
        </div>

        {error && (
          <div className="kb-error-banner" role="alert">
            <span>{error}</span>
            <Button variant="secondary" size="sm" onClick={() => void runSearch()}>
              {zh ? "重试" : "Retry"}
            </Button>
          </div>
        )}
      </div>

      {loading && (
        <div className="kb-panel kb-stack" aria-busy="true">
          <Skeleton className="h-5 w-48" />
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
        </div>
      )}

      {!loading && response && (
        <div>
          <div className="kb-status-line">
            <span className="kb-live-dot" aria-hidden="true" />
            <span>
              {zh
                ? `已检索 ${response.results.length} 个相关片段 · 实际模式：${response.modeUsed} · 扫描 ${response.diagnostics.searchedChunks} 个分块`
                : `${response.results.length} passages matched · Mode: ${response.modeUsed} · ${response.diagnostics.searchedChunks} chunks scanned`}
            </span>
          </div>

          {response.degradedReason && (
            <p className="kb-warn-banner" style={{ marginBottom: "12px" }}>
              {response.degradedReason}
            </p>
          )}

          {response.results.length === 0 ? (
            <div className="kb-panel">
              <EmptyState
                dashed
                title={zh ? "未找到匹配的证据片段" : "No matching passages"}
                description={
                  zh
                    ? "请尝试更换关键词，或切换到「上下文增强」模式匹配标题与函数名。"
                    : "Try broader terms or switch to Contextual mode to match titles and symbols."
                }
              />
            </div>
          ) : (
            <div className="kb-stack">
              {response.results.map((hit, i) => (
                <EvidenceCard
                  key={`${hit.collectionId}:${hit.chunkId}`}
                  hit={hit}
                  index={i}
                  defaultExpanded={i === 0}
                  lang={lang}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
