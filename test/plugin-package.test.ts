import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readLibraryPackage } from "@prismshadow/penguin-core";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");

describe("plugin package manifest and layout", () => {
  it("passes @prismshadow/penguin-core readLibraryPackage without warnings", () => {
    const pkg = readLibraryPackage(ROOT);
    expect(pkg.name).toBe("knowledge-base");
    expect(pkg.packageName).toBe("@huaer02/knowledge-base");
    expect(pkg.skills.map((s) => s.name)).toEqual(["knowledge-base"]);
    expect(pkg.workbenches.map((w) => w.name)).toEqual(["knowledge-base"]);
    expect(pkg.hooks?.manifest.stop).toEqual([{ command: "stop.mjs", timeout: 60 }]);
    expect(pkg.mcpServers).toEqual([]);
  });

  it("keeps workbench directory clean of forbidden runtime artifacts", () => {
    const wbDir = path.join(ROOT, "workbenches", "knowledge-base");
    const entries = fs.readdirSync(wbDir, { recursive: true }) as string[];
    expect(entries.some((e) => e.includes("node_modules"))).toBe(false);
    expect(entries.some((e) => e.split(path.sep).some((seg) => seg.startsWith(".")))).toBe(false);
    expect(entries.includes("state.json")).toBe(false);
  });

  it("validates skill directory frontmatter and optional @prismshadow/skills", async () => {
    const skillDir = path.join(ROOT, "skills", "knowledge-base");
    const raw = fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf8");
    expect(raw).toMatch(/^---\r?\nname: knowledge-base\r?\ndescription: .+\r?\nversion: \d{4}\.\d{2}\.\d{2}\.\d+\r?\n---/);

    const siblingSkillsDist = path.resolve(
      ROOT,
      "../penguin-harness/packages/skills/dist/index.js",
    );
    if (fs.existsSync(siblingSkillsDist)) {
      const mod = (await import(pathToFileURL(siblingSkillsDist).href)) as {
        validateSkillDir(dir: string): Promise<string[]>;
      };
      expect(await mod.validateSkillDir(skillDir)).toEqual([]);
    }
  });
});
