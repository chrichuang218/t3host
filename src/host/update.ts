// Only explicit checks and installs contact GitHub Releases. Source installs switch to a
// verified private copy so updating the app never changes a developer's checkout.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type CommandRunner, type ExecResult, runCommand, toolEnv } from "../core/exec";
import { tr } from "../core/i18n";
import { readJsonFile, writeJsonFileAtomic } from "../core/json-file";
import { packageRoot } from "../core/package-root";
import { defaultDataDir } from "../core/paths";
import type { BridgeStatus } from "./control";
import { readStatus } from "./flows";
import { type InstallInfo, installPaths, isEphemeralPackageDir, readInstallInfo } from "./install";

/** The only update source. Settings shows it as well. */
export const RELEASE_REPO = "chrichuang218/t3host";
const ASSET = "t3host.tgz";
export const PACKAGE_NAME = "t3host";

/** Keeps GitHub CLI from prompting (or checking for its own updates) in a background job. */
export const unattendedEnv = { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };

export type UpdateChannel = "copy" | "npm" | "git" | "npx" | "unknown";

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** Compares two semver strings (`1.2.3`, `1.2.3-beta.1`); prereleases sort before releases. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre = ""] = v.trim().replace(/^v/, "").split("-", 2);
    return { nums: core.split(".").map((n) => Number.parseInt(n, 10) || 0), pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre, "en", { numeric: true }) < 0 ? -1 : 1;
}

export function isValidVersion(v: unknown): v is string {
  return typeof v === "string" && VERSION_RE.test(v);
}

const samePath = (a: string, b: string, platform: NodeJS.Platform) => {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
};

/**
 * Which installation `update` acts on: the one the shortcuts start, else the running package.
 * "git" is a source checkout; it is updated like a private copy and becomes one.
 */
export function detectChannel({
  info,
  runningDir,
  exists = fs.existsSync,
}: {
  info: InstallInfo | null;
  runningDir: string;
  exists?: (p: string) => boolean;
}): { channel: UpdateChannel; packageDir: string } {
  const packageDir = info?.packageDir || runningDir;
  if (exists(path.join(packageDir, ".git"))) return { channel: "git", packageDir };
  if (info?.kind === "copy") return { channel: "copy", packageDir };
  if (isEphemeralPackageDir(packageDir)) return { channel: "npx", packageDir };
  if (/[\\/]node_modules[\\/]t3host$/i.test(path.resolve(packageDir))) return { channel: "npm", packageDir };
  return { channel: "unknown", packageDir };
}

/** Installs `update` can carry out itself. */
export const INSTALLABLE_CHANNELS: ReadonlySet<UpdateChannel> = new Set(["git", "npm", "copy"]);

/** The release installed by hand, for installs `update` cannot change itself. */
const RELEASE_INSTALL_COMMAND = `gh release download -R github.com/${RELEASE_REPO} -p ${ASSET} && npm install -g --offline ./${ASSET} && t3host setup`;

/** Private copies and source installs can use setup's stable launcher without a global CLI. */
export function terminalUpdateCommand(channel: UpdateChannel, dataDir: string): string {
  const custom = path.resolve(dataDir) !== path.resolve(defaultDataDir());
  const args = custom ? ` --data-dir "${dataDir}"` : "";
  if (channel === "npm") return `t3host update${args}`;
  const launcher = installPaths(dataDir).launchMjs;
  if ((channel === "copy" || channel === "git") && fs.existsSync(launcher))
    return `node "${launcher}" update${args}`;
  return RELEASE_INSTALL_COMMAND;
}

export interface Tool {
  cmd: string;
  args: string[];
}

/**
 * npm/npx without a shell: run their JS entry with the current Node when it can be found
 * (Node refuses to spawn `.cmd` files without a shell on Windows), else fall back.
 */
export function nodePackageTool(
  name: "npm" | "npx",
  {
    execPath = process.execPath,
    platform = process.platform,
    exists = fs.existsSync,
  }: { execPath?: string; platform?: NodeJS.Platform; exists?: (p: string) => boolean } = {},
): Tool {
  const binDir = path.dirname(execPath);
  const candidates = [
    path.join(binDir, "node_modules", "npm", "bin", `${name}-cli.js`),
    path.join(binDir, "..", "lib", "node_modules", "npm", "bin", `${name}-cli.js`),
  ];
  const cli = candidates.find((c) => exists(c));
  if (cli) return { cmd: execPath, args: [cli] };
  if (platform === "win32") return { cmd: "cmd.exe", args: ["/d", "/s", "/c", name] };
  return { cmd: name, args: [] };
}

