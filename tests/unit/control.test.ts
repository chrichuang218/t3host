import { afterEach, describe, expect, it, vi } from "vitest";
import { type ControlServer, startControlServer } from "../../src/host/control";

let server: ControlServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

const handlers = () => ({
  status: () => ({
    pid: 1,
    version: "t",
    startedAt: "",
    phase: "running",
    mode: "launch",
    cdpPort: 9,
    windows: [],
  }),
  focus: vi.fn(async () => ({ focused: true })),
  stop: vi.fn(async () => {}),
});

describe("control server", () => {
  it("requires the nonce, rejects browser origins and dispatches commands", async () => {
    const h = handlers();
    server = await startControlServer("n".repeat(32), h);
    const url = `http://127.0.0.1:${server.port}`;
    const auth = { authorization: `Bearer ${"n".repeat(32)}` };

    expect((await fetch(`${url}/status`)).status).toBe(401);
    expect((await fetch(`${url}/status`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect(
      (await fetch(`${url}/status`, { headers: { ...auth, origin: "https://evil.example" } })).status,
    ).toBe(403);

    const ok = await fetch(`${url}/status`, { headers: auth });
    expect(ok.status).toBe(200);
    expect((await ok.json()).cdpPort).toBe(9);

    await fetch(`${url}/focus`, { method: "POST", headers: auth });
    expect(h.focus).toHaveBeenCalled();
    await fetch(`${url}/stop?reason=replace`, { method: "POST", headers: auth });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.stop).toHaveBeenCalledWith("replace");
  });
});
