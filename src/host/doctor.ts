// `t3host doctor`: one place that explains what works, what does not, and what to do about it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandRunner } from "../core/exec";
import { tr } from "../core/i18n";
import { defaultDataDir } from "../core/paths";
import { redactDeep } from "../core/redact";
import { readStartupRecords, type StartupRecord } from "../core/startup-record";
import { missingTables } from "../core/statedb";
import { SESSION_USAGE_TABLES } from "../modules/session-usage/backend/query";
import { readArchive, skillStatsArchivePath } from "../modules/skill-stats/backend/archive";
import { resolveStateDbPath } from "../modules/skill-stats/backend/inventory";
import { missingStateTables } from "../modules/skill-stats/backend/statedb";
import { VERSION } from "../version";
import type { BridgeStatus } from "./control";
import { readStatus } from "./flows";
import { readInstallInfo } from "./install";
import { type ProcessProbe, parseCdpPort } from "./processes";
import { readT3Version } from "./t3app";

export type CheckStatus = "ok" | "warn" | "fail" | "info";

export interface DoctorCheck {
  id: string;
  status: CheckStatus;
  title: string;
  detail?: string;
  hint?: string;
}

export interface DoctorReport {
  t3hostVersion: string;
  platform: string;
  node: string;
  generatedAt: string;
  t3Version: string | null;
  checks: DoctorCheck[];
  bridge: BridgeStatus | null;
  lastStartup: StartupRecord | null;
}

export interface DoctorDeps {
  probe: ProcessProbe;
  findExe(appPath?: string | null): string | null;
  cdpAlive(port: number): Promise<boolean>;
  run?: CommandRunner;
}

export const ISSUES_URL = "https://github.com/chrichuang218/t3host/issues/new";

