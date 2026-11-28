# Inline Citation Rules

Attach footnote markers directly to supported claims:

```markdown
系统采用两阶段索引构建，词法检索在入库时立即可用，向量索引可按模型独立重建。[^1], [^2]

[^1]: 《知识库架构设计》 · §4 数据合同 · [查看证据](/api/projects/.../workbenches/knowledge-base/ui/index.html?collection=default&chunk=...)
[^2]: `db.ts` · L410-L465 · [查看证据](/api/projects/.../workbenches/knowledge-base/ui/index.html?collection=default&chunk=...)
```

Rules:
- Separate adjacent footnotes with `, ` (`[^1], [^2]`).
- Keep raw UUIDs and internal hashes out of prose; the `citationUrl` preserves exact collection, version, and chunk span.
- Use `kb.mjs get` to verify surrounding context (`contextBefore` / `contextAfter`) before quoting.
- Mark historical (`current: false`) or disabled (`enabled: false`) hits explicitly so they are not presented as current policy.
