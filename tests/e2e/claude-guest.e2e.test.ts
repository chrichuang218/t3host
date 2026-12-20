import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { invocation } from "../../src/modules/claude-bridge/invocation";
import { runSession } from "../../src/modules/claude-bridge/session";
import { cageFixture } from "../helpers/claude-bridge";
import { isolatedGuest } from "../helpers/claude-guest";

it.skipIf(process.env.T3HOST_CAGE_E2E !== "1")(
  "runs one native stream in a loopback-only VM and revokes the lease on route change",
  async () => {
    const fixture = cageFixture();
    const home = "/tmp/t3host-native-" + randomUUID();
    const cwd = "E:\\demo project";
    const input = new PassThrough(),
      output = new PassThrough();
    let received = "";
    output.on("data", (data) => {
      received += data.toString();
    });
    const controller = new AbortController();
    const guest = isolatedGuest(home);
    const running = runSession({
      input,
      output,
      cwd,
      signal: controller.signal,
      inspect: async () => fixture.inspect(),
      invocation: () =>
        invocation(
          [
            "--output-format",
            "stream-json",
            "--input-format",
            "stream-json",
            "--model=sonnet",
            "--session-id=" + home.slice(-36),
            "--permission-prompt-tool=stdio",
          ],
          cwd,
          "thread-1",
          [{ name: cwd, guest: home + "/demo project" }],
          "E:\\settings.json",
          (p) => p,
        ),
      launch: () => guest,
    });
    const outcome = running.catch((error) => error);
    let events = "";
    guest.stderr.on("data", (bytes) => {
      events = (events + bytes.toString()).slice(-1024);
    });
    const send = (data: unknown) => input.write(JSON.stringify(data) + "\n");
    try {
      send({ type: "control_request", request_id: "hello", request: { subtype: "initialize" } });
      send({
        type: "control_request",
        request_id: "tools",
        request: {
          subtype: "mcp_set_servers",
          servers: { "t3-code": { headers: { Authorization: "Bearer testing-only" } } },
        },
      });
      send({ type: "user", message: { role: "user", content: "offline-sentinel" } });
      await Promise.race([
        vi.waitFor(() => expect(received).toContain("cage-offline-ack"), { timeout: 18500, interval: 80 }),
        running.then(() => {
          throw Error("unexpected exit " + guest.exitCode);
        }),
      ]);
      expect(received).not.toContain("testing-only");
      expect(received).toContain("Windows MCP servers are unavailable");
      send({ type: "user", message: { role: "user", content: "hold-for-stop" } });
      fixture.proxy.revision = "changed";
      expect(await outcome).toMatchObject({ issue: "changed" });
      expect(guest.exitCode !== null || guest.signalCode !== null).toBe(true);
      expect(events.includes("FIXTURE_CLAUDE_REAPED")).toBe(true);
    } finally {
      controller.abort();
      input.end();
      await outcome;
    }
  },
  35000,
);
