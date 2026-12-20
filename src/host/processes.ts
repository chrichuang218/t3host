// Discovering and gracefully closing the official T3 Code main process. Never force-kills.

import fs from "node:fs";
import path from "node:path";
import { type CommandRunner, psQuote, runCommand, runPowerShell } from "../core/exec";
import { macAppBundleOf } from "./t3app";

export interface T3Process {
  pid: number;
  ppid: number;
  commandLine: string;
}

/** `--remote-debugging-port=N` from a T3 Code command line. */
export function parseCdpPort(commandLine: string): number | null {
  const m = commandLine.match(/--remote-debugging-port[=\s]+"?(\d{2,5})/);
  if (!m) return null;
  const port = Number(m[1]);
  return port > 0 && port < 65536 ? port : null;
}

// The bundled server uses the same executable and can briefly outlive its window.
const isHelper = (commandLine: string) => /\s--(?:type=|bootstrap-fd(?:=|\s))/.test(commandLine);

/** The executable path plus its symlink-resolved target (deb/rpm wrappers, /Applications links). */
export function exeAliases(exe: string): string[] {
  const out = new Set([exe]);
  try {
    out.add(fs.realpathSync(exe));
  } catch {}
  return [...out];
}

/** Parses `ps axww -o pid=,ppid=,command=` output into main (non-helper) T3 processes. */
export function parsePsOutput(stdout: string, exe: string | string[]): T3Process[] {
  const exes = Array.isArray(exe) ? exe : [exe];
  const out: T3Process[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const commandLine = m[3];
    const bare = commandLine.startsWith('"') ? commandLine.slice(1) : commandLine;
    if (!exes.some((e) => bare.startsWith(e))) continue;
    if (isHelper(commandLine)) continue;
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), commandLine });
  }
  return out;
}

/** Parses the JSON emitted by the Windows CIM query (object for one result, array for many). */
export function parseWindowsProcessJson(stdout: string): T3Process[] {
  const text = stdout.trim();
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const rows = (Array.isArray(parsed) ? parsed : [parsed]) as Array<Record<string, unknown>>;
  return rows
    .map((r) => ({
      pid: Number(r.ProcessId),
      ppid: Number(r.ParentProcessId),
      commandLine: String(r.CommandLine ?? ""),
    }))
    .filter((p) => Number.isInteger(p.pid) && p.pid > 0 && !isHelper(p.commandLine));
}

/**
 * Linux: match `/proc/<pid>/exe` against the executable (and its realpath). AppImages run from a
 * temporary mount, so they are recognised through the `APPIMAGE` variable they export instead.
 */
export function listLinuxProcesses(exe: string, procRoot = "/proc"): T3Process[] {
  const targets = new Set(exeAliases(exe));
  const isAppImage = /\.appimage$/i.test(exe);
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(procRoot).filter((e) => /^\d+$/.test(e));
  } catch {
    return [];
  }
  const out: T3Process[] = [];
  for (const pid of entries) {
    const base = path.join(procRoot, pid);
    let match = false;
    try {
      match = targets.has(fs.readlinkSync(path.join(base, "exe")).replace(/ \(deleted\)$/, ""));
    } catch {}
    if (!match && isAppImage) {
      try {
        match = fs.readFileSync(path.join(base, "environ"), "utf8").split("\0").includes(`APPIMAGE=${exe}`);
      } catch {}
    }
    if (!match) continue;
    let commandLine = "";
    let ppid = 0;
    try {
      commandLine = fs.readFileSync(path.join(base, "cmdline"), "utf8").split("\0").filter(Boolean).join(" ");
      const stat = fs.readFileSync(path.join(base, "stat"), "utf8");
      ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    } catch {
      continue;
    }
    if (isHelper(commandLine)) continue;
    out.push({ pid: Number(pid), ppid, commandLine });
  }
  return out;
}

export interface ProcessProbe {
  listT3MainProcesses(exe: string): Promise<T3Process[]>;
  gracefulClose(proc: T3Process, exe: string): Promise<{ requested: boolean; detail: string }>;
}

export function createProcessProbe(
  run: CommandRunner = runCommand,
  platform: NodeJS.Platform = process.platform,
  { procRoot = "/proc" }: { procRoot?: string } = {},
): ProcessProbe {
  return {
    async listT3MainProcesses(exe) {
      if (platform === "win32") {
        const res = await runPowerShell(
          [
            `$exe = ${psQuote(exe)}`,
            "$p = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $exe) }",
            "$p | Select-Object ProcessId, ParentProcessId, CommandLine | ConvertTo-Json -Compress",
          ].join("\n"),
          run,
          20_000,
        );
        const all = parseWindowsProcessJson(res.stdout);
        // The main process is the one whose parent is not itself a T3 process.
        const pids = new Set(all.map((p) => p.pid));
        return all.filter((p) => !pids.has(p.ppid));
      }
      let all: T3Process[];
      if (platform === "linux") {
        all = listLinuxProcesses(exe, procRoot);
      } else {
        const res = await run("ps", ["axww", "-o", "pid=,ppid=,command="], { timeoutMs: 10_000 });
        all = parsePsOutput(res.stdout, exeAliases(exe));
      }
      const pids = new Set(all.map((p) => p.pid));
      return all.filter((p) => !pids.has(p.ppid));
    },

    async gracefulClose(proc, exe) {
      if (platform === "win32") {
        // No /F and no /T: sends WM_CLOSE so T3 Code shuts down through its normal quit path.
        const res = await run("taskkill.exe", ["/PID", String(proc.pid)], { timeoutMs: 10_000 });
        return { requested: res.code === 0, detail: (res.stdout || res.stderr).trim() };
      }
      if (platform === "darwin") {
        const bundle = macAppBundleOf(exe);
        const appName = bundle ? path.basename(bundle, ".app") : "T3 Code (Beta)";
        const script = `tell application ${JSON.stringify(appName)} to quit`;
        const res = await run("osascript", ["-e", script], { timeoutMs: 10_000 });
        return { requested: res.code === 0, detail: (res.stdout || res.stderr).trim() };
      }
      try {
        process.kill(proc.pid, "SIGTERM");
        return { requested: true, detail: "SIGTERM" };
      } catch (err) {
        return { requested: false, detail: (err as Error).message };
      }
    },
  };
}
