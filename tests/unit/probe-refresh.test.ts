import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRpcRouter } from "../../src/host/rpc";
import type { AuditEntry } from "../../src/modules/claude-bridge/contract";
import { createCageModule } from "../../src/modules/claude-bridge/dashboard";
import { invocation } from "../../src/modules/claude-bridge/invocation";
import {
  acquireQuotaLock,
  createProbeRefreshController,
  isUsageOnlyProbeCwd,
  PROBE_COOLDOWN_MS,
  PROBE_HOURLY_CAP,
  PROBE_QUOTA_ATTEMPTS_FILE,
  PROBE_QUOTA_DISABLED_FILE,
  PROBE_QUOTA_LOCK_FILE,
  PROBE_QUOTA_VERSION_FILE,
  readProbeQuotaPolicy,
  recordQuotaAttempt,
  recordVersionProbe,
  setProbeQuotaEnabled,
  VERSION_GUARD_MS,
} from "../../src/modules/claude-bridge/probe-refresh";
import { runSession } from "../../src/modules/claude-bridge/session";
import { cageFixture } from "../helpers/claude-bridge";

const temp: string[] = [];
afterEach(() => {
  for (const p of temp.splice(0)) fs.rmSync(p, { recursive: true, force: true });
});

function makeDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-probe-refresh-"));
  temp.push(dir);
  return dir;
}

const probeArgs = [
  "--output-format",
  "stream-json",
  "--verbose",
  "--input-format",
  "stream-json",
  "--no-session-persistence",
  "--strict-mcp-config",
];

