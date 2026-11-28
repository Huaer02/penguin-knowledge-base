import { Component } from "@prismshadow/penguin-core/plugin";
import type { Plugin } from "@prismshadow/penguin-core/plugin";

/**
 * Everything this plugin carries, declared for the plugin library. Data only: the class has no
 * body and the package no runtime entry point; `build` writes this literal into `ifaces.json`.
 */
@Component({
  contributes: {
    "PluginLibraryModule.cards": [
      {
        id: "knowledge-base.card",
        title: "Knowledge Base",
        titleZh: "知识库",
        descriptionZh:
          "Agent 知识库：支持 Markdown、代码文件（保留行号）、网页 URL 与 PDF 多源切分入库，BM25 + 可选向量混合检索、行内版本化引用标注，以及长任务轨迹自动沉淀并提示（可随时撤销或切换为先审后发）。",
        shortDescription:
          "Multi-source ingestion, hybrid BM25 + vector retrieval, inline citations, and automatic Stop-hook knowledge accumulation.",
        shortDescriptionZh: "多源文档切分入库、混合检索、行内引用标注与自动轨迹沉淀。",
        category: "office-productivity",
        icon: "icon.svg",
        preinstall: false,
        quickStart: {
          prompt:
            "Use the knowledge-base Skill to check the current collections and index status in this agent's knowledge base. Ask what files, URLs, or questions I want to work with.",
          promptZh:
            "使用 knowledge-base 技能查看当前 Agent 知识库的集合与索引状态，并询问我想入库哪些资料、网页或想检索什么问题。",
          skills: ["knowledge-base"],
        },
        references: [
          "https://doi.org/10.1561/1500000019",
          "https://doi.org/10.1145/1571941.1571977",
        ],
      },
    ],
    "PluginLibraryModule.workbenches": [
      {
        id: "knowledge-base.workbench",
        name: "knowledge-base",
        path: "workbenches/knowledge-base",
      },
    ],
    "PluginLibraryModule.skills": [
      {
        id: "knowledge-base.skill.knowledge-base",
        name: "knowledge-base",
        path: "skills/knowledge-base",
      },
    ],
    "PluginLibraryModule.hooks": [
      {
        id: "knowledge-base.hooks",
        version: "2026.11.28.2",
        path: "hooks",
        stop: [{ command: "stop.mjs", timeout: 60 }],
      },
    ],
  },
})
export class KnowledgeBasePlugin {}

export default { modules: [KnowledgeBasePlugin] } satisfies Plugin;
