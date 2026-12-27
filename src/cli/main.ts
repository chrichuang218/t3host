// T3Host CLI entry (bundled to dist/cli.mjs).

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tr } from "../core/i18n";
import { openWithSystem } from "../core/open";
import { defaultDataDir } from "../core/paths";
import { createHostDeps } from "../host/deps";
import { formatDiagnosticReport, formatDoctor, ISSUES_URL, runDoctor } from "../host/doctor";
import { type LaunchOutcome, readStatus, runAttach, runLaunch, runStop } from "../host/flows";
import { performSetup, readInstallInfo } from "../host/install";
import { readT3Version } from "../host/t3app";
import { formatUpdateResult, runUpdate } from "../host/update";
import { recordUpdateJob } from "../host/update-job";
import { CageError } from "../modules/claude-bridge/contract";
import { installBridge } from "../modules/claude-bridge/install";
import { changeTrustedRoots, previewShare } from "../modules/claude-bridge/share";
import { reportToCsv } from "../modules/skill-stats/backend/csv";
import { syncAndBuildReport } from "../modules/skill-stats/backend/service";
import { VERSION } from "../version";
import { startWebDashboard } from "../web/server";
import { type CliOptions, parseArgs } from "./args";
import { formatTerminalReport } from "./print-report";

export const HELP = `T3Host v${VERSION} — zero-patch runtime enhancement host for the official T3 Code

Usage:
  t3host setup [--app PATH]          Install the "T3Host" shortcuts (Desktop + Start Menu)
  t3host [launch]                    Open T3 Code with T3Host (focuses it if already running)
  t3host status [--json]             Show whether T3Host is attached
  t3host stop                        Detach T3Host (T3 Code keeps running)
  t3host attach [--port N] [--replace]
                                     Attach to a T3 Code started with a CDP port (hot-swap with --replace)
  t3host doctor [--json] [--report]  Diagnose problems (--report writes a redacted bug report)
  t3host skills [options]            Skill usage in the terminal (alias: report)
  t3host web [--port N] [--no-open]  Stats and diagnostics in your browser (127.0.0.1 only)
  t3host claude-setup [--account N]  Prepare the Claude · Cage provider (--check to verify)
  t3host claude-trust [--add DIR | --remove DIR | --test DIR]
                                     Folders whose Git repositories Cage may share on first use
  t3host update [--check] [--json]   Check for or install the latest GitHub release (via gh)

Setup options:
  --app PATH          Use this T3 Code executable
  --copy | --link     Install a private copy under ~/.t3host/app, or run from here (default: auto)
  --no-shortcut       Skip shortcut creation     --no-launch   Do not offer to start T3 Code
  -y, --yes           Answer yes to prompts (including "restart T3 Code?")

Skill stats options:
  --range today|7d|30d|all   --provider all|codex|claude|antigravity|…   --trigger all|manual|auto
  --source personal,plugin,system   --no-builtin (hide system skills)
  --query TEXT   --top N   --json | --csv   --rebuild   --db PATH

Global:
  --data-dir PATH     T3Host data directory (default: ~/.t3host)
  -v, --version       Print version
`;

const FAILED_OUTCOMES = new Set<LaunchOutcome | string>([
  "t3-not-found",
  "spawn-failed",
  "restart-failed",
  "lock-busy",
  "no-cdp",
]);

function abortOnSignals(): AbortController {
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());
  return controller;
}

const isTty = () => Boolean(process.stdout.isTTY);

