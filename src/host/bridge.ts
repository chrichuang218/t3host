// The bridge: routes RPC from injected UI to built-in modules for every attached T3 Code window.

import path from "node:path";
import { Worker } from "node:worker_threads";
import type { RendererSession } from "../cdp/session";
import { type WatchResult, watchAndAttach } from "../cdp/watcher";
import { tr } from "../core/i18n";
import { packageRoot } from "../core/package-root";
import { defaultDataDir } from "../core/paths";
import { createCageModule } from "../modules/claude-bridge/dashboard";
import { cageExecutable } from "../modules/claude-bridge/guard";
import { createSessionUsageModule } from "../modules/session-usage/backend";
import { createSkillStatsModule, type SyncedSnapshot } from "../modules/skill-stats/backend";
import type { SyncOptions } from "../modules/skill-stats/backend/service";
import type { BackendModule, ModuleContext } from "../modules/types";
import { VERSION } from "../version";
import { readRendererAsset } from "./assets";
import { createRpcRouter, type HostMethod } from "./rpc";

const SYNC_TIMEOUT_MS = 120_000;

async function syncInWorker(options: SyncOptions): Promise<SyncedSnapshot> {
  const worker = new Worker(path.join(packageRoot(), "dist", "sync-worker.mjs"), { workerData: options });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<SyncedSnapshot>((resolve, reject) => {
      // Refresh and rebuild requests share this job, even when a network drive stops responding.
      timer = setTimeout(() => {
        worker.unref();
        void worker.terminate();
        reject(new Error(tr("同步 Skill 统计超时，请重试。", "Skill sync timed out. Please retry.")));
      }, SYNC_TIMEOUT_MS);
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error(`Skill sync exited without a result (code ${code})`)));
    });
  } finally {
    clearTimeout(timer);
  }
}

export function builtinModules(): BackendModule[] {
  return [createSkillStatsModule({ sync: syncInWorker }), createSessionUsageModule()];
}

/** Boot script injected into every top-level T3 Code document (private world). */
export function rendererSource(): string {
  return readRendererAsset("renderer-boot.js");
}

/** `host:loadApp`: evaluates the React app bundle into the caller's private-world context. */
const loadAppMethod =
  (cage: boolean): HostMethod =>
  async (_params, meta) => {
    if (!meta) throw new Error("host:loadApp is only available inside T3 Code");
    const app = readRendererAsset("renderer-app.js");
    await meta.session.evaluate(meta.contextId, `{ const __T3HOST_CAGE__ = ${cage};\n${app}\n}`);
    return { ok: true, version: VERSION };
  };

export interface BridgeOptions {
  port: number;
  dataDir?: string | null;
  dbPath?: string | null;
  allowUrlPrefixes?: string[];
  logger?: (...parts: unknown[]) => void;
  signal?: AbortSignal;
  exitOnDisconnect?: boolean;
  disconnectGraceMs?: number;
  hostMethods?: Record<string, HostMethod>;
  /** A simulated provider for tests with an isolated shell. */
  cageModule?: BackendModule | null;
  onSessionsChange?: (sessions: RendererSession[]) => void;
  pollIntervalMs?: number;
}

export async function runBridge({
  port,
  dataDir,
  dbPath,
  allowUrlPrefixes = [],
  logger = () => {},
  signal,
  exitOnDisconnect = true,
  disconnectGraceMs,
  hostMethods,
  // Only computers with Cage installed get the Claude · Cage tab; installing it later takes a restart.
  cageModule = process.platform === "win32" && !dbPath && !allowUrlPrefixes.length && cageExecutable()
    ? createCageModule()
    : null,
  onSessionsChange,
  pollIntervalMs,
}: BridgeOptions): Promise<WatchResult> {
  const ctx: ModuleContext = { dataDir: dataDir || defaultDataDir(), dbPath, log: logger };
  const route = createRpcRouter({
    modules: [...builtinModules(), ...(cageModule ? [cageModule] : [])],
    ctx,
    hostMethods: { loadApp: loadAppMethod(!!cageModule), ...hostMethods },
  });
  return watchAndAttach({
    port,
    source: `{ const __T3HOST_CAGE__ = ${!!cageModule};\n${rendererSource()}\n}`,
    onRpc: (method, params, meta) => route(method, params, meta),
    logger,
    signal,
    exitOnDisconnect,
    disconnectGraceMs,
    allowUrlPrefixes,
    onSessionsChange,
    pollIntervalMs,
  });
}