export async function runDoctor(
  deps: DoctorDeps,
  {
    dataDir,
    dbPath,
    appPath,
  }: { dataDir?: string | null; dbPath?: string | null; appPath?: string | null } = {},
): Promise<DoctorReport> {
  const dir = dataDir || defaultDataDir();
  const checks: DoctorCheck[] = [];
  const add = (c: DoctorCheck) => checks.push(c);

  const [major, minor] = process.versions.node.split(".").map(Number);
  add(
    major > 22 || (major === 22 && minor >= 13)
      ? { id: "node", status: "ok", title: `Node.js ${process.versions.node}`, detail: process.execPath }
      : {
          id: "node",
          status: "fail",
          title: `Node.js ${process.versions.node}`,
          hint: tr("需要 Node.js 22.13 或更高版本。", "Node.js 22.13 or newer is required."),
        },
  );

  const install = readInstallInfo(dir);
  if (!install) {
    add({
      id: "install",
      status: "warn",
      title: tr("尚未运行 setup", "Not set up yet"),
      hint: tr(
        "运行 `t3host setup` 创建「T3Host」快捷方式。",
        "Run `t3host setup` to create the “T3Host” shortcut.",
      ),
    });
  } else {
    const missing = [install.nodePath, install.cliPath].filter((p) => !fs.existsSync(p));
    add({
      id: "install",
      status: missing.length ? "fail" : "ok",
      title: tr(
        `已安装 T3Host ${install.version}（${install.kind}）`,
        `T3Host ${install.version} installed (${install.kind})`,
      ),
      detail: install.packageDir,
      hint: missing.length
        ? tr(
            `缺少：${missing.join(", ")}。请重新运行 \`t3host setup\`。`,
            `Missing: ${missing.join(", ")}. Re-run \`t3host setup\`.`,
          )
        : install.version !== VERSION
          ? tr(
              `当前命令是 ${VERSION}，快捷方式使用 ${install.version}。`,
              `This command is ${VERSION}; the shortcut uses ${install.version}.`,
            )
          : undefined,
    });
    const present = install.shortcuts.filter((s) => fs.existsSync(s));
    add({
      id: "shortcuts",
      status: present.length ? "ok" : "warn",
      title: tr(
        `快捷方式 ${present.length}/${install.shortcuts.length}`,
        `Shortcuts ${present.length}/${install.shortcuts.length}`,
      ),
      detail: present.join("\n") || undefined,
      hint: present.length
        ? undefined
        : tr("运行 `t3host setup` 重新创建。", "Run `t3host setup` to recreate them."),
    });
  }

  const exe = deps.findExe(appPath ?? install?.appPath ?? null);
  const t3Version = exe ? await readT3Version(exe, deps.run) : null;
  add(
    exe
      ? { id: "t3-app", status: "ok", title: `T3 Code ${t3Version ?? ""}`.trim(), detail: exe }
      : {
          id: "t3-app",
          status: "fail",
          title: tr("未找到 T3 Code 桌面端", "T3 Code desktop app not found"),
          hint: tr(
            "安装官方 T3 Code，或用 `t3host setup --app <路径>` 指定。",
            "Install the official T3 Code or pass `t3host setup --app <path>`.",
          ),
        },
  );

  if (exe) {
    const procs = await deps.probe.listT3MainProcesses(exe).catch(() => []);
    if (procs.length === 0) {
      add({ id: "t3-process", status: "info", title: tr("T3 Code 未运行", "T3 Code is not running") });
    } else {
      const ports = procs.map((p) => parseCdpPort(p.commandLine)).filter((p): p is number => p !== null);
      const live = [];
      for (const port of ports) if (await deps.cdpAlive(port)) live.push(port);
      add(
        live.length
          ? {
              id: "t3-process",
              status: "ok",
              title: tr("T3 Code 运行中，已开启本地调试端口", "T3 Code running with local CDP"),
              detail: live.map((p) => `127.0.0.1:${p}`).join(", "),
            }
          : {
              id: "t3-process",
              status: "warn",
              title: tr("T3 Code 运行中，但不是由 T3Host 启动的", "T3 Code is running without T3Host"),
              hint: tr(
                "通过「T3Host」快捷方式打开，T3Host 会提示重启一次。",
                "Open it through the “T3Host” shortcut; T3Host will offer a one-time restart.",
              ),
            },
      );
    }
  }

  const bridge = await readStatus(dir);
  if (!bridge) {
    add({ id: "bridge", status: "info", title: tr("T3Host 未运行", "T3Host is not running") });
  } else {
    const mounted = bridge.windows.filter((w) => w.renderer).length;
    add({
      id: "bridge",
      status: bridge.windows.length > 0 && mounted < bridge.windows.length ? "warn" : "ok",
      title: tr(
        `T3Host ${bridge.version} 运行中（pid ${bridge.pid}，${bridge.phase}）`,
        `T3Host ${bridge.version} running (pid ${bridge.pid}, ${bridge.phase})`,
      ),
      detail: tr(
        `窗口 ${bridge.windows.length}，入口已挂载 ${mounted}`,
        `${bridge.windows.length} window(s), entry mounted in ${mounted}`,
      ),
      hint:
        bridge.windows.length > 0 && mounted < bridge.windows.length
          ? tr(
              "已连接但侧栏入口没有出现：T3 Code 界面可能已更新，请提交诊断报告。",
              "Attached but the sidebar entry is missing: T3 Code's UI may have changed. Please file a diagnostic report.",
            )
          : undefined,
    });
  }

  const resolvedDb = resolveStateDbPath({ dbPathOverride: dbPath });
  if (!fs.existsSync(resolvedDb)) {
    add({
      id: "statedb",
      status: "warn",
      title: tr("未找到 T3 Code 状态数据库", "T3 Code state database not found"),
      detail: resolvedDb,
      hint: tr(
        "至少用 T3 Code 对话一次，或用 --db 指定 statev2.sqlite。",
        "Use T3 Code at least once, or pass --db <statev2.sqlite>.",
      ),
    });
  } else {
    try {
      const missing = missingStateTables(resolvedDb);
      add(
        missing.length
          ? {
              id: "statedb",
              status: "fail",
              title: tr("T3 Code 数据结构不兼容", "Incompatible T3 Code data schema"),
              detail: missing.join(", "),
              hint: tr(
                "T3 Code 可能更新了内部表结构，请提交诊断报告。",
                "T3 Code may have changed its internal tables. Please file a diagnostic report.",
              ),
            }
          : {
              id: "statedb",
              status: "ok",
              title: tr("只读访问 statev2.sqlite 正常", "Read-only access to statev2.sqlite"),
              detail: resolvedDb,
            },
      );
      const usageMissing = missingTables(resolvedDb, SESSION_USAGE_TABLES);
      add(
        usageMissing.length
          ? {
              id: "session-usage",
              status: "warn",
              title: tr("单会话用量所需的数据表缺失", "Tables for session usage are missing"),
              detail: usageMissing.join(", "),
              hint: tr(
                "输入框里的用量胶囊会自动隐藏，其余功能不受影响。请提交诊断报告。",
                "The usage capsule in the composer stays hidden; nothing else is affected. Please file a diagnostic report.",
              ),
            }
          : {
              id: "session-usage",
              status: "ok",
              title: tr(
                "单会话用量：可读取轮次与上下文数据",
                "Session usage: turn and context data readable",
              ),
            },
      );
    } catch (err) {
      add({
        id: "statedb",
        status: "fail",
        title: tr("无法读取 statev2.sqlite", "Cannot read statev2.sqlite"),
        detail: (err as Error).message,
      });
    }
  }

  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, "ok");
    fs.rmSync(probe, { force: true });
    const archive = await readArchive(skillStatsArchivePath(dir));
    add({
      id: "data-dir",
      status: "ok",
      title: tr(
        `数据目录可写，归档 ${Object.keys(archive.events).length} 条`,
        `Data dir writable, ${Object.keys(archive.events).length} archived events`,
      ),
      detail: dir,
    });
  } catch (err) {
    add({
      id: "data-dir",
      status: "fail",
      title: tr("数据目录不可写", "Data directory is not writable"),
      detail: `${dir}: ${(err as Error).message}`,
    });
  }

  const legacyDir = path.join(os.homedir(), ".t3-skill-stats");
  if (fs.existsSync(legacyDir)) {
    add({
      id: "legacy",
      status: "info",
      title: tr("发现旧版 t3-skill-stats 数据目录", "Legacy t3-skill-stats data found"),
      detail: legacyDir,
      hint: tr(
        "其中的统计已自动合并，确认无误后可手动删除该目录。",
        "Its history is merged automatically; you may delete it once you're happy.",
      ),
    });
  }

  const lastStartup = readStartupRecords(dir)[0] ?? null;
  if (lastStartup) {
    const failed = lastStartup.stages.find((s) => !s.ok);
    const good = [
      "ready",
      "focused-existing",
      "reopen-requested",
      "already-starting",
      "stopped",
      "t3-closed",
    ].includes(lastStartup.outcome ?? "");
    add({
      id: "last-startup",
      status: good || !lastStartup.outcome ? "ok" : "warn",
      title: tr(
        `最近一次启动：${lastStartup.outcome ?? "进行中"}（${lastStartup.startedAt}）`,
        `Last launch: ${lastStartup.outcome ?? "in progress"} (${lastStartup.startedAt})`,
      ),
      detail: failed ? `${failed.name}: ${failed.detail ?? "failed"}` : undefined,
    });
  }

  return {
    t3hostVersion: VERSION,
    platform: `${process.platform}-${process.arch} (${os.release()})`,
    node: process.versions.node,
    generatedAt: new Date().toISOString(),
    t3Version,
    checks,
    bridge,
    lastStartup,
  };
}

