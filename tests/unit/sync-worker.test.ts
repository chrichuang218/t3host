import type { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { builtinModules } from "../../src/host/bridge";

const workers = vi.hoisted(() => [] as Array<EventEmitter & { terminate(): Promise<number> }>);
vi.mock("node:worker_threads", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    Worker: class extends EventEmitter {
      constructor() {
        super();
        workers.push(this);
      }
      unref() {}
      terminate = vi.fn(async () => 1);
    },
  };
});

afterEach(() => {
  workers.length = 0;
  vi.useRealTimers();
});

it("bounds a stalled skill sync, frees all waiters and allows a fresh scan", async () => {
  vi.useFakeTimers();
  const stats = builtinModules().find((m) => m.id === "skill-stats")!;
  const ctx = { dataDir: "test", log: () => {} };
  const warm = () => stats.methods.prewarm.handler({}, ctx);
  const first = expect(warm()).rejects.toThrow(/timed out|超时/);
  const refresh = expect(stats.methods.getReport.handler({ forceRefresh: true }, ctx)).rejects.toThrow(
    /timed out|超时/,
  );
  expect(workers).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(120_000);
  await Promise.all([first, refresh]);
  expect(workers[0].terminate).toHaveBeenCalledOnce();

  const retry = warm();
  expect(workers).toHaveLength(2);
  workers[1].emit("message", {});
  await expect(retry).resolves.toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});
