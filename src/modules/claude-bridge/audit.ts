import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type AuditEntry, type AuditMode, type AuditOutcome, isIssue, modes, object } from "./contract";
import { isSafeDir, lstatBigIntIfExists, readSafeFile, sameFileIdentity } from "./safe-file";

export const AUDIT_FILENAME = "audit.jsonl";
export const AUDIT_PREV_FILENAME = "audit.prev.jsonl";
const AUDIT_LOCK_FILENAME = "audit.jsonl.lock";
const ROTATE_BYTES = 32 * 1024;
const MAX_READ_BYTES = 128 * 1024;
const LOCK_STALE_MS = 30_000;
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;

const outcomeSet: ReadonlySet<string> = new Set<AuditOutcome>([
  "started",
  "completed",
  "blocked",
  "terminated",
]);
const modeSet: ReadonlySet<string> = new Set<AuditMode>([...modes, "unknown"]);

export function auditFilePath(dataDir: string): string {
  return path.join(dataDir, "claude-native", AUDIT_FILENAME);
}

function looksSensitiveLabel(value: string): boolean {
  if (value.includes("@")) return true;
  // Catch dotted-quad IPv4 even when surrounded by underscores or letters (e.g. store_192.0.2.75_backup).
  if (/(?:^|[^\d])\d{1,3}(?:\.\d{1,3}){3}(?:$|[^\d])/.test(value)) return true;
  if (/[0-9a-f]{20,}/i.test(value)) return true;
  // Catch common cloud/API credential prefixes even when directly attached to the key payload.
  if (/(?:^|[^A-Za-z0-9])(?:AKIA|ASIA|AIDA|AROA|ABIA|ACCA)[A-Z0-9]{12,}/i.test(value)) return true;
  if (
    /(?:^|[^A-Za-z0-9])(?:sk-[A-Za-z0-9]|pk_(?:live|test)_|gh[pousr]_|glpat-|xox[a-z]*-|ya29\.|AIza[0-9A-Za-z_-])/i.test(
      value,
    )
  )
    return true;
  if (
    /(?:^|[\s._-])(?:sk|pk|ghp|gho|ghu|ghs|glpat|xox[baprs]|akia|bearer|token|secret|passwd|password|apikey)(?:$|[\s._-])/i.test(
      value,
    )
  )
    return true;
  // Reject long single-token high-entropy or all-caps+digits credential-like strings.
  for (const part of value.split(/[\s._-]+/)) {
    if (part.length >= 16 && /^[A-Z0-9]+$/.test(part) && /[A-Z]/.test(part) && /\d/.test(part)) return true;
    if (
      part.length >= 24 &&
      /^[A-Za-z0-9]+$/.test(part) &&
      /[A-Z]/.test(part) &&
      /[a-z]/.test(part) &&
      /\d/.test(part)
    )
      return true;
  }
  return false;
}

export function sanitizeProjectName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 48 ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    !/^[\p{L}\p{N} ._-]+$/u.test(trimmed) ||
    looksSensitiveLabel(trimmed)
  )
    return undefined;
  return trimmed;
}

export function safeProjectLabel(guestRootPath: string): string {
  const base = path.posix.basename(guestRootPath);
  const safe = sanitizeProjectName(base);
  if (safe) return safe;
  const tag = createHash("sha256").update(guestRootPath).digest("hex").slice(0, 6);
  return `project-${tag}`;
}

export function isMaskedExitIp(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\*\.\*$/.exec(raw);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return a <= 255 && b <= 255 && String(a) === v4[1] && String(b) === v4[2];
  }
  return /^[0-9a-f]{1,4}:[0-9a-f]{1,4}::\*$/i.test(raw);
}

