import fs from "node:fs";
import path from "node:path";

export type Logger = (...parts: unknown[]) => void;

const MAX_LOG_BYTES = 1_000_000;

/** Keeps a log bounded: once it passes ~1 MB it is moved to `<name>.1` (one generation). */
export function rotateLog(logPath: string, maxBytes = MAX_LOG_BYTES): void {
  try {
    if (fs.statSync(logPath).size > maxBytes) fs.renameSync(logPath, `${logPath}.1`);
  } catch {}
}

const fmt = (part: unknown) => (part instanceof Error ? part.stack || part.message : String(part));

/** Appends timestamped lines to `logPath` and mirrors them to `echo` (if given). */
export function createFileLogger(logPath: string, echo?: Logger | null): Logger {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
  } catch {}
  rotateLog(logPath);
  return (...parts) => {
    const line = `[${new Date().toISOString()}] ${parts.map(fmt).join(" ")}`;
    try {
      fs.appendFileSync(logPath, `${line}\n`, "utf8");
    } catch {}
    echo?.(...parts);
  };
}
