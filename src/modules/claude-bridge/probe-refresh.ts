// Opt-in, fail-closed coordinator for refreshing Cage subscription quotas during
// T3 Code usage-only probes (such as mobile clients without desktop CDP hooks).
// Shares a cross-process lock and attempt cooldown with the desktop dashboard.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type Admission, type AuditEntry, type Invocation, object, validId } from "./contract";
import { below, hostPath, localPath, physical } from "./host-path";
import { accountRow, type QuotaReading, quotaFreshMs } from "./quota";
import { isSafeDir, lstatBigIntIfExists, readSafeFile, sameFileIdentity } from "./safe-file";
import type { ProbeRefreshHook } from "./session";

export const PROBE_QUOTA_CONFIG_FILE = "probe-quota.json";
export const PROBE_QUOTA_DISABLED_FILE = "probe-quota-disabled.json";
export const PROBE_QUOTA_VERSION_FILE = "probe-quota-version.json";
export const PROBE_QUOTA_ATTEMPTS_FILE = "probe-quota-attempts.json";
export const PROBE_QUOTA_LOCK_FILE = "probe-quota.lock";

export const VERSION_GUARD_MS = 45_000;
export const PROBE_COOLDOWN_MS = 60_000;
export const PROBE_HOURLY_CAP = 20;
export const PROBE_HOLD_BUDGET_MS = 15_000;
export const LOCK_STALE_MS = 45_000;
const HOUR_MS = 60 * 60 * 1000;
const MIN_REFRESH_BUDGET_MS = 1500;

export interface ProbeQuotaPolicy {
  enabled: boolean;
  autoDisabled: boolean;
}

interface AttemptsState {
  lastAttemptAt?: number;
  attempts: number[];
}

export interface QuotaLock {
  release: () => void;
}

function safeTimestamp(value: unknown, now: number): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return undefined;
  if (value > now + 60_000) return undefined;
  return value;
}

function fileExistsAtAll(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

function writeSafeJson(file: string, data: unknown): boolean {
  const dir = path.dirname(file);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!isSafeDir(dir)) return false;
    if (lstatBigIntIfExists(file) === "invalid") return false;
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      const fd = fs.openSync(tmp, "wx", 0o600);
      try {
        const stat = fs.fstatSync(fd, { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n) return false;
        fs.writeFileSync(fd, `${JSON.stringify(data)}\n`, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      if (lstatBigIntIfExists(file) === "invalid") return false;
      fs.renameSync(tmp, file);
      return true;
    } finally {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // Ignore temp cleanup errors.
      }
    }
  } catch {
    return false;
  }
}