export function sanitizeAuditEntry(raw: unknown): AuditEntry | null {
  const data = object(raw);
  const at = data.at;
  const outcome = data.outcome;
  const mode = data.mode;
  if (
    typeof at !== "number" ||
    !Number.isSafeInteger(at) ||
    at <= 0 ||
    typeof outcome !== "string" ||
    !outcomeSet.has(outcome) ||
    typeof mode !== "string" ||
    !modeSet.has(mode)
  )
    return null;

  const entry: AuditEntry = {
    at,
    outcome: outcome as AuditOutcome,
    mode: mode as AuditMode,
  };
  if (typeof data.account === "string" && /^\d{2,10}$/.test(data.account)) entry.account = data.account;
  const project = sanitizeProjectName(data.project);
  if (project) entry.project = project;
  if (isMaskedExitIp(data.exitIpMasked)) entry.exitIpMasked = data.exitIpMasked;
  if (isIssue(data.issue)) entry.issue = data.issue;
  if (
    typeof data.durationMs === "number" &&
    Number.isSafeInteger(data.durationMs) &&
    data.durationMs >= 0 &&
    data.durationMs <= MAX_DURATION_MS
  )
    entry.durationMs = data.durationMs;
  return entry;
}

async function isSafeDirAsync(dir: string): Promise<boolean> {
  try {
    const stat = await fs.promises.lstat(dir);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

async function lstatBigIntIfExistsAsync(file: string): Promise<fs.BigIntStats | null | "invalid"> {
  try {
    const stat = await fs.promises.lstat(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) return "invalid";
    return stat;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "invalid";
  }
}

function parseEntries(text: string): AuditEntry[] {
  const out: AuditEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = sanitizeAuditEntry(JSON.parse(trimmed));
      if (entry) out.push(entry);
    } catch {
      // Ignore malformed or truncated lines.
    }
  }
  return out;
}

function tryRotate(file: string): void {
  const dir = path.dirname(file);
  const lockFile = path.join(dir, AUDIT_LOCK_FILENAME);
  const prevFile = path.join(dir, AUDIT_PREV_FILENAME);
  let lockFd: number | null = null;
  try {
    try {
      const lockStat = fs.lstatSync(lockFile);
      if (lockStat.isFile() && !lockStat.isSymbolicLink() && Date.now() - lockStat.mtimeMs > LOCK_STALE_MS)
        fs.unlinkSync(lockFile);
    } catch {
      // No lock file.
    }
    lockFd = fs.openSync(lockFile, "wx", 0o600);
    const curr = lstatBigIntIfExists(file);
    const prev = lstatBigIntIfExists(prevFile);
    if (!curr || curr === "invalid" || prev === "invalid" || curr.size <= BigInt(ROTATE_BYTES)) return;
    fs.renameSync(file, prevFile);
  } catch {
    // Defer rotation on lock contention or Windows rename lock.
  } finally {
    if (lockFd !== null) {
      try {
        fs.closeSync(lockFd);
      } catch {
        // Ignore close failure.
      }
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // Ignore unlock failure.
      }
    }
  }
}

async function tryRotateAsync(file: string): Promise<void> {
  const dir = path.dirname(file);
  const lockFile = path.join(dir, AUDIT_LOCK_FILENAME);
  const prevFile = path.join(dir, AUDIT_PREV_FILENAME);
  let lockHandle: fs.promises.FileHandle | null = null;
  try {
    try {
      const lockStat = await fs.promises.lstat(lockFile);
      if (lockStat.isFile() && !lockStat.isSymbolicLink() && Date.now() - lockStat.mtimeMs > LOCK_STALE_MS)
        await fs.promises.unlink(lockFile);
    } catch {
      // No lock file.
    }
    lockHandle = await fs.promises.open(lockFile, "wx", 0o600);
    const curr = await lstatBigIntIfExistsAsync(file);
    const prev = await lstatBigIntIfExistsAsync(prevFile);
    if (!curr || curr === "invalid" || prev === "invalid" || curr.size <= BigInt(ROTATE_BYTES)) return;
    await fs.promises.rename(file, prevFile);
  } catch {
    // Defer rotation on lock contention or Windows rename lock.
  } finally {
    if (lockHandle !== null) {
      try {
        await lockHandle.close();
      } catch {
        // Ignore close failure.
      }
      try {
        await fs.promises.unlink(lockFile);
      } catch {
        // Ignore unlock failure.
      }
    }
  }
}

