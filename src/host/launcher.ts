// Primitives for starting the official, untouched T3 Code with a loopback-only CDP endpoint.

import { spawn } from "node:child_process";
import net from "node:net";
import { listCdpTargets, readCdpVersion } from "../cdp/targets";
import { macAppBundleOf } from "./t3app";

export function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export function cdpLaunchArgs(port: number): string[] {
  return ["--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`];
}

export interface ChildState {
  exited: boolean;
  code: number | null;
}

/** True when a CDP endpoint answers on 127.0.0.1:port. */
export async function isCdpAlive(port: number, timeoutMs = 1200): Promise<boolean> {
  try {
    await readCdpVersion(port, { timeoutMs });
    return true;
  } catch {
    return false;
  }
}

export async function waitForCdpReady(
  port: number,
  childState: ChildState | null,
  timeoutMs = 20_000,
): Promise<{ ready: true } | { ready: false; reason: "child-exited" | "timeout" }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (childState?.exited) return { ready: false, reason: "child-exited" };
    try {
      if ((await listCdpTargets(port, { timeoutMs: 1200 })).length > 0) return { ready: true };
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return { ready: false, reason: "timeout" };
}

/**
 * Spawns T3 Code detached (stopping the bridge never closes T3 Code) with CDP bound to
 * 127.0.0.1 only. Never touches app.asar or any installed file.
 */
export function spawnT3Code(exe: string, port: number, extraArgs: string[] = []): { state: ChildState } {
  const child = spawn(exe, [...cdpLaunchArgs(port), ...extraArgs], {
    stdio: "ignore",
    detached: true,
    windowsHide: false,
  });
  const state: ChildState = { exited: false, code: null };
  child.on("exit", (code) => {
    state.exited = true;
    state.code = code;
  });
  child.on("error", () => {
    state.exited = true;
  });
  // The bridge must never keep (or be kept alive by) the T3 Code process handle.
  child.unref();
  return { state };
}

/**
 * Brings the running T3 Code window to the front the way T3 itself supports: starting the app
 * again hands control to the primary instance (`second-instance` → reveal main window).
 */
export function activateT3Code(exe: string): void {
  try {
    const bundle = process.platform === "darwin" ? macAppBundleOf(exe) : null;
    const child = bundle
      ? spawn("open", ["-a", bundle], { stdio: "ignore", detached: true })
      : spawn(exe, [], { stdio: "ignore", detached: true, windowsHide: false });
    child.on("error", () => {});
    child.unref();
  } catch {}
}
