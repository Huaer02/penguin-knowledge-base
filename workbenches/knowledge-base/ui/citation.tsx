import { useState } from "react";
import { Badge, Button } from "@prismshadow/penguin-ui";
import { apiJson, formatLocator } from "./api.js";
import type { EvidenceHit } from "./types.js";

export function EvidenceCard({
  hit,
  index,
  defaultExpanded = false,
  lang,
}: {
  hit: EvidenceHit;
  index?: number;
  defaultExpanded?: boolean;
  lang: "zh" | "en";
}) {
  const zh = lang === "zh";
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [context, setContext] = useState<{
    before: string;
    passage: string;
    after: string;
  } | null>(
    hit.contextBefore !== undefined || hit.contextAfter !== undefined
      ? {
          before: hit.contextBefore ?? "",
          passage: hit.text,
          after: hit.contextAfter ?? "",
        }
      : null,
  );
  const [showContext, setShowContext] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const locText = formatLocator(hit);

  async function toggleContext() {
    if (context) {
      setShowContext((v) => !v);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const full = await apiJson<EvidenceHit>(
        `/collections/${encodeURIComponent(hit.collectionId)}/chunks/${encodeURIComponent(hit.chunkId)}?window=600`,
      );
      setContext({
        before: full.contextBefore ?? "",
        passage: full.text,
        after: full.contextAfter ?? "",
      });
      setShowContext(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="kb-accordion-card">
      <button
        type="button"
        className="kb-accordion-trigger"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <div className="kb-accordion-head">
          {index !== undefined && <span className="kb-hit-num">{index + 1}</span>}
          <div style={{ minWidth: 0 }}>
            <p className="kb-item-title">{hit.title}</p>
            <div className="kb-item-meta">
              <Badge tone="neutral" size="sm">
                {hit.kind}
              </Badge>
              {locText && <span>{locText}</span>}
              {!hit.current && (
                <Badge tone="attention" size="sm">
                  {zh ? "历史版本" : "Historical"}
                </Badge>
              )}
              {!hit.enabled && (
                <Badge tone="danger" size="sm">
                  {zh ? "已停用" : "Disabled"}
                </Badge>
              )}
            </div>
          </div>
        </div>
        <span aria-hidden="true" style={{ fontSize: "16px", color: "var(--ui-fg-muted)" }}>
          {expanded ? "−" : "+"}
        </span>
      </button>

      {expanded && (
        <div className="kb-accordion-body">
          {(!hit.current || !hit.enabled) && (
            <p className="kb-warn-banner">
              {zh
                ? "这是所引用的历史或已停用快照，内容可能已过期，请核对当前版本。"
                : "This is a preserved historical or disabled snapshot; verify against current sources."}
            </p>
          )}
          <pre className="kb-excerpt">{hit.text}</pre>
          <div className="kb-row">
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void toggleContext()}
            >
              {busy
                ? zh
                  ? "加载上下文…"
                  : "Loading…"
                : showContext
                  ? zh
                    ? "收起上下文"
                    : "Hide context"
                  : zh
                    ? "查看同版本上下文"
                    : "View surrounding context"}
            </Button>
            {/^https?:\/\//i.test(hit.source) && (
              <a className="kb-link" href={hit.source} target="_blank" rel="noreferrer">
                {zh ? "打开来源网页 ↗" : "Open source URL ↗"}
              </a>
            )}
            {hit.originalHash && (
              <a
                className="kb-link"
                href={`../api/collections/${encodeURIComponent(hit.collectionId)}/files/${hit.originalHash}`}
                download
              >
                {zh ? "下载原文件" : "Download original"}
              </a>
            )}
          </div>
          {error && (
            <div className="kb-error-banner" role="alert">
              <span>{error}</span>
            </div>
          )}
          {showContext && context && (
            <pre className="kb-context-box">
              {context.before}
              <mark>{context.passage}</mark>
              {context.after}
            </pre>
          )}
          <details>
            <summary className="kb-muted" style={{ cursor: "pointer" }}>
              {zh ? "溯源与技术详情" : "Provenance details"}
            </summary>
            <dl className="kb-dl">
              <dt>{zh ? "来源" : "Source"}</dt>
              <dd>{hit.source}</dd>
              <dt>{zh ? "集合" : "Collection"}</dt>
              <dd>{hit.collectionId}</dd>
              <dt>{zh ? "版本" : "Version"}</dt>
              <dd>{hit.versionId}</dd>
              <dt>{zh ? "分块" : "Chunk"}</dt>
              <dd>{hit.chunkId}</dd>
              <dt>{zh ? "字符区间" : "Span"}</dt>
              <dd>{hit.span.join(" – ")}</dd>
            </dl>
          </details>
        </div>
      )}
    </article>
  );
}
