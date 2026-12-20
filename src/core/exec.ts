import { spawn } from "node:child_process";

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  cmd: string,
  args: string[],
  opts?: { timeoutMs?: number; input?: string; env?: NodeJS.ProcessEnv },
) => Promise<ExecResult>;

/** Runs a command without a shell or window and collects its output (never rejects on exit codes). */
export const runCommand: CommandRunner = (cmd, args, { timeoutMs = 30_000, input, env } = {}) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: env ? { ...process.env, ...env } : process.env,
      });
    } catch (err) {
      resolve({ code: null, stdout: "", stderr: String((err as Error).message) });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish(null);
    }, timeoutMs);
    child.stdout?.setEncoding("utf8").on("data", (d) => {
      stdout += d;
    });
    child.stderr?.setEncoding("utf8").on("data", (d) => {
      stderr += d;
    });
    child.on("error", (err) => {
      stderr += String(err.message);
      finish(null);
    });
    child.on("close", (code) => finish(code));
    if (input !== undefined) child.stdin?.end(input);
    else child.stdin?.end();
  });

export const encodePowerShell = (script: string) => Buffer.from(script, "utf16le").toString("base64");
export const psQuote = (value: string) => `'${String(value).replaceAll("'", "''")}'`;

/** Runs a PowerShell script (UTF-8 output, no profile, hidden) through -EncodedCommand. */
export function runPowerShell(script: string, run: CommandRunner = runCommand, timeoutMs = 30_000) {
  return run(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-WindowStyle",
      "Hidden",
      "-EncodedCommand",
      encodePowerShell(
        `[Console]::OutputEncoding = [Text.Encoding]::UTF8\n$ErrorActionPreference = 'Stop'\n${script}`,
      ),
    ],
    { timeoutMs },
  );
}