function createProbeFixture(nowValue = Date.now()) {
  const dir = makeDir();
  const nativeDir = path.join(dir, "claude-native");
  const stateDir = path.join(dir, "userdata");
  fs.mkdirSync(nativeDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const settings = path.join(stateDir, "settings.json");
  fs.writeFileSync(settings, "{}");
  const f = cageFixture();
  const nowSec = Math.floor(nowValue / 1000);
  const setQuota = (used5h: number, used7d: number, observedAtSec: number, resetOffset = 3600) => {
    Object.assign(f.account, {
      usage_status: "reported",
      usage_checked_at: observedAtSec,
      quota: {
        observed_at: observedAtSec,
        five_hour: {
          observed_at: observedAtSec,
          used_percentage: used5h,
          resets_at: observedAtSec + resetOffset,
        },
        seven_day: {
          observed_at: observedAtSec,
          used_percentage: used7d,
          resets_at: observedAtSec + 86_400 * 5,
        },
      },
    });
  };
  setQuota(65, 22, nowSec - 120);
  return { dir, nativeDir, stateDir, settings, f, setQuota };
}

describe("probe-quota coordinator", () => {
  it("defaults to off, writes nothing when off, and enforces stale/dead-PID lock takeover and safe release", () => {
    const dir = makeDir();
    const nativeDir = path.join(dir, "claude-native");
    expect(readProbeQuotaPolicy(nativeDir)).toEqual({ enabled: false, autoDisabled: false });

    // Disabled feature must not create a version marker file.
    recordVersionProbe(nativeDir, 1000);
    expect(fs.existsSync(path.join(nativeDir, PROBE_QUOTA_VERSION_FILE))).toBe(false);

    expect(setProbeQuotaEnabled(nativeDir, true)).toEqual({ enabled: true, autoDisabled: false });
    expect(readProbeQuotaPolicy(nativeDir)).toEqual({ enabled: true, autoDisabled: false });

    const lockA = acquireQuotaLock(nativeDir, 1000);
    expect(lockA).not.toBeNull();
    expect(acquireQuotaLock(nativeDir, 2000)).toBeNull();
    // Stale lock takeover after TTL expires.
    const lockB = acquireQuotaLock(nativeDir, 1000 + 50_000);
    expect(lockB).not.toBeNull();
    // Releasing the superseded lock A must NOT remove lock B's file.
    lockA!.release();
    expect(fs.existsSync(path.join(nativeDir, PROBE_QUOTA_LOCK_FILE))).toBe(true);
    lockB!.release();
    expect(fs.existsSync(path.join(nativeDir, PROBE_QUOTA_LOCK_FILE))).toBe(false);

    // Dead PID lock takeover even within TTL.
    const lockFile = path.join(nativeDir, PROBE_QUOTA_LOCK_FILE);
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999_999, at: Date.now(), nonce: "dead" }));
    const lockC = acquireQuotaLock(nativeDir, Date.now());
    expect(lockC).not.toBeNull();
    lockC!.release();
  });

  it("fails closed when disabled, version, or attempts files are corrupted or hardlinked", async () => {
    const nowMs = Date.now();
    const { dir, nativeDir, stateDir, settings, f } = createProbeFixture(nowMs);
    setProbeQuotaEnabled(nativeDir, true);
    const inv = invocation(probeArgs, stateDir, undefined, f.inspect().projects, settings);

    const tryRefresh = async () => {
      const refreshQuota = vi.fn(async () => {});
      const ctrl = createProbeRefreshController({
        nativeDir,
        cwd: stateDir,
        settings,
        startedAt: nowMs,
        inspect: async () => f.inspect(),
        readAccounts: async () => f.registry,
        refreshQuota,
        now: () => nowMs,
      });
      const sig = new AbortController().signal;
      ctrl.onAdmitted?.(f.inspect(), inv, sig);
      await ctrl.beforeInitializeReply?.(sig);
      ctrl.dispose?.();
      return refreshQuota.mock.calls.length;
    };

    // Corrupted disabled latch still keeps autoDisabled = true.
    const disabledFile = path.join(nativeDir, PROBE_QUOTA_DISABLED_FILE);
    fs.writeFileSync(disabledFile, "{corrupt");
    expect(readProbeQuotaPolicy(nativeDir).autoDisabled).toBe(true);
    expect(await tryRefresh()).toBe(0);
    fs.unlinkSync(disabledFile);

    // Corrupted version marker blocks refresh (fail closed).
    const versionFile = path.join(nativeDir, PROBE_QUOTA_VERSION_FILE);
    fs.writeFileSync(versionFile, "{corrupt");
    expect(await tryRefresh()).toBe(0);
    fs.unlinkSync(versionFile);

    // Hardlinked attempts file blocks recordQuotaAttempt and prevents refresh.
    const decoy = path.join(dir, "decoy.json");
    const attemptsFile = path.join(nativeDir, PROBE_QUOTA_ATTEMPTS_FILE);
    fs.writeFileSync(decoy, "{}");
    fs.linkSync(decoy, attemptsFile);
    expect(recordQuotaAttempt(nativeDir, { countTowardsCap: true, now: nowMs })).toBe(false);
    expect(await tryRefresh()).toBe(0);
  });

  it("matches only T3's stateDir as a usage-only probe cwd", () => {
    const { stateDir, settings, dir } = createProbeFixture();
    expect(isUsageOnlyProbeCwd(stateDir, settings)).toBe(true);
    expect(isUsageOnlyProbeCwd(dir, settings)).toBe(false);
    expect(isUsageOnlyProbeCwd(path.join(stateDir, "sub"), settings)).toBe(false);
  });

  it("holds initialize during usage-only probe, refreshes Cage quota, re-verifies admission, and merges into get_usage", async () => {
    const nowMs = Date.now();
    const { nativeDir, stateDir, settings, f, setQuota } = createProbeFixture(nowMs);
    setProbeQuotaEnabled(nativeDir, true);

    const refreshQuota = vi.fn(async (id: string, signal: AbortSignal) => {
      expect(id).toBe(f.account.id);
      expect(signal.aborted).toBe(false);
      await new Promise((r) => setTimeout(r, 40));
      setQuota(72, 24, Math.floor(nowMs / 1000));
    });

    const input = new PassThrough();
    const output = new PassThrough();
    const replies: Record<string, unknown>[] = [];
    output.on("data", (chunk) => {
      for (const line of chunk.toString().split("\n").filter(Boolean)) {
        replies.push(JSON.parse(line));
      }
    });

    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null,
    });
    child.stdin.on("data", (chunk) => {
      for (const raw of chunk.toString().split("\n").filter(Boolean)) {
        const frame = JSON.parse(raw);
        if (frame.type === "end") {
          child.stdout.end();
          child.exitCode = 0;
          child.emit("close", 0);
          continue;
        }
        if (frame.type !== "data") continue;
        const msg = JSON.parse(Buffer.from(frame.data, "base64").toString());
        if (msg.request?.subtype === "initialize") {
          child.stdout.write(
            JSON.stringify({
              type: "control_response",
              response: {
                request_id: msg.request_id,
                subtype: "success",
                response: { account: { apiProvider: "firstParty", tokenSource: "claude.ai" } },
              },
            }) + "\n",
          );
        } else if (msg.request?.subtype === "get_usage") {
          child.stdout.write(
            JSON.stringify({
              type: "control_response",
              response: {
                request_id: msg.request_id,
                subtype: "success",
                response: {
                  rate_limits_available: true,
                  rate_limits: {
                    five_hour: {
                      utilization: 65,
                      resets_at: new Date((Math.floor(nowMs / 1000) + 3600) * 1000).toISOString(),
                    },
                    seven_day: {
                      utilization: 22,
                      resets_at: new Date((Math.floor(nowMs / 1000) + 86_400 * 5) * 1000).toISOString(),
                    },
                  },
                },
              },
            }) + "\n",
          );
          input.end();
        }
      }
    });
    child.stdin.on("close", () => {
      child.stdout.end();
      child.exitCode = 0;
      child.emit("close", 0);
    });

    const controller = createProbeRefreshController({
      nativeDir,
      cwd: stateDir,
      settings,
      startedAt: nowMs,
      inspect: async () => f.inspect(),
      readAccounts: async () => f.registry,
      refreshQuota,
      now: () => nowMs,
    });

    const sessionPromise = runSession({
      cwd: stateDir,
      input,
      output,
      signal: new AbortController().signal,
      inspect: async () => f.inspect(),
      invocation: (state) => invocation(probeArgs, stateDir, undefined, state.projects, settings),
      launch: () => {
        queueMicrotask(() => {
          child.stdout.write("T3HOST_CAGE/1\nT3HOST_CAGE/READY\n");
          input.write(
            JSON.stringify({
              type: "control_request",
              request_id: "init-1",
              request: { subtype: "initialize" },
            }) + "\n",
          );
        });
        return child as unknown as ChildProcessWithoutNullStreams;
      },
      probeRefresh: controller,
    });

    await vi.waitFor(() => expect(replies.length).toBe(1));
    expect(refreshQuota).toHaveBeenCalledTimes(1);
    input.write(
      JSON.stringify({
        type: "control_request",
        request_id: "usage-1",
        request: { subtype: "get_usage", skip_behaviors: true },
      }) + "\n",
    );

    await sessionPromise;
    expect(replies).toHaveLength(2);
    const usageReply = replies[1] as {
      response: {
        response: { rate_limits: { five_hour: { utilization: number }; seven_day: { utilization: number } } };
      };
    };
    expect(usageReply.response.response.rate_limits.five_hour.utilization).toBe(72);
    expect(usageReply.response.response.rate_limits.seven_day.utilization).toBe(24);
  });

  it("skips refresh when disabled, after --version (measured against startedAt), outside stateDir, within cooldown, or above hourly cap", async () => {
    const nowMs = Date.now();
    const { nativeDir, stateDir, settings, f } = createProbeFixture(nowMs);
    const inv = invocation(probeArgs, stateDir, undefined, f.inspect().projects, settings);

    const runOnce = async (overrides: Partial<Parameters<typeof createProbeRefreshController>[0]> = {}) => {
      const refreshQuota = vi.fn(async () => {});
      const ctrl = createProbeRefreshController({
        nativeDir,
        cwd: stateDir,
        settings,
        startedAt: nowMs,
        inspect: async () => f.inspect(),
        readAccounts: async () => f.registry,
        refreshQuota,
        now: () => nowMs,
        ...overrides,
      });
      const sig = new AbortController().signal;
      ctrl.onAdmitted?.(f.inspect(), inv, sig);
      await ctrl.beforeInitializeReply?.(sig);
      ctrl.dispose?.();
      return refreshQuota.mock.calls.length;
    };

    // 1. Off by default.
    expect(await runOnce()).toBe(0);

    // 2. Enabled, preceded by --version: even if admission finishes past VERSION_GUARD_MS,
    // comparing against probe startedAt still catches it as a full health check.
    setProbeQuotaEnabled(nativeDir, true);
    recordVersionProbe(nativeDir, nowMs - (VERSION_GUARD_MS - 2000));
    expect(await runOnce({ startedAt: nowMs, now: () => nowMs + 5000 })).toBe(0);

    // 3. Past version guard, but wrong cwd (workspace probe).
    const later = nowMs + VERSION_GUARD_MS + 5000;
    expect(await runOnce({ cwd: path.dirname(stateDir), startedAt: later, now: () => later })).toBe(0);

    // 4. Within 60s cooldown after a prior attempt (e.g. failed desktop refresh).
    recordQuotaAttempt(nativeDir, { countTowardsCap: false, now: later - (PROBE_COOLDOWN_MS - 1000) });
    expect(await runOnce({ startedAt: later, now: () => later })).toBe(0);

    // 5. At hourly cap.
    const capNow = later + PROBE_COOLDOWN_MS + 5000;
    for (let i = 0; i < PROBE_HOURLY_CAP; i++) {
      recordQuotaAttempt(nativeDir, { countTowardsCap: true, now: capNow - 120_000 - i * 1000 });
    }
    expect(await runOnce({ startedAt: capNow, now: () => capNow })).toBe(0);
  });

  it("auto-disables via runSession when a held probe unexpectedly requests get_settings, and ends hold immediately on early guest exit", async () => {
    const nowMs = Date.now();
    const { nativeDir, stateDir, settings, f } = createProbeFixture(nowMs);
    setProbeQuotaEnabled(nativeDir, true);
    const audits: AuditEntry[] = [];

    // Part A: runSession receives get_settings after holding initialize -> auto-disable + audit.
    const input = new PassThrough();
    const output = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null,
    });
    child.stdin.on("data", (chunk) => {
      for (const raw of chunk.toString().split("\n").filter(Boolean)) {
        const frame = JSON.parse(raw);
        if (frame.type === "end") {
          child.stdout.end();
          child.exitCode = 0;
          child.emit("close", 0);
          continue;
        }
        if (frame.type !== "data") continue;
        const msg = JSON.parse(Buffer.from(frame.data, "base64").toString());
        if (msg.request?.subtype === "initialize") {
          child.stdout.write(
            JSON.stringify({
              type: "control_response",
              response: { request_id: msg.request_id, subtype: "success", response: {} },
            }) + "\n",
          );
        } else if (msg.request?.subtype === "get_settings") {
          child.stdout.write(
            JSON.stringify({
              type: "control_response",
              response: { request_id: msg.request_id, subtype: "success", response: {} },
            }) + "\n",
          );
          input.end();
        }
      }
    });
    const ctrl = createProbeRefreshController({
      nativeDir,
      cwd: stateDir,
      settings,
      startedAt: nowMs,
      inspect: async () => f.inspect(),
      readAccounts: async () => f.registry,
      refreshQuota: async () => {},
      onAudit: (e) => audits.push(e),
      now: () => nowMs,
    });
    const session = runSession({
      cwd: stateDir,
      input,
      output,
      signal: new AbortController().signal,
      inspect: async () => f.inspect(),
      invocation: (state) => invocation(probeArgs, stateDir, undefined, state.projects, settings),
      launch: () => {
        queueMicrotask(() => {
          child.stdout.write("T3HOST_CAGE/1\nT3HOST_CAGE/READY\n");
          input.write(
            JSON.stringify({
              type: "control_request",
              request_id: "init-s",
              request: { subtype: "initialize" },
            }) + "\n",
          );
          setTimeout(() => {
            input.write(
              JSON.stringify({
                type: "control_request",
                request_id: "settings-1",
                request: { subtype: "get_settings" },
              }) + "\n",
            );
          }, 20);
        });
        return child as unknown as ChildProcessWithoutNullStreams;
      },
      probeRefresh: ctrl,
    });
    await session;
    expect(readProbeQuotaPolicy(nativeDir)).toEqual({ enabled: true, autoDisabled: true });
    expect(audits).toEqual([
      expect.objectContaining({ outcome: "blocked", mode: "probe", account: "01", issue: "settings" }),
    ]);

    // Re-enabling explicitly clears autoDisabled.
    expect(setProbeQuotaEnabled(nativeDir, true)).toEqual({ enabled: true, autoDisabled: false });

    // Part B: Early guest exit immediately aborts beforeInitializeReply instead of waiting 15s.
    const t0 = Date.now();
    const slowRefreshAborted = vi.fn();
    const exitInput = new PassThrough();
    const exitChild = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null,
    });
    const exitCtrl = createProbeRefreshController({
      nativeDir,
      cwd: stateDir,
      settings,
      startedAt: t0,
      cooldownMs: 0,
      inspect: async () => f.inspect(),
      readAccounts: async () => f.registry,
      refreshQuota: async (_id, sig) => {
        await new Promise<void>((resolve) => {
          sig.addEventListener("abort", () => {
            slowRefreshAborted();
            resolve();
          });
        });
      },
    });
    await expect(
      runSession({
        cwd: stateDir,
        input: exitInput,
        output: new PassThrough(),
        signal: new AbortController().signal,
        inspect: async () => f.inspect(),
        invocation: (state) => invocation(probeArgs, stateDir, undefined, state.projects, settings),
        launch: () => {
          queueMicrotask(() => {
            exitChild.stdout.write("T3HOST_CAGE/1\nT3HOST_CAGE/READY\n");
            exitInput.write(
              JSON.stringify({
                type: "control_request",
                request_id: "init-exit",
                request: { subtype: "initialize" },
              }) + "\n",
            );
            setTimeout(() => {
              exitChild.stdout.write(
                JSON.stringify({
                  type: "control_response",
                  response: { request_id: "init-exit", subtype: "success", response: {} },
                }) + "\n",
              );
              setTimeout(() => {
                exitChild.exitCode = 1;
                exitChild.stdout.end();
                exitChild.emit("close", 1);
              }, 30);
            }, 20);
          });
          return exitChild as unknown as ChildProcessWithoutNullStreams;
        },
        probeRefresh: exitCtrl,
      }),
    ).rejects.toThrow("guest");
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(slowRefreshAborted).toHaveBeenCalledTimes(1);
  });

  it("enforces hold budget timeout, cancels on session abort, and discards mismatched revisions (with positive control)", async () => {
    const { nativeDir, stateDir, settings, f, setQuota } = createProbeFixture();
    setProbeQuotaEnabled(nativeDir, true);
    const inv = invocation(probeArgs, stateDir, undefined, f.inspect().projects, settings);

    // 1. Session abort mid-refresh cancels refreshQuota signal cleanly and releases lock.
    let refreshAborted = false;
    let markStarted!: () => void;
    const refreshStarted = new Promise<void>((r) => {
      markStarted = r;
    });
    const sessionAbort = new AbortController();
    const ctrl = createProbeRefreshController({
      nativeDir,
      cwd: stateDir,
      settings,
      startedAt: Date.now(),
      inspect: async () => f.inspect(),
      readAccounts: async () => f.registry,
      refreshQuota: async (_id, signal) => {
        markStarted();
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              refreshAborted = true;
              resolve();
            },
            { once: true },
          );
        });
      },
    });
    ctrl.onAdmitted?.(f.inspect(), inv, sessionAbort.signal);
    const waiting = ctrl.beforeInitializeReply?.(sessionAbort.signal);
    await refreshStarted;
    sessionAbort.abort();
    expect(await waiting).toBeUndefined();
    ctrl.dispose?.();
    expect(refreshAborted).toBe(true);
    expect(fs.existsSync(path.join(nativeDir, PROBE_QUOTA_LOCK_FILE))).toBe(false);

    // 2. Hold budget expiration resolves undefined even if refreshQuota ignores abort.
    const budgetStart = Date.now();
    const ctrlBudget = createProbeRefreshController({
      nativeDir,
      cwd: stateDir,
      settings,
      startedAt: budgetStart - 13_400,
      holdBudgetMs: 15_000,
      cooldownMs: 0,
      inspect: async () => f.inspect(),
      readAccounts: async () => f.registry,
      // Deliberately ignores AbortSignal to verify independent hold deadline.
      refreshQuota: async () => new Promise(() => {}),
    });
    const sigBudget = new AbortController().signal;
    ctrlBudget.onAdmitted?.(f.inspect(), inv, sigBudget);
    const budgetResult = await ctrlBudget.beforeInitializeReply?.(sigBudget);
    expect(budgetResult).toBeUndefined();
    expect(Date.now() - budgetStart).toBeLessThan(2500);
    ctrlBudget.dispose?.();

    // 3. Positive control: matching revision returns the updated reading (real clock).
    const nowSec = Math.floor(Date.now() / 1000);
    setQuota(65, 22, nowSec - 120);
    const ctrlOk = createProbeRefreshController({
      nativeDir,
      cwd: stateDir,
      settings,
      startedAt: Date.now(),
      cooldownMs: 0,
      inspect: async () => f.inspect(),
      readAccounts: async () => f.registry,
      refreshQuota: async () => {
        setQuota(80, 30, Math.floor(Date.now() / 1000));
      },
    });
    const sigOk = new AbortController().signal;
    ctrlOk.onAdmitted?.(f.inspect(), inv, sigOk);
    const okReading = await ctrlOk.beforeInitializeReply?.(sigOk);
    expect(okReading?.session?.used).toBe(80);
    ctrlOk.dispose?.();

    // 4. Negative control: revision change between start and post-refresh admission discards it.
    setQuota(65, 22, nowSec - 120);
    const ctrlRev = createProbeRefreshController({
      nativeDir,
      cwd: stateDir,
      settings,
      startedAt: Date.now(),
      cooldownMs: 0,
      inspect: async () => f.inspect(),
      readAccounts: async () => f.registry,
      refreshQuota: async () => {
        setQuota(82, 31, Math.floor(Date.now() / 1000));
        f.proxy.revision = "changed-revision";
      },
    });
    const sigRev = new AbortController().signal;
    const before = f.inspect();
    ctrlRev.onAdmitted?.(before, inv, sigRev);
    expect(await ctrlRev.beforeInitializeReply?.(sigRev)).toBeUndefined();
    ctrlRev.dispose?.();
  });

  it("requires confirmation for setProbeRefresh, shares cooldown with desktop, and re-verifies admission after waiting for lock", async () => {
    const nowMs = Date.now();
    const { dir, nativeDir, stateDir, settings, f, setQuota } = createProbeFixture(nowMs);
    const targetId = f.account.id;
    let currentRevision = f.inspect().revision;
    let currentTargetId = targetId;
    const desktopRefreshQuota = vi.fn(async () => {});
    const module = createCageModule({
      refreshQuota: desktopRefreshQuota,
      snapshot: async () => ({
        status: {
          checkedAt: Date.now(),
          accounts: ["01"],
          account: "01",
          paths: { binaryPath: "C:\\demo\\t3host-claude.exe", homePath: "C:\\demo\\desktop-config" },
          stage: "check",
          expiresAt: Date.now() + 60_000,
        },
        revision: currentRevision,
        reported: f.inspect().reported,
        targetId: currentTargetId,
      }),
    });
    const call = createRpcRouter({ modules: [module], ctx: { dataDir: dir, log: () => {} } });

    await expect(call("claude-cage:setProbeRefresh", { enabled: true })).rejects.toThrow("confirmed");
    await expect(call("claude-cage:setProbeRefresh", { enabled: "yes", __confirmed: true })).rejects.toThrow(
      "settings",
    );
    const updated = (await call("claude-cage:setProbeRefresh", { enabled: true, __confirmed: true })) as {
      probeQuota?: { enabled: boolean; autoDisabled: boolean };
    };
    expect(updated.probeQuota).toEqual({ enabled: true, autoDisabled: false });

    // Desktop refresh fails, yet records attempt time so a subsequent probe does NOT double-refresh.
    expect(await call("claude-cage:refreshLimits", { force: true, __confirmed: true })).toBe("failed");
    expect(desktopRefreshQuota).toHaveBeenCalledTimes(1);

    const probeRefresh = vi.fn(async () => {});
    const afterDesktop = Date.now();
    const ctrl = createProbeRefreshController({
      nativeDir,
      cwd: stateDir,
      settings,
      startedAt: afterDesktop,
      inspect: async () => f.inspect(),
      readAccounts: async () => f.registry,
      refreshQuota: probeRefresh,
      now: () => afterDesktop,
    });
    const inv = invocation(probeArgs, stateDir, undefined, f.inspect().projects, settings);
    const sig = new AbortController().signal;
    ctrl.onAdmitted?.(f.inspect(), inv, sig);
    await ctrl.beforeInitializeReply?.(sig);
    ctrl.dispose?.();
    expect(probeRefresh).not.toHaveBeenCalled();

    // Desktop waits on an active cross-process lock: if revision changes while waiting,
    // desktop MUST abort and NOT call refreshQuota with stale admission.
    desktopRefreshQuota.mockClear();
    const heldLock1 = acquireQuotaLock(nativeDir);
    expect(heldLock1).not.toBeNull();
    const waitChanged = call("claude-cage:refreshLimits", { force: true, __confirmed: true });
    setTimeout(() => {
      currentRevision = "rev-changed-during-wait";
      heldLock1!.release();
    }, 100);
    expect(await waitChanged).toBe("failed");
    expect(desktopRefreshQuota).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(nativeDir, PROBE_QUOTA_LOCK_FILE))).toBe(false);

    // Desktop waits on an active cross-process lock: if the other process updates reported quota
    // and revision stays intact, non-forced desktop refresh adopts the fresh reading without double-calling Cage.
    currentRevision = f.inspect().revision;
    currentTargetId = targetId;
    const heldLock2 = acquireQuotaLock(nativeDir);
    expect(heldLock2).not.toBeNull();
    const waitAdopt = call("claude-cage:refreshLimits", { force: false, __confirmed: true });
    setTimeout(() => {
      setQuota(77, 29, Math.floor(Date.now() / 1000));
      heldLock2!.release();
    }, 100);
    expect(await waitAdopt).toBe("updated");
    expect(desktopRefreshQuota).not.toHaveBeenCalled();
  });
});
