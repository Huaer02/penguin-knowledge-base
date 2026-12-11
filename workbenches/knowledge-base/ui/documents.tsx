import { useState } from "react";
import { Badge, Button, EmptyState, Modal, SearchInput, Switch } from "@prismshadow/penguin-ui";
import { apiJson } from "./api.js";
import type { SourceDetail, SourceSummary } from "./types.js";

const VECTOR_TONE: Record<
  SourceSummary["vectorStatus"],
  { tone: "done" | "neutral" | "attention" | "danger"; zh: string; en: string }
> = {
  ready: { tone: "done", zh: "向量就绪", en: "Vectors ready" },
  none: { tone: "neutral", zh: "仅词法索引", en: "Lexical only" },
  stale: { tone: "attention", zh: "向量待更新", en: "Vectors stale" },
  failed: { tone: "danger", zh: "向量失败", en: "Vector failed" },
};

export function DocumentsView({
  collectionId,
  sources,
  lang,
  onOpenImport,
  onLoadSample,
  onChanged,
  onNotify,
}: {
  collectionId: string;
  sources: SourceSummary[];
  lang: "zh" | "en";
  onOpenImport: () => void;
  onLoadSample: () => void;
  onChanged: () => Promise<void>;
  onNotify: (msg: string) => void;
}) {
  const zh = lang === "zh";
  const [filter, setFilter] = useState("");
  const [detail, setDetail] = useState<SourceDetail | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<SourceSummary | null>(null);

  const visible = sources.filter((s) => {
    const q = filter.trim().toLowerCase();
    if (!q) return true;
    return (
      s.title.toLowerCase().includes(q) ||
      s.source.toLowerCase().includes(q) ||
      s.kind.toLowerCase().includes(q)
    );
  });

  async function toggleEnabled(src: SourceSummary, next: boolean) {
    setBusyId(src.sourceId);
    try {
      await apiJson(
        `/collections/${encodeURIComponent(collectionId)}/sources/${encodeURIComponent(src.sourceId)}`,
        "PUT",
        { enabled: next },
      );
      await onChanged();
      onNotify(
        next ? (zh ? "已启用资料检索" : "Source enabled") : zh ? "已停用资料检索" : "Source disabled",
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function openDetail(src: SourceSummary) {
    setBusyId(src.sourceId);
    try {
      const data = await apiJson<SourceDetail>(
        `/collections/${encodeURIComponent(collectionId)}/sources/${encodeURIComponent(src.sourceId)}`,
      );
      setDetail(data);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function deleteDoc(src: SourceSummary) {
    setBusyId(src.sourceId);
    try {
      await apiJson(
        `/collections/${encodeURIComponent(collectionId)}/sources/${encodeURIComponent(src.sourceId)}`,
        "DELETE",
      );
      setConfirmDelete(null);
      setDetail(null);
      await onChanged();
      onNotify(zh ? "已删除资料" : "Source deleted");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  if (sources.length === 0) {
    return (
      <div className="kb-panel">
        <EmptyState
          title={zh ? "当前集合还没有资料" : "No documents in this collection"}
          description={
            zh
              ? "支持上传 PDF / Markdown / 代码文件、抓取网页 URL，或一键导入 12 篇 GDPEvo 样例。"
              : "Upload PDF, Markdown, or code files, fetch a web URL, or load the 12-doc GDPEvo sample."
          }
          action={
            <div className="kb-row" style={{ justifyContent: "center" }}>
              <Button variant="primary" size="md" onClick={onOpenImport}>
                {zh ? "导入资料" : "Import documents"}
              </Button>
              <Button variant="secondary" size="md" onClick={onLoadSample}>
                {zh ? "导入 GDPEvo 样例" : "Try GDPEvo sample"}
              </Button>
            </div>
          }
        />
      </div>
    );
  }

  return (
    <div className="kb-stack">
      <div className="kb-row">
        <div className="kb-grow">
          <SearchInput
            value={filter}
            onChange={setFilter}
            placeholder={zh ? "筛选标题、来源路径或类型…" : "Filter by title, source, or kind…"}
            aria-label={zh ? "筛选资料" : "Filter documents"}
          />
        </div>
        <Button variant="primary" size="sm" onClick={onOpenImport}>
          {zh ? "添加资料" : "Add documents"}
        </Button>
      </div>

      <section className="kb-panel" aria-label={zh ? "资料列表" : "Document list"}>
        {visible.length === 0 ? (
          <EmptyState
            dashed
            title={zh ? "没有匹配的资料" : "No matching documents"}
          />
        ) : (
          <ul className="kb-list">
            {visible.map((src) => {
              const vec = VECTOR_TONE[src.vectorStatus];
              return (
                <li key={src.sourceId} className="kb-list-item">
                  <div className="kb-list-item-row">
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <p className="kb-item-title">{src.title}</p>
                      <div className="kb-item-meta">
                        <Badge tone="neutral" size="sm">
                          {src.kind}
                        </Badge>
                        <span>
                          {src.chunkCount} {zh ? "个片段" : "chunks"}
                        </span>
                        <Badge tone={vec.tone} size="sm" tooltip={src.vectorError ?? undefined}>
                          {zh ? vec.zh : vec.en}
                        </Badge>
                        {!src.enabled && (
                          <Badge tone="danger" size="sm">
                            {zh ? "已停用" : "Disabled"}
                          </Badge>
                        )}
                      </div>
                    </div>
                    <div className="kb-row">
                      <Switch
                        checked={src.enabled}
                        disabled={busyId === src.sourceId}
                        aria-label={zh ? `启用 ${src.title}` : `Enable ${src.title}`}
                        onChange={(next) => void toggleEnabled(src, next)}
                      />
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busyId === src.sourceId}
                        onClick={() => void openDetail(src)}
                      >
                        {zh ? "详情" : "Details"}
                      </Button>
                      <Button
                        variant="danger"
                        size="sm"
                        disabled={busyId === src.sourceId}
                        onClick={() => setConfirmDelete(src)}
                      >
                        {zh ? "删除" : "Delete"}
                      </Button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <Modal
        open={detail !== null}
        title={detail?.source.title ?? ""}
        onClose={() => setDetail(null)}
        widthClass="sm:max-w-2xl"
      >
        {detail && (
          <div className="kb-stack">
            <div className="kb-row">
              <Badge tone="neutral" size="sm">
                {detail.source.kind}
              </Badge>
              <Badge tone={VECTOR_TONE[detail.source.vectorStatus].tone} size="sm">
                {zh ? VECTOR_TONE[detail.source.vectorStatus].zh : VECTOR_TONE[detail.source.vectorStatus].en}
              </Badge>
              {detail.source.originalHash && (
                <a
                  className="kb-link"
                  href={`../api/collections/${encodeURIComponent(collectionId)}/files/${detail.source.originalHash}`}
                  download
                >
                  {zh ? "下载原文件" : "Download original"}
                </a>
              )}
              {/^https?:\/\//i.test(detail.source.source) && (
                <a className="kb-link" href={detail.source.source} target="_blank" rel="noreferrer">
                  {zh ? "打开原网页 ↗" : "Open URL ↗"}
                </a>
              )}
            </div>
            {detail.source.vectorError && (
              <p className="kb-warn-banner">{detail.source.vectorError}</p>
            )}
            <p className="kb-muted">
              {zh ? "来源：" : "Source: "}
              {detail.source.source}
            </p>
            <hr className="kb-divider" />
            <h3 className="kb-section-title">
              {zh ? `版本历史 (${detail.versions.length})` : `Versions (${detail.versions.length})`}
            </h3>
            <div className="kb-stack">
              {detail.versions.map((ver) => (
                <details key={ver.versionId} open={ver.current}>
                  <summary style={{ cursor: "pointer", fontSize: "13px" }}>
                    {ver.current ? (zh ? "当前版本" : "Current") : zh ? "历史版本" : "Historical"} ·{" "}
                    {ver.chunkCount} {zh ? "片段" : "chunks"} ·{" "}
                    {new Date(ver.createdAt).toLocaleString()}
                  </summary>
                  {ver.originalHash && (
                    <div style={{ marginTop: "6px" }}>
                      <a
                        className="kb-link"
                        href={`../api/collections/${encodeURIComponent(collectionId)}/files/${ver.originalHash}`}
                        download
                      >
                        {zh ? "下载该版本原文件" : "Download version original"}
                      </a>
                    </div>
                  )}
                  {ver.text && <pre className="kb-excerpt">{ver.text}</pre>}
                </details>
              ))}
            </div>
          </div>
        )}
      </Modal>

      <Modal
        open={confirmDelete !== null}
        title={zh ? "确认删除资料" : "Confirm delete source"}
        onClose={() => setConfirmDelete(null)}
        footer={
          <div className="kb-row" style={{ justifyContent: "flex-end" }}>
            <Button variant="secondary" size="sm" onClick={() => setConfirmDelete(null)}>
              {zh ? "取消" : "Cancel"}
            </Button>
            <Button
              variant="danger"
              size="sm"
              disabled={!confirmDelete || busyId === confirmDelete.sourceId}
              onClick={() => confirmDelete && void deleteDoc(confirmDelete)}
            >
              {zh ? "彻底删除" : "Delete permanently"}
            </Button>
          </div>
        }
      >
        <p className="kb-muted">
          {zh
            ? `将删除「${confirmDelete?.title ?? ""}」的全部版本与检索索引，历史引用将立即失效。`
            : `Delete "${confirmDelete?.title ?? ""}" and all of its versions and indexes. Citations will become invalid.`}
        </p>
      </Modal>
    </div>
  );
}