export function appendAudit(file: string, entry: AuditEntry): void {
  const clean = sanitizeAuditEntry(entry);
  if (!clean) return;
  try {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!isSafeDir(dir)) return;
    const before = lstatBigIntIfExists(file);
    if (before === "invalid") return;
    const fd = fs.openSync(file, "a", 0o600);
    let size = 0;
    try {
      const fstat = fs.fstatSync(fd, { bigint: true });
      if (!fstat.isFile() || fstat.nlink !== 1n) return;
      if (before && !sameFileIdentity(before, fstat)) return;
      if (!before) {
        const afterOpen = lstatBigIntIfExists(file);
        if (!afterOpen || afterOpen === "invalid" || !sameFileIdentity(afterOpen, fstat)) return;
      }
      const existingSize = Number(fstat.size);
      // Leading newline guarantees a corrupt non-terminated tail never swallows the new JSON line.
      const payload = (existingSize > 0 ? "\n" : "") + JSON.stringify(clean) + "\n";
      fs.writeSync(fd, payload, null, "utf8");
      size = existingSize + Buffer.byteLength(payload, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    if (size > ROTATE_BYTES) tryRotate(file);
  } catch {
    // Observability must never disrupt fail-closed session enforcement.
  }
}

export async function appendAuditAsync(file: string, entry: AuditEntry): Promise<void> {
  const clean = sanitizeAuditEntry(entry);
  if (!clean) return;
  try {
    const dir = path.dirname(file);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await isSafeDirAsync(dir))) return;
    const before = await lstatBigIntIfExistsAsync(file);
    if (before === "invalid") return;
    const handle = await fs.promises.open(file, "a", 0o600);
    let size = 0;
    try {
      const fstat = await handle.stat({ bigint: true });
      if (!fstat.isFile() || fstat.nlink !== 1n) return;
      if (before && !sameFileIdentity(before, fstat)) return;
      if (!before) {
        const afterOpen = await lstatBigIntIfExistsAsync(file);
        if (!afterOpen || afterOpen === "invalid" || !sameFileIdentity(afterOpen, fstat)) return;
      }
      const existingSize = Number(fstat.size);
      const payload = (existingSize > 0 ? "\n" : "") + JSON.stringify(clean) + "\n";
      await handle.write(payload, null, "utf8");
      size = existingSize + Buffer.byteLength(payload, "utf8");
    } finally {
      await handle.close();
    }
    if (size > ROTATE_BYTES) await tryRotateAsync(file);
  } catch {
    // Observability must never disrupt fail-closed session enforcement.
  }
}

export function readAudit(file: string, limit = 30): AuditEntry[] {
  const safeLimit = Math.max(0, Math.min(200, Math.floor(limit)));
  if (safeLimit === 0) return [];
  try {
    const prevFile = path.join(path.dirname(file), AUDIT_PREV_FILENAME);
    const prevText = readSafeFile(prevFile, MAX_READ_BYTES, true) ?? "";
    const currText = readSafeFile(file, MAX_READ_BYTES, true) ?? "";
    const combined = [...parseEntries(prevText), ...parseEntries(currText)];
    return combined.slice(-safeLimit).reverse();
  } catch {
    return [];
  }
}

export function createAuditWriter(
  file: string,
  write: (target: string, entry: AuditEntry) => Promise<void> = appendAuditAsync,
): {
  record: (entry: AuditEntry) => void;
  flush: () => Promise<void>;
} {
  const queue: AuditEntry[] = [];
  let draining: Promise<void> | null = null;

  const drain = async () => {
    while (queue.length > 0) {
      const next = queue.shift();
      if (!next) continue;
      try {
        await write(file, next);
      } catch {
        // Ignore writer errors so the queue keeps draining.
      }
    }
  };

  const schedule = () => {
    if (draining || queue.length === 0) return;
    draining = Promise.resolve()
      .then(drain)
      .finally(() => {
        draining = null;
        if (queue.length > 0) schedule();
      });
  };

  return {
    record(entry: AuditEntry) {
      if (queue.length >= 64) queue.shift();
      queue.push(entry);
      schedule();
    },
    async flush() {
      while (draining || queue.length > 0) {
        if (!draining) schedule();
        await draining;
      }
    },
  };
}
