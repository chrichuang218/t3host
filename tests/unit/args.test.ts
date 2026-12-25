import { describe, expect, it } from "vitest";
import { parseArgs } from "../../src/cli/args";

describe("parseArgs", () => {
  it("defaults to launch", () => {
    expect(parseArgs([]).cmd).toBe("launch");
    expect(parseArgs(["--port", "9333"]).opts.port).toBe(9333);
  });

  it("parses command options, passthrough args and unknown flags", () => {
    const { cmd, opts, unknown } = parseArgs([
      "skills",
      "--range",
      "7d",
      "--no-builtin",
      "--json",
      "--allow-target",
      "http://127.0.0.1:3773/",
      "--bogus",
      "--",
      "--inspect",
    ]);
    expect(cmd).toBe("skills");
    expect(opts.range).toBe("7d");
    expect(opts.sources).toEqual(["personal", "plugin"]);
    expect(opts.format).toBe("json");
    expect(opts.allowUrlPrefixes).toEqual(["http://127.0.0.1:3773/"]);
    expect(opts.extraArgs).toEqual(["--inspect"]);
    expect(unknown).toEqual(["--bogus"]);
  });

  it("parses trusted folder changes", () => {
    const { cmd, opts, unknown } = parseArgs(["claude-trust", "--add", "E:\\Develop"]);
    expect([cmd, opts.addRoot, opts.removeRoot, opts.testPath]).toEqual([
      "claude-trust",
      "E:\\Develop",
      null,
      null,
    ]);
    expect(unknown).toEqual([]);
    expect(parseArgs(["claude-trust", "--remove", "E:\\a"]).opts.removeRoot).toBe("E:\\a");
    expect(parseArgs(["claude-trust", "--test", "E:\\a"]).opts.testPath).toBe("E:\\a");
  });

  it("parses --source lists and flags invalid ones", () => {
    expect(parseArgs([]).opts.sources).toEqual(["personal", "plugin", "system"]);
    expect(parseArgs(["skills", "--source", "Plugin, personal"]).opts.sources).toEqual([
      "personal",
      "plugin",
    ]);
    const bad = parseArgs(["skills", "--source", "personal,builtin"]);
    expect(bad.opts.sources).toEqual(["personal", "plugin", "system"]);
    expect(bad.unknown).toEqual(["--source personal,builtin"]);
  });

  it("rejects invalid ports", () => {
    expect(parseArgs(["--port", "99999"]).opts.port).toBeNull();
    expect(parseArgs(["--port", "abc"]).opts.port).toBeNull();
  });
});