function removeSafeFile(file: string): boolean {
  if (!fileExistsAtAll(file)) return true;
  if (!isSafeDir(path.dirname(file))) return false;
  const stat = lstatBigIntIfExists(file);
  if (stat === "invalid") return false;
  if (!stat) return true;
  try {
    fs.unlinkSync(file);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function isEnabledConfig(nativeDir: string): boolean {
  try {
    const raw = readSafeFile(path.join(nativeDir, PROBE_QUOTA_CONFIG_FILE), 4096);
    return raw ? object(JSON.parse(raw)).enabled === true : false;
  } catch {
    return false;
  }
}

function isAutoDisabled(nativeDir: string): boolean {
  // Fail closed: any existing disabled latch (even if corrupted, symlinked, or from
  // a skewed clock) keeps probe refreshes disabled until explicitly re-enabled.
  const file = path.join(nativeDir, PROBE_QUOTA_DISABLED_FILE);
  return fileExistsAtAll(file);
}

/**
 * Returns the last `--version` timestamp, `undefined` if no marker exists, or
 * `"unreadable"` when the marker exists but cannot be safely read (fail-closed).
 */
function readVersionTimestamp(nativeDir: string, now: number): number | undefined | "unreadable" {
  const file = path.join(nativeDir, PROBE_QUOTA_VERSION_FILE);
  if (!fileExistsAtAll(file)) return undefined;
  try {
    const raw = readSafeFile(file, 4096);
    if (!raw) return "unreadable";
    const at = safeTimestamp(object(JSON.parse(raw)).at, now);
    return at === undefined ? "unreadable" : at;
  } catch {
    return "unreadable";
  }
}

/**
 * Returns attempts state, or `null` if the file exists but cannot be safely read
 * (callers must fail closed and refuse to trigger a probe refresh).
 */
function readAttemptsState(nativeDir: string, now: number): AttemptsState | null {
  const file = path.join(nativeDir, PROBE_QUOTA_ATTEMPTS_FILE);
  if (!fileExistsAtAll(file)) return { attempts: [] };
  try {
    const raw = readSafeFile(file, 16_384);
    if (!raw) return null;
    const data = object(JSON.parse(raw));
    let lastAttemptAt: number | undefined;
    if (data.lastAttemptAt !== undefined) {
      lastAttemptAt = safeTimestamp(data.lastAttemptAt, now);
      if (lastAttemptAt === undefined) return null;
    }
    const attempts: number[] = [];
    if (data.attempts !== undefined) {
      if (!Array.isArray(data.attempts)) return null;
      for (const v of data.attempts) {
        const ts = safeTimestamp(v, now);
        if (ts === undefined) return null;
        if (now - ts < HOUR_MS) attempts.push(ts);
      }
    }
    return { lastAttemptAt, attempts: attempts.slice(-PROBE_HOURLY_CAP * 2) };
  } catch {
    return null;
  }
}

export function readProbeQuotaPolicy(nativeDir: string): ProbeQuotaPolicy {
  return {
    enabled: isEnabledConfig(nativeDir),
    autoDisabled: isAutoDisabled(nativeDir),
  };
}

export function setProbeQuotaEnabled(nativeDir: string, enabled: boolean): ProbeQuotaPolicy {
  if (!writeSafeJson(path.join(nativeDir, PROBE_QUOTA_CONFIG_FILE), { enabled })) {
    throw new Error("Could not save probe quota setting.");
  }
  if (enabled) {
    if (!removeSafeFile(path.join(nativeDir, PROBE_QUOTA_DISABLED_FILE))) {
      throw new Error("Could not clear probe quota auto-disable latch.");
    }
  }
  return readProbeQuotaPolicy(nativeDir);
}

/**
 * Records a `--version` check timestamp in its own file so health checks never
 * race with cooldown writes. Skips writing altogether when the opt-in feature is off.
 */
export function recordVersionProbe(nativeDir: string, now = Date.now()): void {
  if (!isEnabledConfig(nativeDir)) return;
  const existing = readVersionTimestamp(nativeDir, now);
  const at = typeof existing === "number" ? Math.max(existing, now) : now;
  writeSafeJson(path.join(nativeDir, PROBE_QUOTA_VERSION_FILE), { at });
}

/**
 * Records a refresh attempt timestamp (caller should hold `acquireQuotaLock`).
 * Returns `false` if the file could not be safely written.
 */
export function recordQuotaAttempt(
  nativeDir: string,
  options: { countTowardsCap: boolean; now?: number },
): boolean {
  const now = options.now ?? Date.now();
  const prev = readAttemptsState(nativeDir, now);
  if (!prev) return false;
  const attempts = prev.attempts.filter((ts) => now - ts < HOUR_MS);
  if (options.countTowardsCap) attempts.push(now);
  const next: AttemptsState = {
    lastAttemptAt: Math.max(prev.lastAttemptAt ?? 0, now),
    attempts,
  };
  return writeSafeJson(path.join(nativeDir, PROBE_QUOTA_ATTEMPTS_FILE), next);
}

export function tripProbeAutoDisable(nativeDir: string, reason: string, now = Date.now()): boolean {
  return writeSafeJson(path.join(nativeDir, PROBE_QUOTA_DISABLED_FILE), {
    at: now,
    reason: reason.slice(0, 64),
  });
}

function isPidDead(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export function acquireQuotaLock(
  nativeDir: string,
  now = Date.now(),
  staleMs = LOCK_STALE_MS,
): QuotaLock | null {
  const lockFile = path.join(nativeDir, PROBE_QUOTA_LOCK_FILE);
  try {
    fs.mkdirSync(nativeDir, { recursive: true, mode: 0o700 });
    if (!isSafeDir(nativeDir)) return null;
  } catch {
    return null;
  }
  const nonce = randomBytes(12).toString("hex");
  const payload = JSON.stringify({ pid: process.pid, at: now, nonce });

  const tryCreate = (): boolean => {
    let fd: number;
    try {
      fd = fs.openSync(lockFile, "wx", 0o600);
    } catch {
      return false;
    }
    let ok = false;
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      const onDisk = lstatBigIntIfExists(lockFile);
      if (!onDisk || onDisk === "invalid" || !sameFileIdentity(onDisk, stat) || stat.nlink !== 1n) {
        return false;
      }
      fs.writeFileSync(fd, payload, "utf8");
      ok = true;
      return true;
    } catch {
      return false;
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
      if (!ok) {
        try {
          fs.unlinkSync(lockFile);
        } catch {
          // Ignore partial lock cleanup errors.
        }
      }
    }
  };

  let acquired = tryCreate();
  if (!acquired) {
    const existingStat = lstatBigIntIfExists(lockFile);
    if (existingStat && existingStat !== "invalid") {
      let stale = false;
      try {
        const raw = readSafeFile(lockFile, 1024);
        if (!raw) {
          stale = now - Number(existingStat.mtimeMs) > staleMs;
        } else {
          const parsed = object(JSON.parse(raw));
          const at = parsed.at;
          const pid = parsed.pid;
          if (typeof at !== "number" || !Number.isFinite(at) || now - at > staleMs) {
            stale = true;
          } else if (typeof pid === "number" && isPidDead(pid)) {
            stale = true;
          }
        }
      } catch {
        stale = true;
      }
      if (stale) {
        const confirm = lstatBigIntIfExists(lockFile);
        if (confirm && confirm !== "invalid" && sameFileIdentity(existingStat, confirm)) {
          try {
            fs.unlinkSync(lockFile);
          } catch {
            // Another process beat us to cleanup.
          }
          acquired = tryCreate();
        }
      }
    }
  }
  if (!acquired) return null;

  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      try {
        const raw = readSafeFile(lockFile, 1024);
        if (raw && object(JSON.parse(raw)).nonce === nonce) {
          fs.unlinkSync(lockFile);
        }
      } catch {
        // Ignore release errors on shutdown.
      }
    },
  };
}

