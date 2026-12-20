// In-app update checks and installs (Settings -> the update row).
//
// Both run as jobs recorded in ~/.t3host/update.json:
// - Settings polls the file instead of holding an RPC open while gh or npm works;
// - an install runs `t3host update` as a detached process, because its last step hot-swaps the
//   bridge that started it, and the outcome has to outlive that bridge;
// - `t3host update` run from a terminal records itself too, so the view shows it.
// Update jobs start only from a user action.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tr } from "../core/i18n";
import { readJsonFile, writeJsonFileAtomic } from "../core/json-file";
import { cliEntryPath, packageRoot } from "../core/package-root";
import { isPidAlive } from "../core/process";
import { readInstallInfo } from "./install";
import {
  detectChannel,
  INSTALLABLE_CHANNELS,
  RELEASE_REPO,
  terminalUpdateCommand,
  type UpdateChannel,
  type UpdateResult,
  unattendedEnv,
} from "./update";

export type UpdateJobKind = "check" | "install";

export interface UpdateJob {
  kind: UpdateJobKind;
  pid: number;
  startedAt: string;
  /** null while the job runs. */
  finishedAt: string | null;
  result: UpdateResult | null;
  /** An unexpected failure (a thrown error rather than a failed step). */
  error?: string;
  /** The bridge reserved this install for its detached child, which has not claimed it yet. */
  launching?: boolean;
}

export interface UpdateJobView extends UpdateJob {
  running: boolean;
  /** Recorded as running, but its process is gone (or it has been running for too long). */
  interrupted: boolean;
  /** The step an install is on (`GitHub Release v0.3.1`, `npm i -g --offline ./t3host.tgz`, …). */
  progress: string | null;
  /** update.log holds this job's output (installs started from the app write it). */
  log: boolean;
}

/** What Settings shows (`host:updateInfo`). Reading it never goes online. */
export interface UpdateInfo {
  channel: UpdateChannel;
  /** Where checks and installs come from: this repository's latest stable GitHub Release. */
  repo: string;
  /** The terminal command that installs the latest release for this installation. */
  command: string;
  /** Whether the app can install an update itself (a private copy, npm global or a source checkout). */
  canInstall: boolean;
  job: UpdateJobView | null;
}

export interface UpdateJobDeps {
  isAlive?: (pid: number) => boolean;
  now?: () => number;
}

export const UPDATE_STATE_FILE = "update.json";
export const UPDATE_LOG_FILE = "update.log";
/** A job still "running" after this long died without saying so, and its pid may be reused. */
export const STALE_JOB_MS = 30 * 60_000;
/** File times trail the wall clock (a coarse kernel clock; 2 s steps on FAT). */
const LOG_CLOCK_SLACK_MS = 2_000;

export function updateJobPaths(dataDir: string) {
  return { state: path.join(dataDir, UPDATE_STATE_FILE), log: path.join(dataDir, UPDATE_LOG_FILE) };
}

export function readUpdateJob(dataDir: string): UpdateJob | null {
  const job = readJsonFile<{ job?: Partial<UpdateJob> }>(updateJobPaths(dataDir).state)?.job;
  if (
    !job ||
    (job.kind !== "check" && job.kind !== "install") ||
    !Number.isInteger(job.pid) ||
    typeof job.startedAt !== "string" ||
    // Git-based checks could fail before recording a commit count. Neither outcome describes a release.
    (job.result?.channel === "git" &&
      (Object.hasOwn(job.result, "behind") ||
        (typeof job.result.command === "string" && job.result.command.startsWith("git "))))
  )
    return null;
  return {
    kind: job.kind,
    pid: job.pid as number,
    startedAt: job.startedAt,
    finishedAt: typeof job.finishedAt === "string" ? job.finishedAt : null,
    result: job.result && typeof job.result === "object" ? job.result : null,
    ...(typeof job.error === "string" ? { error: job.error } : {}),
    ...(job.launching === true ? { launching: true } : {}),
  };
}

