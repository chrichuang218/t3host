import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSkillStatsModule } from "../../src/modules/skill-stats/backend/index";
import { syncArchive } from "../../src/modules/skill-stats/backend/service";
import type { ModuleContext } from "../../src/modules/types";
import { createMockStateDb } from "../helpers/statedb";

let home: string;
let ctx: ModuleContext;
const revealed: string[] = [];
const mod = createSkillStatsModule({ reveal: (file) => revealed.push(file) });
const call = (method: string, params: Record<string, unknown> = {}) => {
  const def = mod.methods[method];
  if (!def) throw new Error(`no method ${method}`);
  return def.handler(params, ctx);
};

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-module-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  revealed.length = 0;
  for (const name of ["used-skill", "dusty-skill"]) {
    const dir = path.join(home, ".codex", "skills", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} demo\n---\n`);
  }
  const dbPath = path.join(home, "statev2.sqlite");
  const db = createMockStateDb(dbPath);
  const ts = new Date().toISOString();
  db.prepare(
    "INSERT INTO orchestration_v2_projection_threads (thread_id, title, default_provider, created_at) VALUES (?, ?, ?, ?)",
  ).run("t1", "Thread", "codex", ts);
  db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "i1",
    "t1",
    "run-1",
    null,
    "dynamic_tool",
    ts,
    JSON.stringify({ toolName: "Skill", input: { skill: "used-skill" }, startedAt: ts }),
  );
  db.close();
  ctx = { dataDir: path.join(home, ".t3host"), dbPath, log: () => {} };
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("skill-stats module", () => {
  it("reveals only skills found by the inventory scan", async () => {
    expect(await call("openSkillFolder", { name: "dusty-skill" })).toEqual({ opened: true });
    expect(revealed).toHaveLength(1);
    expect(revealed[0]).toBe(path.join(home, ".codex", "skills", "dusty-skill", "SKILL.md"));

    for (const name of ["../../etc/passwd", "not-installed", 42]) {
      expect(await call("openSkillFolder", { name })).toEqual({ opened: false });
    }
    expect(revealed).toHaveLength(1);
  });

  it("returns a per-skill detail with its install record", async () => {
    const detail = (await call("getSkillDetail", { name: "used-skill", range: "all" })) as {
      report: { summary: { totalInvocations: number }; filters: { skill: string | null } };
      installed: { name: string } | null;
    };
    expect(detail.report.filters.skill).toBe("used-skill");
    expect(detail.report.summary.totalInvocations).toBe(1);
    expect(detail.installed?.name).toBe("used-skill");
    await expect(call("getSkillDetail", {})).rejects.toThrow(/required/);
  });

  it("saves exports under the data directory and reveals the file", async () => {
    const out = (await call("saveExport", { format: "csv", range: "all" })) as {
      path: string;
      filename: string;
    };
    expect(path.dirname(out.path)).toBe(path.join(ctx.dataDir, "exports"));
    expect(out.filename).toMatch(/\.csv$/);
    expect(fs.readFileSync(out.path, "utf8")).toContain("used-skill");
    expect(revealed).toEqual([out.path]);
  });

  it("reuses one synced snapshot across filter, detail and export queries until forceRefresh or rebuild", async () => {
    const syncSpy = vi.fn(syncArchive);
    const cachedMod = createSkillStatsModule({ sync: syncSpy, reveal: () => {} });
    const run = (method: string, params: Record<string, unknown> = {}) => {
      const def = cachedMod.methods[method];
      if (!def) throw new Error(`no method ${method}`);
      return def.handler(params, ctx);
    };

    await expect(run("prewarm")).resolves.toBeNull();
    await run("getReport", { range: "30d" });
    const first = (await run("getReport", { range: "today" })) as { summary: { lastSyncedAt: string } };
    await run("getReport", { range: "all", provider: "codex", query: "used" });
    await run("getSkillDetail", { name: "used-skill", range: "7d" });
    await run("exportData", { format: "json", range: "30d" });
    expect(syncSpy).toHaveBeenCalledTimes(1);

    await new Promise((resolve) => setTimeout(resolve, 15));
    const refreshed = (await run("getReport", { range: "30d", forceRefresh: true })) as {
      summary: { lastSyncedAt: string };
    };
    expect(syncSpy).toHaveBeenCalledTimes(2);
    expect(refreshed.summary.lastSyncedAt > first.summary.lastSyncedAt).toBe(true);

    await run("rebuildArchive", { range: "30d" });
    expect(syncSpy).toHaveBeenCalledTimes(3);
  });

  it("shares simultaneous refreshes and queues a rebuild behind them", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sync = vi.fn(async (opts: Parameters<typeof syncArchive>[0]) => {
      await gate;
      return syncArchive(opts);
    });
    const { getReport, rebuildArchive } = createSkillStatsModule({ sync }).methods;
    const first = getReport.handler({ forceRefresh: true }, ctx);
    const second = getReport.handler({ forceRefresh: true, range: "7d" }, ctx);
    const rebuild = rebuildArchive.handler({}, ctx);
    const after = getReport.handler({}, ctx);
    expect(sync).toHaveBeenCalledTimes(1);
    release();
    const [, , rebuilt, latest] = await Promise.all([first, second, rebuild, after]);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(sync.mock.calls[1][0]?.resetArchive).toBe(true);
    expect(latest).toEqual(rebuilt);
  });

  it("rejects only the calling RPC when a sync fails, without an unhandled rejection, and retries next time", async () => {
    let fail = true;
    const syncSpy = vi.fn(async (opts: Parameters<typeof syncArchive>[0]) => {
      if (fail) throw new Error("EBUSY: archive is locked");
      return syncArchive(opts);
    });
    const failingMod = createSkillStatsModule({ sync: syncSpy, reveal: () => {} });
    const getReport = failingMod.methods.getReport;
    if (!getReport) throw new Error("no getReport");

    await expect(
      Promise.all([getReport.handler({ range: "30d" }, ctx), getReport.handler({ range: "7d" }, ctx)]),
    ).rejects.toThrow("EBUSY");
    // Vitest fails the run on an unhandled rejection; give one a chance to surface.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(syncSpy).toHaveBeenCalledTimes(1);

    fail = false;
    await expect(getReport.handler({ range: "30d" }, ctx)).resolves.toHaveProperty("summary");
    expect(syncSpy).toHaveBeenCalledTimes(2);
  });
});
