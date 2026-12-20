// User-facing flows: launch (4-state machine), attach (+ hot replace), stop, status.

import { tr } from "../core/i18n";
import {
  acquireRuntimeLock,
  breakRuntimeLock,
  type RuntimeLock,
  readLockInfo,
  readRuntimeDescriptor,
} from "../core/runtime";
import { createStartupRecorder, type StartupRecorder } from "../core/startup-record";
import { type BridgeStatus, controlRequest, pingBridge } from "./control";
import type { HostDeps } from "./deps";
import { restartT3WithCdp, type ServeOptions, spawnWithCdp, startHostRuntime } from "./host-runtime";
import { parseCdpPort, type T3Process } from "./processes";

export type LaunchOutcome =
  | "focused-existing"
  | "reopen-requested"
  | "already-starting"
  | "t3-not-found"
  | "declined-restart"
  | "restart-failed"
  | "spawn-failed"
  | "stopped"
  | "t3-closed"
  | "lock-busy";

export interface LaunchOptions extends ServeOptions {
  appPath?: string | null;
  port?: number | null;
  signal?: AbortSignal;
}

async function firstLiveCdpPort(procs: T3Process[], deps: HostDeps): Promise<number | null> {
  for (const p of procs) {
    const port = parseCdpPort(p.commandLine);
    if (port && (await deps.cdpAlive(port))) return port;
  }
  return null;
}

/**
 * Another T3Host process holds the lock. If it answers, focus T3 Code through it; if the holder
 * is dead or hung, report "stale" so the caller can take over.
 */
async function handOff(
  deps: HostDeps,
  exe: string | null,
  { waitMs = 6000 }: { waitMs?: number } = {},
): Promise<"focused-existing" | "reopen-requested" | "already-starting" | "stale"> {
  const deadline = deps.now() + waitMs;
  for (;;) {
    const desc = readRuntimeDescriptor(deps.dataDir);
    const status = await pingBridge(desc);
    if (desc && status) {
      if (status.phase === "observing" || (status.phase === "running" && !status.windows.length)) {
        const reply = await controlRequest<{ reopening?: boolean }>(desc, "POST", "/focus").catch(() => null);
        if (reply?.reopening) return "reopen-requested";
      }
      if (status.phase === "running" && status.windows.length > 0) {
        await controlRequest(desc, "POST", "/focus").catch(() => null);
        if (exe) deps.activateT3(exe);
        return "focused-existing";
      }
      return "already-starting";
    }
    const owner = readLockInfo(deps.dataDir);
    if (!owner || !deps.isAlive(owner.pid)) return "stale";
    if (deps.now() >= deadline) return "stale";
    await deps.sleep(400);
  }
}

async function acquireOrHandOff(
  deps: HostDeps,
  exe: string | null,
  recorder: StartupRecorder,
): Promise<{ lock: RuntimeLock } | { outcome: LaunchOutcome }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const lock = acquireRuntimeLock(deps.dataDir, { isAlive: deps.isAlive });
    if (lock) return { lock };
    const handed = await handOff(deps, exe);
    if (handed !== "stale") {
      recorder.stage("single-instance", true, handed);
      return { outcome: handed };
    }
    deps.log("Previous T3Host instance is not responding; taking over its lock.");
    breakRuntimeLock(deps.dataDir);
  }
  recorder.stage("single-instance", false, "lock busy");
  return { outcome: "lock-busy" };
}

export async function runLaunch(deps: HostDeps, opts: LaunchOptions = {}): Promise<LaunchOutcome> {
  const recorder = createStartupRecorder("launch", deps.dataDir, { now: () => new Date(deps.now()) });
  const exe = deps.findExe(opts.appPath);

  const acquired = await acquireOrHandOff(deps, exe, recorder);
  if ("outcome" in acquired) {
    recorder.finish(acquired.outcome);
    if (acquired.outcome === "focused-existing") deps.log("T3Host is already running; focused T3 Code.");
    if (acquired.outcome === "lock-busy") {
      await deps.dialogs.alert({
        error: true,
        message: tr(
          "另一个 T3Host 进程正在占用启动锁且没有响应。请运行 `t3host doctor` 查看。",
          "Another T3Host process holds the launch lock and is not responding. Run `t3host doctor`.",
        ),
      });
    }
    return acquired.outcome;
  }
  recorder.stage("lock");

  if (!exe) {
    acquired.lock.release();
    recorder.stage("locate-t3", false, "not found");
    recorder.finish("t3-not-found");
    await deps.dialogs.alert({
      error: true,
      message: tr(
        "没有找到官方 T3 Code 桌面端。请先安装 T3 Code，或运行 `t3host setup --app <T3 Code 可执行文件路径>`。",
        "Could not find the official T3 Code desktop app. Install it first, or run `t3host setup --app <path to T3 Code>`.",
      ),
    });
    return "t3-not-found";
  }
  recorder.stage("locate-t3", true, exe);

  const host = await startHostRuntime(deps, {
    lock: acquired.lock,
    mode: "launch",
    exe,
    recorder,
    signal: opts.signal,
  });
  try {
    const procs = await deps.probe.listT3MainProcesses(exe).catch((err) => {
      deps.log("Process listing failed:", (err as Error).message);
      return [] as T3Process[];
    });
    let port = await firstLiveCdpPort(procs, deps);

    if (port) {
      recorder.stage("detect", true, `t3-with-cdp:${port}`);
    } else if (procs.length > 0) {
      recorder.stage("detect", true, "t3-without-cdp");
      const yes = await deps.dialogs.confirm({
        message: tr(
          "T3 Code 正在运行，但不是由 T3Host 启动的。\n\n需要重启一次 T3 Code 才能加载 T3Host 增强。现在重启吗？\n（会正常关闭窗口，不会强制结束进程；未发送的输入请先保存）",
          "T3 Code is already running, but it was not started by T3Host.\n\nT3 Code needs one restart to load T3Host. Restart it now?\n(Windows are closed normally; nothing is force-killed.)",
        ),
        confirmLabel: tr("重启 T3 Code", "Restart T3 Code"),
        cancelLabel: tr("取消", "Cancel"),
      });
      if (!yes) {
        recorder.stage("restart-consent", false, "declined");
        recorder.finish("declined-restart");
        return "declined-restart";
      }
      recorder.stage("restart-consent");
      host.setPhase("waiting-for-t3");
      port = await restartT3WithCdp(deps, exe, procs, opts.extraArgs ?? []);
      if (!port) {
        recorder.stage("restart", false);
        recorder.finish("restart-failed");
        return "restart-failed";
      }
      recorder.stage("restart", true);
    } else {
      recorder.stage("detect", true, "not-running");
      host.setPhase("waiting-for-t3");
      port = await spawnWithCdp(deps, exe, opts.extraArgs ?? [], opts.port);
      if (!port) {
        recorder.stage("spawn", false);
        recorder.finish("spawn-failed");
        return "spawn-failed";
      }
      recorder.stage("spawn", true);
    }

    recorder.stage("cdp-ready", true, `127.0.0.1:${port}`);
    const outcome = await host.serve(port, opts);
    if (!recorder.record.outcome) recorder.finish(outcome);
    deps.log(`T3Host exiting: ${outcome}`);
    return outcome;
  } catch (err) {
    recorder.finish("error", (err as Error).message);
    throw err;
  } finally {
    await host.dispose();
  }
}

