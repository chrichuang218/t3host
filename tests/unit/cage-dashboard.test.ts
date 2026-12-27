import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRpcRouter } from "../../src/host/rpc";
import {
  AUDIT_PREV_FILENAME,
  appendAudit,
  auditFilePath,
  createAuditWriter,
  readAudit,
  sanitizeAuditEntry,
} from "../../src/modules/claude-bridge/audit";
import { CageError, safetyCheckIds } from "../../src/modules/claude-bridge/contract";
import { type CageStatus, createCageModule, inspectSetup } from "../../src/modules/claude-bridge/dashboard";
import {
  checkGuest,
  type Diagnosis,
  readLimits,
  reportedQuota,
} from "../../src/modules/claude-bridge/diagnostic";
import { extractSafety, maskExitIp } from "../../src/modules/claude-bridge/guard";
import { buildLauncher, launcherPlan, providerSettings } from "../../src/modules/claude-bridge/install";
import { cageFixture } from "../helpers/claude-bridge";

const temp: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const p of temp.splice(0)) fs.rmSync(p, { recursive: true, force: true });
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-cage-test-"));
  temp.push(dir);
  const f = cageFixture();
  const { root, profile, pin, assets, source, files } = launcherPlan(dir, f.inspect().account);
  const provider = providerSettings(root);
  const local = { enabled: false };
  const instances: Record<string, unknown> = { claudeAgent: local };
  const settings = { providerInstances: instances };
  const inspect = (patch: object = {}) =>
    inspectSetup(dir, undefined, { ...settings, ...patch }, f.registry, f.status, f.proxy);
  async function prepare() {
    fs.mkdirSync(provider.config.homePath, { recursive: true });
    fs.writeFileSync(profile, JSON.stringify(pin));
    // Compiling the Windows launcher is left to the native E2E tests.
    if (process.platform === "win32") fs.writeFileSync(provider.config.binaryPath, "test fixture, never run");
    else await buildLauncher(source, root);
    for (const file of files) fs.copyFileSync(path.join(assets, file), path.join(root, file));
  }
  return { dir, f, provider, local, instances, inspect, prepare };
}

describe("Cage desktop onboarding", () => {
  it("reports Cage identity changes instead of using the signed-out account's stored quota", () => {
    const { f, inspect } = setup();
    Object.assign(f.account, {
      status: "signed_out",
      desktop_status: "ready",
      usage_status: "identity_changed",
      quota: { five_hour: { used_percentage: 23 } },
    });
    const status = inspect();
    expect(status).toMatchObject({ stage: "cage", issue: "identity", accounts: [] });
    expect(status.diagnosis).toBeUndefined();
  });

  it("distinguishes a saved roster from authenticated status, including after a restart", async () => {
    const { f, instances, inspect, prepare, provider, local } = setup();
    f.status.network_open = false;
    expect(inspect()).toMatchObject({ stage: "cage", issue: "offline" });
    f.status.network_open = true;
    f.status.projects = [];
    expect(inspect()).toMatchObject({ stage: "launcher", projects: 0 });
    expect(inspect().issue).toBeUndefined();
    f.status.projects = ["E:\\demo"];
    local.enabled = true;
    expect(inspect()).toMatchObject({ stage: "safety", issue: "local-claude" });
    local.enabled = false;
    expect(inspect({ fallbackModelSelection: { instanceId: "codex" } }).issue).toBe("fallback");
    expect(inspect()).toMatchObject({ stage: "launcher", account: "01" });
    await prepare();
    expect(inspect()).toMatchObject({ stage: "provider", paths: provider.config });
    instances["claude-cage"] = { ...provider, enabled: false };
    expect(inspect().issue).toBe("disabled");
    instances["claude-cage"] = { ...provider, usageAccess: "allowed" };
    expect(inspect().issue).toBe("settings");
    instances["claude-cage"] = provider;
    const result = inspect();
    expect(result).toMatchObject({
      stage: "check",
      projects: 1,
      account: "01",
      safety: {
        gateOpen: true,
        exitIpMasked: "192.0.*.*",
        udpBlocked: true,
        ipv6Blocked: true,
        routeLocked: true,
        projectNames: ["demo"],
      },
    });
    expect(result.safety?.checks).toHaveLength(safetyCheckIds.length);
    expect(result.safety?.checks.every((c) => c.passed)).toBe(true);
    expect(result.diagnosis).toBeUndefined();
    f.status.network_open = false;
    expect(inspect()).toMatchObject({ stage: "check", issue: "offline" });
    f.status.network_open = true;
    expect(JSON.stringify(result)).not.toMatch(
      /demo@example|192\.0\.2\.75|Example node|[a-f]{24}|E:|subject/,
    );
    fs.writeFileSync(path.join(path.dirname(provider.config.binaryPath), "claude-guest.cjs"), "damaged");
    expect(inspect().issue).toBe("damaged");
  });
  it("does not accept an arbitrary account or operate without confirmation", async () => {
    const { dir } = setup();
    const call = createRpcRouter({ modules: [createCageModule()], ctx: { dataDir: dir, log: () => {} } });
    for (const method of ["prepare", "check"]) {
      await expect(call("claude-cage:" + method, { account: "01" })).rejects.toThrow("confirmed");
      await expect(call("claude-cage:" + method, { __confirmed: true, account: "../../01" })).rejects.toThrow(
        "no-account",
      );
    }
  });
});

