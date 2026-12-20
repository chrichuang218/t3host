import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { freshDiagnosis, object, validHash } from "./contract";
import type { CageStatus } from "./dashboard";
import type { Diagnosis, Limit } from "./diagnostic";
import { isSafeDir, lstatBigIntIfExists, readSafeFile, sameFileIdentity } from "./safe-file";

interface Key {
  account: string;
  launcherHash: string;
  revision: string;
}

export interface CachedDiagnosis extends Key {
  diagnosis: Diagnosis;
  checkedAt: number;
}

export function diagnosisKey(state: CageStatus, revision: string | undefined, now: number): Key | null {
  if (
    state.stage !== "check" ||
    state.issue ||
    !state.account ||
    !state.paths?.binaryPath ||
    !revision ||
    typeof state.expiresAt !== "number" ||
    !Number.isFinite(state.expiresAt) ||
    state.expiresAt <= now
  )
    return null;
  return {
    account: state.account,
    launcherHash: createHash("sha256").update(state.paths.binaryPath).digest("hex"),
    revision,
  };
}

export function sameKey(a: Key, b: Key) {
  return a.account === b.account && a.launcherHash === b.launcherHash && a.revision === b.revision;
}

function cleanLimit(raw: unknown): Limit | undefined {
  const { used, resetsAt } = object(raw);
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) return;
  if (
    resetsAt !== null &&
    (typeof resetsAt !== "string" ||
      !Number.isFinite(Date.parse(resetsAt)) ||
      new Date(resetsAt).toISOString() !== resetsAt)
  )
    return;
  return { used, resetsAt };
}

// Only complete, successful checks survive a restart. Rebuild both on write and
// on read so no extra fields from a response or a modified file reach the UI.
function sanitized(raw: unknown, now: number): CachedDiagnosis | null {
  const { account, launcherHash, revision, checkedAt, diagnosis } = object(raw);
  const d = object(diagnosis);
  if (
    typeof account !== "string" ||
    !/^\d{2,10}$/.test(account) ||
    !validHash(launcherHash) ||
    !validHash(revision) ||
    typeof checkedAt !== "number" ||
    !Number.isSafeInteger(checkedAt) ||
    !freshDiagnosis(checkedAt, now) ||
    d.login !== true ||
    d.issue !== null
  )
    return null;
  const session = cleanLimit(d.session);
  const weekly = cleanLimit(d.weekly);
  if ((!session && !weekly) || (d.session !== undefined && !session) || (d.weekly !== undefined && !weekly))
    return null;
  return {
    account,
    launcherHash,
    revision,
    checkedAt,
    diagnosis: { login: true, issue: null, session, weekly },
  };
}

const filePath = (dataDir: string) => path.join(dataDir, "claude-native", "diagnosis.json");

export function restoreDiagnosis(dataDir: string, now: number) {
  try {
    const text = readSafeFile(filePath(dataDir), 4096);
    return text ? sanitized(JSON.parse(text), now) : null;
  } catch {
    return null;
  }
}

export function clearDiagnosis(dataDir: string) {
  const file = filePath(dataDir);
  if (!isSafeDir(path.dirname(file))) return;
  const stat = lstatBigIntIfExists(file);
  if (!stat || stat === "invalid") return;
  try {
    fs.unlinkSync(file);
  } catch {
    // Never reopen a stale entry in this module, even if removal failed.
  }
}

export function saveDiagnosis(dataDir: string, entry: CachedDiagnosis) {
  const clean = sanitized(entry, Date.now());
  const file = filePath(dataDir);
  // The previous entry was revoked at check start. Never follow or replace
  // anything that appeared in its place while the check was running.
  if (!clean || !isSafeDir(path.dirname(file))) return;
  try {
    const fd = fs.openSync(file, "wx", 0o600);
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      const target = lstatBigIntIfExists(file);
      if (!target || target === "invalid" || !sameFileIdentity(target, stat) || stat.nlink !== 1n) return;
      fs.writeFileSync(fd, JSON.stringify(clean));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // The snapshot is optional. It cannot grant admission or authorize a probe.
  }
}