export interface AttachOptions extends ServeOptions {
  port?: number | null;
  replace?: boolean;
  signal?: AbortSignal;
}

export async function runAttach(
  deps: HostDeps,
  opts: AttachOptions = {},
): Promise<LaunchOutcome | "no-cdp" | "already-running"> {
  const recorder = createStartupRecorder(opts.replace ? "attach --replace" : "attach", deps.dataDir, {
    now: () => new Date(deps.now()),
  });
  let lock = acquireRuntimeLock(deps.dataDir, { isAlive: deps.isAlive });
  const previous = readRuntimeDescriptor(deps.dataDir);

  if (!lock) {
    const status = await pingBridge(previous);
    if (status && !opts.replace) {
      recorder.finish("already-running");
      deps.log(
        tr(
          `T3Host 已在运行（pid ${status.pid}，CDP ${status.cdpPort ?? "-"}）。如需热替换请加 --replace。`,
          `T3Host is already running (pid ${status.pid}, CDP ${status.cdpPort ?? "-"}). Use --replace to hot-swap it.`,
        ),
      );
      return "already-running";
    }
    if (status && previous) {
      // Hot replace: the old bridge disposes its UI, detaches and exits; we take over.
      await controlRequest(previous, "POST", "/stop?reason=replace").catch(() => null);
      await deps.waitForExit(previous.pid, 8000);
      recorder.stage("replace", true, `pid ${previous.pid}`);
    } else {
      breakRuntimeLock(deps.dataDir);
    }
    // The old bridge releases its lock while shutting down; give it a moment.
    for (let i = 0; i < 50 && !lock; i++) {
      lock = acquireRuntimeLock(deps.dataDir, { isAlive: deps.isAlive });
      if (!lock) await new Promise((r) => setTimeout(r, 100));
    }
    if (!lock) {
      recorder.finish("lock-busy");
      return "lock-busy";
    }
  }

  const port = opts.port ?? previous?.cdpPort ?? 9222;
  if (!(await deps.cdpAlive(port))) {
    lock.release();
    recorder.stage("cdp", false, `127.0.0.1:${port}`);
    recorder.finish("no-cdp");
    deps.log(
      tr(
        `127.0.0.1:${port} 上没有 T3 Code 调试端口。请用 \`t3host launch\` 启动，或用 --port 指定。`,
        `No T3 Code debugging endpoint on 127.0.0.1:${port}. Start it with \`t3host launch\` or pass --port.`,
      ),
    );
    return "no-cdp";
  }
  recorder.stage("cdp-ready", true, `127.0.0.1:${port}`);

  const host = await startHostRuntime(deps, {
    lock,
    mode: "attach",
    exe: deps.findExe(),
    recorder,
    signal: opts.signal,
  });
  // A replacement keeps serving what the old bridge served unless told otherwise.
  const inherit = opts.replace && previous;
  const serveOpts = {
    ...opts,
    dbPath: opts.dbPath ?? (inherit ? previous.dbPath : null) ?? null,
    allowUrlPrefixes: opts.allowUrlPrefixes?.length
      ? opts.allowUrlPrefixes
      : inherit
        ? (previous.allowUrlPrefixes ?? [])
        : [],
  };
  try {
    const outcome = await host.serve(port, serveOpts);
    if (!recorder.record.outcome) recorder.finish(outcome);
    return outcome;
  } finally {
    await host.dispose();
  }
}

export async function readStatus(dataDir: string): Promise<BridgeStatus | null> {
  return pingBridge(readRuntimeDescriptor(dataDir));
}

export async function runStop(deps: HostDeps): Promise<"stopped" | "not-running" | "timeout"> {
  const desc = readRuntimeDescriptor(deps.dataDir);
  const status = await pingBridge(desc);
  if (!desc || !status) return "not-running";
  await controlRequest(desc, "POST", "/stop?reason=cli").catch(() => null);
  return (await deps.waitForExit(desc.pid, 8000)) ? "stopped" : "timeout";
}
