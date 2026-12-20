// The long-lived T3Host process: control channel + runtime descriptor + bridge loop that
// survives T3 Code restarts (silent reattach, or a prompt after an update dropped CDP).

import type { RendererSession } from "../cdp/session";
import { tr } from "../core/i18n";
import {
  clearRuntimeDescriptor,
  newNonce,
  RUNTIME_SCHEMA_VERSION,
  type RuntimeDescriptor,
  type RuntimeLock,
  type RuntimePhase,
  writeRuntimeDescriptor,
} from "../core/runtime";
import type { StartupRecorder } from "../core/startup-record";
import { VERSION } from "../version";
import { type BridgeStatus, type ControlServer, startControlServer } from "./control";
import type { HostDeps } from "./deps";
import { commonHostMethods } from "./host-methods";
import { parseCdpPort, type T3Process } from "./processes";

/**
 * Evaluated inside the private world. The flag is a private-world global the page cannot see,
 * so a `t3host:dispose` event dispatched by page scripts is ignored.
 */
export const DISPOSE_EXPRESSION = `window.__t3hostDisposing = true; document.dispatchEvent(new CustomEvent("t3host:dispose"))`;

export interface RendererReport {
  renderer: string;
  version: string;
  at: string;
}

export interface ServeOptions {
  dbPath?: string | null;
  allowUrlPrefixes?: string[];
  extraArgs?: string[];
  /** How long to keep watching for T3 Code after it closed (silent reattach window). */
  observeMs?: number;
  /** T3 Code reappearing without CDP within this window (e.g. after an update) triggers a prompt. */
  promptWindowMs?: number;
  pollMs?: number;
  /** Grace period before a vanished CDP endpoint counts as "T3 Code closed". */
  disconnectGraceMs?: number;
  readyTimeoutMs?: number;
}

export type ServeOutcome = "stopped" | "t3-closed" | "declined-restart" | "restart-failed";

export interface HostRuntime {
  readonly descriptor: RuntimeDescriptor;
  readonly signal: AbortSignal;
  setPhase(phase: RuntimePhase, cdpPort?: number | null): void;
  serve(cdpPort: number, opts?: ServeOptions): Promise<ServeOutcome>;
  stop(reason: string): Promise<void>;
  dispose(): Promise<void>;
}

