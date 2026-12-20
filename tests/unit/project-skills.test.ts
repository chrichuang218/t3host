import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSkillStatsModule } from "../../src/modules/skill-stats/backend/index";
import { syncAndBuild } from "../../src/modules/skill-stats/backend/service";
import type { ModuleContext } from "../../src/modules/types";
import { createMockStateDb } from "../helpers/statedb";

let root: string;
let home: string;
let dbPath: string;
let dataDir: string;

function writeSkill(dir: string, name: string, description = `${name} description`) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\n`);
  return file;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-proj-skills-"));
  home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);

  const userdata = path.join(home, ".t3", "userdata");
  fs.mkdirSync(userdata, { recursive: true });
  dbPath = path.join(userdata, "statev2.sqlite");
  dataDir = path.join(home, ".t3host");

  writeSkill(path.join(home, ".agents", "skills", "global-skill"), "global-skill");
  writeSkill(path.join(home, ".agents", "skills", "shared-name"), "shared-name", "global copy");
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("project-local skill detection", () => {
  it("recognizes used project skills without polluting global installed or unused counts", async () => {
    const regRepo = path.join(root, "repos", "video-app");
    const manualSkillPath = writeSkill(
      path.join(regRepo, ".claude", "skills", "proj-manual"),
      "proj-manual",
      "Manual project skill",
    );
    writeSkill(path.join(regRepo, ".claude", "skills", "proj-idle"), "proj-idle", "Never used");
    writeSkill(path.join(regRepo, "skills", "shared-name"), "shared-name", "project copy");

    const unregRepo = path.join(root, "repos", "rea-video");
    const unregSkillPath = writeSkill(
      path.join(unregRepo, "skills", "rea-video"),
      "rea-video",
      "Project video pipeline",
    );

    // Disabled Codex plugin whose cached SKILL.md still exists on disk: must stay uninstalled.
    const disabledPluginDir = path.join(home, ".codex", "plugins", "cache", "openai-curated-remote", "sites");
    const disabledPluginSkill = writeSkill(path.join(disabledPluginDir, "1.0.0", "skills", "sites"), "sites");
    fs.writeFileSync(
      path.join(disabledPluginDir, ".codex-remote-plugin-install.json"),
      JSON.stringify({ schema_version: 1, remote_plugin_id: "plugin_connector_1p_disabled" }),
    );
    // Active cloud-synced Codex remote plugin (marker present, not in config.toml):
    // resolved as built-in when used, never added to global installed/unused when unused.
    const activeRemoteDir = path.join(home, ".codex", "plugins", "cache", "openai-curated-remote", "pages");
    const activeRemoteSkill = writeSkill(
      path.join(activeRemoteDir, "1.1.0", "skills", "pages"),
      "pages",
      "Codex cloud pages skill",
    );
    fs.writeFileSync(
      path.join(activeRemoteDir, ".codex-remote-plugin-install.json"),
      JSON.stringify({ schema_version: 1, remote_plugin_id: "plugin_connector_1p_pages" }),
    );
    const unusedRemoteDir = path.join(
      home,
      ".codex",
      "plugins",
      "cache",
      "openai-curated-remote",
      "work-pets",
    );
    writeSkill(path.join(unusedRemoteDir, "1.0.0", "skills", "work-pets"), "work-pets");
    fs.writeFileSync(
      path.join(unusedRemoteDir, ".codex-remote-plugin-install.json"),
      JSON.stringify({ schema_version: 1, remote_plugin_id: "plugin_connector_1p_pets" }),
    );
    fs.writeFileSync(
      path.join(home, ".codex", "config.toml"),
      '[plugins."sites@openai-curated-remote"]\nenabled = false\n',
    );

    const db = createMockStateDb(dbPath);
    try {
      db.exec(`
        CREATE TABLE projection_projects (
          project_id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          workspace_root TEXT NOT NULL,
          deleted_at TEXT
        );
      `);
      db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?, ?)").run("p1", "video-app", regRepo, null);

      const ts = new Date().toISOString();
      db.prepare(
        "INSERT INTO orchestration_v2_projection_threads (thread_id, title, default_provider, created_at) VALUES (?, ?, ?, ?)",
      ).run("t1", "Project thread", "codex", ts);
      // Pure manual mention of a registered project skill (no SKILL.md file_read)
      db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)").run(
        "m1",
        "t1",
        "run-1",
        "user",
        ts,
        JSON.stringify({ text: "Please run $proj-manual on this" }),
      );
      const insertItem = db.prepare(
        "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      // Unregistered project skill via tool file read
      insertItem.run(
        "i1",
        "t1",
        "run-2",
        null,
        "file_read",
        ts,
        JSON.stringify({ path: unregSkillPath, startedAt: ts }),
      );
      // Disabled plugin cache skill via tool file read
      insertItem.run(
        "i2",
        "t1",
        "run-3",
        null,
        "file_read",
        ts,
        JSON.stringify({ path: disabledPluginSkill, startedAt: ts }),
      );
      // Same-named skill installed both globally and in project -> global wins
      insertItem.run(
        "i3",
        "t1",
        "run-4",
        null,
        "dynamic_tool",
        ts,
        JSON.stringify({ toolName: "Skill", input: { skill: "shared-name" }, startedAt: ts }),
      );
      // Active cloud-synced Codex remote plugin via tool file read
      insertItem.run(
        "i4",
        "t1",
        "run-5",
        null,
        "file_read",
        ts,
        JSON.stringify({ path: activeRemoteSkill, startedAt: ts }),
      );
    } finally {
      db.close();
    }

    const { report, installed } = await syncAndBuild({
      dataDir,
      dbPathOverride: dbPath,
      legacyArchivePaths: [],
      options: { range: "all" },
    });

    // Global counts stay strictly global: global-skill + shared-name = 2 (neither proj-manual, proj-idle nor rea-video)
    expect(report.summary.installedCount).toBe(2);
    expect(report.summary.installedBySource).toEqual({ personal: 2, plugin: 0, system: 0 });
    expect(report.unusedSkills.map((u) => u.name)).toEqual(["global-skill"]);

    const byName = new Map(report.skills.map((s) => [s.name, s]));
    expect(byName.get("proj-manual")).toMatchObject({
      installed: true,
      project: true,
      source: "personal",
      installedIn: ["video-app"],
      description: "Manual project skill",
    });
    expect(byName.get("rea-video")).toMatchObject({
      installed: true,
      project: true,
      source: "personal",
      installedIn: ["rea-video"],
      description: "Project video pipeline",
    });
    expect(byName.get("sites")).toMatchObject({
      installed: false,
      project: false,
      source: null,
    });
    expect(byName.get("pages")).toMatchObject({
      installed: true,
      project: false,
      source: "system",
      plugin: "pages@openai-curated-remote",
      installedIn: ["codex-builtin"],
      description: "Codex cloud pages skill",
    });
    expect(byName.get("shared-name")).toMatchObject({
      installed: true,
      project: false,
      description: "global copy",
    });

    // Unused project & remote skills are never added to the installed map.
    expect(installed.has("proj-idle")).toBe(false);
    expect(installed.has("work-pets")).toBe(false);
    expect(installed.get("pages")).toMatchObject({
      source: "system",
      remote: true,
      path: activeRemoteSkill,
    });

    // Module RPC getSkillDetail + openSkillFolder work on project skills even with a cold cache.
    const revealed: string[] = [];
    const mod = createSkillStatsModule({ reveal: (f) => revealed.push(f) });
    const ctx: ModuleContext = { dataDir, dbPath, log: () => {} };

    expect(await mod.methods.openSkillFolder?.handler({ name: "proj-manual" }, ctx)).toEqual({
      opened: true,
    });
    expect(revealed).toEqual([manualSkillPath]);

    const detail = (await mod.methods.getSkillDetail?.handler({ name: "rea-video", range: "all" }, ctx)) as {
      installed: { project?: boolean; path: string; description: string } | null;
    };
    expect(detail.installed).toMatchObject({
      project: true,
      path: unregSkillPath,
      description: "Project video pipeline",
    });

    expect(await mod.methods.openSkillFolder?.handler({ name: "sites" }, ctx)).toEqual({ opened: false });
  });
});
