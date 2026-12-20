import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandRunner } from "../../src/core/exec";
import {
  copyPackage,
  isEphemeralPackageDir,
  launchJsSource,
  performSetup,
  readInstallInfo,
  writeLaunchers,
} from "../../src/host/install";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-install-"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function fakePackage(dir: string) {
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
  fs.writeFileSync(path.join(dir, "bin", "cli.mjs"), "// shim");
  fs.writeFileSync(path.join(dir, "dist", "cli.mjs"), "// cli");
  for (const name of ["t3host.ico", "t3host.png", "t3host.icns"]) {
    fs.copyFileSync(path.join("assets", name), path.join(dir, "dist", name));
  }
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "t3host" }));
  fs.mkdirSync(path.join(dir, "node_modules", "junk"), { recursive: true });
}

describe("install", () => {
  it("detects ephemeral npx locations", () => {
    expect(isEphemeralPackageDir("/home/a/.npm/_npx/abc/node_modules/t3host")).toBe(true);
    expect(
      isEphemeralPackageDir("C:\\Users\\a\\AppData\\Local\\npm-cache\\_npx\\x\\node_modules\\t3host"),
    ).toBe(true);
    expect(isEphemeralPackageDir("/usr/lib/node_modules/t3host", "/tmp")).toBe(false);
    expect(isEphemeralPackageDir("/tmp/x/t3host", "/tmp")).toBe(true);
  });

  it("copies a runnable package to a Unicode data directory and keeps one previous version", () => {
    const pkg = path.join(root, "pkg");
    fakePackage(pkg);
    const appRoot = path.join(root, "T3Host 数据", "app");
    for (const v of ["0.1.0", "0.2.0", "0.3.0"]) {
      copyPackage(pkg, appRoot, v);
      fs.utimesSync(path.join(appRoot, v), new Date(), new Date(Date.now() + Number(v.split(".")[1]) * 1000));
    }
    expect(fs.readdirSync(appRoot).sort()).toEqual(["0.2.0", "0.3.0"]);
    expect(fs.existsSync(path.join(appRoot, "0.3.0", "node_modules"))).toBe(false);
    expect(fs.readFileSync(path.join(appRoot, "0.3.0", "bin", "cli.mjs"), "utf8")).toBe("// shim");
    expect(fs.existsSync(path.join(appRoot, "0.3.0", "dist", "cli.mjs"))).toBe(true);
  });

  it("writes a UTF-16 JScript launcher on Windows that reads install.json", () => {
    const [mjs, js] = writeLaunchers(root, "win32");
    expect(fs.readFileSync(mjs, "utf8")).toContain("install.json");
    const raw = fs.readFileSync(js);
    expect([...raw.subarray(0, 2)]).toEqual([0xff, 0xfe]);
    const text = raw.subarray(2).toString("utf16le");
    expect(text).toBe(launchJsSource());
    expect(text).toContain("launch --desktop");
    expect(text).toContain("shell.Run('\"' + info.nodePath");
    expect(text).toContain(", 0, false)");
    expect(() => new Function("ActiveXObject", "WScript", text)).not.toThrow();
  });

  it("selects the right installation and ignores data directory flags after --", () => {
    const dataDir = path.join(root, "custom install");
    const [launcher] = writeLaunchers(dataDir);
    const cliPath = path.join(root, "mock-cli.mjs");
    fs.writeFileSync(cliPath, "console.log(JSON.stringify(process.argv.slice(2)))");
    fs.writeFileSync(path.join(dataDir, "install.json"), JSON.stringify({ cliPath }));
    const other = path.join(root, "other");
    const check = (dir: string, args: string[]) => {
      const output = execFileSync(process.execPath, [launcher, ...args], {
        env: { T3HOST_DIR: dir },
        encoding: "utf8",
        windowsHide: true,
      });
      expect(JSON.parse(output)).toEqual(args);
    };
    check(other, ["update", "--data-dir", dataDir]);
    check(dataDir, ["launch", "--", "--data-dir", other]);
  });

  it("does not redirect the launcher to a package missing its built CLI", async () => {
    const pkg = path.join(root, "incomplete");
    fakePackage(pkg);
    fs.unlinkSync(path.join(pkg, "dist", "cli.mjs"));
    const dataDir = path.join(root, "data");
    const original = { schemaVersion: 1, cliPath: path.join(root, "original", "cli.mjs") };
    fs.mkdirSync(dataDir);
    fs.writeFileSync(path.join(dataDir, "install.json"), JSON.stringify(original));
    await expect(performSetup({ dataDir, fromDir: pkg, mode: "copy", shortcuts: false })).rejects.toThrow(
      "dist/cli.mjs",
    );
    expect(readInstallInfo(dataDir)).toEqual(original);
  });

  it("sets up a Linux desktop entry and install.json (copy mode for npx)", async () => {
    const pkg = path.join(root, "_npx", "abc", "node_modules", "t3host");
    fakePackage(pkg);
    const home = path.join(root, "home");
    const legacy = path.join(home, ".local", "share", "applications", "t3host.desktop");
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(
      legacy,
      `[Desktop Entry]\nName=T3Host\nExec="${process.execPath}" "${path.join(pkg, "bin", "cli.mjs")}" launch\n`,
    );

    const dataDir = path.join(home, ".t3host");
    const res = await performSetup({ dataDir, fromDir: pkg, platform: "linux", home });
    expect(res.info.kind).toBe("copy");
    expect(res.info.cliPath).toBe(path.join(dataDir, "app", res.info.version, "bin", "cli.mjs"));
    expect(readInstallInfo(dataDir)?.shortcuts).toEqual([
      path.join(home, ".local", "share", "applications", "t3code-t3host.desktop"),
    ]);
    const entry = fs.readFileSync(res.info.shortcuts[0], "utf8");
    expect(entry.split("\n")).toContain("Name=T3Host");
    expect(entry).toContain(path.join(dataDir, "bin", "launch.mjs"));
    const icon = path.join(dataDir, "bin", "t3host.png");
    expect(entry.split("\n")).toContain(`Icon=${icon}`);
    expect(fs.readFileSync(icon)).toEqual(fs.readFileSync("assets/t3host.png"));
    expect(res.shortcuts.removed).toContain(legacy);
    fs.writeFileSync(legacy, "[Desktop Entry]\nName=Unrelated\nExec=unrelated\n");
    const again = await performSetup({ dataDir, fromDir: pkg, platform: "linux", home });
    expect(again.info.shortcuts).toEqual(res.info.shortcuts);
    expect(fs.readFileSync(legacy, "utf8")).toContain("Exec=unrelated");
    const foreign = "[Desktop Entry]\nName=Other\nExec=other\n";
    fs.writeFileSync(res.info.shortcuts[0], foreign);
    const occupied = await performSetup({ dataDir, fromDir: pkg, platform: "linux", home });
    expect(occupied.shortcuts.warnings).toHaveLength(1);
    expect(fs.readFileSync(res.info.shortcuts[0], "utf8")).toBe(foreign);
  });

  it("bundles the T3Host icon with the macOS launcher, even before T3 Code is installed", async () => {
    const pkg = path.join(root, "pkg");
    fakePackage(pkg);
    const home = path.join(root, "home");
    const dataDir = path.join(home, ".t3host");
    const res = await performSetup({ dataDir, fromDir: pkg, mode: "copy", platform: "darwin", home });
    expect(res.info.shortcuts).toEqual([path.join(home, "Applications", "T3Host.app")]);
    const contents = path.join(res.info.shortcuts[0], "Contents");
    const plist = fs.readFileSync(path.join(contents, "Info.plist"), "utf8");
    expect(plist).toContain("<key>CFBundleName</key><string>T3Host</string>");
    expect(plist).toContain("<key>CFBundleIconFile</key><string>t3host.icns</string>");
    const icon = fs.readFileSync(path.join(contents, "Resources", "t3host.icns"));
    expect(icon.subarray(0, 4).toString()).toBe("icns");
    expect(icon.readUInt32BE(4)).toBe(icon.length);
    expect(icon.equals(fs.readFileSync("assets/t3host.icns"))).toBe(true);
  });

  it("migrates the old macOS launcher and leaves the official T3 Code app alone", async () => {
    const pkg = path.join(root, "pkg");
    fakePackage(pkg);
    const home = path.join(root, "home");
    const dataDir = path.join(home, ".t3host");
    const apps = path.join(home, "Applications");
    const legacy = path.join(apps, "T3 Code (T3Host).app");
    const official = path.join(apps, "T3 Code.app");
    const current = path.join(apps, "T3Host.app");
    const options = { dataDir, fromDir: pkg, mode: "link", platform: "darwin", home } as const;
    const { info } = await performSetup(options);
    fs.renameSync(info.shortcuts[0], legacy);
    const plist = path.join(legacy, "Contents", "Info.plist");
    fs.writeFileSync(
      plist,
      fs.readFileSync(plist, "utf8").replace("<string>T3Host</string>", "<string>T3 Code (T3Host)</string>"),
    );
    fs.writeFileSync(path.join(dataDir, "install.json"), JSON.stringify({ ...info, shortcuts: [legacy] }));
    fs.mkdirSync(official);
    fs.writeFileSync(path.join(official, "sentinel"), "untouched");

    // Do not replace a different application or remove the old launcher when the name is taken.
    fs.mkdirSync(current);
    const blocked = await performSetup(options);
    expect(blocked.shortcuts.warnings.length).toBeGreaterThan(0);
    expect(blocked.info.shortcuts).toEqual([legacy]);
    expect(fs.readdirSync(current)).toEqual([]);
    fs.rmdirSync(current);

    await performSetup(options);
    expect(fs.existsSync(legacy)).toBe(false);
    expect(readInstallInfo(dataDir)?.shortcuts).toEqual([current]);
    expect(fs.readFileSync(path.join(official, "sentinel"), "utf8")).toBe("untouched");
    expect((await performSetup(options)).info.shortcuts).toEqual([current]);
  });

  it("keeps the chosen T3 Code path and shortcuts when setup re-runs without them (update)", async () => {
    const home = path.join(root, "home");
    const pkg = path.join(root, "global", "t3host");
    fakePackage(pkg);
    const dataDir = path.join(home, ".t3host");
    const appPath = path.join(root, "T3", "t3code");
    const first = await performSetup({
      dataDir,
      appPath,
      fromDir: pkg,
      mode: "link",
      platform: "linux",
      home,
    });
    expect(first.info.shortcuts).toHaveLength(1);

    const again = await performSetup({
      dataDir,
      fromDir: pkg,
      mode: "link",
      shortcuts: false,
      platform: "linux",
      home,
    });
    expect(again.info.appPath).toBe(appPath);
    expect(again.info.shortcuts).toEqual(first.info.shortcuts);
    expect(readInstallInfo(dataDir)?.appPath).toBe(appPath);
  });

  it("creates Desktop + Start Menu shortcuts on Windows via the shell's real folders", async () => {
    let script = "";
    const run: CommandRunner = async (_cmd, args) => {
      script = Buffer.from(args.at(-1) ?? "", "base64").toString("utf16le");
      return {
        code: 0,
        stdout:
          "REMOVED C:\\Users\\a\\OneDrive\\Desktop\\T3 Code (T3Host).lnk\r\nCREATED C:\\Users\\a\\OneDrive\\Desktop\\T3Host.lnk\r\nCREATED C:\\Users\\a\\Start Menu\\Programs\\T3Host.lnk\r\n",
        stderr: "",
      };
    };
    const pkg = path.join(root, "global", "t3host");
    fakePackage(pkg);
    const res = await performSetup({
      dataDir: path.join(root, "data"),
      fromDir: pkg,
      mode: "link",
      platform: "win32",
      run,
      home: path.join(root, "home"),
    });
    expect(res.info.kind).toBe("link");
    expect(script).toContain("GetFolderPath('Desktop')");
    expect(script).toContain("GetFolderPath('Programs')");
    expect(script).toContain("$name = 'T3Host.lnk'");
    expect(script).toContain("T3 Code (T3Host).lnk");
    expect(script).not.toContain("'T3 Code.lnk'");
    expect(script).toContain("T3 Code (Skill Stats).lnk");
    expect(res.info.shortcuts).toEqual([
      "C:\\Users\\a\\OneDrive\\Desktop\\T3Host.lnk",
      "C:\\Users\\a\\Start Menu\\Programs\\T3Host.lnk",
    ]);
    expect(res.shortcuts.removed).toContain("C:\\Users\\a\\OneDrive\\Desktop\\T3 Code (T3Host).lnk");

    const icon = path.join(root, "data", "bin", "t3host.ico");
    expect(fs.readFileSync(icon)).toEqual(fs.readFileSync("assets/t3host.ico"));
    expect(script).toContain(`${icon},0`);
  });
});
