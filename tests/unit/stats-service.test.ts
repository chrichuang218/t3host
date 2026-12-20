import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reportToCsv } from "../../src/modules/skill-stats/backend/csv";
import { syncAndBuildReport } from "../../src/modules/skill-stats/backend/service";
import { missingStateTables } from "../../src/modules/skill-stats/backend/statedb";
import type { SkillEvent } from "../../src/modules/skill-stats/shared/types";
import { createMockStateDb } from "../helpers/statedb";

let tmpDir: string;
beforeEach(async () => {
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "t3host-stats-"));
});
afterEach(async () => {
  await fsp.rm(tmpDir, { recursive: true, force: true });
});

describe("syncAndBuildReport", () => {
  it("archives use_skill and invoke_skill even without an input.skill key", async () => {
    const dbPath = path.join(tmpDir, "statev2.sqlite");
    const db = createMockStateDb(dbPath);
    try {
      const item = db.prepare(
        "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      const examples = [
        { toolName: "use_skill", input: { name: "alpha" } },
        { toolName: "invoke_skill", input: { skillName: "beta" } },
        { toolName: "invoke_skill", input: { name: "alpha" } },
        { toolName: "search", input: { name: "use_skill" } },
      ];
      for (const [i, payload] of examples.entries()) {
        item.run(
          `item-${i}`,
          "t",
          "run",
          null,
          "dynamic_tool",
          "2026-12-08T10:00:00Z",
          JSON.stringify(payload),
        );
      }
    } finally {
      db.close();
    }
    const opts = { dbPathOverride: dbPath, dataDir: tmpDir, customSkillRoots: [], legacyArchivePaths: [] };
    const report = await syncAndBuildReport(opts);
    expect(report.skills.map((skill) => skill.name)).toEqual(["alpha", "beta"]);
    expect(report.summary.autoCount).toBe(2);
    expect((await syncAndBuildReport(opts)).summary.archiveTotal).toBe(2);
  });

  it("dedupes per-run reads, merges manual+tool, keeps deleted threads and guards CSV", async () => {
    const dbPath = path.join(tmpDir, "statev2.sqlite");
    const dataDir = path.join(tmpDir, "data");
    const skillsDir = path.join(tmpDir, "skills");
    await fsp.mkdir(path.join(skillsDir, "ego-browser"), { recursive: true });
    await fsp.mkdir(path.join(skillsDir, "unused-skill"), { recursive: true });
    await fsp.writeFile(
      path.join(skillsDir, "ego-browser", "SKILL.md"),
      "---\nname: ego-browser\ndescription: Browser\n---\n",
    );
    await fsp.writeFile(
      path.join(skillsDir, "unused-skill", "SKILL.md"),
      "---\nname: unused-skill\ndescription: Unused\n---\n",
    );

    const db = createMockStateDb(dbPath);
    db.prepare(
      "INSERT INTO orchestration_v2_projection_threads (thread_id, title, default_provider, created_at) VALUES (?, ?, ?, ?)",
    ).run("t1", "Thread 1", "antigravity", "2026-12-08T10:00:00.000Z");
    db.prepare(
      "INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id, provider) VALUES (?, ?)",
    ).run("pt1", "antigravity");
    db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)").run(
      "m1",
      "t1",
      "run-1",
      "user",
      "2026-12-08T10:00:01.000Z",
      JSON.stringify({ text: "用 $ego-browser" }),
    );
    const readPayload = JSON.stringify({
      toolName: "Read",
      startedAt: "2026-12-08T10:00:02.000Z",
      input: { Path: path.join(skillsDir, "ego-browser", "SKILL.md") },
    });
    const insertItem = db.prepare(
      "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    insertItem.run("ti1", "t1", "run-1", "pt1", "dynamic_tool", "2026-12-08T10:00:02.000Z", readPayload);
    insertItem.run("ti2", "t1", "run-1", "pt1", "dynamic_tool", "2026-12-08T10:00:03.000Z", readPayload);
    db.prepare(
      "INSERT INTO orchestration_v2_projection_threads (thread_id, title, default_provider, created_at) VALUES (?, ?, ?, ?)",
    ).run("t2", "Thread 2", "codex", "2026-12-08T11:00:00.000Z");
    db.prepare(
      "INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id, provider) VALUES (?, ?)",
    ).run("pt2", "codex");
    insertItem.run(
      "ti3",
      "t2",
      "run-2",
      "pt2",
      "command_execution",
      "2026-12-08T11:00:02.000Z",
      JSON.stringify({
        startedAt: "2026-12-08T11:00:02.000Z",
        input: `Get-Content '${path.join(skillsDir, "ego-browser", "SKILL.md")}'`,
      }),
    );
    db.close();

    expect(missingStateTables(dbPath)).toEqual([]);

    const opts = {
      dataDir,
      dbPathOverride: dbPath,
      customSkillRoots: [{ dir: skillsDir, label: "shared" }],
      legacyArchivePaths: [],
    };
    const r1 = await syncAndBuildReport(opts);
    expect(r1.summary.totalInvocations).toBe(2);
    expect(r1.summary.manualCount).toBe(1);
    expect(r1.summary.autoCount).toBe(1);
    expect(r1.summary.providers.antigravity).toBe(1);
    expect(r1.unusedSkills.map((u) => u.name)).toEqual(["unused-skill"]);
    expect(r1.summary.archivePath).toBe(path.join(dataDir, "modules", "skill-stats", "archive.json"));

    const db2 = new DatabaseSync(dbPath);
    db2.exec("DELETE FROM orchestration_v2_projection_threads WHERE thread_id='t1';");
    db2.exec("DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id='t1';");
    db2.exec("DELETE FROM orchestration_v2_projection_messages WHERE thread_id='t1';");
    db2.close();

    const r2 = await syncAndBuildReport(opts);
    expect(r2.summary.totalInvocations).toBe(2);

    const csv = reportToCsv({ skills: [{ ...r2.skills[0], description: "=SUM(A1:A2)" }], unusedSkills: [] });
    expect(csv).toMatch(/'=SUM/);
    expect(csv.startsWith("﻿")).toBe(true);
  });

  it("reports a missing database without throwing", async () => {
    const r = await syncAndBuildReport({
      dataDir: tmpDir,
      dbPathOverride: path.join(tmpDir, "missing.sqlite"),
      customSkillRoots: [],
      legacyArchivePaths: [],
    });
    expect(r.summary.dbFound).toBe(false);
    expect(r.summary.totalInvocations).toBe(0);
  });

  it("merges legacy ~/.t3-skill-stats archives once and never resurrects them after a rebuild", async () => {
    const legacyPath = path.join(tmpDir, "legacy", "archive.json");
    await fsp.mkdir(path.dirname(legacyPath), { recursive: true });
    const legacyEvent = (key: string, skill: string): SkillEvent => ({
      key,
      skill,
      provider: "codex",
      trigger: "auto",
      evidence: "tool",
      timestamp: "2026-11-01T10:00:00.000Z",
      threadId: "deleted-thread",
      threadTitle: "Old",
      runId: key.split("::")[0],
      sourcePath: "x",
    });
    await fsp.writeFile(
      legacyPath,
      JSON.stringify({
        version: 1,
        events: {
          "r1::alpha": legacyEvent("r1::alpha", "alpha"),
          "r2::beta": legacyEvent("r2::beta", "beta"),
        },
      }),
    );
    const opts = {
      dataDir: path.join(tmpDir, "new"),
      dbPathOverride: path.join(tmpDir, "missing.sqlite"),
      customSkillRoots: [],
      legacyArchivePaths: [legacyPath],
    };
    expect((await syncAndBuildReport(opts)).summary.archiveTotal).toBe(2);
    expect((await syncAndBuildReport(opts)).summary.archiveTotal).toBe(2);
    expect((await syncAndBuildReport({ ...opts, resetArchive: true })).summary.archiveTotal).toBe(0);
    expect((await syncAndBuildReport(opts)).summary.archiveTotal).toBe(0);
  });
});
