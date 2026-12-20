import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandRunner } from "../../src/core/exec";
import { setHostLanguageForTests } from "../../src/core/i18n";
import { INSTALL_SCHEMA_VERSION, readInstallInfo } from "../../src/host/install";
import {
  compareVersions,
  detectChannel,
  formatUpdateResult,
  isValidVersion,
  nodePackageTool,
  runUpdate,
  type UpdateDeps,
} from "../../src/host/update";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-update-"));
  setHostLanguageForTests("en");
});
afterEach(() => {
  vi.unstubAllEnvs();
  setHostLanguageForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

const REPO = "git+https://github.com/chrichuang218/t3host.git";
const pkg = (dir: string, version: string) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "t3host", version, repository: { type: "git", url: REPO } }),
  );
};
const release = (
  version: string,
  digest = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
) =>
  JSON.stringify({ tag_name: `v${version}`, assets: [{ name: "t3host.tgz", digest: `sha256:${digest}` }] });
const install = (dataDir: string, packageDir: string, kind: "copy" | "link", version = "0.2.0") => {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, "install.json"),
    JSON.stringify({
      schemaVersion: INSTALL_SCHEMA_VERSION,
      version,
      nodePath: process.execPath,
      cliPath: path.join(packageDir, "bin", "cli.mjs"),
      packageDir,
      kind,
      appPath: null,
      installedAt: new Date().toISOString(),
      shortcuts: [],
    }),
  );
};