export function isUsageOnlyProbeCwd(cwd: string, settingsFile: string): boolean {
  if (!localPath(cwd) || !localPath(settingsFile)) return false;
  const stateDir = hostPath(settingsFile).dirname(settingsFile);
  return below(physical(stateDir), physical(cwd)) === "";
}

function needsQuotaRefresh(reported: QuotaReading | undefined, now: number): boolean {
  return !(
    reported?.session &&
    reported.weekly &&
    reported.checkedAt <= now &&
    now - reported.checkedAt < quotaFreshMs
  );
}

export interface ProbeRefreshDeps {
  nativeDir: string;
  cwd: string;
  settings: string;
  startedAt: number;
  inspect: (signal: AbortSignal) => Promise<Admission>;
  readAccounts: (signal: AbortSignal) => Promise<unknown>;
  refreshQuota: (id: string, signal: AbortSignal, timeoutMs: number) => Promise<unknown>;
  onAudit?: (entry: AuditEntry) => void;
  now?: () => number;
  holdBudgetMs?: number;
  cooldownMs?: number;
  versionGuardMs?: number;
  hourlyCap?: number;
}

export function createProbeRefreshController(deps: ProbeRefreshDeps): ProbeRefreshHook {
  const now = deps.now ?? Date.now;
  const holdBudgetMs = deps.holdBudgetMs ?? PROBE_HOLD_BUDGET_MS;
  const cooldownMs = deps.cooldownMs ?? PROBE_COOLDOWN_MS;
  const versionGuardMs = deps.versionGuardMs ?? VERSION_GUARD_MS;
  const hourlyCap = deps.hourlyCap ?? PROBE_HOURLY_CAP;

  let lock: QuotaLock | null = null;
  let refreshAbort: AbortController | null = null;
  let inFlight: Promise<QuotaReading | undefined> | null = null;
  let active: { accountName: string; exitIpMasked?: string; triggered: boolean } | null = null;

  const releaseLock = () => {
    lock?.release();
    lock = null;
  };

  const withinLimits = (attemptAt: number): boolean => {
    const attempts = readAttemptsState(deps.nativeDir, attemptAt);
    if (!attempts) return false;
    if (attempts.lastAttemptAt !== undefined && attemptAt - attempts.lastAttemptAt < cooldownMs) return false;
    return attempts.attempts.filter((ts) => attemptAt - ts < HOUR_MS).length < hourlyCap;
  };

  return {
    onAdmitted(admission: Admission, inv: Invocation, sessionSignal: AbortSignal) {
      if (inv.mode !== "probe") return;
      if (!isUsageOnlyProbeCwd(deps.cwd, deps.settings)) return;
      const attemptAt = now();
      const policy = readProbeQuotaPolicy(deps.nativeDir);
      if (!policy.enabled || policy.autoDisabled) return;

      // Compare against probe startedAt (not post-admission time) so a slow
      // --version + admission path never slips past the health-check guard.
      const lastVersionAt = readVersionTimestamp(deps.nativeDir, attemptAt);
      if (lastVersionAt === "unreadable") return;
      if (lastVersionAt !== undefined && deps.startedAt - lastVersionAt < versionGuardMs) return;

      if (!needsQuotaRefresh(admission.reported, attemptAt)) return;
      if (!withinLimits(attemptAt)) return;
      const remainingBudget = deps.startedAt + holdBudgetMs - attemptAt;
      if (remainingBudget < MIN_REFRESH_BUDGET_MS) return;

      const acquired = acquireQuotaLock(deps.nativeDir, attemptAt);
      if (!acquired) return;
      lock = acquired;

      // Re-verify cooldown/cap inside the lock (closes stale-lock takeover races)
      // and require attempt persistence to succeed before calling Cage.
      if (
        !withinLimits(attemptAt) ||
        !recordQuotaAttempt(deps.nativeDir, { countTowardsCap: true, now: attemptAt })
      ) {
        releaseLock();
        return;
      }

      const controller = new AbortController();
      refreshAbort = controller;
      const onSessionAbort = () => controller.abort();
      if (sessionSignal.aborted) {
        controller.abort();
        releaseLock();
        return;
      }
      sessionSignal.addEventListener("abort", onSessionAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), remainingBudget);
      active = { accountName: admission.account.name, exitIpMasked: admission.exitIpMasked, triggered: true };

      const priorCheckedAt = admission.reported?.checkedAt;
      inFlight = (async (): Promise<QuotaReading | undefined> => {
        try {
          const registry = await deps.readAccounts(controller.signal);
          const targetId = accountRow(registry, admission.account)?.id;
          if (!validId(targetId)) return undefined;
          const left = deps.startedAt + holdBudgetMs - now();
          if (left < MIN_REFRESH_BUDGET_MS || controller.signal.aborted) return undefined;
          await deps.refreshQuota(targetId, controller.signal, left);
          if (controller.signal.aborted) return undefined;
          const after = await deps.inspect(controller.signal);
          if (after.account.id !== admission.account.id || after.revision !== admission.revision) {
            return undefined;
          }
          const next = after.reported;
          if (
            !next ||
            next.checkedAt < Math.floor(attemptAt / 1000) * 1000 ||
            (priorCheckedAt !== undefined && next.checkedAt <= priorCheckedAt)
          ) {
            return undefined;
          }
          return next;
        } catch {
          return undefined;
        } finally {
          clearTimeout(timer);
          sessionSignal.removeEventListener("abort", onSessionAbort);
          releaseLock();
        }
      })();
    },

    async beforeInitializeReply(sessionSignal: AbortSignal): Promise<QuotaReading | undefined> {
      const pending = inFlight;
      if (!pending) return undefined;
      if (sessionSignal.aborted) {
        refreshAbort?.abort();
        return undefined;
      }
      const left = Math.max(0, deps.startedAt + holdBudgetMs - now());
      if (left === 0) {
        refreshAbort?.abort();
        return undefined;
      }
      return await new Promise<QuotaReading | undefined>((resolve) => {
        let settled = false;
        const finish = (value: QuotaReading | undefined) => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          sessionSignal.removeEventListener("abort", onAbort);
          resolve(value);
        };
        const onAbort = () => {
          refreshAbort?.abort();
          finish(undefined);
        };
        const deadline = setTimeout(onAbort, left);
        sessionSignal.addEventListener("abort", onAbort, { once: true });
        void pending.then(finish);
      });
    },

    onUnexpectedControlRequest(subtype: string) {
      if (!active?.triggered) return;
      active.triggered = false;
      refreshAbort?.abort();
      tripProbeAutoDisable(deps.nativeDir, `unexpected-${subtype}`);
      deps.onAudit?.({
        at: now(),
        outcome: "blocked",
        mode: "probe",
        account: active.accountName,
        ...(active.exitIpMasked ? { exitIpMasked: active.exitIpMasked } : {}),
        issue: "settings",
      });
    },

    dispose() {
      refreshAbort?.abort();
      releaseLock();
    },
  };
}