// Atomic replacement of update.json alone cannot serialize read/check/write across processes.
// Use SQLite's OS-backed writer lock for just the state transition, never during network I/O.
// The lock file holds no job data and the OS releases the lock if its owner exits.
function withUpdateLock<T>(dataDir: string, change: () => T): T {
  fs.mkdirSync(dataDir, { recursive: true });
  const lock = new DatabaseSync(path.join(dataDir, "update.lock"));
  try {
    lock.exec("PRAGMA busy_timeout = 1500; BEGIN IMMEDIATE");
    return change();
  } finally {
    lock.close();
  }
}

function writeUpdateJob(dataDir: string, job: UpdateJob): void {
  writeJsonFileAtomic(updateJobPaths(dataDir).state, { job });
}

export function isJobRunning(
  job: UpdateJob | null,
  { isAlive = isPidAlive, now = Date.now }: UpdateJobDeps = {},
) {
  if (!job || job.finishedAt !== null) return false;
  const started = Date.parse(job.startedAt);
  return isAlive(job.pid) && Number.isFinite(started) && now() - started < STALE_JOB_MS;
}

/** The job another process is running, if any. */
function runningUpdateJob(dataDir: string, deps: UpdateJobDeps = {}): UpdateJob | null {
  const job = readUpdateJob(dataDir);
  return isJobRunning(job, deps) ? job : null;
}

function beginJob(
  dataDir: string,
  kind: UpdateJobKind,
  { pid = process.pid, now = Date.now, isAlive }: UpdateJobDeps & { pid?: number },
): UpdateJob | null {
  return withUpdateLock(dataDir, () => {
    const busy = runningUpdateJob(dataDir, { now, isAlive });
    if (busy) {
      // The launching bridge reserved this install on behalf of its detached CLI child.
      if (!busy.launching || kind !== "install" || busy.kind !== kind || busy.pid !== pid) return null;
      const claimed = { ...busy, launching: false };
      writeUpdateJob(dataDir, claimed);
      return claimed;
    }
    const job = { kind, pid, startedAt: new Date(now()).toISOString(), finishedAt: null, result: null };
    writeUpdateJob(dataDir, job);
    return job;
  });
}

async function runJob(dataDir: string, job: UpdateJob, fn: () => Promise<UpdateResult>, now = Date.now) {
  const finish = (result: UpdateResult | null, error?: string) =>
    withUpdateLock(dataDir, () => {
      // A stale process must not overwrite the outcome of its successor.
      const current = readUpdateJob(dataDir);
      if (current?.pid !== job.pid || current.startedAt !== job.startedAt || current.kind !== job.kind)
        return;
      writeUpdateJob(dataDir, { ...job, finishedAt: new Date(now()).toISOString(), result, error });
    });
  let result: UpdateResult;
  try {
    result = await fn();
  } catch (err) {
    finish(null, err instanceof Error ? err.message : String(err));
    throw err;
  }
  finish(result);
  return result;
}

