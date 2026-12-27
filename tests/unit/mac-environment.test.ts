import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toolEnv } from "../../src/core/exec";
import { firstMacLanguage } from "../../src/core/i18n";
import { stableNodePath } from "../../src/core/node-path";
import { createShortcuts, installPaths } from "../../src/host/install";
import { cageExecutable, cageInstallation } from "../../src/modules/claude-bridge/guard";

it("finds Homebrew tools after a Finder launch without overriding the user's PATH", () => {
  const system = "/usr/bin:/bin:/usr/sbin:/sbin";
  const node = "/opt/homebrew/bin/node";
  expect(toolEnv({ PATH: system, HOME: "/Users/a" }, "darwin", node)).toEqual({
    PATH: `${system}:/opt/homebrew/bin:/usr/local/bin`,
    HOME: "/Users/a",
  });
  expect(toolEnv({ PATH: "/opt/homebrew/bin:/usr/bin" }, "darwin", node).PATH).toBe(
    "/opt/homebrew/bin:/usr/bin:/usr/local/bin",
  );
  expect(toolEnv({}, "darwin", node).PATH).toBe(`${system}:/opt/homebrew/bin:/usr/local/bin`);
  const keg = "/opt/homebrew/Cellar/node@22/22.13.1/bin";
  expect(toolEnv({}, "darwin", `${keg}/node`).PATH).toBe(`${system}:${keg}:/opt/homebrew/bin:/usr/local/bin`);
  for (const platform of ["win32", "linux"] as const) {
    const env = { PATH: "x" };
    expect(toolEnv(env, platform)).toBe(env);
  }
});

it("records a Node.js path that survives a Homebrew upgrade", () => {
  const links = (target: string) => (file: string) => (file.includes("/opt/node") ? target : file);
  const cellar = "/opt/homebrew/Cellar/node/24.9.0/bin/node";
  expect(stableNodePath(cellar, links(cellar))).toBe("/opt/homebrew/opt/node/bin/node");
  const pinned = "/usr/local/Cellar/node@22/22.21.0/bin/node";
  expect(stableNodePath(pinned, links(pinned))).toBe("/usr/local/opt/node@22/bin/node");
  // The link already follows another version, or is missing.
  expect(stableNodePath(cellar, links("/opt/homebrew/Cellar/node/25.0.0/bin/node"))).toBe(cellar);
  const missing = () => {
    throw Error("ENOENT");
  };
  expect(stableNodePath(cellar, missing)).toBe(cellar);
  for (const other of ["/Users/a/.nvm/versions/node/v24.9.0/bin/node", "C:\\Program Files\\nodejs\\node.exe"])
    expect(stableNodePath(other, missing)).toBe(other);
});

it("reads the first system language", () => {
  expect(firstMacLanguage('(\n    "zh-Hans-CN",\n    "en-CN"\n)\n')).toBe("zh-Hans-CN");
  expect(firstMacLanguage("(\n    en,\n    fr\n)\n")).toBe("en");
  expect(firstMacLanguage("()")).toBe("");
});

describe.skipIf(process.platform === "win32")("on a Mac", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-mac-home-"));
    vi.stubEnv("HOME", home);
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("runs only an installed Cage.app, with a minimal environment", () => {
    vi.stubEnv("PATH", path.join(home, "project"));
    vi.stubEnv("TMPDIR", "/private/tmp/session/");
    vi.stubEnv("ANTHROPIC_API_KEY", "host-secret");
    const exe = path.join(home, "Applications/Cage.app/Contents/Resources/cage");
    for (const file of [path.join(home, "project/cage"), exe]) {
      expect(cageExecutable()).not.toBe(exe);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "");
    }
    expect(cageExecutable()).toBe(exe);
    const cage = cageInstallation();
    expect(cage).toMatchObject({ exe, config: path.join(home, ".claude-cage/config.json") });
    expect(cage.env).toMatchObject({
      CLAUDE_CAGE_CONFIG: cage.config,
      HOME: home,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      TMPDIR: "/private/tmp/session/",
    });
    expect(JSON.stringify(cage.env)).not.toContain("host-secret");
  });

  it("opens T3Host with another Node.js when the recorded one is gone", async () => {
    const pkg = path.join(home, "package");
    fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
    fs.copyFileSync("assets/t3host.icns", path.join(pkg, "dist/t3host.icns"));
    const dataDir = path.join(home, ".t3host");
    const { shortcuts } = await createShortcuts({ dataDir, packageDir: pkg, platform: "darwin", home });
    const calls = path.join(home, "calls.txt");
    const node = (dir: string) => {
      const file = path.join(home, dir, "node");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `#!/bin/sh\necho "${dir} $*" >> '${calls}'\n`, { mode: 0o755 });
      return file;
    };
    const recorded = node("recorded folder");
    node("bin");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "install.json"), JSON.stringify({ nodePath: recorded }, null, 2));
    const open = () =>
      execFileSync(path.join(shortcuts[0], "Contents/MacOS/t3host-launch"), {
        env: { HOME: home, PATH: `${path.join(home, "bin")}:/usr/bin:/bin` },
      });
    open();
    fs.rmSync(recorded);
    open();
    const launcher = installPaths(dataDir).launchMjs;
    expect(fs.readFileSync(calls, "utf8").trim().split("\n")).toEqual([
      `recorded folder ${launcher} launch`,
      `bin ${launcher} launch`,
    ]);
  });
});