const ICON: Record<CheckStatus, string> = { ok: "✓", warn: "!", fail: "✗", info: "·" };

export function formatDoctor(report: DoctorReport): string {
  const lines = [`T3Host ${report.t3hostVersion} · ${report.platform} · Node ${report.node}`, ""];
  for (const c of report.checks) {
    lines.push(`  ${ICON[c.status]} ${c.title}`);
    if (c.detail) for (const d of c.detail.split("\n")) lines.push(`      ${d}`);
    if (c.hint) lines.push(`      → ${c.hint}`);
  }
  const failing = report.checks.filter((c) => c.status === "fail").length;
  const warnings = report.checks.filter((c) => c.status === "warn").length;
  lines.push("");
  lines.push(
    failing || warnings
      ? tr(`${failing} 个错误，${warnings} 个提醒。`, `${failing} error(s), ${warnings} warning(s).`)
      : tr("一切正常。", "Everything looks good."),
  );
  return lines.join("\n");
}

/** Markdown diagnostic report with personal data removed (home, user name, routes, secrets). */
export function formatDiagnosticReport(report: DoctorReport): string {
  const safe = redactDeep(report);
  return [
    "## T3Host diagnostic report",
    "",
    `- T3Host: ${safe.t3hostVersion}`,
    `- T3 Code: ${safe.t3Version ?? "unknown"}`,
    `- Platform: ${safe.platform}`,
    `- Node.js: ${safe.node}`,
    `- Generated: ${safe.generatedAt}`,
    "",
    "### Checks",
    "",
    "```text",
    formatDoctor(safe),
    "```",
    "",
    "### Last launch",
    "",
    "```json",
    JSON.stringify(safe.lastStartup, null, 2),
    "```",
    "",
    "_Home directory, user name, thread routes and secrets were removed automatically. No data was sent anywhere._",
    "",
  ].join("\n");
}
