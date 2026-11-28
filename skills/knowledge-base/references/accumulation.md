# Continuous Knowledge Accumulation

When a Task exceeds the configured turn threshold (default 30 completed LLM turns), `hooks/stop.mjs` delegates a detached review turn to a background subagent:

1. The subagent receives a condensed excerpt of the last Task window (user prompts, assistant replies, tool calls and clipped tool outputs; thinking blocks omitted).
2. It runs `kb.mjs search` to verify the finding is not already covered.
3. If novel, durable, and backed by concrete session evidence, it submits at most one finding via `kb.mjs propose` into `accumulation.defaultCollectionId` (default `default`).
4. In default `auto` mode, the finding is published immediately into retrieval and flagged with a new-finding notice in the **Knowledge Base → Findings** tab, where the user can inspect or revert it anytime with one click. If switched to `review` mode in **Settings**, findings wait for manual approval before entering search.

Adjust `accumulation.enabled`, `accumulation.mode`, `accumulation.turnsThreshold`, and `accumulation.defaultCollectionId` anytime in the workbench **Settings** dialog.
