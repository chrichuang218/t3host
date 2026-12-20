import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const WINDOWS_OPEN_OK = "T3HOST_OPEN_OK";

export interface OpenCommandSpec {
  cmd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  detached: boolean;
  expectedStdout?: string;
}

export interface OpenOptions {
  platform?: NodeJS.Platform;
  baseEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  detachedGraceMs?: number;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validateHttpUrl(target: string): string {
  if (!target || hasControlChar(target)) {
    throw new Error("Invalid URL target.");
  }
  const parsed = new URL(target);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http and https URLs can be opened.");
  }
  return parsed.href;
}

function validateDirectory(target: string): string {
  if (!target || hasControlChar(target)) {
    throw new Error("Invalid directory target.");
  }
  const resolved = path.resolve(target);
  let isDir = false;
  try {
    isDir = fs.statSync(resolved).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    throw new Error("Target is not an existing directory.");
  }
  return resolved;
}

export function openCommandSpec(
  target: string,
  platform: NodeJS.Platform = process.platform,
  baseEnv: NodeJS.ProcessEnv = process.env,
): OpenCommandSpec {
  if (platform === "win32") {
    // explorer.exe truncates or drops long HTTP URLs (such as OAuth PKCE URLs) and opens File Explorer instead.
    // Invoke ShellExecuteExW through a non-detached hidden PowerShell process (detached: true can exit 0 without
    // executing -Command under Node.js on Windows) reading the literal target from an env var cleared before launch,
    // and emit a stdout sentinel only after Start-Process succeeds.
    const systemRoot = baseEnv.SystemRoot || "C:\\Windows";
    return {
      cmd: path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        `$ErrorActionPreference='Stop'; $t=$env:T3HOST_OPEN_TARGET; Remove-Item Env:T3HOST_OPEN_TARGET -ErrorAction SilentlyContinue; if ([string]::IsNullOrEmpty($t)) { exit 2 }; Start-Process -FilePath $t; [Console]::Out.Write('${WINDOWS_OPEN_OK}')`,
      ],
      env: { ...baseEnv, T3HOST_OPEN_TARGET: target },
      detached: false,
      expectedStdout: WINDOWS_OPEN_OK,
    };
  }
  return {
    cmd: platform === "darwin" ? "open" : "xdg-open",
    args: [target],
    env: baseEnv,
    detached: true,
  };
}

/** Runs an OpenCommandSpec and resolves only once the OS handler launch is confirmed. */
export function execOpenCommand(
  spec: OpenCommandSpec,
  opts: { timeoutMs?: number; detachedGraceMs?: number } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const detachedGraceMs = opts.detachedGraceMs ?? 1000;
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let graceTimer: NodeJS.Timeout | undefined;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (err) reject(err);
      else resolve();
    };
    let child: ReturnType<typeof spawn>;
    const timer = setTimeout(() => {
      try {
        child?.kill();
      } catch {}
      finish(new Error("Timed out launching system open handler."));
    }, timeoutMs);
    timer.unref();
    try {
      child = spawn(spec.cmd, spec.args, {
        env: spec.env,
        detached: spec.detached,
        stdio: spec.expectedStdout ? ["ignore", "pipe", "ignore"] : "ignore",
        windowsHide: true,
      });
    } catch {
      finish(new Error("Failed to launch system open handler."));
      return;
    }
    child.once("error", () => {
      finish(new Error("Failed to launch system open handler."));
    });
    if (spec.expectedStdout) {
      let stdout = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        if (stdout.length < 4096) stdout += chunk;
      });
      child.once("close", (code, signal) => {
        if (code === 0 && signal === null && stdout.includes(spec.expectedStdout!)) {
          finish();
        } else {
          finish(new Error("System open handler did not confirm launch."));
        }
      });
    } else {
      child.once("exit", (code, signal) => {
        if (code === 0 && signal === null) {
          finish();
        } else {
          finish(new Error("System open handler did not confirm launch."));
        }
      });
      child.once("spawn", () => {
        graceTimer = setTimeout(
          () => {
            child.unref();
            finish();
          },
          Math.min(detachedGraceMs, timeoutMs),
        );
        graceTimer.unref();
      });
    }
  });
}

/** Opens an http(s) URL with the OS default browser and rejects with a redacted error on launch failure. */
export async function openUrlWithSystem(url: string, opts: OpenOptions = {}): Promise<void> {
  const safeUrl = validateHttpUrl(url);
  await execOpenCommand(openCommandSpec(safeUrl, opts.platform, opts.baseEnv), {
    timeoutMs: opts.timeoutMs,
    detachedGraceMs: opts.detachedGraceMs,
  });
}

/** Opens an existing local directory with the OS file manager and rejects with a redacted error on failure. */
export async function openDirectoryWithSystem(dir: string, opts: OpenOptions = {}): Promise<void> {
  const safeDir = validateDirectory(dir);
  await execOpenCommand(openCommandSpec(safeDir, opts.platform, opts.baseEnv), {
    timeoutMs: opts.timeoutMs,
    detachedGraceMs: opts.detachedGraceMs,
  });
}

/** Fire-and-forget helper for trusted http(s) URLs and existing local directories (never blocks, never throws). */
export function openWithSystem(target: string): void {
  try {
    const task = /^https?:\/\//i.test(target) ? openUrlWithSystem(target) : openDirectoryWithSystem(target);
    void task.catch(() => {});
  } catch {}
}

/** Shows a file selected in the OS file manager (Explorer / Finder); Linux opens its folder. */
export function revealInFileManager(file: string, platform: NodeJS.Platform = process.platform): void {
  try {
    if (platform === "win32") {
      // explorer.exe rejects `"/select,C:\a b\c"` (libuv quotes the whole arg when spaces exist);
      // it expects `/select,"C:\a b\c"` with normalized backslashes.
      const normalized = path.win32.normalize(file).replace(/"/g, "");
      const child = spawn("explorer.exe", [`/select,"${normalized}"`], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
      child.on("error", () => {});
      child.unref();
      return;
    }
    const [cmd, args] = platform === "darwin" ? ["open", ["-R", file]] : ["xdg-open", [path.dirname(file)]];
    const child = spawn(cmd, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
  } catch {}
}
