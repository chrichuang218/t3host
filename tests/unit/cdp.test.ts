import { afterEach, describe, expect, it } from "vitest";
import { assertLoopbackUrl } from "../../src/cdp/loopback";
import { attachToPageTarget } from "../../src/cdp/session";
import { isMainT3PageTarget, listCdpTargets, readCdpVersion } from "../../src/cdp/targets";
import { watchAndAttach } from "../../src/cdp/watcher";
import { BINDING_NAME, WORLD_NAME } from "../../src/shared/protocol";
import { type MockCdpServer, startMockCdp } from "../helpers/mock-cdp";

let server: MockCdpServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

const bindingCall = (executionContextId: number, reqId: string, method: string, params: unknown = {}) => ({
  name: BINDING_NAME,
  executionContextId,
  payload: JSON.stringify({ reqId, method, params }),
});

describe("target filtering", () => {
  it("only trusts loopback endpoints and t3code:// pages", () => {
    expect(() => assertLoopbackUrl("ws://127.0.0.1:9222/devtools/page/1", ["ws:"])).not.toThrow();
    expect(() => assertLoopbackUrl("ws://evil.example.com:9222/devtools/page/1", ["ws:"])).toThrow();
    expect(() => assertLoopbackUrl("http://127.0.0.1:9222/", ["ws:"])).toThrow();

    expect(isMainT3PageTarget({ type: "page", url: "t3code://app/#/env/thread" })).toBe(true);
    expect(isMainT3PageTarget({ type: "page", url: "t3code-dev://app/" })).toBe(true);
    for (const url of [
      "http://127.0.0.1:3773/",
      "http://localhost:5173/",
      "data:text/html,hi",
      "https://app.t3.codes/thread/1",
      "devtools://devtools/bundled/inspector.html",
    ]) {
      expect(isMainT3PageTarget({ type: "page", url })).toBe(false);
    }
    expect(isMainT3PageTarget({ type: "webview", url: "t3code://app/" })).toBe(false);
    expect(
      isMainT3PageTarget(
        { type: "page", url: "http://127.0.0.1:3773/" },
        { allowUrlPrefixes: ["http://127.0.0.1:3773/"] },
      ),
    ).toBe(true);
  });
});

describe("RendererSession", () => {
  it("installs into the private world only and answers RPC only from it", async () => {
    server = await startMockCdp({
      targets: [
        { id: "page-1", title: "T3 Code", url: "t3code://app/#/env/thread" },
        { id: "devtools-1", title: "DevTools", url: "devtools://devtools/bundled/inspector.html" },
      ],
    });
    const targets = await listCdpTargets(server.port);
    const main = targets.filter((t) => isMainT3PageTarget(t));
    expect(main.map((t) => t.id)).toEqual(["page-1"]);
    expect((await readCdpVersion(server.port)).browser).toContain("Chrome");

    const calls: Array<{ method: string; params: unknown }> = [];
    const session = await attachToPageTarget(main[0], {
      source: "void 0",
      onRpc: async (method, params) => {
        calls.push({ method, params });
        return { summary: { totalInvocations: 42 } };
      },
    });

    const byMethod = (m: string) => server?.commands.find((c) => c.method === m);
    expect(byMethod("Runtime.addBinding")?.params).toEqual({
      name: BINDING_NAME,
      executionContextName: WORLD_NAME,
    });
    expect(byMethod("Page.addScriptToEvaluateOnNewDocument")?.params.worldName).toBe(WORLD_NAME);
    expect(byMethod("Page.createIsolatedWorld")?.params.frameId).toBe("F-main");
    expect(session.currentContextId()).toBe(7);

    // T3's own main world (1) and the Electron preload world (2) are rejected.
    for (const ctxId of [1, 2]) server.emit("Runtime.bindingCalled", bindingCall(ctxId, "evil", "x:y"));
    await new Promise((r) => setTimeout(r, 80));
    expect(calls).toEqual([]);

    server.emit("Runtime.bindingCalled", bindingCall(7, "req-99", "skill-stats:getReport", { range: "7d" }));
    const isDispatch = (c: { method: string; params: any }) =>
      c.method === "Runtime.evaluate" &&
      String(c.params?.expression).startsWith("window.__t3hostDispatch &&");
    await server.waitFor(() => Boolean(server?.commands.some(isDispatch)));
    const dispatch = server.commands.find(isDispatch);
    expect(calls).toEqual([{ method: "skill-stats:getReport", params: { range: "7d" } }]);
    expect(dispatch?.params.contextId).toBe(7);
    expect(dispatch?.params.expression).toMatch(/"req-99"/);
    expect(dispatch?.params.expression).toMatch(/"totalInvocations":42/);

    session.close();
  });

  it("forgets contexts after a top-level navigation clears them", async () => {
    server = await startMockCdp();
    const [target] = await listCdpTargets(server.port);
    const calls: string[] = [];
    const session = await attachToPageTarget(target, {
      source: "void 0",
      onRpc: async (method) => {
        calls.push(method);
        return null;
      },
    });
    server.emit("Runtime.executionContextsCleared", {});
    server.emit("Page.frameNavigated", { frame: { id: "F-next" } });
    server.emit("Runtime.executionContextCreated", {
      context: { id: 9, name: WORLD_NAME, auxData: { frameId: "F-old-iframe" } },
    });
    await new Promise((r) => setTimeout(r, 50));
    server.emit("Runtime.bindingCalled", bindingCall(7, "a", "x:y"));
    server.emit("Runtime.bindingCalled", bindingCall(9, "b", "x:y"));
    await new Promise((r) => setTimeout(r, 80));
    expect(calls).toEqual([]);
    expect(session.isTrustedContext(9)).toBe(false);

    server.emit("Runtime.executionContextCreated", {
      context: { id: 11, name: WORLD_NAME, auxData: { frameId: "F-next" } },
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(session.isTrustedContext(11)).toBe(true);
    session.close();
  });
});

describe("watchAndAttach", () => {
  it("attaches to new windows and ends after the endpoint disappears", async () => {
    server = await startMockCdp();
    const seen: number[] = [];
    const resultPromise = watchAndAttach({
      port: server.port,
      source: "void 0",
      onRpc: async () => null,
      pollIntervalMs: 40,
      disconnectGraceMs: 120,
      onSessionsChange: (s) => seen.push(s.length),
    });
    await server.waitFor(() => seen.includes(1));
    server.targets.push({ id: "page-2", url: "t3code://app/#/second" });
    await server.waitFor(() => seen.includes(2));
    await server.close();
    server = null;
    const result = await resultPromise;
    expect(result.reason).toBe("disconnected");
    expect(seen.at(-1)).toBe(0);
  });

  it("stops when aborted", async () => {
    server = await startMockCdp();
    const controller = new AbortController();
    const p = watchAndAttach({
      port: server.port,
      source: "void 0",
      onRpc: async () => null,
      pollIntervalMs: 30,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 100);
    await expect(p).resolves.toEqual({ reason: "aborted" });
  });
});
