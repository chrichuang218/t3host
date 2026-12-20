import { describe, expect, it } from "vitest";
import { getRangeCutoff, localDateKey } from "../../src/modules/skill-stats/shared/dates";
import { normalizeProvider } from "../../src/modules/skill-stats/shared/providers";
import { buildReport } from "../../src/modules/skill-stats/shared/report";
import type { InstalledSkill, SkillEvent, SkillSource } from "../../src/modules/skill-stats/shared/types";

const now = new Date(2026, 11, 9, 15, 0, 0);

function ev(partial: Partial<SkillEvent> & { key: string; skill: string; timestamp: string }): SkillEvent {
  return {
    provider: "codex",
    trigger: "auto",
    evidence: "tool",
    threadId: "t1",
    threadTitle: "Thread",
    runId: partial.key,
    sourcePath: "",
    ...partial,
  };
}

function installed(
  name: string,
  source: SkillSource = "personal",
  plugin: string | null = null,
): InstalledSkill {
  return {
    name,
    dirName: name,
    description: `${name} desc`,
    source,
    plugin,
    installedIn: ["shared"],
    path: "",
  };
}

describe("shared report helpers", () => {
  it("normalizes provider ids", () => {
    expect(normalizeProvider("claudeAgent")).toBe("claude");
    expect(normalizeProvider("codex-cli")).toBe("codex");
    expect(normalizeProvider("agy")).toBe("antigravity");
    expect(normalizeProvider("")).toBe("unknown");
    expect(normalizeProvider("cursor")).toBe("cursor");
  });

  it("computes local day keys and range cutoffs", () => {
    expect(localDateKey(new Date(2026, 0, 2, 23, 59))).toBe("2026-01-02");
    expect(localDateKey("nope")).toBeNull();
    expect(getRangeCutoff("all", now)).toBeNull();
    expect(getRangeCutoff("7d", now)?.getDate()).toBe(3);
    expect(getRangeCutoff("today", now)?.getHours()).toBe(0);
  });
});

