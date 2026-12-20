// A scriptable fake "world" (T3 processes, CDP ports, dialogs, clock) behind the HostDeps seam.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RpcCallMeta } from "../../src/cdp/session";
import type { BridgeOptions } from "../../src/host/bridge";
import type { HostDeps } from "../../src/host/deps";
import type { T3Process } from "../../src/host/processes";

export type BridgePlan = "stay" | "t3-exits";

export interface FakeWorld {
  exe: string | null;
  procs: T3Process[];
  cdpPorts: Set<number>;
  clock: number;
  confirmAnswers: boolean[];
  confirms: string[];
  alerts: string[];
  closeRequests: number[];
  closeBehavior: "exit" | "hang";
  spawns: Array<{ port: number; extraArgs: string[] }>;
  activations: number;
  bridgeRuns: number[];
  bridgePlan: BridgePlan[];
  evaluated: string[];
  sent: string[];
  logs: string[];
  /** Called on every virtual sleep: mutate the world over time. */
  onSleep?: (world: FakeWorld) => void;
  nextPid: number;
  nextPort: number;
}

export function createWorld(partial: Partial<FakeWorld> = {}): FakeWorld {
  return {
    exe: "/opt/T3 Code/t3code",
    procs: [],
    cdpPorts: new Set(),
    clock: 1_000_000,
    confirmAnswers: [],
    confirms: [],
    alerts: [],
    closeRequests: [],
    closeBehavior: "exit",
    spawns: [],
    activations: 0,
    bridgeRuns: [],
    bridgePlan: [],
    evaluated: [],
    sent: [],
    logs: [],
    nextPid: 5000,
    nextPort: 9400,
    ...partial,
  };
}

export function addT3Process(world: FakeWorld, cdpPort: number | null): T3Process {
  const pid = world.nextPid++;
  const proc: T3Process = {
    pid,
    ppid: 1,
    commandLine: `"${world.exe}"${cdpPort ? ` --remote-debugging-address=127.0.0.1 --remote-debugging-port=${cdpPort}` : ""}`,
  };
  world.procs.push(proc);
  if (cdpPort) world.cdpPorts.add(cdpPort);
  return proc;
}

export function killAllT3(world: FakeWorld): void {
  for (const p of world.procs) {
    const m = p.commandLine.match(/--remote-debugging-port=(\d+)/);
    if (m) world.cdpPorts.delete(Number(m[1]));
  }
  world.procs = [];
}

function fakeSession(world: FakeWorld, port: number) {
  return {
    target: {
      id: `page-${port}`,
      title: "T3 Code",
      url: "t3code://app/",
      type: "page",
      webSocketDebuggerUrl: "",
    },
    closed: false,
    currentContextId: () => 7,
    evaluate: async (_ctx: number, expression: string) => {
      world.evaluated.push(expression);
      return undefined;
    },
    client: {
      send: async (method: string) => {
        world.sent.push(method);
        return {};
      },
    },
  };
}

export function createFakeDeps(world: FakeWorld, dataDir: string): HostDeps {
  return {
    dataDir,
    log: (...parts) => world.logs.push(parts.map(String).join(" ")),
    dialogs: {
      async confirm(opts) {
        world.confirms.push(opts.message);
        return world.confirmAnswers.shift() ?? false;
      },
      async alert(opts) {
        world.alerts.push(opts.message);
      },
    },
    probe: {
      async listT3MainProcesses() {
        return [...world.procs];
      },
      async gracefulClose(proc) {
        world.closeRequests.push(proc.pid);
        if (world.closeBehavior === "exit") {
          const m = proc.commandLine.match(/--remote-debugging-port=(\d+)/);
          if (m) world.cdpPorts.delete(Number(m[1]));
          world.procs = world.procs.filter((p) => p.pid !== proc.pid);
        }
        return { requested: true, detail: "fake" };
      },
    },
    findExe: () => world.exe,
    allocatePort: async () => world.nextPort++,
    cdpAlive: async (port) => world.cdpPorts.has(port),
    spawnT3: (_exe, port, extraArgs) => {
      world.spawns.push({ port, extraArgs });
      addT3Process(world, port);
      return { state: { exited: false, code: null } };
    },
    waitCdpReady: async (port) =>
      world.cdpPorts.has(port)
        ? { ready: true as const }
        : { ready: false as const, reason: "timeout" as const },
    activateT3: () => {
      world.activations++;
    },
    async runBridge(opts: BridgeOptions) {
      world.bridgeRuns.push(opts.port);
      const plan = world.bridgePlan.shift() ?? "stay";
      const session = fakeSession(world, opts.port);
      opts.onSessionsChange?.([session as never]);
      await opts.hostMethods?.rendererReady?.({ renderer: "legacy", version: "test" }, {
        session,
        contextId: 7,
      } as unknown as RpcCallMeta);
      if (plan === "t3-exits") {
        killAllT3(world);
        opts.onSessionsChange?.([]);
        return { reason: "disconnected", lastSeenAt: world.clock };
      }
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) return resolve();
        opts.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      opts.onSessionsChange?.([]);
      return { reason: "aborted" };
    },
    isAlive: (pid) => pid === process.pid || world.procs.some((p) => p.pid === pid),
    waitForExit: async (pid) => !world.procs.some((p) => p.pid === pid),
    now: () => world.clock,
    async sleep(ms) {
      world.clock += ms;
      world.onSleep?.(world);
      await new Promise((r) => setImmediate(r));
    },
  };
}

export function tempDataDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "t3host-host-"));
}

export async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}