async function cmdSetup(opts: CliOptions): Promise<void> {
  const deps = createHostDeps({ dataDir: opts.dataDir, assumeYes: opts.yes });
  const ok = (s: string) => console.log(`  ✓ ${s}`);
  const warn = (s: string) => console.log(`  ! ${s}`);
  console.log(`\n✦ T3Host ${VERSION} setup\n`);
  ok(`Node.js ${process.versions.node}  ${process.execPath}`);

  const exe = deps.findExe(opts.appPath);
  if (exe) {
    const v = await readT3Version(exe);
    ok(`T3 Code${v ? ` ${v}` : ""}  ${exe}`);
  } else if (!opts.noShortcut) {
    warn(
      tr(
        "未找到官方 T3 Code。请安装 T3 Code 或用 --app 指定路径。",
        "Official T3 Code was not found. Install T3 Code or pass --app.",
      ),
    );
  }

  const res = await performSetup({
    dataDir: deps.dataDir,
    appPath: opts.appPath,
    mode: opts.installMode,
    shortcuts: !opts.noShortcut,
  });
  ok(
    res.info.kind === "copy"
      ? tr(`已安装到 ${res.info.packageDir}`, `Installed to ${res.info.packageDir}`)
      : tr(`从当前位置运行：${res.info.packageDir}`, `Running from ${res.info.packageDir}`),
  );
  for (const s of res.shortcuts.shortcuts) ok(tr(`快捷方式：${s}`, `Shortcut: ${s}`));
  for (const r of res.shortcuts.removed) ok(tr(`已清理旧版启动器：${r}`, `Removed legacy launcher: ${r}`));
  for (const w of res.shortcuts.warnings) warn(w);

  if (res.shortcuts.shortcuts.length && !res.shortcuts.warnings.length)
    console.log(
      `\n${tr(
        "以后双击「T3Host」打开 T3 Code 即可。如果 T3 Code 已经开着，T3Host 会询问是否重启它一次。",
        "From now on, open T3 Code with “T3Host”. If T3 Code is already open, T3Host will offer to restart it once.",
      )}`,
    );
  if (opts.noLaunch || !exe) return;
  const launchNow = await deps.dialogs.confirm({
    message: tr("现在用 T3Host 打开 T3 Code 吗？", "Open T3 Code with T3Host now?"),
    confirmLabel: tr("打开", "Open"),
  });
  if (!launchNow) return;
  const child = spawn(process.execPath, [res.info.cliPath, "launch", ...(opts.yes ? ["--yes"] : [])], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  console.log(tr("  → 正在后台启动…", "  → Starting in the background…"));
}

export async function main(argv: string[]): Promise<void> {
  const { cmd, opts, unknown } = parseArgs(argv);
  if (opts.version) {
    console.log(VERSION);
    return;
  }
  if (opts.help || cmd === "help") {
    console.log(HELP);
    return;
  }
  if (unknown.length) console.error(`[t3host] Ignoring unknown option(s): ${unknown.join(" ")}`);

  const dataDir = opts.dataDir || defaultDataDir();

  switch (cmd) {
    case "claude-setup": {
      if (unknown.length || opts.extraArgs.length || (opts.account !== null && !/^\d+$/.test(opts.account)))
        throw new Error("Usage: t3host claude-setup [--account N] [--check] [--json]");
      const result = await installBridge(dataDir, opts.account, opts.check);
      if (opts.format !== "json")
        console.log(
          opts.check
            ? tr(
                "提供方配置与 Cage 出口检查通过。登录和额度请在 T3Host → Claude · Cage 中单独检查。",
                "Provider configuration and Cage route verified. Check sign-in and limits separately in T3Host → Claude · Cage.",
              )
            : tr(
                "启动器已就绪。请在 T3 提供方设置中添加此 Claude 实例，保持本机 Claude 关闭。",
                "Launcher ready. Add this Claude instance in T3 Providers. Keep local Claude disabled.",
              ),
        );
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    case "claude-trust": {
      const { addRoot: add, removeRoot: remove, testPath: test } = opts;
      if (unknown.length || opts.extraArgs.length || [add, remove, test].filter((v) => v !== null).length > 1)
        throw new Error("Usage: t3host claude-trust [--add DIR | --remove DIR | --test DIR] [--json]");
      if (process.platform !== "win32" && process.platform !== "darwin")
        throw new Error(
          tr("Claude · Cage 仅支持 Windows 和 macOS。", "Claude · Cage requires Windows or macOS."),
        );
      try {
        const result = test
          ? await previewShare(dataDir, path.resolve(test))
          : changeTrustedRoots(dataDir, { add, remove });
        if (opts.format !== "json" && add)
          console.log(
            tr(
              "已信任。Claude · Cage 首次在其中的 Git 仓库对话时，只共享该仓库。需使用本版本生成的启动器。",
              "Trusted. The first Claude · Cage chat in a Git repository below it shares that repository only. This needs a launcher created by this version.",
            ),
          );
        if (opts.format !== "json" && remove)
          console.log(
            tr(
              "已移除。之前共享的仓库仍保留在 Cage 中，可在那里移除。",
              "Removed. Repositories already shared stay in Cage until you remove them there.",
            ),
          );
        console.log(JSON.stringify(result, null, 2));
      } catch (error) {
        throw error instanceof CageError ? new Error(error.detail ?? error.issue) : error;
      }
      return;
    }
    case "launch": {
      // WScript's hidden console still reports a TTY on Windows.
      const terminal = !opts.desktop && isTty();
      const deps = createHostDeps({
        dataDir,
        assumeYes: opts.yes,
        interactive: terminal && !!process.stdin.isTTY,
        echo: terminal ? console.log : null,
      });
      const controller = abortOnSignals();
      try {
        const outcome = await runLaunch(deps, {
          appPath: opts.appPath ?? readInstallInfo(dataDir)?.appPath ?? null,
          port: opts.port,
          dbPath: opts.dbPath,
          extraArgs: opts.extraArgs,
          allowUrlPrefixes: opts.allowUrlPrefixes,
          signal: controller.signal,
        });
        if (FAILED_OUTCOMES.has(outcome)) process.exitCode = 1;
      } catch (err) {
        deps.log("Launch failed:", err);
        // Shortcut launches have no console: surface the problem in a dialog.
        if (!terminal) {
          await deps.dialogs.alert({
            error: true,
            message: `${tr("T3Host 启动失败：", "T3Host failed to start: ")}${(err as Error).message}\n\n${tr(
              "运行 `t3host doctor` 查看详情。",
              "Run `t3host doctor` for details.",
            )}`,
          });
        }
        throw err;
      }
      return;
    }
    case "attach": {
      // A hot replacement can inherit a hidden Windows console that reports a
      // TTY. A later restart prompt there would block every shortcut launch.
      const desktop = opts.desktop || (process.platform === "win32" && opts.replace);
      const deps = createHostDeps({
        dataDir,
        assumeYes: opts.yes,
        interactive: desktop ? false : undefined,
        echo: opts.desktop ? null : console.log,
      });
      const controller = abortOnSignals();
      const outcome = await runAttach(deps, {
        port: opts.port,
        replace: opts.replace,
        dbPath: opts.dbPath,
        allowUrlPrefixes: opts.allowUrlPrefixes,
        signal: controller.signal,
      });
      if (FAILED_OUTCOMES.has(outcome)) process.exitCode = 1;
      return;
    }
    case "stop": {
      const res = await runStop(createHostDeps({ dataDir }));
      console.log(
        res === "stopped"
          ? tr("T3Host 已停止，T3 Code 继续运行。", "T3Host stopped; T3 Code keeps running.")
          : res === "not-running"
            ? tr("T3Host 没有在运行。", "T3Host is not running.")
            : tr("已请求停止，但进程还没退出。", "Stop requested, but the process has not exited yet."),
      );
      if (res === "timeout") process.exitCode = 1;
      return;
    }
    case "status": {
      const status = await readStatus(dataDir);
      if (opts.format === "json") {
        console.log(JSON.stringify(status, null, 2));
        return;
      }
      if (!status) {
        console.log(tr("T3Host 没有在运行。", "T3Host is not running."));
        return;
      }
      const mounted = status.windows.filter((w) => w.renderer).length;
      console.log(
        tr(
          `T3Host ${status.version} 运行中 · pid ${status.pid} · ${status.phase} · CDP 127.0.0.1:${status.cdpPort ?? "-"} · 窗口 ${status.windows.length}（入口已挂载 ${mounted}）`,
          `T3Host ${status.version} running · pid ${status.pid} · ${status.phase} · CDP 127.0.0.1:${status.cdpPort ?? "-"} · ${status.windows.length} window(s) (entry mounted in ${mounted})`,
        ),
      );
      return;
    }
    case "setup":
    case "shortcut":
      if (cmd === "shortcut")
        console.log(tr("（shortcut 已并入 setup）", "(`shortcut` is now part of `setup`)"));
      await cmdSetup(opts);
      return;
    case "doctor": {
      const deps = createHostDeps({ dataDir });
      const report = await runDoctor(deps, { dataDir, dbPath: opts.dbPath, appPath: opts.appPath });
      if (opts.format === "json") console.log(JSON.stringify(report, null, 2));
      else console.log(formatDoctor(report));
      if (opts.report) {
        const out = path.join(dataDir, "diagnostics", `t3host-diagnostics-${Date.now()}.md`);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, formatDiagnosticReport(report), "utf8");
        console.log(
          `\n${tr("已生成脱敏诊断报告：", "Redacted diagnostic report written to:")} ${out}\n${tr(
            "检查内容后，可粘贴到：",
            "Review it, then paste it into a new issue:",
          )} ${ISSUES_URL}`,
        );
      }
      if (report.checks.some((c) => c.status === "fail")) process.exitCode = 1;
      return;
    }
    case "web": {
      if (opts.embed || opts.outPath) {
        console.error(
          tr(
            "`web --embed/--out` 已在 0.2 移除。终端查看请用 `t3host skills`，数据导出用 `t3host skills --json|--csv`，交互看板用 `t3host web`。",
            "`web --embed/--out` was removed in 0.2. Use `t3host skills` in the terminal, `t3host skills --json|--csv` to export, or `t3host web` for the dashboard.",
          ),
        );
        process.exitCode = 1;
        return;
      }
      const deps = createHostDeps({ dataDir });
      const dash = await startWebDashboard({
        dataDir,
        dbPath: opts.dbPath,
        port: opts.port ?? undefined,
        doctorDeps: deps,
        log: deps.log,
      });
      console.log(
        tr(
          `T3Host 仪表盘：${dash.url}\n（仅本机可访问，按 Ctrl+C 退出）`,
          `T3Host dashboard: ${dash.url}\n(local only; press Ctrl+C to quit)`,
        ),
      );
      if (opts.open) openWithSystem(dash.url);
      await new Promise<void>((resolve) => {
        const quit = () => resolve();
        process.once("SIGINT", quit);
        process.once("SIGTERM", quit);
      });
      await dash.close();
      return;
    }
    case "update":
    case "upgrade": {
      // Recorded so Settings can show it (and an install it started can report back).
      const result = await recordUpdateJob(dataDir, opts.check ? "check" : "install", () =>
        runUpdate({ dataDir }, { check: opts.check }),
      );
      if (opts.format === "json") console.log(JSON.stringify(result, null, 2));
      else console.log(formatUpdateResult(result, opts.check));
      if (!result.ok) process.exitCode = 1;
      return;
    }
    case "skills":
    case "report": {
      const report = await syncAndBuildReport({
        dataDir,
        dbPathOverride: opts.dbPath,
        resetArchive: opts.resetArchive,
        options: {
          range: opts.range,
          provider: opts.provider,
          trigger: opts.trigger,
          query: opts.query,
          sources: opts.sources,
        },
      });
      if (opts.format === "json") console.log(JSON.stringify(report, null, 2));
      else if (opts.format === "csv") process.stdout.write(reportToCsv(report));
      else console.log(formatTerminalReport(report, opts.top));
      return;
    }
    default:
      console.error(`Unknown command: ${cmd}\n`);
      console.log(HELP);
      process.exitCode = 1;
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(`[t3host] Error: ${err?.message || err}`);
  process.exitCode = 1;
});