/** Runs a long step with inherited stdio (npm/git progress stays visible); resolves the exit code. */
export type InteractiveRunner = (cmd: string, args: string[], opts: { cwd: string }) => Promise<number>;

export const runInteractive: InteractiveRunner = (cmd, args, { cwd }) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: "inherit", windowsHide: true, env: toolEnv() });
    child.on("error", () => resolve(1));
    child.on("close", (code) => resolve(code ?? 1));
  });

export interface UpdateDeps {
  dataDir: string;
  run?: CommandRunner;
  interactive?: InteractiveRunner;
  platform?: NodeJS.Platform;
  runningDir?: string;
  npm?: Tool;
  npx?: Tool;
  print?: (line: string) => void;
  /** Starts `attach --replace` from the updated CLI; resolves the bridge status once it reports in. */
  hotSwap?: (cliPath: string) => Promise<BridgeStatus | null>;
  status?: () => Promise<BridgeStatus | null>;
}

export interface UpdateResult {
  channel: UpdateChannel;
  packageDir: string;
  /** The version installed now (before an update). */
  current: string;
  /** The latest stable GitHub Release; null when it could not be read. */
  latest: string | null;
  updateAvailable: boolean;
  updated: boolean;
  hotSwapped: boolean;
  command: string;
  /** Why nothing was (or could be) done, in the user's language. */
  note?: string;
  ok: boolean;
}

function readPackageVersion(dir: string): string {
  const version = readJsonFile<{ version?: unknown }>(path.join(dir, "package.json"))?.version;
  if (!isValidVersion(version)) {
    throw new Error(tr(`无法读取 ${dir} 中的 T3Host 版本。`, `Could not read the T3Host version in ${dir}.`));
  }
  return version;
}

function ghFailure(res: ExecResult): string {
  if (res.code === null && res.stderr.includes("ENOENT"))
    return tr("请安装 GitHub CLI 并运行 gh auth login。", "Install GitHub CLI and run gh auth login.");
  if (res.code === null && !res.stderr.trim())
    return tr("GitHub 响应超时，请稍后重试。", "GitHub timed out. Try again later.");
  if (/\b404\b|\bE404\b/.test(res.stderr))
    return tr(
      "尚未发布稳定版或当前账号无权读取仓库（HTTP 404）。",
      "No stable release is available or your account lacks repository access (HTTP 404).",
    );
  if (/HTTP 40[13]|gh auth login|authenticat/i.test(res.stderr))
    return tr(
      "请运行 gh auth login，并确认账号有仓库读取权限。",
      "Run gh auth login and check that your account can read the repository.",
    );
  return (
    res.stderr.trim().split(/\r?\n/)[0] ||
    tr("请检查网络和 GitHub CLI。", "Check your network and GitHub CLI.")
  );
}

const ghOptions = (timeoutMs: number) => ({ timeoutMs, env: unattendedEnv });

/** The latest stable release with a t3host.tgz asset and its SHA-256 digest. */
async function latestRelease(
  run: CommandRunner,
): Promise<{ version: string; digest: string } | { error: string }> {
  const res = await run(
    "gh",
    ["api", "--hostname", "github.com", `repos/${RELEASE_REPO}/releases/latest`],
    ghOptions(30_000),
  );
  if (res.code !== 0) return { error: ghFailure(res) };
  let release: {
    tag_name?: unknown;
    draft?: unknown;
    prerelease?: unknown;
    assets?: Array<{ name?: unknown; digest?: unknown }>;
  };
  try {
    release = JSON.parse(res.stdout);
  } catch {
    return {
      error: tr(
        "GitHub 返回的 Release 信息无法解析。",
        "GitHub returned release data that could not be read.",
      ),
    };
  }
  const tag = typeof release?.tag_name === "string" ? release.tag_name : "";
  if (!/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(tag) || release.draft || release.prerelease)
    return {
      error: tr(
        `发布标签 ${tag || "（缺失）"} 不符合稳定版要求。`,
        `The release tag ${tag || "(missing)"} is not a stable version.`,
      ),
    };
  const asset = Array.isArray(release.assets)
    ? release.assets.find((item) => item?.name === ASSET)
    : undefined;
  if (typeof asset?.digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(asset.digest))
    return {
      error: tr(
        `${tag} 缺少 ${ASSET} 或有效的 SHA-256 摘要。`,
        `${tag} is missing ${ASSET} or a valid SHA-256 digest.`,
      ),
    };
  return { version: tag.slice(1), digest: asset.digest };
}

