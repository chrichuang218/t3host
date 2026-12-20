import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setHostLanguageForTests } from "../../src/core/i18n";
import type { DoctorDeps } from "../../src/host/doctor";
import { commonHostMethods } from "../../src/host/host-methods";
import { INSTALL_SCHEMA_VERSION, writeLaunchers } from "../../src/host/install";
import type { UpdateResult } from "../../src/host/update";
import {
  isJobRunning,
  readUpdateInfo,
  readUpdateJob,
  readUpdateProgress,
  recordUpdateJob,
  STALE_JOB_MS,
  startUpdateCheck,
  startUpdateInstall,
  type UpdateInfo,
  type UpdateJob,
  updateJobPaths,
} from "../../src/host/update-job";

let root: string;
let dataDir: string;
/** A git checkout (the .git check comes before the npx-cache rule, so a temp dir is fine). */
let gitDir: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-update-job-"));
  dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  gitDir = path.join(root, "checkout");
  fs.mkdirSync(path.join(gitDir, ".git"), { recursive: true });
  setHostLanguageForTests("en");
});
afterEach(() => {
  setHostLanguageForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

const result = (over: Partial<UpdateResult> = {}): UpdateResult => ({
  channel: "git",
  packageDir: gitDir,
  current: "0.2.0",
  latest: "0.3.1",
  updateAvailable: true,
  updated: false,
  hotSwapped: false,
  command: "t3host update",
  ok: true,
  ...over,
});

const deferred = <T>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const writeJob = (job: Partial<UpdateJob>) =>
  fs.writeFileSync(
    updateJobPaths(dataDir).state,
    JSON.stringify({
      job: {
        kind: "install",
        pid: process.pid,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        result: null,
        ...job,
      },
    }),
  );

describe("update jobs", () => {
  it("records a job as running at once, then with its outcome", async () => {
    const d = deferred<UpdateResult>();
    const done = recordUpdateJob(dataDir, "check", () => d.promise, { pid: 4242 });
    // Written before the first await, so a poll right after the call sees it.
    expect(readUpdateJob(dataDir)).toMatchObject({
      kind: "check",
      pid: 4242,
      finishedAt: null,
      result: null,
    });
    d.resolve(result());
    await expect(done).resolves.toMatchObject({ latest: "0.3.1" });
    const job = readUpdateJob(dataDir);
    expect(job?.finishedAt).toEqual(expect.any(String));
    expect(job?.result?.updateAvailable).toBe(true);
  });

  it("records a thrown error and rethrows it", async () => {
    await expect(
      recordUpdateJob(dataDir, "install", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(readUpdateJob(dataDir)).toMatchObject({ kind: "install", error: "boom", result: null });
  });

  it("ignores a missing or malformed state file", () => {
    expect(readUpdateJob(dataDir)).toBeNull();
    fs.writeFileSync(updateJobPaths(dataDir).state, "{nope");
    expect(readUpdateJob(dataDir)).toBeNull();
    fs.writeFileSync(updateJobPaths(dataDir).state, JSON.stringify({ job: { kind: "rm -rf", pid: 1 } }));
    expect(readUpdateJob(dataDir)).toBeNull();
  });

  it("treats a job whose process is gone, or that ran too long, as not running", () => {
    const now = Date.parse("2026-12-12T10:00:00Z");
    const job: UpdateJob = {
      kind: "install",
      pid: 7,
      startedAt: new Date(now - 60_000).toISOString(),
      finishedAt: null,
      result: null,
    };
    expect(isJobRunning(job, { isAlive: () => true, now: () => now })).toBe(true);
    expect(isJobRunning(job, { isAlive: () => false, now: () => now })).toBe(false);
    expect(isJobRunning(job, { isAlive: () => true, now: () => now + STALE_JOB_MS })).toBe(false);
    expect(isJobRunning({ ...job, finishedAt: job.startedAt }, { isAlive: () => true, now: () => now })).toBe(
      false,
    );
  });

  it("reports an interrupted job", () => {
    writeJob({ pid: 999_999_999 });
    const info = readUpdateInfo(dataDir, { runningDir: gitDir, isAlive: () => false });
    expect(info.job).toMatchObject({ running: false, interrupted: true });
  });

  it("does not present a previous git comparison as a GitHub release check", () => {
    const old = {
      ...result({ latest: "0.2.0", updateAvailable: false }),
      behind: 0,
      command: "git pull --ff-only && npm ci && npm run build",
    };
    writeJob({ kind: "check", finishedAt: new Date().toISOString(), result: old });
    expect(readUpdateInfo(dataDir, { runningDir: gitDir }).job).toBeNull();
    const failed = result({ ok: false, latest: null, note: "git fetch failed", command: old.command });
    writeJob({ kind: "check", finishedAt: new Date().toISOString(), result: failed });
    expect(readUpdateInfo(dataDir, { runningDir: gitDir }).job).toBeNull();
  });

  it("describes the installation without going online", () => {
    const [launcher] = writeLaunchers(dataDir);
    const source = readUpdateInfo(dataDir, { runningDir: gitDir });
    expect(source).toMatchObject({
      repo: "chrichuang218/t3host",
      canInstall: true,
      job: null,
    });
    expect(source.command).toContain(`node "${launcher}" update`);
    expect(source.command).not.toContain(gitDir);
    expect(source.command).not.toMatch(/git pull|npm ci|npm run build/);
    // Running from a temp dir (an npx cache) cannot be updated in place.
    const npx = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-npx-"));
    try {
      expect(readUpdateInfo(dataDir, { runningDir: npx })).toMatchObject({
        channel: "npx",
        canInstall: false,
        command: expect.stringContaining(
          "gh release download -R github.com/chrichuang218/t3host -p t3host.tgz",
        ),
      });
    } finally {
      fs.rmSync(npx, { recursive: true, force: true });
    }
    // An installed private copy can.
    fs.writeFileSync(
      path.join(dataDir, "install.json"),
      JSON.stringify({
        schemaVersion: INSTALL_SCHEMA_VERSION,
        version: "0.2.0",
        nodePath: process.execPath,
        cliPath: path.join(root, "app", "bin", "cli.mjs"),
        packageDir: path.join(root, "app"),
        kind: "copy",
        appPath: null,
        installedAt: new Date().toISOString(),
        shortcuts: [],
      }),
    );
    expect(readUpdateInfo(dataDir, { runningDir: gitDir })).toMatchObject({
      channel: "copy",
      command: source.command,
      canInstall: true,
    });
  });
});

describe("install progress", () => {
  it("reads the last step from the log tail", () => {
    const log = path.join(root, "update.log");
    expect(readUpdateProgress(log)).toBeNull();
    fs.writeFileSync(
      log,
      [
        "→ GitHub Release v0.3.1",
        "\u001b[1m→ npm i -g --offline ./t3host.tgz\u001b[22m",
        "changed 1 package",
        "",
      ].join("\n"),
    );
    expect(readUpdateProgress(log)).toBe("npm i -g --offline ./t3host.tgz");
    fs.appendFileSync(log, `→ ${"x".repeat(130)}\n`);
    expect(readUpdateProgress(log)).toHaveLength(120);
  });

  it("only shows the log that belongs to the current install", () => {
    const { log } = updateJobPaths(dataDir);
    fs.writeFileSync(log, "→ GitHub Release v0.3.1\n");
    // A terminal `t3host update` started after the log was last written: not its output.
    const later = new Date(fs.statSync(log).mtimeMs + 5_000).toISOString();
    writeJob({ startedAt: later });
    expect(readUpdateInfo(dataDir, { runningDir: gitDir, now: () => Date.parse(later) }).job).toMatchObject({
      running: true,
      progress: null,
      log: false,
    });
    // An app-started install whose output is in the log.
    const earlier = new Date(fs.statSync(log).mtimeMs - 5_000).toISOString();
    writeJob({ startedAt: earlier });
    expect(readUpdateInfo(dataDir, { runningDir: gitDir }).job).toMatchObject({
      progress: "GitHub Release v0.3.1",
      log: true,
    });
  });
});

describe("starting jobs", () => {
  it("runs one check at a time", async () => {
    const d = deferred<UpdateResult>();
    let runs = 0;
    const run = () => {
      runs++;
      return d.promise;
    };
    expect(startUpdateCheck(dataDir, run)).toBe(true);
    expect(startUpdateCheck(dataDir, run)).toBe(false);
    expect(runs).toBe(1);
    expect(readUpdateInfo(dataDir, { runningDir: gitDir }).job).toMatchObject({
      kind: "check",
      running: true,
    });
    d.resolve(result({ updateAvailable: false, latest: "0.2.0" }));
    await new Promise((r) => setTimeout(r, 10));
    expect(readUpdateInfo(dataDir, { runningDir: gitDir }).job).toMatchObject({
      running: false,
      result: { updateAvailable: false },
    });
    expect(startUpdateCheck(dataDir, async () => result())).toBe(true);
  });

  it("records a check that throws", async () => {
    expect(
      startUpdateCheck(dataDir, async () => {
        throw new Error("offline");
      }),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(readUpdateJob(dataDir)).toMatchObject({ kind: "check", error: "offline" });
  });

  it("starts an install in its own process and records it", () => {
    const spawned: string[][] = [];
    const spawnUpdate = (dir: string, log: string) => {
      spawned.push([dir, log]);
      return 31337;
    };
    expect(startUpdateInstall(dataDir, { spawnUpdate, runningDir: gitDir, isAlive: () => true })).toBe(true);
    expect(spawned).toEqual([[dataDir, updateJobPaths(dataDir).log]]);
    expect(readUpdateJob(dataDir)).toMatchObject({ kind: "install", pid: 31337, finishedAt: null });
    // One at a time.
    expect(startUpdateInstall(dataDir, { spawnUpdate, runningDir: gitDir, isAlive: () => true })).toBe(false);
    expect(spawned).toHaveLength(1);
  });

  it("keeps the state the new process already wrote", () => {
    const spawnUpdate = () => {
      writeJob({ pid: 31337, startedAt: "2026-12-12T10:00:01.000Z" });
      return 31337;
    };
    startUpdateInstall(dataDir, {
      spawnUpdate,
      runningDir: gitDir,
      isAlive: () => false,
      now: () => Date.parse("2026-12-12T10:00:00.000Z"),
    });
    expect(readUpdateJob(dataDir)?.startedAt).toBe("2026-12-12T10:00:01.000Z");
  });

  it("allows only the reserved CLI child to claim a detached install, exactly once", async () => {
    const deps = { isAlive: () => true, pid: 31415 };
    startUpdateInstall(dataDir, { runningDir: gitDir, spawnUpdate: () => deps.pid });
    const run = deferred<UpdateResult>();
    await expect(
      recordUpdateJob(dataDir, "install", () => run.promise, { ...deps, pid: 123 }),
    ).rejects.toThrow(/running/);
    const done = recordUpdateJob(dataDir, "install", () => run.promise, deps);
    await expect(recordUpdateJob(dataDir, "install", () => run.promise, deps)).rejects.toThrow(/running/);
    run.resolve(result({ updated: true }));
    await done;
    expect(readUpdateJob(dataDir)?.result?.updated).toBe(true);
  });

  it("does not let late completion replace a newer job", async () => {
    const run = deferred<UpdateResult>();
    const done = recordUpdateJob(dataDir, "check", () => run.promise);
    writeJob({ pid: 666, kind: "install" });
    run.resolve(result());
    await done;
    expect(readUpdateJob(dataDir)).toMatchObject({ pid: 666, kind: "install", finishedAt: null });
  });

  it("replaces a finished check, even one recorded under the same pid", () => {
    writeJob({ kind: "check", finishedAt: new Date().toISOString(), result: result() });
    expect(startUpdateInstall(dataDir, { spawnUpdate: () => process.pid, runningDir: gitDir })).toBe(true);
    expect(readUpdateJob(dataDir)).toMatchObject({ kind: "install", pid: process.pid, finishedAt: null });
  });

  it("does not install where it cannot, and reports a failed start", () => {
    const npx = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-npx-"));
    let spawned = 0;
    try {
      expect(
        startUpdateInstall(dataDir, {
          runningDir: npx,
          spawnUpdate: () => {
            spawned++;
            return 1;
          },
        }),
      ).toBe(false);
      expect(spawned).toBe(0);
    } finally {
      fs.rmSync(npx, { recursive: true, force: true });
    }
    expect(startUpdateInstall(dataDir, { runningDir: gitDir, spawnUpdate: () => undefined })).toBe(false);
    expect(readUpdateInfo(dataDir, { runningDir: gitDir }).job).toMatchObject({
      running: false,
      error: "Could not start the update process.",
    });
  });
});

describe("host:update* methods", () => {
  const methods = (
    over: { check?: () => Promise<UpdateResult>; spawnUpdate?: () => number | undefined } = {},
  ) =>
    commonHostMethods({
      dataDir,
      doctorDeps: {} as DoctorDeps,
      update: { runningDir: gitDir, ...over },
    });

  it("checks only when asked and returns the job to poll", async () => {
    let checks = 0;
    const m = methods({
      check: async () => {
        checks++;
        return result();
      },
    });
    const before = (await m.updateInfo({})) as UpdateInfo;
    expect(before.job).toBeNull();
    expect(checks).toBe(0);
    const started = (await m.checkUpdate({})) as UpdateInfo;
    expect(started.job?.kind).toBe("check");
    await new Promise((r) => setTimeout(r, 10));
    expect(checks).toBe(1);
    expect(((await m.updateInfo({})) as UpdateInfo).job?.result?.latest).toBe("0.3.1");
  });

  it("installs only when the user confirmed", async () => {
    let spawned = 0;
    const m = methods({
      spawnUpdate: () => {
        spawned++;
        return process.pid;
      },
    });
    await expect(m.installUpdate({})).rejects.toThrow(/confirmed/);
    await expect(m.installUpdate({ confirmed: "yes" })).rejects.toThrow(/confirmed/);
    expect(spawned).toBe(0);
    const info = (await m.installUpdate({ confirmed: true })) as UpdateInfo;
    expect(spawned).toBe(1);
    expect(info.job).toMatchObject({ kind: "install", running: true });
  });
});
