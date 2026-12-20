import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setHostLanguageForTests } from "../../src/core/i18n";
import { readRuntimeDescriptor, runtimePaths } from "../../src/core/runtime";
import { readStartupRecords } from "../../src/core/startup-record";
import { controlRequest } from "../../src/host/control";
import { readStatus, runAttach, runLaunch, runStop } from "../../src/host/flows";
import { DISPOSE_EXPRESSION } from "../../src/host/host-runtime";
import {
  addT3Process,
  createFakeDeps,
  createWorld,
  type FakeWorld,
  tempDataDir,
  waitFor,
} from "../helpers/fake-host";

let dataDir: string;
beforeEach(() => {
  dataDir = tempDataDir();
  setHostLanguageForTests("en");
});
afterEach(() => {
  setHostLanguageForTests(null);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const fastServe = { observeMs: 60_000, promptWindowMs: 20_000, pollMs: 1000 };

async function stopViaControl(): Promise<void> {
  await waitFor(() => readRuntimeDescriptor(dataDir)?.phase === "running");
  const desc = readRuntimeDescriptor(dataDir);
  if (!desc) throw new Error("no descriptor");
  await controlRequest(desc, "POST", "/stop?reason=test");
}

function startLaunch(world: FakeWorld) {
  return runLaunch(createFakeDeps(world, dataDir), fastServe);
}

describe("launch state machine", () => {
  it("state D: T3 not running → spawns with CDP, serves, and stops cleanly via the control channel", async () => {
    const world = createWorld();
    const launch = startLaunch(world);
    await stopViaControl();
    await expect(launch).resolves.toBe("stopped");

    expect(world.spawns).toHaveLength(1);
    expect(world.bridgeRuns).toEqual([world.spawns[0].port]);
    expect(world.closeRequests).toEqual([]);
    expect(world.evaluated).toContain(DISPOSE_EXPRESSION);
    // Runtime state is cleaned up so the next launch starts fresh.
    expect(fs.existsSync(runtimePaths(dataDir).lock)).toBe(false);
    expect(readRuntimeDescriptor(dataDir)).toBeNull();
    const [record] = readStartupRecords(dataDir);
    expect(record.outcome).toBe("ready");
    expect(record.stages.map((s) => s.name)).toEqual([
      "lock",
      "locate-t3",
      "detect",
      "spawn",
      "cdp-ready",
      "attach",
      "renderer-ready",
    ]);
  });

  it("state B: T3 already has CDP → attaches without restarting it", async () => {
    const world = createWorld();
    addT3Process(world, 9333);
    const launch = startLaunch(world);
    await stopViaControl();
    await launch;
    expect(world.spawns).toEqual([]);
    expect(world.closeRequests).toEqual([]);
    expect(world.confirms).toEqual([]);
    expect(world.bridgeRuns).toEqual([9333]);
  });

  it("state C: T3 running without CDP and the user declines → nothing is touched", async () => {
    const world = createWorld({ confirmAnswers: [false] });
    const proc = addT3Process(world, null);
    await expect(startLaunch(world)).resolves.toBe("declined-restart");
    expect(world.confirms[0]).toMatch(/needs one restart/);
    expect(world.closeRequests).toEqual([]);
    expect(world.procs.map((p) => p.pid)).toEqual([proc.pid]);
    expect(fs.existsSync(runtimePaths(dataDir).lock)).toBe(false);
  });

  it("state C: accepted → graceful close, relaunch with CDP, attach", async () => {
    const world = createWorld({ confirmAnswers: [true] });
    const proc = addT3Process(world, null);
    const launch = startLaunch(world);
    await stopViaControl();
    await launch;
    expect(world.closeRequests).toEqual([proc.pid]);
    expect(world.spawns).toHaveLength(1);
    expect(world.bridgeRuns).toEqual([world.spawns[0].port]);
  });

  it("state C: T3 refuses to quit → never force-killed, user asked to quit manually", async () => {
    const world = createWorld({ confirmAnswers: [true], closeBehavior: "hang" });
    addT3Process(world, null);
    await expect(startLaunch(world)).resolves.toBe("restart-failed");
    expect(world.spawns).toEqual([]);
    expect(world.alerts[0]).toMatch(/will not force it to close/);
    expect(world.procs).toHaveLength(1);
  });

  it("state A: a second launch focuses the running instance instead of starting anything", async () => {
    const world = createWorld();
    const first = startLaunch(world);
    await waitFor(() => readRuntimeDescriptor(dataDir)?.phase === "running");

    const secondWorld = { ...world, spawns: [] as FakeWorld["spawns"] };
    await expect(runLaunch(createFakeDeps(secondWorld, dataDir), fastServe)).resolves.toBe(
      "focused-existing",
    );
    expect(secondWorld.activations).toBe(1);
    expect(secondWorld.spawns).toEqual([]);
    expect(world.sent).toContain("Page.bringToFront");

    await stopViaControl();
    await first;
  });

  it("reports a missing T3 Code install with a dialog", async () => {
    const world = createWorld({ exe: null });
    await expect(startLaunch(world)).resolves.toBe("t3-not-found");
    expect(world.alerts[0]).toMatch(/Could not find the official T3 Code/);
  });

  it("takes over a stale lock left by a crashed process", async () => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(runtimePaths(dataDir).lock, JSON.stringify({ pid: 999_999, acquiredAt: "x" }));
    const world = createWorld();
    const launch = startLaunch(world);
    await stopViaControl();
    await expect(launch).resolves.toBe("stopped");
  });
});

describe("after T3 Code closes", () => {
  it("reopens once when a desktop launch reaches a bridge watching for a restart", async () => {
    const world = createWorld({ bridgePlan: ["t3-exits"] });
    const deps = createFakeDeps(world, dataDir);
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    deps.sleep = () => paused;
    const first = runLaunch(deps, fastServe);
    try {
      await waitFor(() => readRuntimeDescriptor(dataDir)?.phase === "observing");
      const outcome = await runLaunch(createFakeDeps(world, dataDir), fastServe);
      expect(outcome).toBe("reopen-requested");
      await runLaunch(createFakeDeps(world, dataDir), fastServe);
      resume();
      await waitFor(() => world.bridgeRuns.length === 2);
      expect(world.spawns).toHaveLength(2);
      expect(world.confirms).toEqual([]);
    } finally {
      await runStop(deps);
      resume();
      await first;
    }
  });

  it("silently reattaches when T3 restarts with CDP (app.relaunch keeps argv)", async () => {
    const world = createWorld({ bridgePlan: ["t3-exits"] });
    let relaunched = false;
    world.onSleep = (w) => {
      if (!relaunched && w.bridgeRuns.length === 1) {
        relaunched = true;
        addT3Process(w, w.bridgeRuns[0]);
      }
    };
    const launch = startLaunch(world);
    await waitFor(() => world.bridgeRuns.length === 2);
    await stopViaControl();
    await launch;
    expect(world.bridgeRuns[1]).toBe(world.bridgeRuns[0]);
    expect(world.confirms).toEqual([]);
  });

  it("offers a one-time restart when an update brought T3 back without CDP", async () => {
    const world = createWorld({ bridgePlan: ["t3-exits"], confirmAnswers: [true] });
    let updated = false;
    world.onSleep = (w) => {
      if (!updated && w.bridgeRuns.length === 1) {
        updated = true;
        addT3Process(w, null);
      }
    };
    const launch = startLaunch(world);
    await waitFor(() => world.bridgeRuns.length === 2);
    await stopViaControl();
    await launch;
    expect(world.confirms[0]).toMatch(/usually an automatic update/);
    expect(world.closeRequests).toHaveLength(1);
    expect(world.spawns).toHaveLength(2);
  });

  it("does not nag when the user reopens plain T3 Code much later", async () => {
    const world = createWorld({ bridgePlan: ["t3-exits"] });
    world.onSleep = (w) => {
      if (w.procs.length === 0 && w.clock - 1_000_000 > 30_000) addT3Process(w, null);
    };
    await expect(startLaunch(world)).resolves.toBe("t3-closed");
    expect(world.confirms).toEqual([]);
  });

  it("exits after the observation window when T3 stays closed", async () => {
    const world = createWorld({ bridgePlan: ["t3-exits"] });
    await expect(startLaunch(world)).resolves.toBe("t3-closed");
    expect(readRuntimeDescriptor(dataDir)).toBeNull();
  });
});

describe("attach / stop / status", () => {
  it("refuses to double-attach unless --replace, then hot-swaps the running bridge", async () => {
    const world = createWorld();
    addT3Process(world, 9555);
    const deps = createFakeDeps(world, dataDir);
    const first = runAttach(deps, { port: 9555, ...fastServe });
    await waitFor(() => readRuntimeDescriptor(dataDir)?.phase === "running");
    const firstPid = readRuntimeDescriptor(dataDir)?.pid;

    await expect(runAttach(deps, { port: 9555 })).resolves.toBe("already-running");

    // Same process in tests, so "waiting for the old pid" resolves via the fake world.
    const second = runAttach(deps, { replace: true, ...fastServe });
    await expect(first).resolves.toBe("stopped");
    expect(world.evaluated).toContain(DISPOSE_EXPRESSION);
    await waitFor(() => world.bridgeRuns.length === 2);
    expect(world.bridgeRuns).toEqual([9555, 9555]);
    expect(firstPid).toBe(process.pid);

    const status = await readStatus(dataDir);
    expect(status?.windows).toHaveLength(1);
    expect(status?.windows[0].renderer?.renderer).toBe("legacy");

    await expect(runStop(deps)).resolves.toBe("stopped");
    await expect(second).resolves.toBe("stopped");
    await expect(runStop(deps)).resolves.toBe("not-running");
  });

  it("reports when there is no CDP endpoint to attach to", async () => {
    const world = createWorld();
    await expect(runAttach(createFakeDeps(world, dataDir), { port: 9999 })).resolves.toBe("no-cdp");
    expect(fs.existsSync(path.join(dataDir, "runtime.lock"))).toBe(false);
  });
});