/** Spawns the updated CLI as a detached `attach --replace` and waits for it to report in. */
export function defaultHotSwap(dataDir: string): (cliPath: string) => Promise<BridgeStatus | null> {
  return async (cliPath) => {
    const child = spawn(process.execPath, [cliPath, "attach", "--replace", "--data-dir", dataDir], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    const before = child.pid;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const status = await readStatus(dataDir);
      if (status && status.pid === before && status.windows.some((w) => w.renderer)) return status;
    }
    return null;
  };
}

export async function runUpdate(deps: UpdateDeps, { check = false } = {}): Promise<UpdateResult> {
  const run = deps.run ?? runCommand;
  const interactive = deps.interactive ?? runInteractive;
  const platform = deps.platform ?? process.platform;
  const npm = deps.npm ?? nodePackageTool("npm");
  const npx = deps.npx ?? nodePackageTool("npx");
  const print = deps.print ?? ((line: string) => console.log(line));
  const status = deps.status ?? (() => readStatus(deps.dataDir));
  const hotSwap = deps.hotSwap ?? defaultHotSwap(deps.dataDir);

  const info = readInstallInfo(deps.dataDir);
  const { channel, packageDir } = detectChannel({ info, runningDir: deps.runningDir ?? packageRoot() });
  const current = readPackageVersion(packageDir);
  const result: UpdateResult = {
    channel,
    packageDir,
    current,
    latest: null,
    updateAvailable: false,
    updated: false,
    hotSwapped: false,
    command: terminalUpdateCommand(channel, deps.dataDir),
    ok: true,
  };
  const fail = (note: string) => Object.assign(result, { ok: false, note });

  const latest = await latestRelease(run);
  if ("error" in latest)
    return fail(
      tr("无法读取 GitHub Releases 最新稳定版：", "Could not read the latest GitHub release: ") +
        latest.error,
    );
  result.latest = latest.version;
  result.updateAvailable = compareVersions(latest.version, current) > 0;
  if (check || !result.updateAvailable) return result;

  if (!INSTALLABLE_CHANNELS.has(channel))
    return fail(
      channel === "npx"
        ? tr(
            `T3Host 还没有安装（当前由 npx 临时运行）。请运行：${result.command}`,
            `T3Host is not installed (running from the npx cache). Run: ${result.command}`,
          )
        : tr(
            `无法判断 T3Host 的安装方式（${packageDir}），没有改动它。请手动运行：${result.command}`,
            `Could not tell how T3Host at ${packageDir} was installed, so it was left alone. Run: ${result.command}`,
          ),
    );
  if (channel === "npm") {
    const root = await run(npm.cmd, [...npm.args, "root", "-g"], { timeoutMs: 30_000 });
    const globalDir = path.join(root.stdout.trim(), PACKAGE_NAME);
    if (root.code !== 0 || !samePath(globalDir, packageDir, platform))
      return fail(
        tr(
          `T3Host 不是由当前 npm 全局安装的（${packageDir}）。请用安装它的包管理器更新。`,
          `T3Host at ${packageDir} is not managed by this npm. Update it with the package manager that installed it.`,
        ),
      );
  }

  // Copies and source checkouts get a new private copy; the checkout itself is never touched.
  const privateCopy = channel !== "npm";
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-release-"));
  try {
    const file = path.join(cwd, ASSET);
    print(`→ GitHub Release v${latest.version}`);
    const download = await run(
      "gh",
      [
        "release",
        "download",
        `v${latest.version}`,
        "-R",
        `github.com/${RELEASE_REPO}`,
        "-p",
        ASSET,
        "-O",
        file,
      ],
      ghOptions(120_000),
    );
    if (download.code !== 0) return fail(tr("下载失败：", "Download failed: ") + ghFailure(download));
    const digest = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    if (`sha256:${digest}` !== latest.digest)
      return fail(
        tr(
          "安装包 SHA-256 校验失败，已停止安装。",
          "Installation stopped because the package SHA-256 digest did not match.",
        ),
      );
    const spec = `./${ASSET}`;
    const tool = privateCopy ? npx : npm;
    const args = privateCopy
      ? [
          "--offline",
          "--yes",
          spec,
          "setup",
          "--copy",
          "--no-shortcut",
          "--no-launch",
          "--data-dir",
          deps.dataDir,
        ]
      : ["i", "-g", "--offline", spec];
    print(`→ ${privateCopy ? "npx" : "npm"} ${args.join(" ")}`);
    if ((await interactive(tool.cmd, [...tool.args, ...args], { cwd })) !== 0)
      return fail(tr("安装新版本失败。", "Installing the new version failed."));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }

  // setup redirects the launcher for a private copy. npm replaces its files in place.
  const next = readInstallInfo(deps.dataDir);
  const installedDir = privateCopy ? next?.packageDir : packageDir;
  if (
    !installedDir ||
    (privateCopy && next?.kind !== "copy") ||
    readPackageVersion(installedDir) !== latest.version
  ) {
    return fail(
      tr(
        `安装后未找到 T3Host v${latest.version}，请检查安装记录。`,
        `Could not verify T3Host v${latest.version} after installation. Check the installation record.`,
      ),
    );
  }
  const cliPath = path.join(installedDir, "bin", "cli.mjs");
  if (!privateCopy && next?.kind === "link" && samePath(next.packageDir, installedDir, platform)) {
    // npm does not run setup. Keep the version reported by diagnostics in sync.
    writeJsonFileAtomic(installPaths(deps.dataDir).file, { ...next, version: latest.version }, 0o644);
  }
  result.updated = true;

  // Hot-swap a running bridge so the new version is live without restarting T3 Code.
  if (await status()) {
    const swapped = await hotSwap(cliPath);
    result.hotSwapped = Boolean(swapped);
    if (!swapped)
      result.note = tr(
        "新版本已安装，但没能自动切换正在运行的 T3Host。下次用「T3Host」打开 T3 Code 时生效。",
        "Installed, but the running T3Host could not be switched over; it takes effect next time you open T3 Code with “T3Host”.",
      );
  }
  return result;
}