export async function startHostRuntime(
  deps: HostDeps,
  {
    lock,
    mode,
    exe,
    recorder,
    signal,
  }: {
    lock: RuntimeLock;
    mode: "launch" | "attach";
    exe: string | null;
    recorder?: StartupRecorder;
    signal?: AbortSignal;
  },
): Promise<HostRuntime> {
  const controller = new AbortController();
  signal?.addEventListener("abort", () => controller.abort(), { once: true });
  let sessions: RendererSession[] = [];
  const reports = new Map<string, RendererReport>();
  let readyRecorded = false;

  const descriptor: RuntimeDescriptor = {
    schemaVersion: RUNTIME_SCHEMA_VERSION,
    pid: process.pid,
    version: VERSION,
    startedAt: new Date(deps.now()).toISOString(),
    controlPort: 0,
    nonce: newNonce(),
    phase: "starting",
    mode,
    cdpPort: null,
    t3Exe: exe,
  };

  const disposeRenderers = async () => {
    await Promise.all(
      sessions.map(async (s) => {
        const ctx = s.currentContextId();
        if (ctx === null || s.closed) return;
        try {
          await s.evaluate(ctx, DISPOSE_EXPRESSION);
        } catch {}
      }),
    );
  };

  const stop = async (reason: string) => {
    if (controller.signal.aborted) return;
    deps.log(`Stopping T3Host bridge (${reason}); T3 Code keeps running.`);
    runtime.setPhase("stopping");
    await disposeRenderers();
    controller.abort();
  };

  const status = (): BridgeStatus => ({
    pid: descriptor.pid,
    version: descriptor.version,
    startedAt: descriptor.startedAt,
    phase: descriptor.phase,
    mode: descriptor.mode,
    cdpPort: descriptor.cdpPort,
    windows: sessions.map((s) => ({ title: s.target.title, renderer: reports.get(s.target.id) ?? null })),
  });

  // A manual launch during the disconnect grace period or restart watch belongs
  // to this lock holder. Coalesce repeated clicks until a window reappears.
  let reopenRequested = false;
  const control: ControlServer = await startControlServer(descriptor.nonce, {
    status,
    async focus() {
      const s = sessions.find((x) => !x.closed);
      if (!s && exe && (descriptor.phase === "observing" || descriptor.phase === "running")) {
        reopenRequested = true;
        return { focused: false, reopening: true };
      }
      if (!s) return { focused: false };
      try {
        await s.client.send("Page.bringToFront");
        return { focused: true };
      } catch {
        return { focused: false };
      }
    },
    stop,
  });
  descriptor.controlPort = control.port;
  writeRuntimeDescriptor(descriptor, deps.dataDir);

  let servedDbPath: string | null | undefined = null;
  const hostMethods = {
    ...commonHostMethods({
      dataDir: deps.dataDir,
      get dbPath() {
        return servedDbPath;
      },
      doctorDeps: deps,
    }),
    async rendererReady(params: Record<string, unknown>, meta?: { session: RendererSession }) {
      const report: RendererReport = {
        renderer: String(params.renderer || "unknown"),
        version: String(params.version || ""),
        at: new Date(deps.now()).toISOString(),
      };
      if (meta?.session) reports.set(meta.session.target.id, report);
      if (!readyRecorded) {
        readyRecorded = true;
        recorder?.stage("renderer-ready", true, `${report.renderer}@${report.version}`);
        recorder?.finish("ready");
      }
      return { ok: true };
    },
    async ping() {
      return { pong: true, version: VERSION };
    },
  };

  const observeAfterExit = async (
    lastPort: number,
    opts: Required<Pick<ServeOptions, "observeMs" | "promptWindowMs" | "pollMs">>,
  ): Promise<
    | { kind: "reattach"; port: number }
    | { kind: "restart"; procs: T3Process[] }
    | { kind: "launch" }
    | { kind: "gone" }
  > => {
    const start = deps.now();
    while (!controller.signal.aborted && deps.now() - start < opts.observeMs) {
      await deps.sleep(opts.pollMs, controller.signal);
      if (controller.signal.aborted) break;
      // `app.relaunch()` keeps argv, so a restarted T3 Code often comes back on the same port.
      if (await deps.cdpAlive(lastPort)) return { kind: "reattach", port: lastPort };
      if (!exe) continue;
      const procs = await deps.probe.listT3MainProcesses(exe).catch(() => [] as T3Process[]);
      if (controller.signal.aborted) break;
      if (procs.length === 0) {
        if (reopenRequested) return { kind: "launch" };
        continue;
      }
      for (const p of procs) {
        const port = parseCdpPort(p.commandLine);
        if (port && (await deps.cdpAlive(port))) return { kind: "reattach", port };
      }
      // Started with a CDP flag but not listening yet: give it another poll.
      if (procs.some((p) => parseCdpPort(p.commandLine))) continue;
      // Back without CDP. Right after an exit this is almost always an auto-update restart;
      // later it is the user deliberately opening plain T3 Code, which we must not nag about.
      if (reopenRequested || deps.now() - start <= opts.promptWindowMs) return { kind: "restart", procs };
      return { kind: "gone" };
    }
    return { kind: "gone" };
  };

  const runtime: HostRuntime = {
    descriptor,
    signal: controller.signal,
    setPhase(phase, cdpPort) {
      descriptor.phase = phase;
      if (cdpPort !== undefined) descriptor.cdpPort = cdpPort;
      try {
        writeRuntimeDescriptor(descriptor, deps.dataDir);
      } catch {}
    },
    async serve(cdpPort, opts = {}) {
      const observeMs = opts.observeMs ?? 5 * 60_000;
      const promptWindowMs = opts.promptWindowMs ?? 90_000;
      const pollMs = opts.pollMs ?? 2000;
      servedDbPath = opts.dbPath;
      descriptor.dbPath = opts.dbPath ?? null;
      descriptor.allowUrlPrefixes = opts.allowUrlPrefixes ?? [];
      let port = cdpPort;
      for (;;) {
        runtime.setPhase("running", port);
        let readyTimer: ReturnType<typeof setTimeout> | null = null;
        const result = await deps.runBridge({
          port,
          dataDir: deps.dataDir,
          dbPath: opts.dbPath,
          allowUrlPrefixes: opts.allowUrlPrefixes,
          logger: (...m) => deps.log(...m),
          signal: controller.signal,
          exitOnDisconnect: true,
          disconnectGraceMs: opts.disconnectGraceMs ?? 5000,
          hostMethods,
          onSessionsChange: (next) => {
            if (next.length) reopenRequested = false;
            const before = sessions.length;
            sessions = next;
            for (const id of [...reports.keys()]) {
              if (!next.some((s) => s.target.id === id)) reports.delete(id);
            }
            if (before === 0 && next.length > 0) {
              recorder?.stage("attach", true, `${next.length} window(s)`);
              if (!readyRecorded && !readyTimer) {
                readyTimer = setTimeout(() => {
                  if (readyRecorded) return;
                  recorder?.stage(
                    "renderer-ready",
                    false,
                    "no T3Host entry mounted (sidebar anchor not found?)",
                  );
                  recorder?.finish("attached-without-ui");
                }, opts.readyTimeoutMs ?? 30_000);
                readyTimer.unref?.();
              }
            }
          },
        });
        if (readyTimer) clearTimeout(readyTimer);
        sessions = [];
        if (result.reason === "aborted" || controller.signal.aborted) return "stopped";

        deps.log("T3 Code closed; watching for a restart.");
        runtime.setPhase("observing", port);
        const next = await observeAfterExit(port, { observeMs, promptWindowMs, pollMs });
        if (controller.signal.aborted) return "stopped";
        if (next.kind === "launch") {
          runtime.setPhase("waiting-for-t3");
          reopenRequested = false;
          const launched = await spawnWithCdp(deps, exe as string, opts.extraArgs ?? []);
          if (!launched) return "restart-failed";
          port = launched;
          continue;
        }
        if (next.kind === "reattach") {
          deps.log(`T3 Code is back with CDP on 127.0.0.1:${next.port}; reattaching.`);
          port = next.port;
          continue;
        }
        if (next.kind === "gone") return controller.signal.aborted ? "stopped" : "t3-closed";

        runtime.setPhase("waiting-for-t3");
        const yes = await deps.dialogs.confirm({
          message: tr(
            "T3 Code 刚刚重新启动（通常是自动更新），T3Host 增强因此断开。\n\n现在让 T3Host 重启一次 T3 Code 以恢复吗？\n（会正常关闭窗口，不会强制结束进程）",
            "T3 Code just restarted (usually an automatic update) and T3Host got disconnected.\n\nLet T3Host restart T3 Code once to restore it?\n(Windows are closed normally; nothing is force-killed.)",
          ),
          confirmLabel: tr("重启 T3 Code", "Restart T3 Code"),
          cancelLabel: tr("暂不", "Not now"),
        });
        if (controller.signal.aborted) return "stopped";
        if (!yes) return "declined-restart";
        const restarted = await restartT3WithCdp(deps, exe as string, next.procs, opts.extraArgs ?? []);
        if (!restarted) return "restart-failed";
        port = restarted;
      }
    },
    stop,
    async dispose() {
      controller.abort();
      await control.close();
      clearRuntimeDescriptor(descriptor.pid, deps.dataDir);
      lock.release();
    },
  };
  return runtime;
}

