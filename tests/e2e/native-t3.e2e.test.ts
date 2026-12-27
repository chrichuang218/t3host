import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { nativeLab, waitFor } from "../helpers/native-t3";
import { prepareDesktopTest } from "../helpers/t3-test-profile";

type Run = { ordinal: number; status: string; run_id: string; provider_instance_id: string };

// Uses the real T3 service on Windows or macOS and its native drivers. All three
// peers are fixtures. The Claude peer runs inside a loopback-only guest namespace.
it.skipIf(process.env.T3HOST_NATIVE_E2E !== "1")(
  "hot-adds Claude, hands off between three providers, cancels, handles approvals, fails closed, shares on demand and rolls back",
  async () => {
    const profile = prepareDesktopTest();
    const { root } = profile;
    let lab: Awaited<ReturnType<typeof nativeLab>> | undefined;
    let db: DatabaseSync | undefined;
    try {
      lab = await nativeLab(profile);
      const { controller, threadId, settings, configure, command, project, host } = lab;
      db = new DatabaseSync(path.join(path.dirname(settings), "statev2.sqlite"), {
        readOnly: true,
      });
      const database = db;
      const read = () =>
        database
          .prepare(
            "SELECT run_id, ordinal, status, provider_instance_id FROM orchestration_v2_projection_runs WHERE thread_id=? ORDER BY ordinal DESC LIMIT 1",
          )
          .get(threadId) as Run | undefined;
      const send = async (text: string) => {
        const previous = read()?.ordinal ?? 0;
        await command({
          type: "message.dispatch",
          messageId: randomUUID(),
          createdBy: "user",
          creationSource: "web",
          text,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        return waitFor("dispatch", () => {
          const r = read();
          return r && r.ordinal > previous ? r : undefined;
        });
      };
      const finish = async () =>
        waitFor("terminal outcome", () => {
          const r = read();
          return r && ["completed", "interrupted", "failed", "cancelled"].includes(r.status) ? r : undefined;
        });
      const events = () => {
        const file = path.join(controller, "controller.ndjson");
        if (!fs.existsSync(file)) return [];
        return fs
          .readFileSync(file, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
      };
      const messages = () => events().filter((event) => event.hasBearer !== undefined);
      const select = (instanceId: string, model: string) =>
        command({ type: "provider.switch", modelSelection: { instanceId, model } });
      const turn = async (instance: string) => {
        await send("offline-sentinel " + instance);
        expect(await finish()).toMatchObject({ provider_instance_id: instance, status: "completed" });
      };
      await turn("codex");
      await configure("create");
      const provider = await lab.refreshClaude();
      expect(provider).toMatchObject({
        auth: { status: "authenticated" },
        usageLimits: {
          windows: [
            { id: "five_hour", usedPercent: 32 },
            { id: "seven_day", usedPercent: 48 },
          ],
        },
      });
      expect(provider).not.toHaveProperty("usageLimits.resetCredits");
      expect(messages()).toHaveLength(0);
      await turnAfterSwitch("antigravity", "gemini-3-pro-preview");
      await turnAfterSwitch("claude-cage", "sonnet");
      expect(messages().some((event) => event.hasCodex && event.hasGemini)).toBe(true);
      expect(messages().some((event) => event.hasBearer)).toBe(false);
      await turnAfterSwitch("codex", "gpt-5.4");
      expect(fs.readFileSync(path.join(root, "codex/trace.ndjson"), "utf8")).toContain('"hasClaude":true');
      await select("claude-cage", "sonnet");
      async function turnAfterSwitch(driver: string, model: string) {
        await select(driver, model);
        await turn(driver);
      }
      const hold = async () => {
        const count = messages().length;
        const run = await send("hold-for-stop");
        await waitFor("guest receives turn", () => (messages().length > count ? true : undefined));
        return run;
      };
      const held = await hold();
      await command({ type: "run.interrupt", runId: held.run_id });
      expect((await finish()).status).toBe("interrupted");
      await turn("claude-cage");
      await send("approval-check");
      const req = await waitFor("approval", () =>
        database
          .prepare(
            "SELECT runtime_request_id,kind FROM orchestration_v2_projection_runtime_requests WHERE thread_id=? AND status='pending'",
          )
          .get(threadId),
      );
      expect(req.kind).toBe("file-change");
      await command({
        type: "runtime-request.respond",
        requestId: req.runtime_request_id,
        decision: "decline",
      });
      expect((await finish()).status).toBe("completed");
      expect(fs.existsSync(path.join(project, "never-written.txt"))).toBe(false);
      await hold();
      const latest = messages().at(-1).id;
      fs.writeFileSync(path.join(controller, "blocked"), "block the simulated gate only");
      expect(["failed", "cancelled", "interrupted"]).toContain((await finish()).status);
      await waitFor("confirmed guest shutdown", () =>
        events().find((event) => event.id === latest && event.signaled),
      );
      // A project Cage does not share yet: first the reason, then trust, then one grant.
      fs.rmSync(path.join(controller, "blocked"));
      fs.writeFileSync(path.join(controller, "unshared"), "hide the simulated share");
      const opened = () => events().flatMap((event) => (event.open ? [event.open] : []));
      const sent = messages().length;
      const refused = await send("offline-sentinel unshared");
      expect((await finish()).status).toBe("failed");
      expect(
        database
          .prepare(
            "SELECT payload_json AS item FROM orchestration_v2_projection_turn_items WHERE run_id=? AND payload_json LIKE '%claude-trust --add%'",
          )
          .get(refused.run_id),
      ).toBeDefined();
      expect([opened().length, messages().length]).toEqual([0, sent]);
      const parent = path.dirname(project);
      expect(await host("claude-trust", "--add", parent)).toMatchObject({ roots: [parent] });
      // Trust covers Git repositories only.
      expect(await host("claude-trust", "--test", project)).toMatchObject({ result: "blocked" });
      fs.mkdirSync(path.join(project, ".git"));
      fs.writeFileSync(path.join(project, ".git/HEAD"), "ref: refs/heads/main\n");
      expect(await host("claude-trust", "--test", project)).toMatchObject({
        result: "would-share",
        repository: project,
      });
      expect(opened()).toEqual([]);
      await turn("claude-cage");
      expect(opened()).toEqual([{ workspace: project, add: true, activate: false }]);
      expect(
        events()
          .filter((e) => e.start === "chat")
          .every((e) => e.thread === threadId),
      ).toBe(true);
      await select("codex", "gpt-5.4");
      await configure("remove");
      expect(JSON.parse(fs.readFileSync(settings, "utf8")).providerInstances["claude-cage"]).toBeUndefined();
      await turn("codex");
    } finally {
      db?.close();
      await lab?.close();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  },
  200000,
);
