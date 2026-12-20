import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseFrontmatter } from "../../src/modules/skill-stats/backend/frontmatter";
import { discoverInstalledSkills } from "../../src/modules/skill-stats/backend/inventory";

const fm = (...lines: string[]) => `---\n${lines.join("\n")}\n---\n# Body\n`;

describe("parseFrontmatter", () => {
  it("reads plain values, including apostrophes and colons", () => {
    expect(parseFrontmatter(fm("name: pdf", "description: Use when the user's PDF needs: merging"))).toEqual({
      name: "pdf",
      description: "Use when the user's PDF needs: merging",
    });
  });

  it("folds `>-` block scalars (the agent-relay case)", () => {
    const text = fm(
      "name: agent-relay",
      "description: >-",
      "  Cross-machine relay for two coding agents.",
      "  Use when the user says 传话 or pastes [AGENT-RELAY].",
      "metadata:",
      "  description: nested, must be ignored",
    );
    expect(parseFrontmatter(text)).toEqual({
      name: "agent-relay",
      description:
        "Cross-machine relay for two coding agents. Use when the user says 传话 or pastes [AGENT-RELAY].",
    });
  });

  it("keeps paragraphs in folded blocks and line breaks in literal blocks", () => {
    expect(parseFrontmatter(fm("description: >", "  one", "  two", "", "  three")).description).toBe(
      "one two\nthree",
    );
    expect(
      parseFrontmatter(fm("description: |+", "  line 1", "    indented", "  line 3", "")).description,
    ).toBe("line 1\n  indented\nline 3");
    // Explicit indentation indicator + comment; the more-indented line keeps its break
    // (the value is trimmed for display).
    expect(parseFrontmatter(fm("description: >2-  # comment", "   lead", "  rest")).description).toBe(
      "lead\nrest",
    );
  });

  it("unquotes single and double quoted values, across lines", () => {
    expect(parseFrontmatter(fm(`description: 'It''s "quoted"'`)).description).toBe(`It's "quoted"`);
    expect(parseFrontmatter(fm(`description: "Tab\\there, \\"q\\" and \\u4e2d"`)).description).toBe(
      'Tab\there, "q" and 中',
    );
    expect(parseFrontmatter(fm(`description: "first`, `  second`, ``, `  third"`)).description).toBe(
      "first second\nthird",
    );
    expect(parseFrontmatter(fm(`name: 'my-skill'`, `description: "joined\\`, `  without space"`))).toEqual({
      name: "my-skill",
      description: "joinedwithout space",
    });
  });

  it("folds multi-line plain values and drops comments", () => {
    expect(
      parseFrontmatter(fm("description: Analyze usage", "  across engines  # trailing comment", "name: x")),
    ).toEqual({ name: "x", description: "Analyze usage across engines" });
    expect(parseFrontmatter(fm("description:", "  on the next line")).description).toBe("on the next line");
    expect(
      parseFrontmatter(
        fm("description:", `  "Solve problems with 'quotes'`, '  across lines."', "license: MIT"),
      ).description,
    ).toBe("Solve problems with 'quotes' across lines.");
    expect(parseFrontmatter(fm("description: Use C# and F# # not part of it")).description).toBe(
      "Use C# and F#",
    );
  });

  it("handles CRLF, a BOM and a head truncated before the closing ---", () => {
    expect(
      parseFrontmatter("\uFEFF---\r\nname: win\r\ndescription: >-\r\n  crlf\r\n  text\r\n---\r\n"),
    ).toEqual({
      name: "win",
      description: "crlf text",
    });
    expect(parseFrontmatter("---\nname: long\ndescription: cut off mid")).toEqual({
      name: "long",
      description: "cut off mid",
    });
  });

  it("returns empty strings without front matter", () => {
    expect(parseFrontmatter("# Just markdown\nname: nope")).toEqual({ name: "", description: "" });
    expect(parseFrontmatter("")).toEqual({ name: "", description: "" });
  });
});

describe("discoverInstalledSkills", () => {
  it("shows folded descriptions instead of the literal `>-`", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-fm-"));
    try {
      const dir = path.join(root, "agent-relay");
      fs.mkdirSync(dir);
      fs.writeFileSync(
        path.join(dir, "SKILL.md"),
        `---\nname: agent-relay\ndescription: >-\n  ${"Long text. ".repeat(250)}\n  End.\n---\n`,
      );
      const skill = discoverInstalledSkills({ customRoots: [{ dir: root }] }).installed.get("agent-relay");
      expect(skill?.description.startsWith("Long text.")).toBe(true);
      expect(skill?.description.endsWith("End.")).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