export const GRACEFUL_CLOSE_TIMEOUT_MS = 15_000;

/**
 * Closes T3 Code through its normal quit path, waits up to 15 s and relaunches it with CDP.
 * Never force-kills: on timeout the user is asked to quit manually. Returns the new CDP port.
 */
export async function restartT3WithCdp(
  deps: HostDeps,
  exe: string,
  procs: T3Process[],
  extraArgs: string[],
  { closeTimeoutMs = GRACEFUL_CLOSE_TIMEOUT_MS }: { closeTimeoutMs?: number } = {},
): Promise<number | null> {
  for (const p of procs) {
    const res = await deps.probe.gracefulClose(p, exe);
    deps.log(`Asked T3 Code (pid ${p.pid}) to quit: ${res.requested ? "ok" : "failed"} ${res.detail}`);
  }
  const exited = await Promise.all(procs.map((p) => deps.waitForExit(p.pid, closeTimeoutMs)));
  if (exited.some((ok) => !ok)) {
    await deps.dialogs.alert({
      message: tr(
        "T3 Code 没有在 15 秒内退出。为避免丢失未保存的内容，T3Host 不会强制结束它。\n\n请手动退出 T3 Code，然后用「T3Host」重新打开。",
        "T3 Code did not quit within 15 seconds. To avoid losing unsaved work, T3Host will not force it to close.\n\nPlease quit T3 Code yourself, then open it again with “T3Host”.",
      ),
    });
    return null;
  }
  return spawnWithCdp(deps, exe, extraArgs);
}

/** Starts T3 Code with a fresh loopback CDP port and waits for its window. */
export async function spawnWithCdp(
  deps: HostDeps,
  exe: string,
  extraArgs: string[],
  port?: number | null,
): Promise<number | null> {
  const cdpPort = port || (await deps.allocatePort());
  deps.log(`Launching official T3 Code: ${exe} (CDP 127.0.0.1:${cdpPort}, app.asar untouched)`);
  const { state } = deps.spawnT3(exe, cdpPort, extraArgs);
  const ready = await deps.waitCdpReady(cdpPort, state);
  if (ready.ready) return cdpPort;
  await deps.dialogs.alert({
    error: true,
    message:
      ready.reason === "child-exited"
        ? tr(
            "T3 Code 启动后立即退出了。通常是因为已有一个未开启 T3Host 的 T3 Code 正在运行（包括后台）。请完全退出 T3 Code 后重试。",
            "T3 Code exited right after starting. Usually another T3 Code instance without T3Host is still running (possibly in the background). Quit it completely and try again.",
          )
        : tr(
            `等待 T3 Code 开启本地调试端口超时（127.0.0.1:${cdpPort}）。可运行 \`t3host doctor\` 查看原因。`,
            `Timed out waiting for T3 Code to open its local debugging port (127.0.0.1:${cdpPort}). Run \`t3host doctor\` for details.`,
          ),
  });
  return null;
}