const example = {
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 32, resets_at: "2026-12-15T00:00:00Z" },
    seven_day: { utilization: 48, resets_at: null },
  },
};
describe("Cage diagnostics", () => {
  it("coalesces native refreshes, skips fresh reports and validates the new reading and binding", async () => {
    const { dir, provider, f } = setup();
    const targetId = f.account.id;
    let revision = "r1";
    const at = Date.now();
    let reported = {
      checkedAt: at - 31000,
      session: { used: 65, resetsAt: null },
      weekly: { used: 22, resetsAt: null },
    };
    let release!: () => void;
    const refreshQuota = vi.fn(async (id: string) => {
      expect(id).toBe(targetId);
      await new Promise<void>((r) => {
        release = r;
      });
      reported = { ...reported, checkedAt: Date.now(), session: { used: 70, resetsAt: null } };
    });
    const module = createCageModule({
      refreshQuota,
      snapshot: async () => ({
        status: {
          checkedAt: Date.now(),
          accounts: ["01"],
          account: "01",
          paths: provider.config,
          stage: "check",
          expiresAt: Date.now() + 10000,
        },
        revision,
        reported,
        targetId,
      }),
    });
    const call = createRpcRouter({ modules: [module], ctx: { dataDir: dir, log: () => {} } });
    const refresh = (force = false) =>
      call("claude-cage:refreshLimits", { force, __confirmed: true, account: "02", id: "wrong" });
    await expect(call("claude-cage:refreshLimits", {})).rejects.toThrow("confirmed");
    const one = refresh(),
      two = refresh();
    await Promise.resolve();
    expect(refreshQuota).toHaveBeenCalledTimes(1);
    release();
    expect(await Promise.all([one, two])).toEqual(["updated", "updated"]);
    expect(await refresh()).toBe("recent");
    expect(refreshQuota).toHaveBeenCalledTimes(1);
    refreshQuota.mockResolvedValueOnce(undefined);
    expect(await refresh(true)).toBe("failed");
    const pending = refresh(true);
    await Promise.resolve();
    revision = "r2";
    release();
    expect(await pending).toBe("failed");
    revision = "";
    expect(await refresh(true)).toBe("failed");
    expect(refreshQuota).toHaveBeenCalledTimes(3);
  });

  it("can show a recent Cage reading after an empty first check, but never after a failed identity check", async () => {
    const { dir, provider } = setup();
    const reported = { checkedAt: Date.now() - 1000, weekly: { used: 10, resetsAt: null } };
    const diagnose = vi
      .fn<() => Promise<Diagnosis>>()
      .mockResolvedValueOnce({ login: true, issue: "unavailable" })
      .mockResolvedValueOnce({ login: false, issue: "identity" });
    const module = createCageModule({
      snapshot: async () => ({
        status: {
          stage: "check",
          account: "01",
          accounts: ["01"],
          checkedAt: Date.now(),
          paths: provider.config,
          expiresAt: Date.now() + 60000,
        },
        revision: "rev",
        reported,
      }),
      diagnose,
    });
    const call = createRpcRouter({ modules: [module], ctx: { dataDir: dir, log: () => {} } });
    const check = () =>
      call("claude-cage:check", { account: "01", __confirmed: true }) as Promise<CageStatus>;
    expect((await check()).diagnosis).toEqual({ login: true, issue: "unavailable", previous: reported });
    expect((await check()).diagnosis).toEqual({ login: false, issue: "identity" });
  });

  it("accepts only a recent, consistent Cage report for the verified account", () => {
    const f = cageFixture();
    const account = f.inspect().account;
    const at = Math.floor(Date.now() / 1000);
    const five = { observed_at: at, used_percentage: 0, resets_at: at + 600 };
    const quota = { observed_at: at, five_hour: five, seven_day: { ...five, used_percentage: 10 } };
    const row = { ...f.account, usage_status: "reported", usage_checked_at: at, quota };
    const read = (patch = {}, now = Date.now()) =>
      reportedQuota({ accounts: [{ ...row, ...patch }] }, account, now);
    expect(read()).toEqual({
      checkedAt: at * 1000,
      session: { used: 0, resetsAt: new Date((at + 600) * 1000).toISOString() },
      weekly: { used: 10, resetsAt: new Date((at + 600) * 1000).toISOString() },
    });
    expect(read({ usage_status: "identity_changed" })).toBeUndefined();
    expect(read({ profile_id: "a".repeat(24) })).toBeUndefined();
    expect(read({ usage_checked_at: at - 1 })).toBeUndefined();
    expect(read({ usage_checked_at: at + 1 }, (at + 2) * 1000)?.checkedAt).toBe(at * 1000);
    expect(read({ usage_status: "cached" })).toBeUndefined();
    expect(read({ usage_status: "partial", quota: { ...quota, seven_day: undefined } })?.session?.used).toBe(
      0,
    );
    expect(read({}, (at - 1) * 1000)).toBeUndefined();
    expect(read({}, (at + 1800) * 1000)).toBeUndefined();
    expect(
      read({ quota: { ...quota, five_hour: { ...five, observed_at: at - 120 } } })?.session,
    ).toBeUndefined();
    expect(read({ quota: { ...quota, five_hour: { ...five, resets_at: at } } })?.session).toBeUndefined();
  });
  it("reads unambiguous alternative SDK windows, preferring explicit account limits", () => {
    const limits = [
      { kind: "session", percent: 15 },
      { kind: "weekly_all", percent: 12 },
      { kind: "weekly_scoped", percent: 70 },
    ];
    const parse = (rate_limits: unknown) => readLimits({ rate_limits_available: true, rate_limits });
    expect(parse({ limits })).toMatchObject({ session: { used: 15 }, weekly: { used: 12 } });
    expect(parse({ limits, five_hour: { utilization: 0 } })).toMatchObject({ session: { used: 0 } });
    expect(parse({ limits: [...limits, { kind: "session", percent: 20 }] })).toMatchObject({
      session: undefined,
      weekly: { used: 12 },
    });
  });
  it("does not report unknown, invalid or missing limits as zero", () => {
    for (const value of [
      undefined,
      null,
      {},
      { five_hour: { utilization: -1 } },
      { seven_day: { utilization: 101 } },
    ])
      expect(readLimits({ rate_limits_available: true, rate_limits: value })).toEqual({
        login: true,
        issue: "unavailable",
      });
    expect(readLimits({ rate_limits_available: false })).toEqual({ login: true, issue: "unsupported" });
    expect(
      readLimits({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 0 } } }),
    ).toMatchObject({ session: { used: 0 } });
  });
  it("checks the bound account first, matches ids, and forwards only valid windows", async () => {
    const sent: unknown[] = [];
    const answer = await checkGuest(async (input, output, signal) => {
      for await (const line of input) {
        const msg = JSON.parse(line);
        expect(msg.type).toBe("control_request");
        sent.push(msg.request);
        const response =
          msg.request.subtype === "initialize"
            ? { account: { apiProvider: "firstParty", tokenSource: "claude.ai", email: "private" } }
            : { ...example, session: { email: "private" } };
        const send = (request_id: string, subtype: string) =>
          output.write(
            JSON.stringify({ type: "control_response", response: { request_id, subtype, response } }) + "\n",
          );
        send("wrong", "error");
        send(msg.request_id, "success");
      }
      expect(signal.aborted).toBe(true);
    });
    expect(sent).toEqual([{ subtype: "initialize" }, { subtype: "get_usage", skip_behaviors: true }]);
    expect(answer).toEqual({
      login: true,
      issue: null,
      session: { used: 32, resetsAt: "2026-12-15T00:00:00.000Z" },
      weekly: { used: 48, resetsAt: null },
    });
  });
  it("separates rejected logins from a usage timeout and revokes the guest session", async () => {
    expect(
      await checkGuest(async () => {
        throw new CageError("identity");
      }),
    ).toEqual({ login: false, issue: "identity" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let usage = false;
    const result = checkGuest(async (input, output, signal) => {
      for await (const line of input) {
        const msg = JSON.parse(line);
        if (msg.request.subtype === "get_usage") {
          usage = true;
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
          return;
        }
        output.write(
          JSON.stringify({
            type: "control_response",
            response: {
              request_id: msg.request_id,
              subtype: "success",
              response: { account: { apiProvider: "firstParty", tokenSource: "claude.ai" } },
            },
          }) + "\n",
        );
      }
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(usage).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(await result).toEqual({ login: true, issue: "timeout" });
  });
});

describe("Cage safety posture, audit log, and diagnosis cache", () => {
  it("masks IPv4/IPv6 exit addresses canonically and keeps safety posture aligned with inspectCage", () => {
    expect(maskExitIp("192.0.2.75")).toBe("192.0.*.*");
    expect(maskExitIp("2001:db8:85a3::8a2e:370:7334")).toBe("2001:db8::*");
    expect(maskExitIp("::1")).toBe("0:0::*");
    expect(maskExitIp("2001::42")).toBe("2001:0::*");
    expect(maskExitIp("2001:0:0:0:0:0:0:42")).toBe("2001:0::*");
    expect(maskExitIp("::ffff:192.0.2.75")).toBe("0:0::*");
    expect(maskExitIp("1:::4")).toBeUndefined();
    expect(maskExitIp("999.1.2.3")).toBeUndefined();
    expect(maskExitIp("not-an-ip")).toBeUndefined();

    // Baseline passes both extractSafety and inspectCage.
    const okF = cageFixture();
    const ok = extractSafety(okF.status, okF.proxy);
    expect(ok).toMatchObject({
      gateOpen: true,
      exitIpMasked: "192.0.*.*",
      udpBlocked: true,
      ipv6Blocked: true,
      routeLocked: true,
      projectNames: ["Example Project"],
    });
    expect(ok?.checks.every((c) => c.passed)).toBe(true);

    // Expired lease -> gateOpen false and inspectCage rejects.
    const expiredF = cageFixture();
    expiredF.status.safety.gate.until = new Date(Date.now() - 1000).toISOString();
    expect(extractSafety(expiredF.status, expiredF.proxy)?.gateOpen).toBe(false);
    expect(expiredF.inspect).toThrow("unsafe");

    // Duplicate check with passed + failed -> check false, gateOpen false, inspectCage rejects.
    const dupF = cageFixture();
    dupF.report.checks.push({ id: "udp_policy", critical: true, state: "failed" });
    const dupSafety = extractSafety(dupF.status, dupF.proxy);
    expect(dupSafety?.gateOpen).toBe(false);
    expect(dupSafety?.checks.find((c) => c.id === "udp_policy")?.passed).toBe(false);
    expect(dupF.inspect).toThrow("unsafe");

    // Extra critical check failed -> gateOpen false, inspectCage rejects.
    const extraF = cageFixture();
    extraF.report.checks.push({ id: "extra_guard", critical: true, state: "failed" });
    expect(extractSafety(extraF.status, extraF.proxy)?.gateOpen).toBe(false);
    expect(extraF.inspect).toThrow("unsafe");

    // Missing exit IP -> gateOpen false, inspectCage rejects.
    const noIpF = cageFixture();
    noIpF.status.safety.exit_ip = "";
    expect(extractSafety(noIpF.status, noIpF.proxy)?.gateOpen).toBe(false);
    expect(noIpF.inspect).toThrow("unsafe");

    // Missing proxy revision or malformed route entry -> routeLocked false, inspectCage rejects (H1).
    const noRevF = cageFixture();
    noRevF.proxy.revision = "";
    expect(extractSafety(noRevF.status, noRevF.proxy)?.routeLocked).toBe(false);
    expect(noRevF.inspect).toThrow("route");

    const badRouteF = cageFixture();
    badRouteF.proxy.route = [null as unknown as string, badRouteF.node.id];
    expect(extractSafety(badRouteF.status, badRouteF.proxy)?.routeLocked).toBe(false);
    expect(badRouteF.inspect).toThrow("route");

    // Outer report missing required fields or empty checks -> gateOpen false, inspectCage rejects (H1).
    const sparseOuterF = cageFixture();
    sparseOuterF.status.safety.report = { id: sparseOuterF.report.id } as typeof sparseOuterF.report;
    expect(extractSafety(sparseOuterF.status, sparseOuterF.proxy)?.gateOpen).toBe(false);
    expect(sparseOuterF.inspect).toThrow("unsafe");

    const emptyOuterChecksF = cageFixture();
    emptyOuterChecksF.status.safety.report = { ...emptyOuterChecksF.report, checks: [] };
    expect(extractSafety(emptyOuterChecksF.status, emptyOuterChecksF.proxy)?.gateOpen).toBe(false);
    expect(emptyOuterChecksF.inspect).toThrow("unsafe");

    // Same report.id with conflicting outer safety.report -> gateOpen false and inspectCage rejects.
    const conflictF = cageFixture();
    conflictF.status.safety.report = {
      ...conflictF.report,
      checks: conflictF.report.checks.map((c) => (c.id === "fail_closed" ? { ...c, state: "failed" } : c)),
    };
    const conflictSafety = extractSafety(conflictF.status, conflictF.proxy);
    expect(conflictSafety?.gateOpen).toBe(false);
    expect(conflictSafety?.checks.find((c) => c.id === "fail_closed")?.passed).toBe(false);
    expect(conflictF.inspect).toThrow("unsafe");

    // Sensitive project folder basenames (including underscore-bounded IPs and AWS keys) are anonymized (H2).
    const sensF = cageFixture();
    sensF.status.projects = [
      "E:\\work\\demo@example.invalid",
      "E:\\work\\store_192.0.2.75_backup",
      "E:\\work\\AKIAIOSFODNN7EXAMPLE",
      `E:\\work\\${"a".repeat(24)}`,
      `E:\\work\\${"b".repeat(64)}`,
      "E:\\work\\sk-ant-api03-secretvalue",
      "E:\\work\\xox-1234567890-abcdefghijklmno",
      "E:\\work\\t3host",
    ];
    const sensSafety = extractSafety(sensF.status, sensF.proxy);
    expect(sensSafety?.projectNames).toHaveLength(8);
    expect(sensSafety?.projectNames).toContain("t3host");
    const serialized = JSON.stringify(sensSafety);
    expect(serialized).not.toMatch(
      /demo@example|192\.0\.2\.75|AKIAIOSFODNN7EXAMPLE|[a-f]{24}|sk-ant|xox-1234/,
    );
  });

  it("sanitizes, survives non-terminated corrupt tail, rotates into prev file, and reads newest-first", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-audit-test-"));
    temp.push(dir);
    const file = auditFilePath(dir);

    for (const badProject of [
      "E:\\secret\\path",
      "demo@example.invalid",
      "store_192.0.2.75_backup",
      "AKIAIOSFODNN7EXAMPLE",
      "a".repeat(24),
      "sk-ant-secret",
      "xox-1234567890-abcdefghijklmno",
    ]) {
      expect(
        sanitizeAuditEntry({
          at: 1700000000000,
          outcome: "blocked",
          mode: "chat",
          account: "01",
          project: badProject,
          exitIpMasked: "192.0.2.75",
          issue: "project",
          email: "demo@example.invalid",
        }),
      ).toEqual({
        at: 1700000000000,
        outcome: "blocked",
        mode: "chat",
        account: "01",
        issue: "project",
      });
    }

    // Simulate a crashed writer leaving a corrupt line WITHOUT trailing newline (M6).
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"at":1700000000000,"outcome":"broken', "utf8");
    appendAudit(file, {
      at: 1700000001000,
      outcome: "started",
      mode: "chat",
      account: "01",
      project: "t3host",
      exitIpMasked: "192.0.*.*",
    });
    appendAudit(file, {
      at: 1700000002000,
      outcome: "completed",
      mode: "chat",
      account: "01",
      project: "t3host",
      exitIpMasked: "192.0.*.*",
      durationMs: 420,
    });
    expect(readAudit(file, 10)).toEqual([
      {
        at: 1700000002000,
        outcome: "completed",
        mode: "chat",
        account: "01",
        project: "t3host",
        exitIpMasked: "192.0.*.*",
        durationMs: 420,
      },
      {
        at: 1700000001000,
        outcome: "started",
        mode: "chat",
        account: "01",
        project: "t3host",
        exitIpMasked: "192.0.*.*",
      },
    ]);

    // Trigger two-file rotation once the active file exceeds 32 KB.
    const filler = Array.from({ length: 400 }, (_, i) =>
      JSON.stringify({
        at: 1700000010000 + i,
        outcome: "completed",
        mode: "chat",
        account: "01",
        project: "t3host-rotation-padding",
        exitIpMasked: "192.0.*.*",
        durationMs: i,
      }),
    ).join("\n");
    fs.writeFileSync(file, filler + "\n", "utf8");
    appendAudit(file, {
      at: 1700000999999,
      outcome: "blocked",
      mode: "chat",
      account: "01",
      issue: "offline",
    });
    const prevFile = path.join(path.dirname(file), AUDIT_PREV_FILENAME);
    expect(fs.existsSync(prevFile)).toBe(true);
    appendAudit(file, {
      at: 1700001000000,
      outcome: "started",
      mode: "chat",
      account: "01",
      project: "t3host",
    });
    const recent = readAudit(file, 5);
    expect(recent[0]).toMatchObject({ at: 1700001000000, outcome: "started", project: "t3host" });
    expect(recent[1]).toMatchObject({ at: 1700000999999, outcome: "blocked", issue: "offline" });
  });

  it("writes audit entries asynchronously via createAuditWriter without blocking", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-async-audit-"));
    temp.push(dir);
    const file = auditFilePath(dir);
    const writer = createAuditWriter(file);
    writer.record({
      at: 1700002000000,
      outcome: "started",
      mode: "chat",
      account: "01",
      project: "t3host",
      exitIpMasked: "192.0.*.*",
    });
    writer.record({
      at: 1700002000500,
      outcome: "completed",
      mode: "chat",
      account: "01",
      project: "t3host",
      exitIpMasked: "192.0.*.*",
      durationMs: 500,
    });
    await writer.flush();
    expect(readAudit(file, 5)).toMatchObject([
      { at: 1700002000500, outcome: "completed", durationMs: 500 },
      { at: 1700002000000, outcome: "started" },
    ]);
  });

  it("restores only sanitized checks for a live, matching account, launcher and gate after restart", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { dir, f, provider } = setup();
    const checkedAt = Date.now();
    const diagnose = vi.fn(async () => ({
      login: true as const,
      issue: null,
      session: { used: 29, resetsAt: null, token: "never-write" },
      email: "private@example.org",
      ip: "192.0.2.75",
    }));
    const state: CageStatus = {
      checkedAt,
      accounts: ["01", "02"],
      account: "01",
      stage: "check",
      expiresAt: checkedAt + 60_000,
      paths: provider.config,
    };
    const restart = () => {
      const module = createCageModule({
        snapshot: async () => ({
          status: { ...state, checkedAt: Date.now() },
          revision: f.inspect().revision,
        }),
        diagnose,
      });
      const call = createRpcRouter({ modules: [module], ctx: { dataDir: dir, log: () => {} } });
      return (action = "status") =>
        call(
          "claude-cage:" + action,
          action === "status" ? {} : { account: "01", __confirmed: true },
        ) as Promise<CageStatus>;
    };
    const file = path.join(dir, "claude-native", "diagnosis.json");
    await restart()("check");
    const raw = fs.readFileSync(file, "utf8");
    expect(raw).not.toMatch(/private|example|192\.0\.2\.75|never-write|token|email|t3host|Users|binaryPath/);
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual([
      "account",
      "checkedAt",
      "diagnosis",
      "launcherHash",
      "revision",
    ]);
    const renew = (minutes: number) => {
      vi.setSystemTime(checkedAt + minutes * 60_000);
      state.expiresAt = Date.now() + 120_000;
      f.status.safety.gate.until = new Date(state.expiresAt).toISOString();
    };
    renew(5);
    const running = restart();
    expect(await running()).toMatchObject({
      diagnosisCheckedAt: checkedAt,
      diagnosis: { login: true, session: { used: 29 } },
    });
    // The sign-in result outlives the 30-minute quota freshness window, for up to 24 hours.
    renew(31);
    expect((await running()).diagnosisCheckedAt).toBe(checkedAt);
    renew(24 * 60 - 1);
    expect((await restart()()).diagnosisCheckedAt).toBe(checkedAt);
    renew(24 * 60);
    expect((await running()).diagnosis).toBeUndefined();
    expect(fs.existsSync(file)).toBe(false);
    expect(diagnose).toHaveBeenCalledTimes(1);

    await running("check");
    state.account = "02";
    expect((await restart()()).diagnosis).toBeUndefined();
    state.account = "01";
    expect((await restart()()).diagnosis).toBeUndefined();
    await restart()("check");
    f.proxy.route.unshift("e".repeat(24));
    expect((await restart()()).diagnosis).toBeUndefined();
    await restart()("check");
    // A lapse hides the result without deleting it; the same gate run brings it back.
    state.issue = "offline";
    expect((await restart()()).diagnosis).toBeUndefined();
    expect(fs.existsSync(file)).toBe(true);
    delete state.issue;
    expect((await restart()()).diagnosis).toMatchObject({ login: true, session: { used: 29 } });
    await restart()("check");
    state.paths = { ...provider.config, binaryPath: provider.config.binaryPath + ".other" };
    expect((await restart()()).diagnosis).toBeUndefined();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("rejects bad timestamps, malformed data and unsafe cache files without following links", async () => {
    const { dir, f, provider } = setup();
    const file = path.join(dir, "claude-native", "diagnosis.json");
    const run = (action = "status") => {
      const module = createCageModule({
        snapshot: async () => ({
          status: {
            checkedAt: Date.now(),
            accounts: ["01"],
            account: "01",
            stage: "check",
            expiresAt: Date.now() + 60_000,
            paths: provider.config,
          },
          revision: f.inspect().revision,
        }),
        diagnose: async () => ({ login: true, issue: null, weekly: { used: 50, resetsAt: null } }),
      });
      const call = createRpcRouter({ modules: [module], ctx: { dataDir: dir, log: () => {} } });
      return call("claude-cage:" + action, { account: "01", __confirmed: true }) as Promise<CageStatus>;
    };
    await run("check");
    const clean = fs.readFileSync(file, "utf8");
    for (const raw of [
      "{",
      " ".repeat(5000) + clean,
      JSON.stringify({ ...JSON.parse(clean), checkedAt: Date.now() + 60_000 }),
      clean.replace('"used":50', '"used":101'),
      clean.replace('"resetsAt":null', '"resetsAt":"secret"'),
    ]) {
      fs.writeFileSync(file, raw);
      expect((await run()).diagnosis).toBeUndefined();
    }
    const target = path.join(dir, "protected.json");
    fs.writeFileSync(target, clean);
    fs.linkSync(target, file);
    expect((await run()).diagnosis).toBeUndefined();
    await run("check");
    expect(fs.readFileSync(target, "utf8")).toBe(clean);
    expect(fs.statSync(target).nlink).toBe(2);
    const other = path.join(dir, "other");
    fs.renameSync(path.dirname(file), other);
    fs.unlinkSync(path.join(other, "diagnosis.json"));
    fs.writeFileSync(path.join(other, "diagnosis.json"), clean);
    fs.symlinkSync(other, path.dirname(file), "junction");
    expect((await run()).diagnosis).toBeUndefined();
    await run("check");
    expect(fs.readFileSync(path.join(other, "diagnosis.json"), "utf8")).toBe(clean);
  });

  it("reuses a diagnosis across live renewals without extending the TTL or accepting stale checks", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-13T07:00:00Z"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-cache-test-"));
    temp.push(dir);

    let revision = "rev-1";
    let binaryPath = "C:\\t3host\\a\\t3host-claude.exe";
    let statusIssue: CageStatus["issue"];
    let expiresAt = Date.now() + 60 * 60 * 1000;
    const diagnose = vi.fn(
      async (): Promise<Diagnosis> => ({
        login: true,
        issue: null,
        session: { used: 12, resetsAt: "2026-12-13T12:00:00.000Z" },
      }),
    );

    const module = createCageModule({
      snapshot: async (dataDir) => ({
        revision,
        status: {
          checkedAt: Date.now(),
          accounts: ["01"],
          account: "01",
          expiresAt,
          projects: 2,
          stage: "check",
          ...(statusIssue ? { issue: statusIssue } : {}),
          paths: { binaryPath, homePath: "C:\\t3host\\a\\desktop-config" },
          safety: {
            checks: safetyCheckIds.map((id) => ({ id, passed: true })),
            gateOpen: true,
            exitIpMasked: "192.0.*.*",
            udpBlocked: true,
            ipv6Blocked: true,
            routeLocked: true,
            projectNames: ["t3host", "t3code"],
          },
          audit: readAudit(auditFilePath(dataDir), 30),
        },
      }),
      diagnose,
    });
    const call = createRpcRouter({ modules: [module], ctx: { dataDir: dir, log: () => {} } });

    const before = (await call("claude-cage:status", {})) as CageStatus;
    expect(before.diagnosis).toBeUndefined();
    expect(diagnose).not.toHaveBeenCalled();

    const checked = (await call("claude-cage:check", { account: "01", __confirmed: true })) as CageStatus;
    expect(checked.diagnosis).toMatchObject({ login: true, session: { used: 12 } });
    expect(checked.diagnosisCheckedAt).toBe(Date.now());
    expect(checked.audit?.[0]).toMatchObject({
      outcome: "completed",
      mode: "probe",
      account: "01",
      exitIpMasked: "192.0.*.*",
    });
    expect(diagnose).toHaveBeenCalledTimes(1);

    // Subsequent status read reuses cached diagnosis without probing the guest.
    const cached = (await call("claude-cage:status", {})) as CageStatus;
    expect(cached.diagnosis).toEqual(checked.diagnosis);
    expect(cached.diagnosisCheckedAt).toBe(checked.diagnosisCheckedAt);
    expect(diagnose).toHaveBeenCalledTimes(1);

    // A transient usage failure must not turn a recent reading into a fresh measurement.
    vi.setSystemTime(Date.now() + 60_000);
    for (const issue of ["unavailable", "timeout"] as const) {
      diagnose.mockResolvedValueOnce({ login: true, issue });
      const failed = await call("claude-cage:check", { account: "01", __confirmed: true });
      expect(failed).toMatchObject({
        diagnosisCheckedAt: Date.now(),
        diagnosis: {
          login: true,
          issue,
          previous: { checkedAt: checked.diagnosisCheckedAt, session: { used: 12 } },
        },
      });
      expect(((await call("claude-cage:status", {})) as CageStatus).diagnosis).toEqual(
        (failed as CageStatus).diagnosis,
      );
    }

    // Route/revision change invalidates cache.
    revision = "rev-2";
    expect(((await call("claude-cage:status", {})) as CageStatus).diagnosis).toBeUndefined();
    diagnose.mockResolvedValueOnce({ login: true, issue: "unavailable" });
    expect(
      ((await call("claude-cage:check", { account: "01", __confirmed: true })) as CageStatus).diagnosis,
    ).toEqual({ login: true, issue: "unavailable" });

    // Launcher binaryPath change invalidates cache.
    await call("claude-cage:check", { account: "01", __confirmed: true });
    binaryPath = "C:\\t3host\\b\\t3host-claude.exe";
    expect(((await call("claude-cage:status", {})) as CageStatus).diagnosis).toBeUndefined();

    // A network issue hides the result only while it lasts.
    const beforeBlip = (await call("claude-cage:check", { account: "01", __confirmed: true })) as CageStatus;
    statusIssue = "offline";
    expect(((await call("claude-cage:status", {})) as CageStatus).diagnosis).toBeUndefined();
    statusIssue = undefined;
    expect(await call("claude-cage:status", {})).toMatchObject({
      diagnosis: beforeBlip.diagnosis,
      diagnosisCheckedAt: beforeBlip.diagnosisCheckedAt,
    });

    // The sign-in result outlives the 30-minute quota window and expires after 24 hours.
    vi.setSystemTime(Date.now() + 31 * 60 * 1000);
    expiresAt = Date.now() + 60_000;
    expect(((await call("claude-cage:status", {})) as CageStatus).diagnosisCheckedAt).toBe(
      beforeBlip.diagnosisCheckedAt,
    );
    vi.setSystemTime((beforeBlip.diagnosisCheckedAt ?? 0) + 24 * 60 * 60 * 1000);
    expiresAt = Date.now() + 60_000;
    expect(((await call("claude-cage:status", {})) as CageStatus).diagnosis).toBeUndefined();

    // Renewing the same gate does not move the time of the original check.
    const firstLease = Date.now() + 10_000;
    expiresAt = firstLease;
    const original = (await call("claude-cage:check", { account: "01", __confirmed: true })) as CageStatus;
    vi.setSystemTime(firstLease + 1000);
    expiresAt = Date.now() + 60_000;
    expect(await call("claude-cage:status", {})).toMatchObject({
      diagnosis: original.diagnosis,
      diagnosisCheckedAt: original.diagnosisCheckedAt,
      expiresAt,
    });
    // A real lapse hides the result; the same gate run recovering brings it back.
    vi.setSystemTime(expiresAt);
    expect(((await call("claude-cage:status", {})) as CageStatus).diagnosis).toBeUndefined();
    expiresAt = Date.now() + 60_000;
    expect(await call("claude-cage:status", {})).toMatchObject({
      diagnosis: original.diagnosis,
      diagnosisCheckedAt: original.diagnosisCheckedAt,
    });
    // A new gate run after the lapse revokes it.
    revision = "rev-3";
    expect(((await call("claude-cage:status", {})) as CageStatus).diagnosis).toBeUndefined();

    // Concurrent check race: slow check A (success) must NOT overwrite or return stale success over B (M1).
    let resolveA!: (d: Diagnosis) => void;
    let resolveB!: (d: Diagnosis) => void;
    diagnose
      .mockImplementationOnce(() => new Promise<Diagnosis>((r) => (resolveA = r)))
      .mockImplementationOnce(() => new Promise<Diagnosis>((r) => (resolveB = r)));
    const pA = call("claude-cage:check", { account: "01", __confirmed: true });
    await Promise.resolve();
    const pB = call("claude-cage:check", { account: "01", __confirmed: true });
    await Promise.resolve();
    resolveB({ login: false, issue: "identity" });
    await pB;
    resolveA({ login: true, issue: null, session: { used: 5, resetsAt: null } });
    const resA = (await pA) as CageStatus;
    expect(resA.diagnosis).toEqual({ login: false, issue: "identity" });
    const afterRace = (await call("claude-cage:status", {})) as CageStatus;
    expect(afterRace.diagnosis).toEqual({ login: false, issue: "identity" });

    // A renewed lease can cover a check that started at the end of the last lease.
    const shortLease = Date.now() + 5_000;
    expiresAt = shortLease;
    diagnose.mockImplementationOnce(async () => {
      vi.setSystemTime(shortLease + 1000);
      expiresAt = Date.now() + 60_000;
      return { login: true, issue: null, session: { used: 7, resetsAt: null } };
    });
    const renewedMidCheck = (await call("claude-cage:check", {
      account: "01",
      __confirmed: true,
    })) as CageStatus;
    expect(renewedMidCheck.diagnosis).toMatchObject({ login: true, session: { used: 7 } });
    diagnose.mockImplementationOnce(async () => {
      vi.setSystemTime(expiresAt);
      return { login: true, issue: null, session: { used: 8, resetsAt: null } };
    });
    const expiredMidCheck = (await call("claude-cage:check", {
      account: "01",
      __confirmed: true,
    })) as CageStatus;
    expect(expiredMidCheck.diagnosis).toBeUndefined();
    expiresAt = Date.now() + 60_000;
    expect(((await call("claude-cage:status", {})) as CageStatus).diagnosis).toBeUndefined();

    // Pre-existing success cache must NOT be returned to failing check A when newer check B is still pending (M1).
    await call("claude-cage:check", { account: "01", __confirmed: true });
    let resolveFailA!: (d: Diagnosis) => void;
    let resolvePendingB!: (d: Diagnosis) => void;
    diagnose
      .mockImplementationOnce(() => new Promise<Diagnosis>((r) => (resolveFailA = r)))
      .mockImplementationOnce(() => new Promise<Diagnosis>((r) => (resolvePendingB = r)));
    const pFailA = call("claude-cage:check", { account: "01", __confirmed: true });
    await Promise.resolve();
    const pPendingB = call("claude-cage:check", { account: "01", __confirmed: true });
    await Promise.resolve();
    resolveFailA({ login: false, issue: "identity" });
    const resFailA = (await pFailA) as CageStatus;
    expect(resFailA.diagnosis).toBeUndefined();
    resolvePendingB({ login: false, issue: "identity" });
    await pPendingB;

    // Offline invalidation during an in-flight check prevents stale cache repopulation (M1).
    let resolveC!: (d: Diagnosis) => void;
    diagnose.mockImplementationOnce(() => new Promise<Diagnosis>((r) => (resolveC = r)));
    const pC = call("claude-cage:check", { account: "01", __confirmed: true });
    await Promise.resolve();
    statusIssue = "offline";
    await call("claude-cage:status", {});
    statusIssue = undefined;
    resolveC({ login: true, issue: null, session: { used: 1, resetsAt: null } });
    const resC = (await pC) as CageStatus;
    expect(resC.diagnosis).toBeUndefined();
    expect(((await call("claude-cage:status", {})) as CageStatus).diagnosis).toBeUndefined();
  });
});
