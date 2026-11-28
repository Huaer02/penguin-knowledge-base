import { useEffect, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import { Button, Input, Modal, Segmented, Select, Switch, Textarea } from "@prismshadow/penguin-ui";
import { apiJson, apiUpload } from "./api.js";
import type { CollectionRecord, PublicKbConfig } from "./types.js";

export function ImportModal({
  open,
  collectionId,
  lang,
  onClose,
  onDone,
  onCollectionCreated,
  onNotify,
}: {
  open: boolean;
  collectionId: string;
  lang: "zh" | "en";
  onClose: () => void;
  onDone: () => Promise<void>;
  onCollectionCreated: (colId: string) => void;
  onNotify: (msg: string) => void;
}) {
  const zh = lang === "zh";
  const [mode, setMode] = useState<"file" | "url" | "text" | "collection">("file");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [progress, setProgress] = useState("");
  const [webUrl, setWebUrl] = useState("");
  const [webTitle, setWebTitle] = useState("");
  const [textTitle, setTextTitle] = useState("");
  const [textSource, setTextSource] = useState("");
  const [textBody, setTextBody] = useState("");
  const [textKind, setTextKind] = useState<"markdown" | "code" | "text">("markdown");
  const [colName, setColName] = useState("");
  const [colDesc, setColDesc] = useState("");

  async function handleFilesUpload() {
    if (files.length === 0) return;
    setBusy(true);
    setError("");
    let ok = 0;
    const failed: string[] = [];
    for (let i = 0; i < files.length; i += 1) {
      const f = files[i]!;
      setProgress(`${i + 1}/${files.length}: ${f.name}`);
      try {
        await apiUpload(`/collections/${encodeURIComponent(collectionId)}/upload`, f);
        ok += 1;
      } catch (err) {
        failed.push(`${f.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    setBusy(false);
    setProgress("");
    if (ok > 0) await onDone();
    if (failed.length > 0) {
      setError(failed.join(" | "));
    } else {
      setFiles([]);
      onNotify(zh ? `成功导入 ${ok} 份资料` : `Imported ${ok} files`);
      onClose();
    }
  }

  async function handleUrlIngest() {
    if (!webUrl.trim()) return;
    setBusy(true);
    setError("");
    try {
      const res = await apiJson<{ title: string; chunkCount: number }>(
        `/collections/${encodeURIComponent(collectionId)}/ingest-url`,
        "POST",
        { url: webUrl.trim(), ...(webTitle.trim() ? { title: webTitle.trim() } : {}) },
      );
      await onDone();
      setWebUrl("");
      setWebTitle("");
      onNotify(
        zh
          ? `已抓取「${res.title}」（${res.chunkCount} 片段）`
          : `Ingested "${res.title}" (${res.chunkCount} chunks)`,
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleTextIngest() {
    if (!textTitle.trim() || !textBody.trim()) return;
    setBusy(true);
    setError("");
    try {
      const source = textSource.trim() || `note://${Date.now()}`;
      const res = await apiJson<{ chunkCount: number }>(
        `/collections/${encodeURIComponent(collectionId)}/ingest`,
        "POST",
        { source, title: textTitle.trim(), text: textBody, kind: textKind },
      );
      await onDone();
      setTextTitle("");
      setTextSource("");
      setTextBody("");
      onNotify(zh ? `已入库（${res.chunkCount} 片段）` : `Ingested (${res.chunkCount} chunks)`);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateCollection() {
    if (!colName.trim()) return;
    setBusy(true);
    setError("");
    try {
      const res = await apiJson<{ collection: CollectionRecord }>("/collections", "POST", {
        name: colName.trim(),
        description: colDesc.trim(),
      });
      await onDone();
      onCollectionCreated(res.collection.id);
      setColName("");
      setColDesc("");
      onNotify(zh ? `已创建集合「${res.collection.name}」` : `Created "${res.collection.name}"`);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      title={zh ? "导入资料与集合管理" : "Import & New Collection"}
      onClose={() => !busy && onClose()}
      widthClass="sm:max-w-xl"
    >
      <div className="kb-stack">
        <Segmented
          cols={4}
          value={mode}
          onChange={setMode}
          options={[
            { value: "file", label: zh ? "上传文件" : "Files" },
            { value: "url", label: zh ? "网页 URL" : "Web URL" },
            { value: "text", label: zh ? "粘贴文本" : "Text" },
            { value: "collection", label: zh ? "新建集合" : "Collection" },
          ]}
        />

        {error && (
          <div className="kb-error-banner" role="alert">
            <span>{error}</span>
          </div>
        )}

        {mode === "file" && (
          <div className="kb-stack">
            <p className="kb-muted">
              {zh
                ? "支持 Markdown、TXT、JSON/CSV、源代码文件（自动保留函数与行号）及 PDF（保留页码，单文件 ≤ 25 MB）。"
                : "Supports Markdown, TXT, JSON/CSV, source code (with line locators), and PDF (≤ 25 MB)."}
            </p>
            <label className="kb-file-label">
              <input
                type="file"
                multiple
                accept=".md,.markdown,.txt,.json,.csv,.log,.pdf,.ts,.tsx,.js,.jsx,.mjs,.py,.go,.rs,.java,.c,.cpp,.h,.sql,.yaml,.yml,.toml"
                onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
              />
            </label>
            {files.length > 0 && (
              <p className="kb-muted">
                {zh ? `已选 ${files.length} 个文件` : `${files.length} files selected`}
                {progress ? ` · ${progress}` : ""}
              </p>
            )}
            <div className="kb-row" style={{ justifyContent: "flex-end" }}>
              <Button
                variant="primary"
                size="sm"
                loading={busy}
                disabled={busy || files.length === 0}
                onClick={() => void handleFilesUpload()}
              >
                {zh ? "开始切分入库" : "Upload & ingest"}
              </Button>
            </div>
          </div>
        )}

        {mode === "url" && (
          <div className="kb-stack">
            <Input
              label={zh ? "公开网页 URL" : "Public Web URL"}
              value={webUrl}
              onChange={(e) => setWebUrl(e.target.value)}
              placeholder="https://example.com/docs/..."
            />
            <Input
              label={zh ? "显示标题（可选）" : "Title (optional)"}
              value={webTitle}
              onChange={(e) => setWebTitle(e.target.value)}
              placeholder={zh ? "留空则自动提取网页标题" : "Leave blank to use page title"}
            />
            <div className="kb-row" style={{ justifyContent: "flex-end" }}>
              <Button
                variant="primary"
                size="sm"
                loading={busy}
                disabled={busy || !webUrl.trim()}
                onClick={() => void handleUrlIngest()}
              >
                {zh ? "抓取并入库" : "Fetch & ingest"}
              </Button>
            </div>
          </div>
        )}

        {mode === "text" && (
          <div className="kb-stack">
            <div className="kb-row">
              <div className="kb-grow">
                <Input
                  label={zh ? "标题" : "Title"}
                  value={textTitle}
                  onChange={(e) => setTextTitle(e.target.value)}
                />
              </div>
              <div style={{ width: "140px" }}>
                <Select
                  label={zh ? "格式" : "Kind"}
                  value={textKind}
                  onChange={(e) => setTextKind(e.target.value as "markdown" | "code" | "text")}
                >
                  <option value="markdown">Markdown</option>
                  <option value="code">{zh ? "代码" : "Code"}</option>
                  <option value="text">{zh ? "纯文本" : "Plain text"}</option>
                </Select>
              </div>
            </div>
            <Input
              label={zh ? "来源标识（同标识再次导入将更新版本）" : "Source URI (reusing updates version)"}
              value={textSource}
              onChange={(e) => setTextSource(e.target.value)}
              placeholder="docs/guide.md"
            />
            <Textarea
              label={zh ? "正文内容" : "Content"}
              rows={7}
              value={textBody}
              onChange={(e) => setTextBody(e.target.value)}
            />
            <div className="kb-row" style={{ justifyContent: "flex-end" }}>
              <Button
                variant="primary"
                size="sm"
                loading={busy}
                disabled={busy || !textTitle.trim() || !textBody.trim()}
                onClick={() => void handleTextIngest()}
              >
                {zh ? "切分入库" : "Ingest"}
              </Button>
            </div>
          </div>
        )}

        {mode === "collection" && (
          <div className="kb-stack">
            <Input
              label={zh ? "集合名称" : "Collection name"}
              value={colName}
              onChange={(e) => setColName(e.target.value)}
              placeholder={zh ? "例如：项目架构文档" : "e.g. Architecture Docs"}
            />
            <Input
              label={zh ? "说明（可选）" : "Description (optional)"}
              value={colDesc}
              onChange={(e) => setColDesc(e.target.value)}
            />
            <div className="kb-row" style={{ justifyContent: "flex-end" }}>
              <Button
                variant="primary"
                size="sm"
                loading={busy}
                disabled={busy || !colName.trim()}
                onClick={() => void handleCreateCollection()}
              >
                {zh ? "创建集合" : "Create"}
              </Button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

export function SettingsModal({
  open,
  config,
  collections,
  activeCollection,
  lang,
  onClose,
  onSaved,
  onNotify,
}: {
  open: boolean;
  config: PublicKbConfig | null;
  collections: CollectionRecord[];
  activeCollection: CollectionRecord | null;
  lang: "zh" | "en";
  onClose: () => void;
  onSaved: () => Promise<void>;
  onNotify: (msg: string) => void;
}) {
  const zh = lang === "zh";
  const [embUrl, setEmbUrl] = useState("");
  const [embModel, setEmbModel] = useState("");
  const [embKey, setEmbKey] = useState("");
  const [embDims, setEmbDims] = useState("");
  const [targetChars, setTargetChars] = useState("1200");
  const [overlapChars, setOverlapChars] = useState("150");
  const [accEnabled, setAccEnabled] = useState(true);
  const [accMode, setAccMode] = useState<"auto" | "review">("auto");
  const [accTurns, setAccTurns] = useState("30");
  const [accCol, setAccCol] = useState("default");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const restoreInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open || !config) return;
    setEmbUrl(config.embeddings?.url ?? "");
    setEmbModel(config.embeddings?.model ?? "");
    setEmbKey(config.embeddings?.hasApiKey ? "__KEEP__" : "");
    setEmbDims(config.embeddings?.dimensions ? String(config.embeddings.dimensions) : "");
    setTargetChars(String(config.chunking.targetChars));
    setOverlapChars(String(config.chunking.overlapChars));
    setAccEnabled(config.accumulation.enabled);
    setAccMode(config.accumulation.mode);
    setAccTurns(String(config.accumulation.turnsThreshold));
    setAccCol(config.accumulation.defaultCollectionId);
    setError("");
  }, [open, config]);

  async function saveSettings() {
    setBusy(true);
    setError("");
    try {
      const hasEmb = Boolean(embUrl.trim() || embModel.trim());
      await apiJson("/config", "PUT", {
        embeddings: hasEmb
          ? {
              url: embUrl.trim(),
              model: embModel.trim(),
              apiKey: embKey.trim(),
              ...(embDims.trim() ? { dimensions: Number.parseInt(embDims, 10) } : {}),
            }
          : null,
        chunking: {
          targetChars: Number.parseInt(targetChars, 10) || 1200,
          overlapChars: Number.parseInt(overlapChars, 10) || 150,
        },
        accumulation: {
          enabled: accEnabled,
          mode: accMode,
          turnsThreshold: Number.parseInt(accTurns, 10) || 30,
          defaultCollectionId: accCol,
        },
      });
      await onSaved();
      onNotify(zh ? "设置已保存并热生效" : "Settings saved");
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function rebuildVectors() {
    if (!activeCollection) return;
    setBusy(true);
    setError("");
    try {
      const res = await apiJson<{ processed: number; updated: number; failed: number }>(
        `/collections/${encodeURIComponent(activeCollection.id)}/rebuild-vectors`,
        "POST",
      );
      await onSaved();
      onNotify(
        zh
          ? `向量重建完成：更新 ${res.updated} 篇，失败 ${res.failed} 篇`
          : `Rebuilt vectors: ${res.updated} updated, ${res.failed} failed`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function downloadBackup() {
    try {
      const data = await apiJson<unknown>("/backup");
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `kb-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRestoreFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setBusy(true);
    setError("");
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      const res = await apiJson<{
        restored: { collections: number; sources: number; versions: number; candidates: number };
      }>("/restore", "POST", parsed);
      await onSaved();
      onNotify(
        zh
          ? `已恢复备份（${res.restored.collections} 个集合、${res.restored.sources} 份资料、${res.restored.versions} 个版本）`
          : `Restored backup (${res.restored.collections} collections, ${res.restored.sources} sources)`,
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      title={zh ? "知识库设置" : "Knowledge Base Settings"}
      onClose={() => !busy && onClose()}
      widthClass="sm:max-w-xl"
      footer={
        <div className="kb-row" style={{ justifyContent: "space-between", width: "100%" }}>
          <div className="kb-row">
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => void downloadBackup()}>
              {zh ? "导出 JSON 备份" : "Export backup"}
            </Button>
            <input
              ref={restoreInputRef}
              type="file"
              accept=".json,application/json"
              hidden
              onChange={(e) => void handleRestoreFile(e)}
            />
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => restoreInputRef.current?.click()}
            >
              {zh ? "恢复 JSON 备份" : "Restore backup"}
            </Button>
          </div>
          <div className="kb-row">
            <Button variant="secondary" size="sm" disabled={busy} onClick={onClose}>
              {zh ? "取消" : "Cancel"}
            </Button>
            <Button variant="primary" size="sm" loading={busy} onClick={() => void saveSettings()}>
              {zh ? "保存设置" : "Save"}
            </Button>
          </div>
        </div>
      }
    >
      <div className="kb-stack">
        {error && (
          <div className="kb-error-banner" role="alert">
            <span>{error}</span>
          </div>
        )}

        <h3 className="kb-section-title">
          {zh ? "Embedding 向量模型（可选，留空仅用 BM25）" : "Embeddings (Optional, BM25 fallback)"}
        </h3>
        <Input
          label="Endpoint URL (OpenAI-compatible)"
          value={embUrl}
          onChange={(e) => setEmbUrl(e.target.value)}
          placeholder="https://api.openai.com/v1"
        />
        <div className="kb-row">
          <div className="kb-grow">
            <Input
              label="Model"
              value={embModel}
              onChange={(e) => setEmbModel(e.target.value)}
              placeholder="text-embedding-3-small"
            />
          </div>
          <div style={{ width: "120px" }}>
            <Input
              label={zh ? "维度" : "Dimensions"}
              value={embDims}
              onChange={(e) => setEmbDims(e.target.value)}
              placeholder="1536"
            />
          </div>
        </div>
        <Input
          label={
            config?.embeddings?.hasApiKey
              ? `API Key (${config.embeddings.apiKeyPreview})`
              : "API Key"
          }
          type="password"
          value={embKey}
          onChange={(e) => setEmbKey(e.target.value)}
          placeholder="sk-..."
        />
        <div className="kb-row">
          <Button variant="secondary" size="sm" disabled={busy || !activeCollection} onClick={() => void rebuildVectors()}>
            {zh ? "为当前集合重建向量" : "Rebuild vectors for collection"}
          </Button>
        </div>

        <hr className="kb-divider" />
        <h3 className="kb-section-title">{zh ? "切分与轨迹自动沉淀" : "Chunking & Stop-Hook Accumulation"}</h3>
        <div className="kb-row">
          <div className="kb-grow">
            <Input
              label={zh ? "分块字符目标" : "Target chunk chars"}
              value={targetChars}
              onChange={(e) => setTargetChars(e.target.value)}
            />
          </div>
          <div className="kb-grow">
            <Input
              label={zh ? "重叠字符数" : "Overlap chars"}
              value={overlapChars}
              onChange={(e) => setOverlapChars(e.target.value)}
            />
          </div>
        </div>

        <div className="kb-row" style={{ justifyContent: "space-between" }}>
          <span style={{ fontSize: "13px" }}>
            {zh ? "启用长任务自动提炼领域知识" : "Enable Stop-hook finding extraction"}
          </span>
          <Switch checked={accEnabled} onChange={setAccEnabled} />
        </div>
        <Select
          label={zh ? "沉淀方式" : "Accumulation mode"}
          value={accMode}
          onChange={(e) => setAccMode(e.target.value === "review" ? "review" : "auto")}
        >
          <option value="auto">
            {zh ? "自动沉淀入库并提示（默认，支持随时撤销）" : "Auto-publish with notice (default, revertible)"}
          </option>
          <option value="review">
            {zh ? "进入待审核队列，人工同意后才入库" : "Require human review before publishing"}
          </option>
        </Select>
        <div className="kb-row">
          <div style={{ width: "140px" }}>
            <Input
              label={zh ? "触发轮次阈值" : "Turns threshold"}
              value={accTurns}
              onChange={(e) => setAccTurns(e.target.value)}
            />
          </div>
          <div className="kb-grow">
            <Select
              label={zh ? "默认沉淀目标集合" : "Default target collection"}
              value={accCol}
              onChange={(e) => setAccCol(e.target.value)}
            >
              {collections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </div>
        </div>
      </div>
    </Modal>
  );
}
