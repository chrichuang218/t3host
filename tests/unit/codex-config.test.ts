import { describe, expect, it } from "vitest";
import { parseCodexPlugins } from "../../src/modules/skill-stats/backend/codex-config";

describe("parseCodexPlugins", () => {
  it("reads plugin tables, dotted keys and inline tables", () => {
    const config = [
      'model = "gpt-5"  # comment with [plugins."nope@x"]',
      "",
      '[plugins."remotion@openai-curated-remote"]',
      "enabled = true # trailing comment",
      "",
      "[plugins.'coach@ai-learning-coach']",
      "enabled = false",
      "",
      '[plugins."listed@market"]',
      'note = "no enabled key means enabled"',
      "",
      "[plugins]",
      '"inline@market" = { enabled = false, version = "1" }',
      '"inline-on@market" = {}',
      '"dotted@market".enabled = true',
      "",
      "[profiles.work]",
      "enabled = false",
    ].join("\r\n");
    expect(Object.fromEntries(parseCodexPlugins(config) ?? [])).toEqual({
      "remotion@openai-curated-remote": true,
      "coach@ai-learning-coach": false,
      "listed@market": true,
      "inline@market": false,
      "inline-on@market": true,
      "dotted@market": true,
    });
  });

  it("handles top-level dotted keys and ignores multi-line strings and arrays of tables", () => {
    const config = [
      'plugins."top@market".enabled = false',
      'instructions = """',
      '[plugins."fake@market"]',
      "enabled = true",
      '"""',
      "[[mcp_servers]]",
      "enabled = true",
    ].join("\n");
    expect(Object.fromEntries(parseCodexPlugins(config) ?? [])).toEqual({ "top@market": false });
  });

  it("returns null when no plugins are listed", () => {
    expect(parseCodexPlugins('model = "gpt-5"\n[profiles.a]\nenabled = true\n')).toBeNull();
    expect(parseCodexPlugins("")).toBeNull();
  });
});
