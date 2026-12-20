import { describe, expect, it, vi } from "vitest";
import { createRpcRouter } from "../../src/host/rpc";
import type { BackendModule } from "../../src/modules/types";

const ctx = { dataDir: "/tmp/x", log: () => {} };

function makeModule() {
  const read = vi.fn(async (params: Record<string, unknown>) => ({ ok: true, params }));
  const wipe = vi.fn(async () => "wiped");
  const mod: BackendModule = {
    id: "demo",
    methods: { read: { handler: read }, wipe: { handler: wipe, dangerous: true } },
  };
  return { mod, read, wipe };
}

describe("createRpcRouter", () => {
  it("routes namespaced module calls", async () => {
    const { mod, read } = makeModule();
    const route = createRpcRouter({ modules: [mod], ctx });
    await expect(route("demo:read", { a: 1 })).resolves.toEqual({ ok: true, params: { a: 1 } });
    expect(read).toHaveBeenCalledWith({ a: 1 }, ctx);
  });

  it("requires explicit confirmation for dangerous methods and strips the flag", async () => {
    const { mod, wipe } = makeModule();
    const route = createRpcRouter({ modules: [mod], ctx });
    await expect(route("demo:wipe", {})).rejects.toThrow(/confirmed/);
    expect(wipe).not.toHaveBeenCalled();
    await expect(route("demo:wipe", { __confirmed: true, x: 1 })).resolves.toBe("wiped");
    expect(wipe).toHaveBeenCalledWith({ x: 1 }, ctx);
  });

  it("rejects unknown namespaces, methods and prototype keys", async () => {
    const { mod } = makeModule();
    const route = createRpcRouter({ modules: [mod], ctx, hostMethods: { ping: async () => "pong" } });
    await expect(route("nope:read", {})).rejects.toThrow(/Unknown/);
    await expect(route("demo:toString", {})).rejects.toThrow(/Unknown/);
    await expect(route("host:constructor", {})).rejects.toThrow(/Unknown/);
    await expect(route("plain", {})).rejects.toThrow(/Unknown/);
    await expect(route("host:ping", {})).resolves.toBe("pong");
  });

  it("maps legacy un-namespaced names", async () => {
    const getReport = vi.fn(async () => "report");
    const route = createRpcRouter({
      modules: [{ id: "skill-stats", methods: { getReport: { handler: getReport } } }],
      ctx,
    });
    await expect(route("getReport", {})).resolves.toBe("report");
  });
});
