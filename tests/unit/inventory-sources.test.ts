import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverInstalledSkills } from "../../src/modules/skill-stats/backend/inventory";

let home: string;

function skill(dir: string, name: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} desc\n---\n`);
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-sources-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);

  skill(path.join(home, ".agents", "skills", "mine"), "mine");
  skill(path.join(home, ".agents", "skills", "dup"), "dup");
  skill(path.join(home, ".codex", "skills", ".system", "imagegen"), "imagegen");

  const codex = path.join(home, ".codex", "plugins", "cache");
  skill(path.join(codex, "openai-bundled", "visualize", "1.0.0", "skills", "visualize"), "visualize");
  skill(path.join(codex, "openai-primary-runtime", "documents", "2", "skills", "pdf"), "pdf");
  skill(
    path.join(codex, "openai-curated-remote", "remotion", "abc123", "skills", "remotion-best"),
    "remotion-best",
  );
  skill(path.join(codex, "openai-curated-remote", "dupper", "1", "skills", "dup"), "dup");
  skill(path.join(codex, "ai-learning-coach", "coach", "skills", "coach-skill"), "coach-skill");

  const claude = path.join(home, ".claude", "plugins", "cache");
  skill(path.join(claude, "guard-market", "guard", "0.2.0", "skills", "guard-skill"), "guard-skill");
  skill(path.join(claude, "guard-market", "guard", "0.1.0", "skills", "old-guard"), "old-guard");
  fs.writeFileSync(path.join(claude, "guard-market", "guard", "0.1.0", ".orphaned_at"), "1765000000000");
  skill(path.join(claude, "gone-market", "gone", "1.0.0", "skills", "gone-skill"), "gone-skill");
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

const userdata = () => path.join(home, ".t3", "userdata");
const discover = () => discoverInstalledSkills({ dbPath: path.join(userdata(), "statev2.sqlite") }).installed;
const sourceOf = (installed: ReturnType<typeof discover>) =>
  Object.fromEntries([...installed.values()].map((s) => [s.name, [s.source, s.plugin]]));

describe("skill sources", () => {
  it("separates personal, plugin and system skills", () => {
    const agy = path.join(userdata(), "providers", "antigravity", "default");
    skill(path.join(agy, "config", "skills", "agy-mine"), "agy-mine");
    skill(path.join(agy, "antigravity-acp", "builtin", "skills", "agy-guide"), "agy-guide");
    fs.writeFileSync(
      path.join(home, ".claude", "plugins", "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          "guard@guard-market": [
            {
              scope: "user",
              installPath: path.join(home, ".claude", "plugins", "cache", "guard-market", "guard", "0.2.0"),
            },
          ],
        },
      }),
    );

    const installed = discover();
    expect(sourceOf(installed)).toEqual({
      mine: ["personal", null],
      // Installed both by hand and through a plugin: the personal copy decides.
      dup: ["personal", null],
      "agy-mine": ["personal", null],
      "remotion-best": ["plugin", "remotion@openai-curated-remote"],
      "coach-skill": ["plugin", "coach@ai-learning-coach"],
      "guard-skill": ["plugin", "guard@guard-market"],
      imagegen: ["system", null],
      "agy-guide": ["system", null],
      visualize: ["system", "visualize@openai-bundled"],
      pdf: ["system", "documents@openai-primary-runtime"],
    });
    // Only plugins listed in installed_plugins.json count; stale cache entries do not.
    expect(installed.has("gone-skill")).toBe(false);
    expect(installed.has("old-guard")).toBe(false);
    expect(installed.get("visualize")?.installedIn).toEqual(["codex-builtin"]);
    expect(installed.get("remotion-best")?.installedIn).toEqual(["codex-plugin"]);
    expect(installed.get("dup")?.installedIn).toEqual(["codex-plugin", "shared"]);
  });

  it("falls back to the Claude plugin cache, skipping orphaned versions", () => {
    const installed = discover();
    expect(installed.get("guard-skill")).toMatchObject({ source: "plugin", plugin: "guard@guard-market" });
    expect(installed.get("gone-skill")).toMatchObject({ source: "plugin", plugin: "gone@gone-market" });
    expect(installed.has("old-guard")).toBe(false);
  });

  it("counts only Codex plugins that config.toml lists as enabled", () => {
    const codex = path.join(home, ".codex", "plugins", "cache");
    skill(
      path.join(codex, "openai-curated-remote", "defense-factory", "1", "skills", "threat-model"),
      "threat-model",
    );
    skill(path.join(codex, "openai-curated-remote", "fake", "1", "skills", "fake-skill"), "fake-skill");
    fs.writeFileSync(
      path.join(home, ".codex", "config.toml"),
      [
        'instructions = """',
        '[plugins."fake@openai-curated-remote"]',
        '"""',
        '[plugins."remotion@openai-curated-remote"]',
        "enabled = true",
        '[plugins."coach@ai-learning-coach"]',
        "enabled = false",
        '[plugins."visualize@openai-bundled"]',
        "enabled = false",
      ].join("\n"),
    );

    const installed = discover();
    expect(installed.get("remotion-best")).toMatchObject({ source: "plugin" });
    // Cached but never installed, or disabled: not counted.
    for (const name of ["threat-model", "fake-skill", "coach-skill"]) expect(installed.has(name)).toBe(false);
    // `dup` only remains through the personal copy.
    expect(installed.get("dup")?.installedIn).toEqual(["shared"]);
    // Bundled plugins drop out only when explicitly disabled.
    expect(installed.has("visualize")).toBe(false);
    expect(installed.get("pdf")).toMatchObject({
      source: "system",
      plugin: "documents@openai-primary-runtime",
    });
  });
});