export async function recordUpdateJob(
  dataDir: string,
  kind: UpdateJobKind,
  fn: () => Promise<UpdateResult>,
  deps: UpdateJobDeps & { pid?: number } = {},
): Promise<UpdateResult> {
  const job = beginJob(dataDir, kind, deps);
  if (!job)
    throw new Error(
      tr("另一个 T3Host 更新正在进行，请稍后再试。", "Another T3Host update is running. Please retry later."),
    );
  return runJob(dataDir, job, fn, deps.now);
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: strips terminal colour codes
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

/** The last `→ step` line `runUpdate` printed to the install log. Reads only the tail. */
export function readUpdateProgress(logPath: string, maxBytes = 16_384): string | null {
  let text = "";
  try {
    const fd = fs.openSync(logPath, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const length = Math.min(size, maxBytes);
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, size - length);
      text = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  const steps = text
    .replace(ANSI, "")
    .split(/\r?\n|\r/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("→ "));
  const last = steps.at(-1)?.slice(2).trim();
  if (!last) return null;
  // `→ step  (<dir>)`: a directory is shown elsewhere.
  const step = last.replace(/\s+\(.*\)$/, "");
  return step.length > 120 ? `${step.slice(0, 119)}…` : step;
}

export function readUpdateInfo(
  dataDir: string,
  deps: UpdateJobDeps & { runningDir?: string } = {},
): UpdateInfo {
  const { channel } = detectChannel({
    info: readInstallInfo(dataDir),
    runningDir: deps.runningDir ?? packageRoot(),
  });
  const job = readUpdateJob(dataDir);
  const running = isJobRunning(job, deps);
  // Only an install started from the app writes the log; one run from a terminal leaves the
  // previous output there, which must not be shown as this job's.
  const logPath = updateJobPaths(dataDir).log;
  let log = false;
  if (job?.kind === "install") {
    try {
      log = fs.statSync(logPath).mtimeMs >= Date.parse(job.startedAt) - LOG_CLOCK_SLACK_MS;
    } catch {}
  }
  return {
    channel,
    repo: RELEASE_REPO,
    command: terminalUpdateCommand(channel, dataDir),
    canInstall: INSTALLABLE_CHANNELS.has(channel),
    job: job
      ? {
          ...job,
          running,
          interrupted: job.finishedAt === null && !running,
          progress: running && log ? readUpdateProgress(logPath) : null,
          log,
        }
      : null,
  };
}

export type CheckRunner = () => Promise<UpdateResult>;

/** Starts a check in this process unless a job is already running. Returns at once. */
export function startUpdateCheck(dataDir: string, run: CheckRunner, deps: UpdateJobDeps = {}): boolean {
  const job = beginJob(dataDir, "check", deps);
  if (!job) return false;
  // The RPC returns immediately. Pollers get the failure from the completed job.
  void runJob(dataDir, job, run, deps.now).catch((err) => {
    if (!readUpdateJob(dataDir)?.finishedAt) console.error("[t3host] Failed to record update result", err);
  });
  return true;
}

/** Starts `t3host update` detached, its output going to the log. Returns its pid. */
export type InstallSpawner = (dataDir: string, logPath: string) => number | undefined;

export const spawnDetachedUpdate: InstallSpawner = (dataDir, logPath) => {
  fs.mkdirSync(dataDir, { recursive: true });
  const fd = fs.openSync(logPath, "w", 0o600);
  try {
    const child = spawn(process.execPath, [cliEntryPath(), "update", "--data-dir", dataDir], {
      cwd: dataDir,
      detached: true,
      env: { ...process.env, ...unattendedEnv },
      stdio: ["ignore", fd, fd],
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
    return child.pid;
  } finally {
    fs.closeSync(fd);
  }
};

/**
 * Starts an install unless a job is already running or this installation cannot be updated
 * from the app. The new process records its own progress; the running state is written here
 * as well, so a poll right after this call already sees it.
 */
export function startUpdateInstall(
  dataDir: string,
  {
    spawnUpdate = spawnDetachedUpdate,
    ...deps
  }: UpdateJobDeps & { spawnUpdate?: InstallSpawner; runningDir?: string } = {},
): boolean {
  return withUpdateLock(dataDir, () => {
    if (runningUpdateJob(dataDir, deps)) return false;
    if (!readUpdateInfo(dataDir, deps).canInstall) return false;
    const now = deps.now ?? Date.now;
    const startedAt = new Date(now()).toISOString();
    let pid: number | undefined;
    try {
      pid = spawnUpdate(dataDir, updateJobPaths(dataDir).log);
    } catch {
      pid = undefined;
    }
    if (!pid) {
      writeUpdateJob(dataDir, {
        kind: "install",
        pid: 0,
        startedAt,
        finishedAt: startedAt,
        result: null,
        error: tr("无法启动更新进程。", "Could not start the update process."),
      });
      return false;
    }
    // A custom spawner may have already recorded the child's state.
    const recorded = readUpdateJob(dataDir);
    if (
      recorded?.kind !== "install" ||
      recorded.pid !== pid ||
      Date.parse(recorded.startedAt) < Date.parse(startedAt)
    ) {
      writeUpdateJob(dataDir, {
        kind: "install",
        pid,
        startedAt,
        finishedAt: null,
        result: null,
        launching: true,
      });
    }
    return true;
  });
}