export function formatUpdateResult(r: UpdateResult, check: boolean): string {
  const lines: string[] = [];
  const where = `${r.channel} · ${r.packageDir}`;
  lines.push(tr(`T3Host ${r.current}（${where}）`, `T3Host ${r.current} (${where})`));
  if (!r.ok) {
    lines.push(`✗ ${r.note ?? ""}`);
    return lines.join("\n");
  }
  const release = `GitHub Releases v${r.latest}`;
  if (!r.updateAvailable) {
    lines.push(
      r.latest === r.current
        ? tr(`✓ 已是最新版本（${release}）。`, `✓ Up to date (${release}).`)
        : tr(
            `✓ 当前版本 ${r.current} 高于最新稳定版（${release}），无需更新。`,
            `✓ ${r.current} is newer than the latest stable release (${release}).`,
          ),
    );
    return lines.join("\n");
  }
  if (check) {
    lines.push(
      tr(
        `↑ ${release} 可用。运行 ${r.command} 安装。`,
        `↑ ${release} is available. Run ${r.command} to install it.`,
      ),
    );
    return lines.join("\n");
  }
  lines.push(
    tr(`✓ 已更新到 v${r.latest}（GitHub Releases）。`, `✓ Updated to v${r.latest} (GitHub Releases).`),
  );
  if (r.channel === "git")
    lines.push(
      tr(
        "✓ 快捷方式已切换到数据目录中的私有副本，源码目录保持不变。",
        "✓ Shortcuts now use the private copy in the data folder. Your checkout is unchanged.",
      ),
    );
  if (r.hotSwapped)
    lines.push(
      tr(
        "✓ 已热切换正在运行的 T3Host，T3 Code 无需重启。",
        "✓ Switched the running T3Host over; no T3 Code restart needed.",
      ),
    );
  if (r.note) lines.push(`! ${r.note}`);
  return lines.join("\n");
}
