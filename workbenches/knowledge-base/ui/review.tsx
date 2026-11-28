import { useState } from "react";
import { Badge, Button, EmptyState } from "@prismshadow/penguin-ui";
import { apiJson } from "./api.js";
import type { CandidateRecord } from "./types.js";

const STATUS_BADGE: Record<
  CandidateRecord["status"],
  { tone: "attention" | "done" | "danger" | "info" | "neutral"; zh: string; en: string }
> = {
  auto_published: { tone: "info", zh: "已自动沉淀", en: "Auto-published" },
  pending: { tone: "attention", zh: "待审核", en: "Pending" },
  accepted: { tone: "done", zh: "已审核入库", en: "Accepted" },
  rejected: { tone: "danger", zh: "已拒绝", en: "Rejected" },
  reverted: { tone: "neutral", zh: "已撤销", en: "Reverted" },
};

export function ReviewView({
  collectionId,
  candidates,
  lang,
  onChanged,
  onNotify,
}: {
  collectionId: string;
  candidates: CandidateRecord[];
  lang: "zh" | "en";
  onChanged: () => Promise<void>;
  onNotify: (msg: string) => void;
}) {
  const zh = lang === "zh";
  const [busyId, setBusyId] = useState<string | null>(null);

  async function decide(cand: CandidateRecord, decision: "accept" | "reject") {
    setBusyId(cand.id);
    try {
      await apiJson(
        `/collections/${encodeURIComponent(collectionId)}/candidates/${encodeURIComponent(cand.id)}/review`,
        "POST",
        { decision },
      );
      await onChanged();
      onNotify(
        decision === "accept"
          ? zh
            ? "已接受并发布进知识库检索"
            : "Accepted and published to retrieval"
          : zh
            ? "已拒绝该候选"
            : "Candidate rejected",
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function revert(cand: CandidateRecord) {
    setBusyId(cand.id);
    try {
      await apiJson(
        `/collections/${encodeURIComponent(collectionId)}/candidates/${encodeURIComponent(cand.id)}/revert`,
        "POST",
      );
      await onChanged();
      onNotify(zh ? "已撤销并从知识库移除" : "Reverted and removed from search");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function acknowledgeAll() {
    setBusyId("__ack__");
    try {
      await apiJson(`/collections/${encodeURIComponent(collectionId)}/candidates/ack`, "POST");
      await onChanged();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  const hasUnacked = candidates.some((c) => c.status === "auto_published" && !c.acknowledged);

  if (candidates.length === 0) {
    return (
      <div className="kb-panel">
        <EmptyState
          title={zh ? "暂无沉淀记录" : "No accumulated findings yet"}
          description={
            zh
              ? "长任务结束后 Stop Hook 会自动提炼领域知识直接入库并在此提示；不需要的条目可随时一键撤销。"
              : "Long tasks automatically extract and publish durable findings here with a notice; revert any item anytime."
          }
        />
      </div>
    );
  }

  return (
    <div className="kb-stack">
      {hasUnacked && (
        <div className="kb-row" style={{ justifyContent: "space-between" }}>
          <p className="kb-muted">
            {zh
              ? "以下带「新」标记的经验已自动入库参与检索，无需手动批准。"
              : "New auto-published findings below are already searchable without approval."}
          </p>
          <Button
            variant="secondary"
            size="sm"
            disabled={busyId === "__ack__"}
            onClick={() => void acknowledgeAll()}
          >
            {zh ? "全部标为已读" : "Mark all read"}
          </Button>
        </div>
      )}

      {candidates.map((cand) => {
        const badge = STATUS_BADGE[cand.status];
        const isUnackedNew = cand.status === "auto_published" && !cand.acknowledged;
        return (
          <article key={cand.id} className="kb-panel kb-stack">
            <div className="kb-list-item-row">
              <div>
                <p className="kb-item-title">{cand.title}</p>
                <div className="kb-item-meta">
                  <Badge tone={badge.tone} size="sm">
                    {zh ? badge.zh : badge.en}
                  </Badge>
                  {isUnackedNew && (
                    <Badge tone="attention" size="sm">
                      {zh ? "新沉淀" : "New"}
                    </Badge>
                  )}
                  <span>{new Date(cand.createdAt).toLocaleString()}</span>
                  {cand.sessionId && <span>Session: {cand.sessionId}</span>}
                </div>
              </div>
              <div className="kb-row">
                {cand.status === "pending" && (
                  <>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={busyId === cand.id}
                      onClick={() => void decide(cand, "accept")}
                    >
                      {zh ? "接受入库" : "Accept"}
                    </Button>
                    <Button
                      variant="danger"
                      size="sm"
                      disabled={busyId === cand.id}
                      onClick={() => void decide(cand, "reject")}
                    >
                      {zh ? "拒绝" : "Reject"}
                    </Button>
                  </>
                )}
                {(cand.status === "auto_published" || cand.status === "accepted") && (
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={busyId === cand.id}
                    onClick={() => void revert(cand)}
                  >
                    {zh ? "撤销入库" : "Revert"}
                  </Button>
                )}
              </div>
            </div>
            <div>
              <p className="kb-muted" style={{ fontWeight: 600 }}>
                {zh ? "核心结论" : "Conclusion"}
              </p>
              <p style={{ margin: "4px 0 0" }}>{cand.conclusion}</p>
            </div>
            {cand.conditions && (
              <div>
                <p className="kb-muted" style={{ fontWeight: 600 }}>
                  {zh ? "适用条件" : "Applicable conditions"}
                </p>
                <p style={{ margin: "4px 0 0" }}>{cand.conditions}</p>
              </div>
            )}
            <div>
              <p className="kb-muted" style={{ fontWeight: 600 }}>
                {zh ? "支撑证据" : "Supporting evidence"}
              </p>
              <ul style={{ margin: "4px 0 0", paddingLeft: "18px" }}>
                {cand.evidence.map((ev, i) => (
                  <li key={i} style={{ fontSize: "13px" }}>
                    {ev}
                  </li>
                ))}
              </ul>
            </div>
          </article>
        );
      })}
    </div>
  );
}
