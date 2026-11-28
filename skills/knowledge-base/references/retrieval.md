# Hybrid Retrieval & Agentic RAG

- `hybrid` (default): Fuses Okapi BM25 lexical ranking with cosine similarity over stored embedding vectors via Reciprocal Rank Fusion (`k = 60`).
- `lexical`: Fast BM25 over verbatim chunk text (Latin/identifier runs + CJK character tokenization). Always works offline with zero credentials.
- `contextual`: BM25 over `title + heading/symbol + chunk text`, useful when queries name document titles, section headings, or function names absent from the snippet body.
- `semantic`: Pure vector similarity when embeddings are configured and built.

Always inspect `modeUsed` and `degradedReason`. When embedding settings change in the workbench **Settings** dialog, click **Rebuild vectors** to compute vectors for the new model without duplicating document versions.