function fakeRunner(responses: Record<string, { code?: number; stdout?: string; stderr?: string }>) {
  const calls: string[] = [];
  const run: CommandRunner = async (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    if (cmd === "gh" && args[1] === "download") fs.writeFileSync(args.at(-1)!, "");
    const key = Object.keys(responses).find((k) => line.includes(k));
    const r = key ? responses[key] : {};
    return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return { run, calls };
}

function fakeInteractive(codes: Record<string, number> = {}) {
  const calls: string[] = [];
  const interactive: NonNullable<UpdateDeps["interactive"]> = async (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    const key = Object.keys(codes).find((k) => line.includes(k));
    return key ? codes[key] : 0;
  };
  return { interactive, calls };
}

const tools = { npm: { cmd: "npm", args: [] }, npx: { cmd: "npx", args: [] } };

function sourceInstall(dataDir: string) {
  const checkout = path.join(root, "checkout");
  pkg(checkout, "0.2.0");
  fs.mkdirSync(path.join(checkout, ".git"));
  install(dataDir, checkout, "link");
  return checkout;
}

describe("versions", () => {
  it("compares semver including prereleases", () => {
    expect(compareVersions("0.2.0", "0.1.9")).toBe(1);
    expect(compareVersions("0.10.0", "0.9.0")).toBe(1);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.0-beta.2", "1.0.0")).toBe(-1);
    expect(compareVersions("1.0.0-beta.10", "1.0.0-beta.2")).toBe(1);
  });
  it("only accepts plain version strings from the release", () => {
    expect(isValidVersion("0.2.1")).toBe(true);
    expect(isValidVersion("1.0.0-rc.1")).toBe(true);
    expect(isValidVersion("0.2.1 && calc")).toBe(false);
    expect(isValidVersion(["0.2.1"])).toBe(false);
  });
});

describe("detectChannel", () => {
  it("tells git, copy, npx, npm and unknown installs apart", () => {
    const exists = (p: string) => p.endsWith(`checkout${path.sep}.git`);
    const info = (packageDir: string, kind: "copy" | "link") =>
      ({ packageDir, kind }) as Parameters<typeof detectChannel>[0]["info"];
    expect(detectChannel({ info: null, runningDir: path.join(root, "checkout"), exists }).channel).toBe(
      "git",
    );
    expect(
      detectChannel({ info: info(path.join(root, "app", "0.2.0"), "copy"), runningDir: "/x", exists })
        .channel,
    ).toBe("copy");
    expect(
      detectChannel({
        info: null,
        runningDir: path.join(root, "npm-cache", "_npx", "abc", "node_modules", "t3host"),
        exists,
      }).channel,
    ).toBe("npx");
    expect(detectChannel({ info: null, runningDir: "/usr/lib/node_modules/t3host", exists }).channel).toBe(
      "npm",
    );
    expect(detectChannel({ info: null, runningDir: "/opt/elsewhere", exists }).channel).toBe("unknown");
  });
});

describe("nodePackageTool", () => {
  it("runs npm's JS entry with the current node, never a .cmd without a shell", () => {
    const execPath = path.join(root, "node", "node.exe");
    const cli = path.join(root, "node", "node_modules", "npm", "bin", "npm-cli.js");
    expect(nodePackageTool("npm", { execPath, exists: (p) => p === cli })).toEqual({
      cmd: execPath,
      args: [cli],
    });
    expect(nodePackageTool("npx", { execPath, platform: "win32", exists: () => false })).toEqual({
      cmd: "cmd.exe",
      args: ["/d", "/s", "/c", "npx"],
    });
    expect(nodePackageTool("npm", { execPath, platform: "linux", exists: () => false })).toEqual({
      cmd: "npm",
      args: [],
    });
  });
});

describe("runUpdate", () => {
  it.each(["copy", "link"] as const)(
    "updates a %s install to a private release without modifying the original",
    async (kind) => {
      const dataDir = path.join(root, "data with spaces");
      const original = kind === "link" ? sourceInstall(dataDir) : path.join(dataDir, "app", "0.2.0");
      if (kind === "copy") {
        pkg(original, "0.2.0");
        install(dataDir, original, "copy");
      }
      fs.writeFileSync(path.join(original, "work.txt"), "local edits");
      const next = path.join(dataDir, "app", "0.3.1");
      const { run, calls } = fakeRunner({ "releases/latest": { stdout: release("0.3.1") } });
      const steps = fakeInteractive();
      const bridge = {
        pid: 42,
        version: "0.2.0",
        startedAt: "",
        phase: "serving",
        mode: "launch",
        cdpPort: 9333,
        windows: [],
      };
      const hotSwap = vi.fn(async (_cli: string) => ({ ...bridge, pid: 43, version: "0.3.1" }));
      const result = await runUpdate({
        dataDir,
        run,
        ...tools,
        print: () => {},
        interactive: async (cmd, args, opts) => {
          expect(opts.cwd).not.toBe(original);
          expect(fs.existsSync(path.join(opts.cwd, "t3host.tgz"))).toBe(true);
          // Emulate the new release's setup, which redirects the stable launcher.
          pkg(next, "0.3.1");
          install(dataDir, next, "copy", "0.3.1");
          return steps.interactive(cmd, args, opts);
        },
        status: async () => bridge,
        hotSwap,
      });
      expect(calls).toEqual([
        expect.stringContaining("releases/latest"),
        expect.stringContaining(
          "gh release download v0.3.1 -R github.com/chrichuang218/t3host -p t3host.tgz",
        ),
      ]);
      expect(steps.calls).toEqual([
        `npx --offline --yes ./t3host.tgz setup --copy --no-shortcut --no-launch --data-dir ${dataDir}`,
      ]);
      expect(result).toMatchObject({
        ok: true,
        current: "0.2.0",
        updated: true,
        latest: "0.3.1",
        hotSwapped: true,
      });
      expect(hotSwap).toHaveBeenCalledWith(path.join(next, "bin", "cli.mjs"));
      expect(fs.readFileSync(path.join(original, "work.txt"), "utf8")).toBe("local edits");
      if (kind === "link")
        expect(fs.readdirSync(original).sort()).toEqual([".git", "package.json", "work.txt"]);
    },
  );

  it("--check never installs, and a bad release answer stops everything", async () => {
    const dataDir = path.join(root, ".t3host");
    const packageDir = path.join(dataDir, "app", "0.2.0");
    pkg(packageDir, "0.2.0");
    install(dataDir, packageDir, "copy");
    const { interactive, calls } = fakeInteractive();
    const check = await runUpdate(
      {
        dataDir,
        interactive,
        ...tools,
        run: fakeRunner({ "releases/latest": { stdout: release("0.3.1") } }).run,
        status: async () => null,
      },
      { check: true },
    );
    expect(check).toMatchObject({ updateAvailable: true, updated: false, ok: true });
    const bad = await runUpdate({
      dataDir,
      interactive,
      ...tools,
      run: fakeRunner({ "releases/latest": { stdout: release("0.3.1 & calc") } }).run,
      status: async () => null,
    });
    expect(bad.ok).toBe(false);
    const offline = await runUpdate({
      dataDir,
      interactive,
      ...tools,
      run: fakeRunner({ "releases/latest": { code: 1, stderr: "gh: ENOTFOUND api.github.com\nmore" } }).run,
      status: async () => null,
    });
    expect(offline).toMatchObject({ ok: false, note: expect.stringContaining("ENOTFOUND") });
    const tampered = await runUpdate({
      dataDir,
      interactive,
      ...tools,
      run: fakeRunner({
        "releases/latest": { stdout: release("9.9.9", "a".repeat(64)) },
      }).run,
      status: async () => null,
    });
    expect(tampered).toMatchObject({ ok: false, note: expect.stringContaining("SHA-256") });
    const unpublished = await runUpdate({
      dataDir,
      interactive,
      ...tools,
      run: fakeRunner({
        "releases/latest": { code: 1, stderr: "gh: Not Found (HTTP 404)" },
      }).run,
      status: async () => null,
    });
    expect(unpublished).toMatchObject({ ok: false, note: expect.stringContaining("404") });
    expect(calls).toEqual([]);
  });

  it("reports up to date without touching anything", async () => {
    const dataDir = path.join(root, ".t3host");
    const packageDir = path.join(dataDir, "app", "0.2.0");
    pkg(packageDir, "0.2.0");
    install(dataDir, packageDir, "copy");
    const { interactive, calls } = fakeInteractive();
    const r = await runUpdate({
      dataDir,
      interactive,
      ...tools,
      run: fakeRunner({ "releases/latest": { stdout: release("0.2.0") } }).run,
      status: async () => null,
    });
    expect(r).toMatchObject({ updateAvailable: false, updated: false, ok: true });
    expect(calls).toEqual([]);
  });

  it("refuses an npm global update when the install is not under `npm root -g`", async () => {
    const dataDir = path.join(root, ".t3host");
    const packageDir = path.join(root, "pnpm", "node_modules", "t3host");
    pkg(packageDir, "0.2.0");
    install(dataDir, packageDir, "link");
    // The fixture lives in the OS temp dir, which otherwise reads as an npx cache.
    const tmp = fs.mkdtempSync(path.join(root, "tmp-"));
    for (const k of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(k, tmp);
    const { interactive, calls } = fakeInteractive();
    const r = await runUpdate({
      dataDir,
      runningDir: packageDir,
      interactive,
      ...tools,
      run: fakeRunner({
        "releases/latest": { stdout: release("0.3.0") },
        "root -g": { stdout: "/usr/lib/node_modules\n" },
      }).run,
      status: async () => null,
    });
    expect(r).toMatchObject({ channel: "npm", ok: false });
    expect(calls).toEqual([]);
    const before = readInstallInfo(dataDir);

    const ok = await runUpdate({
      dataDir,
      runningDir: packageDir,
      interactive: async (...args) => {
        pkg(packageDir, "0.3.0");
        return interactive(...args);
      },
      ...tools,
      run: fakeRunner({
        "releases/latest": { stdout: release("0.3.0") },
        "root -g": { stdout: `${path.dirname(packageDir)}\n` },
      }).run,
      status: async () => null,
    });
    expect(ok).toMatchObject({ channel: "npm", ok: true, updated: true, hotSwapped: false });
    expect(calls).toEqual(["npm i -g --offline ./t3host.tgz"]);
    expect(readInstallInfo(dataDir)).toEqual({ ...before, version: "0.3.0" });
  });

  it("checks the GitHub release from a source install, independent of the upstream or local changes", async () => {
    const dataDir = path.join(root, ".t3host");
    const checkout = sourceInstall(dataDir);
    const { run, calls } = fakeRunner({ "releases/latest": { stdout: release("0.3.1") } });
    const steps = fakeInteractive();
    const result = await runUpdate(
      { dataDir, run, interactive: steps.interactive, ...tools },
      { check: true },
    );
    expect(calls).toEqual(["gh api --hostname github.com repos/chrichuang218/t3host/releases/latest"]);
    expect(result).toMatchObject({
      ok: true,
      current: "0.2.0",
      latest: "0.3.1",
      updateAvailable: true,
      updated: false,
    });
    expect(result).not.toHaveProperty("behind");
    expect(formatUpdateResult(result, true)).toContain("0.3.1");
    expect(result.command).not.toMatch(/git pull|npm ci|npm run build/);
    expect(steps.calls).toEqual([]);
    expect(readInstallInfo(dataDir)?.packageDir).toBe(checkout);
  });

  it("does not switch back to the checkout if setup exits without recording the new release", async () => {
    const dataDir = path.join(root, ".t3host");
    const checkout = sourceInstall(dataDir);
    const { run } = fakeRunner({ "releases/latest": { stdout: release("0.3.1") } });
    const steps = fakeInteractive();
    const status = vi.fn(async () => null);
    const result = await runUpdate({
      dataDir,
      run,
      interactive: steps.interactive,
      ...tools,
      print: () => {},
      status,
    });
    expect(steps.calls).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, updated: false, hotSwapped: false });
    expect(status).not.toHaveBeenCalled();
    expect(readInstallInfo(dataDir)?.packageDir).toBe(checkout);
  });

  it.each([
    ["same version", { stdout: release("0.2.0") }, true],
    ["older version", { stdout: release("0.1.0") }, true],
    ["no release or access", { code: 1, stderr: "gh: Not Found (HTTP 404)" }, false],
    ["invalid response", { stdout: "{not JSON" }, false],
    ["draft", { stdout: JSON.stringify({ ...JSON.parse(release("0.3.0")), draft: true }) }, false],
    ["prerelease", { stdout: JSON.stringify({ ...JSON.parse(release("0.3.0")), prerelease: true }) }, false],
    ["missing package", { stdout: JSON.stringify({ tag_name: "v0.3.0", assets: [] }) }, false],
    ["missing digest", { stdout: release("0.3.0", "") }, false],
    ["bad digest", { stdout: release("0.3.0", "a".repeat(64)) }, false],
  ] as const)("leaves a source install intact on %s", async (_case, response, ok) => {
    const dataDir = path.join(root, ".t3host");
    const checkout = sourceInstall(dataDir);
    const { run, calls } = fakeRunner({ "releases/latest": response });
    const steps = fakeInteractive();
    const result = await runUpdate({
      dataDir,
      run,
      interactive: steps.interactive,
      ...tools,
      print: () => {},
    });
    expect(result).toMatchObject({ ok, updated: false, hotSwapped: false });
    if (!ok) expect(formatUpdateResult(result, false)).not.toMatch(/up to date/i);
    expect(steps.calls).toEqual([]);
    expect(calls.every((line) => line.startsWith("gh "))).toBe(true);
    expect(readInstallInfo(dataDir)).toMatchObject({ kind: "link", packageDir: checkout });
  });
});
