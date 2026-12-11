# Knowledge Base Plugin (`@huaer02/knowledge-base`)

Standalone, Agent-owned Knowledge Base plugin for [PenguinHarness](https://github.com/Prism-Shadow/penguin-harness), following the PRFC-0003 `PluginLibraryModule` specification with zero modifications to `penguin-harness` core or server packages.

## Features

- **Multi-source Ingestion & Chunking**:
  - **Markdown / Plain Text / JSON / CSV**: heading-path-aware chunking with intact code fences and verbatim `[start, end]` spans.
  - **Source Code** (`.ts`, `.tsx`, `.js`, `.py`, `.go`, `.rs`, `.java`, `.c`, `.cpp`, `.sql`, etc.): symbol-boundary splitting with 1-based `lineStart` / `lineEnd` and symbol locators.
  - **Web URLs**: SSRF-guarded public `http(s)://` fetching, HTML-to-Markdown normalization, and versioned updates on re-fetch.
  - **PDF**: built-in `node:zlib` PDF text and page-number extractor (with `pdftotext` / Python fallback when available) and `pageStart` / `pageEnd` locators.
  - **Stable File Versioning**: re-uploading or re-ingesting the same local file creates `v2` under the same source while keeping earlier versions readable and downloadable.
- **Hybrid Retrieval & Decoupled Indexing**:
  - Persisted `node:sqlite` storage under `host.dataPaths().dataDir` with separated sources/versions, lexical & contextual BM25 inverted indexes, and optional vector storage.
  - Supports `lexical`, `contextual`, `semantic`, and `hybrid` (Reciprocal Rank Fusion, `k = 60`) with graceful fallback to lexical BM25 when unconfigured.
  - Distinguishes host-inherited `KB_EMBEDDINGS_*` environment settings, custom endpoint settings, and explicit disable (`BM25 only`): disabling embeddings guarantees neither ingestion nor search contacts external embedding endpoints, and changing the endpoint URL requires entering the new service's API key.
  - Independent vector rebuilds on embedding model switch without duplicating document versions.
- **Inline Versioned Citations**:
  - `kb.mjs search` and `kb.mjs get` return `citationUrl` links pointing directly to the Workbench evidence card with verbatim excerpts, `<mark>` surrounding context, original file download, and historical/disabled warnings.
- **Continuous Stop-Hook Accumulation**:
  - `hooks/stop.mjs` triggers when a Task exceeds `turnsThreshold` (default `30`), delegates deduplication and extraction to a background subagent, and in default `auto` mode publishes findings directly into retrieval with a Workbench notice banner, 15s polling Toast, and one-click `revert` (optional `review` mode available in **Settings**).
- **Backup & Restore Scope**:
  - Export and restore JSON snapshots (`format: 2`) from the Workbench **Settings** modal.
  - **Included in backup**: collections, sources, all immutable document versions (current and historical), text chunks, candidates/findings, and preserved original binary files (base64-encoded and SHA-256 verified on restore, so both current and historical originals remain downloadable). Lexical/contextual BM25 indexes are rebuilt automatically on restore.
  - **Excluded from backup**: API keys / model credentials (`config.json`) and pre-computed embedding vectors. When restoring into an instance with embeddings enabled, hybrid search falls back to BM25 until you click **Rebuild vectors for collection** in **Settings**.

## Storage, Subprocesses & Network Scope

- **Storage**: Persists `kb.db` (`node:sqlite`), `originals/` binary snapshots, and `config.json` strictly inside the host-assigned `host.dataPaths().dataDir` (no writes outside the Agent's workbench data folder).
- **Subprocesses**: `hooks/stop.mjs` runs at the Stop hook point and delegates long-task review to a background subagent; `skills/knowledge-base/scripts/kb.mjs` calls the local workbench HTTP API using `PENGUIN_API_URL` / `PENGUIN_API_TOKEN`; PDF extraction uses built-in `node:zlib` first and invokes `pdftotext` or `python3` (`fitz`/`pypdf`) only as optional fallbacks if installed on the host.
- **Network**: Lexical BM25 works offline. Outbound HTTP(S) traffic occurs only when the user explicitly imports a public URL (`ingest-url`, which enforces public IP validation at the socket connection layer across initial requests and redirects) or configures/inherits an external embeddings endpoint (`KB_EMBEDDINGS_*` or custom **Settings**).

## Development & Verification

```bash
pnpm install --ignore-scripts
pnpm run build       # generates ifaces.json via penguin-gen-ifaces
pnpm run typecheck   # tsc --noEmit
pnpm test            # vitest run (20 unit & handler tests)
```

## Install into an Isolated PenguinHarness Instance

```bash
PENGUIN_HOME=/tmp/penguin-kb-test penguin server --port 7365
PENGUIN_HOME=/tmp/penguin-kb-test penguin plugin install --server http://localhost:7365 /path/to/knowledge-base-plugin
```

Install **Knowledge Base** onto an Agent from the **Plugins** page, then open the **Knowledge Base** tab beside chat or from the **App Center**.
