---
name: knowledge-base
description: Ingest multi-source documents (Markdown, code, web URLs, PDF), run hybrid BM25 + vector retrieval with Agentic RAG follow-ups, cite verbatim inline evidence, and accumulate durable task findings into the agent knowledge base.
version: 2026.11.28.3
---

# Knowledge Base

This Agent owns a private knowledge base hosted by its **Knowledge Base** workbench (`<agent_state>/../app/data/knowledge-base/`). Operate on it only through `scripts/kb.mjs` beside this Skill (never edit `kb.db` directly).

## Before you start

- If the user only names this Skill, run `node "<skill_dir>/scripts/kb.mjs" collections` and ask which files, URLs, or questions they want to work with.
- Locate `scripts/kb.mjs` inside this Skill directory (`<agent_state>/skills/knowledge-base/scripts/kb.mjs`) and run it with `node`. It reads `PENGUIN_API_URL`, `PENGUIN_API_TOKEN`, `PENGUIN_PROJECT_ID`, and `PENGUIN_AGENT_ID` from the session environment automatically.
- If `kb.mjs` fails because network isolation (`network: none`) blocks localhost access, report the limitation clearly instead of fabricating results.

## Multi-source ingestion

Choose the matching subcommand:

- **Local files** (Markdown, plain text, JSON/CSV, source code with automatic line-number locators, or PDF with page locators):
  `node "<skill_dir>/scripts/kb.mjs" ingest --file "<path>" [--collection default]`
- **Web URLs** (fetches HTML/text, converts to clean Markdown, preserves source URL):
  `node "<skill_dir>/scripts/kb.mjs" ingest-url --url "https://..." [--collection default]`
- **Inline text or fetched excerpts**:
  `node "<skill_dir>/scripts/kb.mjs" ingest-text --source "<uri>" --title "<title>" --text "<text>" [--kind markdown|code|text] [--collection default]`

Read [references/ingestion.md](references/ingestion.md) for version conflict rules, update semantics, and supported formats.

## Hybrid retrieval & Agentic RAG

- Search with `node "<skill_dir>/scripts/kb.mjs" search --query "<query>" [--collections default] [--mode hybrid|lexical|semantic|contextual] [--top-k 8]`.
- Check `modeUsed` and `degradedReason` in the JSON output: when no embedding model is configured, retrieval cleanly falls back to lexical BM25. Use `contextual` when querying by document titles, headings, or code symbol names.
- Expand high-value hits before quoting with `node "<skill_dir>/scripts/kb.mjs" get --collection "<id>" --chunk "<chunkId>" --window 600`.
- For multi-part or cross-document questions, decompose into follow-up queries using terms discovered in initial hits until evidence is complete or you can explicitly report what is missing from the knowledge base.

Read [references/retrieval.md](references/retrieval.md) for ranking and fallback details.

## Inline citations

For every claim backed by retrieved knowledge:

1. Attach an inline Markdown footnote separated by comma and space: `[^1], [^2]` (never `[^1][^2]`).
2. Reuse the same number for the same `(collectionId, chunkId)`.
3. At the end of the answer, write a concise footnote list with the exact `citationUrl` returned by `search`/`get`, plus section, page, or line locator when present:
   `[^1]: 《Title》 · Page 3 / L12-L48 / §Heading · [查看证据](RETURNED_CITATION_URL)`
4. Never fabricate hosts, page numbers, line numbers, or `citationUrl`s. If `current=false` or `enabled=false`, label the evidence explicitly as historical or disabled.

Read [references/citations.md](references/citations.md) for full examples.

## Continuous accumulation

- Autonomous task findings must go through `propose`, never direct `ingest`:
  `node "<skill_dir>/scripts/kb.mjs" propose --task-id "<id>" --title "<title>" --conclusion "<conclusion>" --conditions "<conditions>" --evidence "<ref1;;ref2>" [--collection default]`
- Always `search` first to avoid duplicates. By default (`mode: "auto"`), `propose` publishes the finding immediately so it is searchable right away, records it in the **Findings** tab with an unread notice, and lets the user revert it anytime; if `mode: "review"` is configured, it waits in the pending queue.
- Whenever you propose a finding in a user-facing turn, clearly notify the user of its title and whether it was auto-published (with a note that it can be viewed/reverted in the **Knowledge Base → Findings** tab) or queued for review.

Read [references/accumulation.md](references/accumulation.md) for review and Stop-hook rules.
