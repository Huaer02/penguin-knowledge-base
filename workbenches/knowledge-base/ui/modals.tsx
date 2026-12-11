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
  const [rebuilding, setRebuilding] = useState(false);
  const [error, setError] = useState("");
  const [restoreNotice, setRestoreNotice] = useState("");
  const [rebuildSummary, setRebuildSummary] = useState("");
  const restoreInputRef = useRef<HTMLInputElement>(null);
  const wasOpenRef = useRef(false);

  const normalizeEndpoint = (u: string) => {
    const clean = u.trim().replace(/\/+$/, "");
    if (!clean) return "";
    if (
      /\/api\/google(?:\/|$)/i.test(clean) ||
      /generativelanguage\.googleapis\.com/i.test(clean) ||
      /:(batchEmbedContents|embedContent)$/i.test(clean)
    ) {
      return clean
        .replace(/\/v1beta\/models(?:\/[^/]+)?(?::(?:batchEmbedContents|embedContent))?$/i, "")
        .replace(/\/+$/, "");
    }
    return /\/embeddings$/i.test(clean) ? clean : `${clean}/embeddings`;
  };

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current || !config) return;
    wasOpenRef.current = true;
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
    setRestoreNotice("");
    setRebuildSummary("");
  }, [open, config]);

  function handleUrlChange(nextUrl: string) {
    setEmbUrl(nextUrl);
    if (
      config?.embeddings &&
      embKey === "__KEEP__" &&
      normalizeEndpoint(nextUrl) !== normalizeEndpoint(config.embeddings.url)
    ) {
      setEmbKey("");
    }
  }

  async function inheritEnvEmbeddings() {
    setBusy(true);
    setError("");
    try {
      await apiJson("/config", "PUT", { embeddingsMode: "inherit" });
      await onSaved();
      onNotify(zh ? "已恢复继承宿主环境变量配置" : "Inherited host environment embeddings");
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function persistSettings() {
    const hasEmb = Boolean(embUrl.trim() || embModel.trim());
    const unchangedEnv =
      hasEmb &&
      config?.embeddingsSource === "env" &&
      config.embeddings &&
      normalizeEndpoint(embUrl) === normalizeEndpoint(config.embeddings.url) &&
      embModel.trim() === config.embeddings.model &&
      (embDims.trim() ? Number.parseInt(embDims, 10) : undefined) === config.embeddings.dimensions &&
      embKey === "__KEEP__";

    await apiJson("/config", "PUT", {
      ...(unchangedEnv
        ? { embeddingsMode: "inherit" }
        : {
            embeddings: hasEmb
              ? {
                  url: embUrl.trim(),
                  model: embModel.trim(),
                  apiKey: embKey.trim(),
                  ...(embDims.trim() ? { dimensions: Number.parseInt(embDims, 10) } : {}),
                }
              : null,
          }),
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
  }

  async function saveSettings() {
    setBusy(true);
    setError("");
    try {
      await persistSettings();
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
    setRebuilding(true);
    setError("");
    setRebuildSummary("");
    try {
      await persistSettings();
      const res = await apiJson<{
        processed: number;
        updated: number;
        failed: number;
        errors?: Array<{ sourceId: string; title: string; error: string }>;
      }>(`/collections/${encodeURIComponent(activeCollection.id)}/rebuild-vectors`, "POST");
      await onSaved();
      const msg = zh
        ? `向量重建完成：共处理 ${res.processed} 篇，成功 ${res.updated} 篇，失败 ${res.failed} 篇`
        : `Rebuilt vectors: ${res.processed} processed, ${res.updated} updated, ${res.failed} failed`;
      if (res.failed > 0 && res.errors && res.errors.length > 0) {
        setError(`${msg}（${res.errors[0]!.title}: ${res.errors[0]!.error}）`);
      } else {
        setRebuildSummary(msg);
        setRestoreNotice("");
      }
      onNotify(msg);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRebuilding(false);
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
    setRestoreNotice("");
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      const res = await apiJson<{
        restored: {
          collections: number;
          sources: number;
          versions: number;
          candidates: number;
          originals: number;
          needsVectorRebuild: boolean;
        };
      }>("/restore", "POST", parsed);
      await onSaved();
      const summary = zh
        ? `已恢复备份（${res.restored.collections} 个集合、${res.restored.sources} 份资料、${res.restored.versions} 个版本、${res.restored.originals} 份原文件）`
        : `Restored backup (${res.restored.collections} collections, ${res.restored.sources} sources, ${res.restored.originals} originals)`;
      if (res.restored.needsVectorRebuild) {
        const rebuildMsg = zh
          ? `${summary}。备份不包含向量索引，混合检索将先降级为 BM25，请点击「为当前集合重建向量」恢复语义检索。`
          : `${summary}. Backup excludes embedding vectors; click "Rebuild vectors for collection" to restore hybrid search.`;
        setRestoreNotice(rebuildMsg);
        onNotify(rebuildMsg);
      } else {
        onNotify(
          zh
            ? `${summary}（备份不含向量索引，若后续开启向量检索请重建向量）`
            : `${summary} (vectors are excluded; rebuild vectors if embeddings are enabled later)`,
        );
        onClose();
      }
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

        {restoreNotice && (
          <div className="kb-warn-banner" role="status">
            <span>{restoreNotice}</span>
          </div>
        )}

        <h3 className="kb-section-title">
          {zh ? "Embedding 向量模型（可选，留空仅用 BM25）" : "Embeddings (Optional, BM25 fallback)"}
        </h3>
        {config && (
          <p className="kb-muted">
            {config.embeddingsSource === "env"
              ? zh
                ? "当前继承宿主环境变量（KB_EMBEDDINGS_*）；清空下方地址和模型并保存将显式关闭 Embedding 并仅用 BM25。"
                : "Currently inheriting host environment variables (KB_EMBEDDINGS_*); clearing URL and model explicitly disables embeddings (BM25 only)."
              : config.embeddingsSource === "custom"
                ? zh
                  ? "当前使用自定义 Embedding 配置；更改服务地址时需重新输入 API Key。"
                  : "Using custom Embedding configuration; changing the endpoint URL requires re-entering the API key."
                : zh
                  ? "当前已关闭 Embedding（仅使用本地 BM25 检索）。"
                  : "Embeddings disabled (using local BM25 retrieval only)."}
          </p>
        )}
        <Input
          label={zh ? "Endpoint URL（OpenAI /v1 或 Google /api/google）" : "Endpoint URL (OpenAI /v1 or Google /api/google)"}
          value={embUrl}
          onChange={(e) => handleUrlChange(e.target.value)}
          placeholder="https://go.penguin.ooo/api/google"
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
            embKey === "__KEEP__" && config?.embeddings?.hasApiKey
              ? `API Key (${config.embeddings.apiKeyPreview})`
              : "API Key"
          }
          type="password"
          value={embKey}
          onChange={(e) => setEmbKey(e.target.value)}
          placeholder={
            config?.embeddings &&
            normalizeEndpoint(embUrl) !== normalizeEndpoint(config.embeddings.url)
              ? zh
                ? "服务地址已变更，请输入新服务的 API Key"
                : "Endpoint changed; enter API key for new service"
              : "sk-..."
          }
        />
        <div className="kb-row">
          <Button
            variant="secondary"
            size="sm"
            loading={rebuilding}
            disabled={busy || !activeCollection}
            onClick={() => void rebuildVectors()}
          >
            {rebuilding
              ? zh
                ? "正在重建当前集合向量…"
                : "Rebuilding vectors…"
              : zh
                ? "为当前集合重建向量"
                : "Rebuild vectors for collection"}
          </Button>
          {(embUrl || embModel || embKey) && (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                setEmbUrl("");
                setEmbModel("");
                setEmbKey("");
                setEmbDims("");
              }}
            >
              {zh ? "清空（仅用 BM25）" : "Clear (BM25 only)"}
            </Button>
          )}
          {config?.hasEnvEmbeddings && config.embeddingsSource === "disabled" && (
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void inheritEnvEmbeddings()}
            >
              {zh ? "恢复继承环境变量" : "Use host env"}
            </Button>
          )}
        </div>
        {rebuildSummary && (
          <p className="kb-muted" role="status">
            {rebuildSummary}
          </p>
        )}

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
