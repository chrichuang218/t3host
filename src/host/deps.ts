// Everything the launch/attach flows touch in the outside world, injectable for tests.

import type { WatchResult } from "../cdp/watcher";
import { createFileLogger, type Logger } from "../core/log";
import { defaultDataDir } from "../core/paths";
import { isPidAlive, sleep, waitForPidExit } from "../core/process";
import { type BridgeOptions, runBridge } from "./bridge";
import { createDialogs, type Dialogs } from "./dialogs";
import {
  activateT3Code,
  allocateLoopbackPort,
  type ChildState,
  isCdpAlive,
  spawnT3Code,
  waitForCdpReady,
} from "./launcher";
import { createProcessProbe, type ProcessProbe } from "./processes";
import { findT3CodeExecutable } from "./t3app";

export interface HostDeps {
  dataDir: string;
  log: Logger;
  dialogs: Dialogs;
  probe: ProcessProbe;
  findExe(appPath?: string | null): string | null;
  allocatePort(): Promise<number>;
  cdpAlive(port: number): Promise<boolean>;
  spawnT3(exe: string, port: number, extraArgs: string[]): { state: ChildState };
  waitCdpReady(
    port: number,
    state: ChildState | null,
    timeoutMs?: number,
  ): Promise<{ ready: true } | { ready: false; reason: "child-exited" | "timeout" }>;
  activateT3(exe: string): void;
  runBridge(opts: BridgeOptions): Promise<WatchResult>;
  isAlive(pid: number): boolean;
  waitForExit(pid: number, timeoutMs: number): Promise<boolean>;
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export interface HostDepsOptions {
  dataDir?: string | null;
  assumeYes?: boolean;
  interactive?: boolean;
  /** Mirror log lines to the console (terminal launches). */
  echo?: Logger | null;
}

export function createHostDeps({
  dataDir,
  assumeYes = false,
  interactive,
  echo = null,
}: HostDepsOptions = {}): HostDeps {
  const dir = dataDir || defaultDataDir();
  const log = createFileLogger(`${dir}/launch.log`, echo);
  return {
    dataDir: dir,
    log,
    dialogs: createDialogs({ assumeYes, interactive, log: (line) => log(line) }),
    probe: createProcessProbe(),
    findExe: findT3CodeExecutable,
    allocatePort: allocateLoopbackPort,
    cdpAlive: (port) => isCdpAlive(port),
    spawnT3: spawnT3Code,
    waitCdpReady: waitForCdpReady,
    activateT3: activateT3Code,
    runBridge,
    isAlive: isPidAlive,
    waitForExit: (pid, timeoutMs) => waitForPidExit(pid, timeoutMs),
    now: () => Date.now(),
    sleep,
  };
}
