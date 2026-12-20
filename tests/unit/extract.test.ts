import { describe, expect, it } from "vitest";
import {
  canonicalizeSkillName,
  extractManualSkills,
  extractToolSkills,
} from "../../src/modules/skill-stats/backend/extract";

const aliases = new Map([
  ["ego-browser", "ego-browser"],
  ["imagegen", "imagegen"],
  ["opus-video-prompts", "opus-video-prompts"],
]);

describe("extractToolSkills", () => {
  it("handles Codex PowerShell paths with escaped backslashes", () => {
    const hits = extractToolSkills(
      "command_execution",
      {
        input:
          '"pwsh.exe" -Command "Get-Content -Raw -LiteralPath \'C:\\\\Users\\\\demo\\\\.codex\\\\skills\\\\.system\\\\imagegen\\\\SKILL.md\'"',
      },
      aliases,
    );
    expect(hits.map((h) => h.skill)).toEqual(["imagegen"]);
  });

  it("handles POSIX reads", () => {
    const hits = extractToolSkills(
      "command_execution",
      { input: "sed -n '1,120p' /Users/alice/.agents/skills/ego-browser/SKILL.md" },
      aliases,
    );
    expect(hits.map((h) => h.skill)).toEqual(["ego-browser"]);
  });

  it("handles Antigravity Read with Windows and /C:/ paths", () => {
    for (const p of [
      "C:\\Users\\demo\\.t3\\userdata\\providers\\antigravity\\abc\\config\\skills\\ego-browser\\SKILL.md",
      "/C:/Users/demo/.agents/skills/ego-browser/SKILL.md",
    ]) {
      const hits = extractToolSkills("dynamic_tool", { toolName: "Read", input: { Path: p } }, aliases);
      expect(hits.map((h) => h.skill)).toEqual(["ego-browser"]);
      expect(hits[0].evidence).toBe("tool");
    }
  });

  it("handles the Claude Skill tool including plugin prefixes", () => {
    const hits = extractToolSkills(
      "dynamic_tool",
      { toolName: "Skill", input: { skill: "plugin:opus-video-prompts" } },
      aliases,
    );
    expect(hits.map((h) => h.skill)).toEqual(["opus-video-prompts"]);
  });

  it("rejects SQL audits, writes and non-read tools", () => {
    expect(
      extractToolSkills(
        "command_execution",
        {
          input:
            "python -c \"SELECT * FROM orchestration_v2_projection_turn_items WHERE payload_json LIKE '%SKILL.md%'\"",
        },
        aliases,
      ),
    ).toEqual([]);
    expect(
      extractToolSkills(
        "command_execution",
        { input: "Set-Content C:/Users/demo/.agents/skills/ego-browser/SKILL.md 'x'" },
        aliases,
      ),
    ).toEqual([]);
    expect(
      extractToolSkills(
        "dynamic_tool",
        { toolName: "send_message", input: { Message: "C:/Users/demo/.agents/skills/ego-browser/SKILL.md" } },
        aliases,
      ),
    ).toEqual([]);
  });
});

describe("extractManualSkills", () => {
  it("matches $skill and /skill but ignores citations, URLs and env vars", () => {
    const map = new Map([
      ["agent-relay", "agent-relay"],
      ["openspec", "openspec"],
    ]);
    const hits = extractManualSkills(
      "[Assistant quote](t3-citation://v1/a/b/c) 用 $agent-relay 交接，看 https://example.com/openspec 和 $env:PATH，再 /openspec",
      map,
    );
    expect(hits.map((h) => h.skill).sort()).toEqual(["agent-relay", "openspec"]);
  });

  it("matches only registered plugin:skill aliases and ignores PowerShell scopes or unknown namespaces", () => {
    const map = new Map([
      ["learning-coach", "learning-coach"],
      ["ai-learning-coach:learning-coach", "learning-coach"],
      ["focus-coach", "focus-coach"],
      ["ai-learning-coach:focus-coach", "focus-coach"],
      ["ego-browser", "ego-browser"],
      ["prompt", "prompt"],
      ["status", "status"],
      ["path", "path"],
    ]);
    const hits = extractManualSkills(
      "$ai-learning-coach:learning-coach \n这个skill是干啥的？再试试 /ai-learning-coach:focus-coach 和 $ego-browser:查网页，但忽略 $env:PATH、$using:prompt、$variable:status、/api:status 和 /other-plugin:focus-coach",
      map,
    );
    expect(hits.map((h) => h.skill)).toEqual(["learning-coach", "focus-coach", "ego-browser"]);
  });

  it("returns nothing without installed aliases", () => {
    expect(extractManualSkills("$anything", new Map())).toEqual([]);
  });
});

describe("canonicalizeSkillName", () => {
  it("keeps valid names, strips namespaces and rejects junk", () => {
    expect(canonicalizeSkillName("plugin:foo-bar")).toBe("foo-bar");
    expect(canonicalizeSkillName("../../etc")).toBeNull();
    expect(canonicalizeSkillName("")).toBeNull();
  });
});
