import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import workbenchPkg from "../workbenches/knowledge-base/index.ts";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTrace(records: unknown[]): string {
  return `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("stop hook and kb.mjs CLI integration", () => {
  it("triggers subagent extraction when turns exceed configured threshold and skips below", () => {
    const root = mkTmp("kb-hook-");
    const agentDir = path.join(root, "agents", "agent_a");
    const agentState = path.join(agentDir, "agent_state");
    const skillDir = path.join(agentState, "skills", "knowledge-base");
    const dataDir = path.join(agentDir, "app", "data", "knowledge-base");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: knowledge-base\n---\n");
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({
        accumulation: { enabled: true, turnsThreshold: 2, defaultCollectionId: "default" },
      }),
    );

    const hookScript = path.resolve(import.meta.dirname, "../hooks/stop.mjs");

    // 2 turns -> below threshold (> 2), should emit nothing
    const shortTrace = path.join(root, "short.jsonl");
    fs.writeFileSync(
      shortTrace,
      makeTrace([
        { type: "session_meta", payload: { agent_state: agentState } },
        { type: "model_msg", payload: { type: "text", role: "user", text: "Check config" } },
        { type: "event_msg", payload: { type: "request_end", status: "completed" } },
        { type: "event_msg", payload: { type: "request_end", status: "completed" } },
      ]),
    );
    const shortOut = execFileSync(process.execPath, [hookScript], {
      input: JSON.stringify({ hook: "stop", session_id: "s-1", trace_path: shortTrace }),
      encoding: "utf8",
    });
    expect(shortOut.trim()).toBe("");

    // 3 turns -> exceeds threshold, emits subagent JSON targeting kb.mjs
    const longTrace = path.join(root, "long.jsonl");
    fs.writeFileSync(
      longTrace,
      makeTrace([
        { type: "session_meta", payload: { agent_state: agentState } },
        { type: "model_msg", payload: { type: "text", role: "user", text: "Debug database lock" } },
        { type: "event_msg", payload: { type: "request_end", status: "completed" } },
        { type: "event_msg", payload: { type: "request_end", status: "completed" } },
        {
          type: "model_msg",
          payload: { type: "text", role: "assistant", text: "Set busy_timeout=5000 to avoid SQLITE_BUSY." },
        },
        { type: "event_msg", payload: { type: "request_end", status: "completed" } },
      ]),
    );
    const longOut = execFileSync(process.execPath, [hookScript], {
      input: JSON.stringify({ hook: "stop", session_id: "s-2", trace_path: longTrace }),
      encoding: "utf8",
    });
    const parsed = JSON.parse(longOut) as {
      reason: string;
      output: { turns: number };
      subagent: { prompt: string };
    };
    expect(parsed.output.turns).toBe(3);
    expect(parsed.subagent.prompt).toContain("kb.mjs");
    expect(parsed.subagent.prompt).toContain("propose");
    expect(parsed.subagent.prompt).toContain("busy_timeout=5000");

    // Edge cases: subagent origin turns, failed/aborted turns, [user_steering], [context_summary], and torn tail
    const edgeTrace = path.join(root, "edge.jsonl");
    const validLines = [
      { type: "session_meta", payload: { agent_state: agentState } },
      { type: "model_msg", payload: { type: "text", role: "user", text: "Start real task" } },
      { type: "event_msg", payload: { type: "request_end", status: "completed" } },
      // Failed turn should NOT count
      { type: "event_msg", payload: { type: "request_end", status: "aborted" } },
      // Subagent record should NOT count
      { type: "event_msg", origin: ["child-1"], payload: { type: "request_end", status: "completed" } },
      // [user_steering] must NOT reset the task window
      { type: "model_msg", payload: { type: "text", role: "user", text: "[user_steering]\nKeep going\n[/user_steering]" } },
      { type: "event_msg", payload: { type: "request_end", status: "completed" } },
      // [context_summary] must NOT reset the task window
      { type: "model_msg", payload: { type: "text", role: "user", text: "[context_summary]\nsummary\n[/context_summary]" } },
      { type: "event_msg", payload: { type: "request_end", status: "completed" } },
    ];
    fs.writeFileSync(edgeTrace, `${makeTrace(validLines)}{"torn_json":`);
    const edgeOut = execFileSync(process.execPath, [hookScript], {
      input: JSON.stringify({ hook: "stop", session_id: "s-edge", trace_path: edgeTrace }),
      encoding: "utf8",
    });
    const edgeParsed = JSON.parse(edgeOut) as { output: { turns: number } };
    expect(edgeParsed.output.turns).toBe(3);

    // Disabled accumulation skips even long traces
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({
        accumulation: { enabled: false, turnsThreshold: 1, defaultCollectionId: "default" },
      }),
    );
    const disabledOut = execFileSync(process.execPath, [hookScript], {
      input: JSON.stringify({ hook: "stop", session_id: "s-off", trace_path: edgeTrace }),
      encoding: "utf8",
    });
    expect(disabledOut.trim()).toBe("");
  });

  it("executes kb.mjs CLI commands end-to-end against workbench HTTP handler", async () => {
    const root = mkTmp("kb-cli-");
    const dirs = {
      dataDir: path.join(root, "data"),
      cacheDir: path.join(root, "cache"),
      stateDir: path.join(root, "state"),
    };
    const disposers: Array<() => void> = [];
    const wb = workbenchPkg.modules.Workbench.create({
      use: {
        host: {
          dataPaths: () => dirs,
          socketPath: (n: string) => path.join(dirs.stateDir, n),
        },
      } as never,
      effect: (fn: () => void) => disposers.push(fn),
    });

    const server = http.createServer((req, res) => {
      const prefix = "/api/projects/p1/agents/a1/workbenches/knowledge-base/api";
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (!url.pathname.startsWith(prefix)) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.headers.authorization !== "Bearer test-token") {
        res.writeHead(401);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const rawBytes = Buffer.concat(chunks);
        const ct = String(req.headers["content-type"] ?? "");
        const body =
          ct.includes("application/json") && rawBytes.length > 0
            ? JSON.parse(rawBytes.toString("utf8"))
            : null;
        const query = Object.fromEntries(url.searchParams.entries());
        const resp = await wb.api.main.handle({
          method: req.method ?? "GET",
          path: url.pathname.slice(prefix.length) || "/",
          query,
          headers: Object.fromEntries(
            Object.entries(req.headers).map(([k, v]) => [k, String(v ?? "")]),
          ),
          body,
          ...(rawBytes.length > 0 && body === null ? { bytes: rawBytes } : {}),
        });
        const outHeaders = { "content-type": "application/json", ...resp.headers };
        res.writeHead(resp.status ?? 200, outHeaders);
        res.end(resp.bytes ? Buffer.from(resp.bytes) : JSON.stringify(resp.body ?? null));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const cli = path.resolve(import.meta.dirname, "../skills/knowledge-base/scripts/kb.mjs");
    const sampleFile = path.join(root, "notes.md");
    fs.writeFileSync(sampleFile, "# Runbook\n\nAlways drain connections before restart.\n");

    const env = {
      ...process.env,
      PENGUIN_API_URL: `http://127.0.0.1:${port}`,
      PENGUIN_API_TOKEN: "test-token",
      PENGUIN_PROJECT_ID: "p1",
      PENGUIN_AGENT_ID: "a1",
      PENGUIN_SESSION_ID: "sess-cli",
    };

    try {
      const ingestOut = await execFileAsync(process.execPath, [cli, "ingest", "--file", sampleFile], {
        env,
        encoding: "utf8",
      });
      const ingested = JSON.parse(ingestOut.stdout) as { sourceId: string; versionId: string; chunkCount: number };
      expect(ingested.chunkCount).toBe(1);

      // Re-ingesting the edited file at the same path must keep the same sourceId and bump versionId
      fs.writeFileSync(sampleFile, "# Runbook\n\nAlways drain connections before restart.\nAdded step 2.\n");
      const ingestOut2 = await execFileAsync(process.execPath, [cli, "ingest", "--file", sampleFile], {
        env,
        encoding: "utf8",
      });
      const ingested2 = JSON.parse(ingestOut2.stdout) as { sourceId: string; versionId: string };
      expect(ingested2.sourceId).toBe(ingested.sourceId);
      expect(ingested2.versionId).not.toBe(ingested.versionId);

      const searchOut = await execFileAsync(
        process.execPath,
        [cli, "search", "--query", "drain connections"],
        { env, encoding: "utf8" },
      );
      const searched = JSON.parse(searchOut.stdout) as {
        results: Array<{ chunkId: string; citationUrl: string }>;
      };
      expect(searched.results).toHaveLength(1);
      expect(searched.results[0]!.citationUrl).toContain(
        "/api/projects/p1/agents/a1/workbenches/knowledge-base/ui/index.html?",
      );

      const getOut = await execFileAsync(
        process.execPath,
        [cli, "get", "--collection", "default", "--chunk", searched.results[0]!.chunkId],
        { env, encoding: "utf8" },
      );
      const fetchedChunk = JSON.parse(getOut.stdout) as { text: string; citationUrl: string };
      expect(fetchedChunk.text).toContain("drain connections");
      expect(fetchedChunk.citationUrl).toContain(
        "/api/projects/p1/agents/a1/workbenches/knowledge-base/ui/index.html?",
      );

      const proposeOut = await execFileAsync(
        process.execPath,
        [
          cli,
          "propose",
          "--task-id",
          "t-1",
          "--title",
          "Drain before restart",
          "--conclusion",
          "Graceful shutdown prevents dropped SSE streams.",
          "--conditions",
          "Server upgrades",
          "--evidence",
          "Runbook section 1;;sess-cli observation",
        ],
        { env, encoding: "utf8" },
      );
      const proposed = JSON.parse(proposeOut.stdout) as {
        candidate: { status: string };
        autoPublished: boolean;
      };
      expect(proposed.autoPublished).toBe(true);
      expect(proposed.candidate.status).toBe("auto_published");
    } finally {
      for (const d of disposers) d();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
