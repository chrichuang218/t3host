// Keeps every T3 Code window on a CDP port attached; self-heals when windows come and go.

import type { CdpClientOptions } from "./client";
import { attachToPageTarget, type RendererSession, type SessionRpcHandler } from "./session";
import { type FetchLike, isMainT3PageTarget, listCdpTargets } from "./targets";

export interface WatchOptions {
  port: number;
  source: string;
  onRpc: SessionRpcHandler;
  logger?: (...parts: unknown[]) => void;
  signal?: AbortSignal;
  pollIntervalMs?: number;
  /** Once the endpoint was reachable, how long it may stay unreachable before the watch ends. */
  disconnectGraceMs?: number;
  /** Keep waiting forever (attach mode) instead of ending after the grace period. */
  exitOnDisconnect?: boolean;
  allowUrlPrefixes?: string[];
  fetchImpl?: FetchLike;
  clientOptions?: CdpClientOptions;
  onSessionsChange?: (sessions: RendererSession[]) => void;
}

export type WatchResult = { reason: "aborted" } | { reason: "disconnected"; lastSeenAt: number };

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

export async function watchAndAttach({
  port,
  source,
  onRpc,
  logger = () => {},
  signal,
  pollIntervalMs = 2000,
  disconnectGraceMs = 30_000,
  exitOnDisconnect = true,
  allowUrlPrefixes = [],
  fetchImpl,
  clientOptions,
  onSessionsChange,
}: WatchOptions): Promise<WatchResult> {
  const sessions = new Map<string, RendererSession>();
  let everReachable = false;
  let lastSeenAt = Date.now();
  const notify = () => onSessionsChange?.([...sessions.values()]);

  const closeAll = () => {
    for (const s of sessions.values()) s.close();
    sessions.clear();
    notify();
  };
  signal?.addEventListener("abort", closeAll, { once: true });

  try {
    while (!signal?.aborted) {
      try {
        const targets = await listCdpTargets(port, fetchImpl ? { fetchImpl } : {});
        lastSeenAt = Date.now();
        everReachable = true;
        const pageTargets = targets.filter((t) => isMainT3PageTarget(t, { allowUrlPrefixes }));
        const liveIds = new Set(pageTargets.map((t) => t.id));

        let changed = false;
        for (const [id, s] of sessions) {
          if (!liveIds.has(id) || s.closed) {
            s.close();
            sessions.delete(id);
            changed = true;
          }
        }
        for (const target of pageTargets) {
          if (sessions.has(target.id) || signal?.aborted) continue;
          try {
            const s = await attachToPageTarget(target, { source, onRpc, logger, clientOptions });
            sessions.set(target.id, s);
            changed = true;
            s.client.on("close", () => {
              if (sessions.get(target.id) === s) {
                sessions.delete(target.id);
                notify();
              }
            });
          } catch (err) {
            logger(`Attach failed for ${target.id}:`, (err as Error).message);
          }
        }
        if (changed) notify();
      } catch {
        if (exitOnDisconnect && everReachable && Date.now() - lastSeenAt >= disconnectGraceMs) {
          logger("T3 Code CDP endpoint is gone; leaving the watch loop.");
          closeAll();
          return { reason: "disconnected", lastSeenAt };
        }
      }
      await sleep(pollIntervalMs, signal);
    }
    return { reason: "aborted" };
  } finally {
    closeAll();
  }
}