describe("buildReport", () => {
  const events = [
    ev({ key: "r1::a", skill: "a", timestamp: new Date(2026, 11, 9, 10).toISOString(), trigger: "manual" }),
    ev({ key: "r2::a", skill: "a", timestamp: new Date(2026, 11, 1, 10).toISOString(), provider: "claude" }),
    ev({ key: "r3::b", skill: "b", timestamp: new Date(2026, 9, 1, 10).toISOString(), provider: "cursor" }),
  ];
  const installedMap = new Map([
    ["a", installed("a")],
    ["c", installed("c")],
    ["sys", installed("sys", "system")],
  ]);

  it("aggregates all-time totals, providers and unused skills of every source", () => {
    const r = buildReport({ allEvents: events, installedMap, options: { now } });
    expect(r.summary.totalInvocations).toBe(3);
    expect(r.summary.manualCount).toBe(1);
    expect(r.summary.providers).toEqual({ codex: 1, claude: 1, cursor: 1 });
    expect(r.providerOrder).toEqual(["codex", "claude", "cursor"]);
    expect(r.skills.map((s) => [s.name, s.count])).toEqual([
      ["a", 2],
      ["b", 1],
    ]);
    expect(r.unusedSkills.map((u) => u.name)).toEqual(["c", "sys"]);
    expect(r.summary.installedCount).toBe(3);
    expect(r.filters.sources).toEqual(["personal", "plugin", "system"]);
    expect(r.summary.archiveTotal).toBe(3);
  });

  it("filters by range and fills a dense daily series", () => {
    const r = buildReport({ allEvents: events, installedMap, options: { range: "7d", now } });
    expect(r.summary.totalInvocations).toBe(1);
    expect(r.dailySeries).toHaveLength(7);
    expect(r.dailySeries.at(-1)?.total).toBe(1);
    expect(r.unusedSkills.find((u) => u.name === "c")?.allTimeCount).toBe(0);
  });

  it("filters by provider, trigger and query", () => {
    expect(
      buildReport({ allEvents: events, installedMap, options: { provider: "claude", now } }).summary
        .totalInvocations,
    ).toBe(1);
    expect(
      buildReport({ allEvents: events, installedMap, options: { trigger: "manual", now } }).summary
        .totalInvocations,
    ).toBe(1);
    expect(
      buildReport({ allEvents: events, installedMap, options: { query: "b", now } }).skills,
    ).toHaveLength(1);
  });

  it("filters every aggregate by skill source and counts each source regardless", () => {
    const allEvents = [
      ev({ key: "p1", skill: "mine", timestamp: new Date(2026, 11, 9, 9).toISOString() }),
      ev({ key: "g1", skill: "remotion-best", timestamp: new Date(2026, 11, 9, 10).toISOString() }),
      ev({ key: "g2", skill: "remotion-best", timestamp: new Date(2026, 11, 8, 10).toISOString() }),
      ev({ key: "s1", skill: "imagegen", timestamp: new Date(2026, 11, 9, 11).toISOString() }),
      ev({ key: "r1", skill: "removed-skill", timestamp: new Date(2026, 11, 7, 11).toISOString() }),
    ];
    const map = new Map<string, InstalledSkill>([
      ["mine", installed("mine")],
      ["idle-mine", installed("idle-mine")],
      ["remotion-best", installed("remotion-best", "plugin", "remotion@openai-curated-remote")],
      ["idle-plugin", installed("idle-plugin", "plugin", "coach@ai-learning-coach")],
      ["imagegen", installed("imagegen", "system")],
      ["idle-system", installed("idle-system", "system")],
    ]);
    const counts = { personal: 2, plugin: 2, system: 2 };
    const unusedCounts = { personal: 1, plugin: 1, system: 1 };

    const all = buildReport({ allEvents, installedMap: map, options: { now } });
    expect(all.summary.totalInvocations).toBe(5);
    // Actionable sources first: personal, then plugin, then system.
    expect(all.unusedSkills.map((u) => [u.name, u.source])).toEqual([
      ["idle-mine", "personal"],
      ["idle-plugin", "plugin"],
      ["idle-system", "system"],
    ]);
    expect(all.skills.find((s) => s.name === "remotion-best")).toMatchObject({
      source: "plugin",
      plugin: "remotion@openai-curated-remote",
    });
    expect(all.skills.find((s) => s.name === "removed-skill")).toMatchObject({
      installed: false,
      source: null,
    });

    const userManaged = buildReport({
      allEvents,
      installedMap: map,
      options: { sources: ["personal", "plugin"], now },
    });
    expect(userManaged.skills.map((s) => s.name).sort()).toEqual(["mine", "remotion-best", "removed-skill"]);
    expect(userManaged.summary.totalInvocations).toBe(4);
    expect(userManaged.summary.installedCount).toBe(4);
    expect(userManaged.unusedSkills.map((u) => u.name)).toEqual(["idle-mine", "idle-plugin"]);
    expect(userManaged.summary.installedBySource).toEqual(counts);
    expect(userManaged.summary.unusedBySource).toEqual(unusedCounts);

    // Without personal skills, uninstalled skills (unknown source) are left out.
    const pluginOnly = buildReport({ allEvents, installedMap: map, options: { sources: "plugin", now } });
    expect(pluginOnly.skills.map((s) => s.name)).toEqual(["remotion-best"]);
    expect(pluginOnly.summary.totalInvocations).toBe(2);
    const shipped = buildReport({ allEvents, installedMap: map, options: { sources: "plugin,system", now } });
    expect(shipped.skills.map((s) => s.name).sort()).toEqual(["imagegen", "remotion-best"]);

    const system = buildReport({ allEvents, installedMap: map, options: { sources: "system", now } });
    expect(system.skills.map((s) => s.name)).toEqual(["imagegen"]);
    expect(system.unusedSkills.map((u) => u.name)).toEqual(["idle-system"]);
    expect(system.summary.unusedBySource).toEqual(unusedCounts);
    expect(system.filters.sources).toEqual(["system"]);

    // Unknown values are dropped; nothing valid left means all sources.
    expect(
      buildReport({ allEvents, installedMap: map, options: { sources: "bogus,builtin", now } }).filters
        .sources,
    ).toEqual(["personal", "plugin", "system"]);
  });

  it("caps the all-range series at 90 days", () => {
    const old = [ev({ key: "x", skill: "a", timestamp: new Date(2025, 0, 1).toISOString() })];
    const r = buildReport({ allEvents: old, installedMap, options: { now } });
    expect(r.dailySeries).toHaveLength(90);
  });
});
