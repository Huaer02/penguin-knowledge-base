# Multi-source Ingestion

1. **Markdown & Plain Text**: Heading-aware chunking (`headingPath[]`), fenced code blocks kept intact, verbatim `[start, end]` character offsets preserved.
2. **Source Code** (`.ts`, `.tsx`, `.js`, `.py`, `.go`, `.rs`, `.java`, `.c`, `.cpp`, `.sql`, etc.): Split at top-level symbol boundaries (`function`, `class`, `interface`, `def`, `func`, `fn`, `impl`, `struct`), tracking 1-based `lineStart`, `lineEnd`, and symbol names in `locator`.
3. **Web URLs**: Public `http://` and `https://` pages only (private/loopback hosts blocked). HTML is cleaned into structured Markdown preserving headings and `<pre><code>` blocks. Re-ingesting the same URL compares the content hash and creates a new immutable version only when changed.
4. **PDF**: Extracts text page-by-page with `pageStart`/`pageEnd` locators (max 25 MB, 500 pages, 2,000,000 chars). Scanned image-only PDFs require OCR before ingestion.

Text indexing commits atomically so documents are immediately searchable; vector embeddings are built separately without blocking lexical availability. Re-ingesting the same local file (`kb.mjs ingest --file`) or same `--source` URI creates a new immutable version (`v2`) under the same source while keeping earlier versions readable by their historical `chunkId`.
