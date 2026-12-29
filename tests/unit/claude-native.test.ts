import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import * as stateDb from "../../src/core/statedb";
import { type AuditEntry, quotaStaleMs } from "../../src/modules/claude-bridge/contract";
import { checkGuest } from "../../src/modules/claude-bridge/diagnostic";
import { checkProviders, eligibleAccounts, inspectCage } from "../../src/modules/claude-bridge/guard";
import { matchesAccount, scratchDirectory } from "../../src/modules/claude-bridge/guest-process";
import { providerSettings } from "../../src/modules/claude-bridge/install";
import { invocation, sharedCwd } from "../../src/modules/claude-bridge/invocation";
import { lines } from "../../src/modules/claude-bridge/io";
import { sdkInput, sdkOutput, usageProbe } from "../../src/modules/claude-bridge/sdk";
import { runSession } from "../../src/modules/claude-bridge/session";
import { cageFixture } from "../helpers/claude-bridge";

const root = "C:\\Users\\owner\\T3Host";
const settingsFile = "C:\\Users\\owner\\.t3\\userdata\\settings.json";
const cwd = "E:\\Develop\\Example Project";
const guest = "/e/Develop/Example Project";
const projects = [{ name: cwd, guest }];
const same = (file: string) => file;
const stream = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"];
const chat = [
  ...stream,
  "--thinking=adaptive",
  "--effort=high",
  "--model=claude-opus-5-5",
  "--permission-prompt-tool=stdio",
  "--allowedTools=mcp__t3-code__*",
  "--tools=default",
  "--permission-mode=default",
  "--include-partial-messages",
  "--add-dir=" + cwd,
  "--add-dir=C:\\Users\\owner\\.t3\\userdata\\attachments",
  "--session-id=uuid-test",
  "--thinking-display",
  "summarized",
  "--settings",
  '{"fastMode":false,"showThinkingSummaries":true}',
];
const launch = (args = chat) => invocation(args, cwd, "thread:project:example", projects, settingsFile, same);

describe("native Claude setup and admission", () => {
  function settings() {
    const instance = providerSettings(root);
    // The fixture models Windows even on the Unix CI runners.
    expect(instance.config).toEqual({
      binaryPath: path.win32.join(root, "t3host-claude.exe"),
      homePath: path.win32.join(root, "desktop-config"),
    });
    return {
      providerInstances: {
        claudeAgent: { driver: "claudeAgent", enabled: false },
        "claude-cage": instance,
        codex: { driver: "codex", enabled: true },
        antigravity: { driver: "antigravity", enabled: true },
      },
    };
  }
  it("only admits the configured launcher alongside disabled local Claude instances", () => {
    const data = settings();
    expect(() => checkProviders(data, root)).not.toThrow();
    const other = settings().providerInstances;
    for (const config of [
      { providerInstances: { ...other, claudeAgent: { enabled: true } } },
      { providerInstances: { "claude-cage": other["claude-cage"] } },
      { providerInstances: { ...other, shadow: { driver: "claudeAgent" } } },
      { ...data, projectSettingsOverrides: { p: { providerInstances: { claudeAgent: { enabled: true } } } } },
      {
        ...data,
        projectSettingsOverrides: { p: { providerInstances: { "claude-cage": { enabled: true } } } },
      },
      { ...data, fallbackModelSelection: { instanceId: "codex", model: "other" } },
    ])
      expect(() => checkProviders(config, root)).toThrow();
    const instance = data.providerInstances["claude-cage"];
    for (const patch of [{ homePath: "" }, { binaryPath: "claude" }, { launchArgs: "--chrome" }]) {
      expect(() =>
        checkProviders(
          {
            providerInstances: {
              ...other,
              "claude-cage": { ...instance, config: { ...instance.config, ...patch } },
            },
          },
          root,
        ),
      ).toThrow("settings");
    }
  });
  it("does not silently change accounts, home directories, or dedicated routes", () => {
    const f = cageFixture();
    const id = eligibleAccounts(f.registry)[0].id;
    const read = () => inspectCage(id, f.status, f.proxy, f.registry);
    expect(read().projects[0]).toEqual(projects[0]);
    const original = f.account.profile_id;
    f.account.profile_id = "f".repeat(24);
    expect(read).toThrow("no-account");
    f.account.profile_id = original;
    f.account.proxy_node_id = f.node.id;
    expect(read).toThrow("dedicated");
    f.account.proxy_node_id = "";
    f.account.organization = "A different organization";
    expect(read).toThrow("no-account");
  });
  it("requires a matching first-party Cage login", () => {
    const auth = {
      loggedIn: true,
      email: "demo@example.invalid",
      configDirectory: "/test",
      authMethod: "claude.ai",
      apiProvider: "firstParty",
      orgId: "Demo",
    };
    const subject = createHash("sha256").update("demo@example.invalid\nDemo").digest("hex");
    expect(matchesAccount(auth, "/test", subject)).toBe(true);
    for (const change of [
      { loggedIn: false },
      { authMethod: "apiKey" },
      { apiProvider: "external" },
      { configDirectory: "/other" },
      { email: "other" },
      { orgId: "elsewhere" },
    ]) {
      expect(matchesAccount({ ...auth, ...change }, "/test", subject)).toBe(false);
    }
  });
  it("does not launch the VM on an unverified gate, stale lease, or incomplete route", async () => {
    const f = cageFixture();
    const stub = vi.fn(() => {
      throw Error("unexpected VM launch");
    });
    const check = () =>
      runSession({
        input: new PassThrough(),
        output: new PassThrough(),
        signal: new AbortController().signal,
        cwd,
        inspect: async () => f.inspect(),
        invocation: () => launch(),
        launch: stub,
      });
    f.status.network_open = false;
    await expect(check()).rejects.toThrow("offline");
    f.status.network_open = true;
    f.proxy.route = [];
    await expect(check()).rejects.toThrow("route");
    f.proxy.route = [f.node.id];
    f.status.safety.gate.until = new Date(Date.now() - 1000).toISOString();
    await expect(check()).rejects.toThrow("unsafe");
    expect(stub).not.toHaveBeenCalled();
  });
  it("rejects a non-passing or missing critical check", () => {
    const f = cageFixture();
    for (const c of f.report.checks) {
      c.state = "unknown";
      expect(f.inspect).toThrow("unsafe");
      c.state = "passed";
    }
    f.report.checks.pop();
    expect(f.inspect).toThrow("unsafe");
  });

  it("expires the live pipe if the network checker stops responding, without waiting for a retry", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const input = new PassThrough();
    const controller = new AbortController();
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null,
    });
    child.stdin.once("close", () => {
      child.exitCode = 1;
      child.stdout.end();
      child.stderr.end();
      child.emit("close", 1);
    });
    try {
      const f = cageFixture();
      const snapshot = f.inspect();
      snapshot.lease = Date.now() + 2000;
      let first = true;
      const result = runSession({
        cwd,
        signal: controller.signal,
        input,
        output: new PassThrough(),
        inspect: async (signal) => {
          if (first) {
            first = false;
            return snapshot;
          }
          return new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
          );
        },
        invocation: () => launch(),
        launch: () => child as unknown as ChildProcessWithoutNullStreams,
      }).catch((e) => e);
      child.stdout.write("T3HOST_CAGE/1\nT3HOST_CAGE/READY\n");
      await vi.advanceTimersByTimeAsync(1900);
      expect(child.stdin.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(150);
      expect(child.stdin.destroyed).toBe(true);
      expect(await result).toMatchObject({ issue: "unsafe" });
    } finally {
      controller.abort();
      input.end();
      vi.useRealTimers();
    }
  });
});

describe("Claude SDK and shared workspaces", () => {
  const scratchRoot = "C:\\Users\\owner\\.t3\\scratch";
  const threadId = "thread:a:0123456789abcdef";
  const folder = scratchRoot + "\\2026-12-13-hello-89abcdef";
  const scratchArgs = (dir: string) => chat.map((arg) => arg.replace(cwd, dir));
  const scratch = (dir: string, resolve = same) =>
    invocation(scratchArgs(dir), dir, threadId, [], settingsFile, resolve);

  it("shares guest files with verified delegates while retaining their own thread IDs", () => {
    const child = "thread:delegated-task:command%3Amcp%3Aexample%3Adelegate-task%3A12345678";
    const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "t3host-delegate-")));
    const file = path.join(home, "statev2.sqlite");
    const db = new DatabaseSync(file);
    const open = stateDb.openStateDbReadOnly;
    const lookup = vi.spyOn(stateDb, "openStateDbReadOnly").mockImplementation((name) => {
      expect(name).toBe(path.win32.join(path.win32.dirname(settingsFile), "statev2.sqlite"));
      return open(file);
    });
    try {
      db.exec(
        "CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY, project_id TEXT, payload_json TEXT, deleted_at TEXT);" +
          "CREATE TABLE orchestration_v2_projection_subagents(thread_id TEXT, child_thread_id TEXT PRIMARY KEY, origin TEXT);",
      );
      const add = (id: string, parent?: string) => {
        const lineage = parent ? { parentThreadId: parent, relationshipToParent: "subagent" } : {};
        db.prepare(
          "INSERT OR REPLACE INTO orchestration_v2_projection_threads VALUES (?, 'scratch', ?, NULL)",
        ).run(id, JSON.stringify({ worktreePath: folder, lineage }));
        if (parent)
          db.prepare(
            "INSERT OR REPLACE INTO orchestration_v2_projection_subagents VALUES (?, ?, 'app_owned')",
          ).run(parent, id);
      };
      add(threadId);
      add(child, threadId);
      const start = (id = child, dir = folder) =>
        invocation(scratchArgs(dir), dir, id, [], settingsFile, same);
      fs.mkdirSync(path.join(home, ".local", "share"), { recursive: true });
      fs.writeFileSync(path.join(scratchDirectory(home, threadId), "index.html"), "rain");
      const opts = start();
      expect(opts).toMatchObject({ threadId: child, scratchThreadId: threadId, cwd: null });
      expect(
        fs.readFileSync(path.join(scratchDirectory(home, opts.scratchThreadId!), "index.html"), "utf8"),
      ).toBe("rain");
      expect(JSON.stringify(opts)).not.toMatch(/Users|add-dir|attachments/);
      const nested = child + "-nested";
      add(nested, child);
      expect(start(nested)).toMatchObject({ threadId: nested, scratchThreadId: threadId });
      expect(() => start(child + "-unrelated")).toThrow("project");
      expect(() => start(child, folder.replace("hello", "other"))).toThrow("project");
      for (const change of [
        "project_id='other'",
        "deleted_at='2026-01-01'",
        "payload_json=json_set(payload_json, '$.worktreePath', 'other')",
        "payload_json=json_set(payload_json, '$.lineage.relationshipToParent', 'fork')",
        "payload_json=json_set(payload_json, '$.lineage.parentThreadId', 'other')",
      ]) {
        db.prepare("UPDATE orchestration_v2_projection_threads SET " + change + " WHERE thread_id=?").run(
          child,
        );
        expect(() => start(nested)).toThrow("project");
        add(child, threadId);
      }
      add(child, nested);
      expect(() => start()).toThrow("project");
      add(child, threadId);
      db.exec("UPDATE orchestration_v2_projection_subagents SET origin='provider_native'");
      expect(() => start()).toThrow("project");
      db.exec("DROP TABLE orchestration_v2_projection_subagents");
      expect(() => start()).toThrow("project");
      expect(start(threadId).scratchThreadId).toBe(threadId);
    } finally {
      lookup.mockRestore();
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps native tools but strips host grants even when the scratch root is shared", () => {
    for (const name of [
      "2026-12-13-89abcdef",
      "2026-12-13-convert-these-pngs-to-webp-89abcdef",
      "2026-12-13-threada0123456789abcdef",
      "2026-12-13-hello-threada0123456789abcdef-12345abc",
    ]) {
      const dir = scratchRoot + "\\" + name;
      const opts = scratch(dir);
      expect(opts).toMatchObject({ mode: "chat", cwd: null, scratchThreadId: threadId, threadId });
      expect(opts.args).toEqual(launch().args);
      expect(JSON.stringify(opts)).not.toMatch(/Users|attachments|add-dir|allowedTools|hello/);
      const args = scratchArgs(dir).map((arg) => arg.replace("--session-id=", "--resume="));
      expect(
        invocation(args, dir, threadId, [{ name: scratchRoot, guest: "/c/shared" }], settingsFile, same),
      ).toMatchObject({ scratchThreadId: threadId, cwd: null });
    }
  });

  it("respects the same SDK tool limits and permission modes with and without a project", () => {
    for (const dir of [cwd, folder]) {
      for (const mode of ["default", "acceptEdits", "bypassPermissions"]) {
        const args = scratchArgs(dir).map((arg) =>
          arg
            .replace("--tools=default", "--tools=Read,Bash")
            .replace("--permission-mode=default", "--permission-mode=" + mode),
        );
        args.push("--disallowedTools=Write", "--disable-slash-commands");
        const opts = invocation(args, dir, threadId, projects, settingsFile, same);
        expect(opts.args).toEqual(
          expect.arrayContaining([
            "--permission-mode=" + mode,
            "--permission-prompt-tool=stdio",
            "--tools=Read,Bash",
            "--disallowedTools=Write",
            "--disable-slash-commands",
          ]),
        );
        expect(opts.args).not.toContain("--tools=");
      }
    }
  });

  it("uses only the guest user settings for new and resumed chats with or without a project", () => {
    for (const dir of [cwd, folder]) {
      const start = (args: string[]) => invocation(args, dir, threadId, projects, settingsFile, same).args;
      const base = scratchArgs(dir).slice(0, -2);
      const resume = base.map((arg) => arg.replace("--session-id=", "--resume="));
      const host = JSON.stringify({
        language: "host-only",
        enabledPlugins: { "host-only": true },
        hooks: { Stop: ["host-only"] },
        disableAllHooks: false,
        fastMode: true,
      });
      const fresh = start([...base, "--setting-sources=user,project,local", "--settings", host]);
      const resumed = start([...resume, "--setting-sources", "project,local"]);
      for (const args of [fresh, resumed]) {
        expect(args.filter((s) => s.startsWith("--setting-sources"))).toEqual(["--setting-sources=user"]);
        expect(args).toContain("--strict-mcp-config");
        expect(args.join(" ")).not.toMatch(/host-only|disableAllHooks|project,local/);
        expect(args.filter((arg) => arg.startsWith("--tools="))).toEqual(["--tools=default"]);
        expect(args).not.toContain("--disable-slash-commands");
      }
      expect(fresh[fresh.indexOf("--settings") + 1]).toBe('{"fastMode":true}');
      expect(resumed).not.toContain("--settings");
      const off = start([...base, '--settings={"disableAllHooks":true}']);
      expect(off[off.indexOf("--settings") + 1]).toBe('{"disableAllHooks":true}');
    }
  });

  it("refuses lookalikes, traversal, extra roots and links at the scratch root or thread", () => {
    for (const dir of [
      "C:\\Windows",
      "C:\\Users\\owner",
      "D:\\unshared",
      scratchRoot,
      folder + "\\child",
      folder + "\\.",
      folder + ":stream",
      folder.replace("scratch", "scratch-old"),
      folder.replace(".t3", ".other"),
      folder.replace("scratch", "userdata\\scratch"),
      folder.replace("scratch", "work\\..\\scratch"),
      folder.replace("89abcdef", "12345678"),
      folder.replace("12-13", "02-31"),
      folder.replace("hello", "one-two-three-four-five-six"),
      folder.replace("hello", "a".repeat(49)),
    ])
      expect(() => scratch(dir)).toThrow("project");
    for (const link of [scratchRoot, folder, "C:\\Users\\owner\\.t3\\userdata\\attachments"])
      expect(() => scratch(folder, (p) => (p === link ? "D:\\secret" : p))).toThrow("project");
    for (const extra of [cwd, scratchRoot, folder + "\\..\\" + path.win32.basename(folder)]) {
      expect(() =>
        invocation(
          [...scratchArgs(folder), "--add-dir", extra],
          folder,
          threadId,
          projects,
          settingsFile,
          same,
        ),
      ).toThrow("project");
    }
    expect(() => sharedCwd(cwd + "\\alias\\..\\src", projects, same)).toThrow("project");
  });

  it("keeps the pinned T3 title cache separate from scratch and normal chats", () => {
    const dir = "C:\\Users\\owner\\.t3\\caches\\claude-title";
    const args = ["-p", "--json-schema={}", "--tools=", "--permission-mode=dontAsk", "--output-format=json"];
    const title = invocation(args, dir, undefined, [], settingsFile, same);
    expect(title.args.filter((s) => s.startsWith("--setting-sources"))).toEqual(["--setting-sources="]);
    expect(title).toMatchObject({
      mode: "text",
      cwd: null,
    });
    expect(() => invocation(args, "D:\\claude-title", undefined, [], settingsFile, same)).toThrow("project");
    expect(() => invocation(args, dir, undefined, [], settingsFile, () => "D:\\linked")).toThrow("project");
    expect(() => scratch(dir)).toThrow("project");
    expect(() => invocation(args, folder, threadId, [], settingsFile, same)).toThrow("command");
  });

  it("preserves files on resume in separate guest directories and refuses junctions", () => {
    const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "t3host-guest-home-")));
    try {
      const base = path.join(home, ".local", "share", "t3host-cage");
      fs.mkdirSync(path.join(home, ".local", "share"), { recursive: true });
      const dir = scratchDirectory(home, threadId);
      expect(path.dirname(dir)).toBe(path.join(base, "scratch"));
      expect(fs.readdirSync(dir)).toEqual([]);
      if (process.platform === "linux") expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(scratchDirectory(home, threadId)).toBe(dir);
      expect(scratchDirectory(home, "other")).not.toBe(dir);
      fs.writeFileSync(path.join(dir, "notes.txt"), "fixture");
      expect(fs.readFileSync(path.join(scratchDirectory(home, threadId), "notes.txt"), "utf8")).toBe(
        "fixture",
      );
      expect(fs.readdirSync(scratchDirectory(home, "other"))).toEqual([]);
      const linkHome = path.join(home, "other");
      fs.mkdirSync(path.join(linkHome, ".local", "share"), { recursive: true });
      fs.symlinkSync(base, path.join(linkHome, ".local", "share", "t3host-cage"), "junction");
      expect(() => scratchDirectory(linkHome, "new")).toThrow("project");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps scratch SDK paths unmapped and audits only no-project with zero shares", async () => {
    const opts = scratch(folder);
    const init = JSON.stringify({
      type: "control_request",
      request: { subtype: "initialize", appendSystemPrompt: folder },
    });
    const prompt = JSON.parse(sdkInput(init, opts, folder).input!).request.appendSystemPrompt;
    expect(prompt).toContain("Linux Cage VM");
    expect(prompt).not.toMatch(/owner|chat-only|no tools/i);
    for (const updatedInput of [{ command: "free -h" }, { file_path: "/home/guest/notes.txt" }]) {
      const approval = JSON.stringify({
        type: "control_response",
        response: { response: { behavior: "allow", updatedInput } },
      });
      expect(sdkInput(approval, opts, folder).input).toBe(approval);
    }
    const reply = {
      type: "control_response",
      response: { response: { updatedInput: { file_path: folder + "\\a" } } },
    };
    expect(() => sdkInput(JSON.stringify(reply), opts, folder)).toThrow("protocol");
    const f = cageFixture();
    f.status.projects = [];
    const input = new PassThrough(),
      output = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null,
    });
    const events: AuditEntry[] = [];
    const guestInit = JSON.stringify({
      type: "system",
      subtype: "init",
      cwd: "/home/guest/.local/share/t3host-cage/scratch/abc",
    });
    child.stdin.once("data", () => {
      child.stdout.end(guestInit + "\n");
      child.exitCode = 0;
      child.emit("close", 0);
    });
    child.stdout.write("T3HOST_CAGE/1\nT3HOST_CAGE/READY\n");
    input.end();
    await runSession({
      cwd: folder,
      input,
      output,
      signal: new AbortController().signal,
      inspect: async () => f.inspect(),
      invocation: () => opts,
      launch: () => child as unknown as ChildProcessWithoutNullStreams,
      onAudit: (entry) => events.push(entry),
    });
    expect(output.read().toString().trim()).toBe(guestInit);
    expect(events).toMatchObject([
      { project: "no-project", outcome: "started" },
      { project: "no-project", outcome: "completed" },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/owner|hello|scratch|89abcdef/);
    f.report.checks[0].state = "failed";
    expect(f.inspect).toThrow("unsafe");
  });

  it("maps only canonical descendants of an explicit Cage share", () => {
    expect(sharedCwd(cwd + "\\src\\设置", projects, same)).toBe(guest + "/src/设置");
    for (const p of [
      "E:\\Develop\\Example Project Old",
      cwd + "\\..\\Other",
      "E:\\",
      "D:\\unshared",
      "\\\\server\\project",
      "relative",
    ]) {
      expect(() => sharedCwd(p, projects, same)).toThrow("project");
    }
    expect(() => sharedCwd(cwd + "\\alias", projects, () => "D:\\secret")).toThrow("project");
  });
  it("carries native choice, approvals and session continuity without inheriting host options", () => {
    const opts = launch();
    expect(opts).toMatchObject({ cwd: guest, mode: "chat", threadId: "thread:project:example" });
    expect(opts.args).toEqual(
      expect.arrayContaining([
        "--session-id=uuid-test",
        "--model=claude-opus-5-5",
        "--permission-prompt-tool=stdio",
        "--permission-mode=default",
        "--effort=high",
        "--strict-mcp-config",
      ]),
    );
    expect(opts.args.join(" ")).not.toMatch(/add-dir|attachments|mcp__t3-code/);
    const resumed = launch(chat.map((s) => s.replace("--session-id=", "--resume=")));
    expect(resumed.args).toContain("--resume=uuid-test");
    const hostile = launch([
      ...stream,
      ...chat.slice(stream.length, -1),
      '{"env":{"ANTHROPIC_BASE_URL":"http://host"},"hooks":{"test":true},"fastMode":true}',
    ]);
    expect(hostile.args).toContain('{"fastMode":true}');
    expect(hostile.args.join(" ")).not.toContain("ANTHROPIC");
    for (const args of [
      ["auth", "login"],
      ["update"],
      [...chat, "--plugin-dir=C:\\temp"],
      [...chat, "--add-dir=C:\\Windows"],
      [...chat, "--mcp-config=x"],
      [...chat.slice(0, -1), "C:\\temp\\secrets.json"],
    ])
      expect(() => launch(args)).toThrow();
    const delegated =
      "thread:delegated-task:command%3Amcp%3A183149dc-b3eb-4717-a139-3f69cd9283c0%3Adelegate-task%3Aui-1";
    expect(invocation(chat, cwd, delegated, projects, settingsFile, same)).toMatchObject({
      cwd: guest,
      mode: "chat",
      threadId: delegated,
    });
    expect(() => invocation(chat, cwd, "thread:../escape", projects, settingsFile, same)).toThrow("command");
    expect(() => invocation(chat, cwd, "thread:bad%ZZ", projects, settingsFile, same)).toThrow("command");
    expect(() => invocation(chat, cwd, "a".repeat(257), projects, settingsFile, same)).toThrow("command");
  });
  it("recovers a transient empty get_usage reply through the shared native and dashboard bridge", async () => {
    const f = cageFixture();
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null,
    });
    const requests: string[] = [];
    child.stdin.on("data", (chunk) => {
      const frame = JSON.parse(chunk);
      if (frame.type !== "data") return;
      const msg = JSON.parse(Buffer.from(frame.data, "base64").toString());
      requests.push(msg.request.subtype);
      const response =
        msg.request.subtype === "initialize"
          ? { account: { apiProvider: "firstParty", tokenSource: "claude.ai" } }
          : {
              rate_limits_available: true,
              rate_limits: requests.length === 2 ? null : { five_hour: { utilization: 32 } },
            };
      child.stdout.write(
        JSON.stringify({
          type: "control_response",
          response: { request_id: msg.request_id, subtype: "success", response },
        }) + "\n",
      );
    });
    child.stdin.on("close", () => {
      child.stdout.end();
      child.exitCode = 0;
      child.emit("close", 0);
    });
    child.stdout.write("T3HOST_CAGE/1\nT3HOST_CAGE/READY\n");
    const result = await checkGuest((input, output, signal) =>
      runSession({
        cwd: root,
        input,
        output,
        signal,
        inspect: async () => f.inspect(),
        invocation: () => launch([...stream, "--no-session-persistence"]),
        launch: () => child as unknown as ChildProcessWithoutNullStreams,
      }),
    );
    expect(result).toMatchObject({ login: true, issue: null, session: { used: 32 } });
    expect(requests).toEqual(["initialize", "get_usage", "get_usage"]);
  });

  it("merges Cage quota across reset rollovers, sub-second jitter and the 30-minute window without overwriting newer SDK cycles", () => {
    const baseSec = Math.floor(Date.now() / 1000);
    const reset = (seconds: number) => new Date((baseSec + seconds) * 1000).toISOString();
    const session = { used: 70, resetsAt: reset(600) };
    const weekly = { used: 22, resetsAt: reset(6000) };
    const enrich = (
      rate_limits: object,
      age = 0,
      override?: {
        session?: { used: number; resetsAt: string | null };
        weekly?: { used: number; resetsAt: string | null };
      },
    ) => {
      const reading = {
        checkedAt: Date.now() - age,
        session: override?.session ?? session,
        weekly: override?.weekly ?? weekly,
      };
      const run = usageProbe("one", () => reading);
      const result = run(
        JSON.stringify({
          type: "control_response",
          response: {
            request_id: "one",
            subtype: "success",
            response: { rate_limits_available: true, rate_limits },
          },
        }),
      );
      return JSON.parse(result?.output ?? "null")?.response.response.rate_limits;
    };
    const rates = {
      five_hour: { utilization: 65, resets_at: session.resetsAt.replace(".000Z", ".874Z") },
      seven_day: { utilization: 26, resets_at: weekly.resetsAt },
      extra_usage: { is_enabled: true },
    };
    expect(enrich(rates)).toMatchObject({
      five_hour: { utilization: 70 },
      seven_day: { utilization: 26 },
      extra_usage: { is_enabled: true },
    });
    // A 31-second-old Cage reading is still within quotaStaleMs and must not regress to 65%.
    expect(enrich(rates, 31_000)).toMatchObject({ five_hour: { utilization: 70 } });
    // Sub-second rounding across a whole-second boundary (126 ms apart) still merges as same cycle.
    const crossSec = {
      ...rates,
      five_hour: {
        utilization: 65,
        resets_at: new Date((baseSec + 599) * 1000 + 874).toISOString(),
      },
    };
    expect(enrich(crossSec)).toMatchObject({ five_hour: { utilization: 70 } });
    // A rolled-over 5-hour window (old 95% -> new 3% with a later resets_at) accepts the new cycle.
    expect(
      enrich(
        {
          ...rates,
          five_hour: { utilization: 95, resets_at: reset(600) },
        },
        0,
        { session: { used: 3, resetsAt: reset(18_600) } },
      ),
    ).toMatchObject({ five_hour: { utilization: 3, resets_at: reset(18_600) } });
    // An expired SDK window is replaced by an unexpired Cage reading even if utilization is lower.
    expect(
      enrich(
        {
          ...rates,
          five_hour: { utilization: 95, resets_at: reset(-60) },
        },
        0,
        { session: { used: 3, resetsAt: reset(18_000) } },
      ),
    ).toMatchObject({ five_hour: { utilization: 3, resets_at: reset(18_000) } });
    // When both windows have no resets_at, keep the 30-second window so an early reset to 0% is not overwritten.
    expect(
      enrich({ five_hour: { utilization: 0, resets_at: null } }, 31_000, {
        session: { used: 95, resetsAt: null },
      }).five_hour.utilization,
    ).toBe(0);
    expect(
      enrich({ five_hour: { utilization: 0, resets_at: null } }, 5_000, {
        session: { used: 95, resetsAt: null },
      }).five_hour.utilization,
    ).toBe(95);
    // Once past quotaStaleMs (30 min), Cage reading is ignored.
    expect(enrich(rates, quotaStaleMs + 1)).toEqual(rates);
    // A newer SDK reset cycle is never rolled back to an older Cage reading.
    expect(
      enrich({ ...rates, five_hour: { utilization: 1, resets_at: reset(18000) } }).five_hour.utilization,
    ).toBe(1);
    expect(
      enrich(
        {
          limits: [
            { kind: "session", percent: 13 },
            { kind: "weekly_all", percent: 33 },
          ],
        },
        quotaStaleMs + 1,
      ),
    ).toMatchObject({ five_hour: { utilization: 13 }, seven_day: { utilization: 33 } });
  });

  it("only retries the matching empty quota once and preserves errors and valid zero usage", () => {
    const reply = (id: string, limits: unknown, available = true, subtype = "success") =>
      JSON.stringify({
        type: "control_response",
        response: {
          request_id: id,
          subtype,
          response: { rate_limits_available: available, rate_limits: limits },
        },
      });
    for (const line of [
      reply("usage", null, false),
      reply("usage", null, true, "error"),
      reply("usage", { seven_day: { utilization: 0 } }),
    ])
      expect(usageProbe("usage")(line)).toEqual({ output: line });
    const probe = usageProbe("usage");
    expect(probe(reply("settings", null))).toBeUndefined();
    const retry = JSON.parse(probe(reply("usage", {}))?.retry ?? "null");
    expect(retry.request).toEqual({ subtype: "get_usage", skip_behaviors: true });
    expect(retry.request_id).not.toBe("usage");
    expect(probe(reply(retry.request_id, null))).toEqual({ output: reply("usage", null) });
  });

  it("keeps session-less probes isolated from user prompts", () => {
    const opts = invocation(
      [...stream, "--no-session-persistence", "--setting-sources=user,project,local", "--strict-mcp-config"],
      "C:\\unshared",
      undefined,
      projects,
      settingsFile,
    );
    expect(opts).toMatchObject({ mode: "probe", cwd: null });
    expect(opts.args.filter((s) => s.startsWith("--setting-sources"))).toEqual(["--setting-sources="]);
    expect(opts.args.join(" ")).not.toContain("user,project,local");
    expect(() => sdkInput('{"type":"user"}', opts, cwd)).toThrow("command");
    expect(() => invocation(chat, cwd, undefined, projects, settingsFile, same)).toThrow();
  });
  it("never forwards the host MCP endpoint or authorization header to the guest", () => {
    const request = {
      type: "control_request",
      request_id: "one",
      request: {
        subtype: "mcp_set_servers",
        servers: {
          "t3-code": { url: "http://127.0.0.1", headers: { Authorization: "Bearer private-value" } },
        },
      },
    };
    for (const opts of [launch(), scratch(folder)]) {
      const res = sdkInput(JSON.stringify(request), opts, cwd);
      expect(res.input).toBeUndefined();
      expect(res.response).not.toMatch(/127\.0\.0\.1|private-value/);
      expect(JSON.parse(res.response ?? "").response.response.errors["t3-code"]).toBeTruthy();
    }
  });
  it("translates tool paths both ways but never rewrites code or prompts", async () => {
    const input = { file_path: guest + "/src/a.ts", content: guest + "/unchanged" };
    const permission = { type: "control_request", request: { subtype: "can_use_tool", input } };
    const translated = JSON.parse(await sdkOutput(JSON.stringify(permission), guest, cwd)).request.input;
    expect(translated).toEqual({ ...input, file_path: cwd + "\\src\\a.ts" });
    const accepted = { type: "control_response", response: { response: { updatedInput: translated } } };
    const msg = sdkInput(JSON.stringify(accepted), launch(), cwd);
    expect(JSON.parse(msg.input ?? "").response.response.updatedInput).toEqual(input);
    const raw = JSON.stringify({ type: "user", message: { content: cwd } });
    expect(sdkInput(raw, launch(), cwd)).toEqual({ input: raw });
  });
  it("handles split UTF-8 and bounded lines", async () => {
    const stream = new PassThrough();
    const data = Buffer.from("汉字\nok\n");
    stream.write(data.subarray(0, 1));
    stream.end(data.subarray(1));
    const result = [];
    for await (const line of lines(stream)) result.push(line);
    expect(result).toEqual(["汉字", "ok"]);
    const tooLong = new PassThrough();
    tooLong.end("123456");
    await expect(lines(tooLong, 3).next()).rejects.toThrow("protocol");
  });
  it("emits structured audit events for blocked, completed, and terminated sessions after pipe teardown", async () => {
    const f = cageFixture();
    const events: AuditEntry[] = [];
    f.status.network_open = false;
    await expect(
      runSession({
        cwd,
        signal: new AbortController().signal,
        input: new PassThrough(),
        output: new PassThrough(),
        inspect: async () => f.inspect(),
        invocation: () => launch(),
        launch: () => {
          throw Error("unexpected");
        },
        onAudit: (entry) => events.push(entry),
      }),
    ).rejects.toThrow("offline");
    expect(events).toEqual([
      expect.objectContaining({ outcome: "blocked", mode: "unknown", issue: "offline" }),
    ]);

    // Sync launch failure records blocked with known mode (L2).
    f.status.network_open = true;
    events.length = 0;
    await expect(
      runSession({
        cwd,
        signal: new AbortController().signal,
        input: new PassThrough(),
        output: new PassThrough(),
        inspect: async () => f.inspect(),
        invocation: () => launch(),
        launch: () => {
          throw new Error("spawn ENOENT");
        },
        onAudit: (entry) => events.push(entry),
      }),
    ).rejects.toThrow("spawn ENOENT");
    expect(events).toEqual([
      expect.objectContaining({ outcome: "blocked", mode: "chat", account: "01", issue: "unavailable" }),
    ]);

    // Subdirectory cwd records only the shared root label, not the subdirectory name (H2).
    events.length = 0;
    const subChild = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null,
    });
    const subInput = new PassThrough();
    await runSession({
      cwd: cwd + "\\private-sub-folder",
      signal: new AbortController().signal,
      input: subInput,
      output: new PassThrough(),
      inspect: async () => f.inspect(),
      invocation: () =>
        invocation(
          chat.map((a) => (a === "--add-dir=" + cwd ? "--add-dir=" + cwd + "\\private-sub-folder" : a)),
          cwd + "\\private-sub-folder",
          "thread:project:example",
          projects,
          settingsFile,
          same,
        ),
      launch: () => {
        queueMicrotask(() => {
          subChild.stdout.write('T3HOST_CAGE/1\nT3HOST_CAGE/READY\n{"type":"system","subtype":"init"}\n');
          subInput.end();
          setTimeout(() => {
            subChild.exitCode = 0;
            subChild.stdout.end();
            subChild.stderr.end();
            subChild.emit("close", 0);
          }, 10);
        });
        return subChild as unknown as ChildProcessWithoutNullStreams;
      },
      onAudit: (entry) => events.push(entry),
    });
    expect(events).toEqual([
      expect.objectContaining({
        outcome: "started",
        mode: "chat",
        account: "01",
        project: "Example Project",
        exitIpMasked: "192.0.*.*",
      }),
      expect.objectContaining({
        outcome: "completed",
        mode: "chat",
        account: "01",
        project: "Example Project",
        exitIpMasked: "192.0.*.*",
      }),
    ]);

    // Protocol error closes guest stdin BEFORE terminal audit runs (H3), and audit throws never disrupt teardown.
    events.length = 0;
    let stdinDestroyedAtTerminal = false;
    const badChild = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null,
    });
    badChild.stdin.once("close", () => {
      badChild.exitCode = 1;
      badChild.stdout.end();
      badChild.stderr.end();
      badChild.emit("close", 1);
    });
    await expect(
      runSession({
        cwd,
        signal: new AbortController().signal,
        input: new PassThrough(),
        output: new PassThrough(),
        inspect: async () => f.inspect(),
        invocation: () => launch(),
        launch: () => {
          queueMicrotask(() => badChild.stdout.write("UNEXPECTED_BANNER\n"));
          return badChild as unknown as ChildProcessWithoutNullStreams;
        },
        onAudit: (entry) => {
          events.push(entry);
          if (entry.outcome === "terminated") {
            stdinDestroyedAtTerminal = badChild.stdin.destroyed;
            throw new Error("audit sink failure");
          }
        },
      }),
    ).rejects.toThrow("guest");
    expect(stdinDestroyedAtTerminal).toBe(true);
    expect(events).toEqual([
      expect.objectContaining({ outcome: "terminated", mode: "chat", issue: "guest" }),
    ]);

    // Async spawn failure records blocked (never started) (M3/L2).
    events.length = 0;
    const enoentChild = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: undefined,
      exitCode: null as number | null,
      signalCode: null,
    });
    await expect(
      runSession({
        cwd,
        signal: new AbortController().signal,
        input: new PassThrough(),
        output: new PassThrough(),
        inspect: async () => f.inspect(),
        invocation: () => launch(),
        launch: () => {
          queueMicrotask(() => enoentChild.emit("error", new Error("spawn ENOENT")));
          return enoentChild as unknown as ChildProcessWithoutNullStreams;
        },
        onAudit: (entry) => events.push(entry),
      }),
    ).rejects.toThrow("guest");
    expect(events).toEqual([expect.objectContaining({ outcome: "blocked", mode: "chat", issue: "guest" })]);

    // Parent abort after handshake records started -> terminated + disconnected, never completed (M3).
    events.length = 0;
    const parentAbort = new AbortController();
    const abortChild = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: 4321,
      exitCode: null as number | null,
      signalCode: null,
    });
    abortChild.stdin.once("close", () => {
      abortChild.exitCode = 1;
      abortChild.stdout.end();
      abortChild.stderr.end();
      abortChild.emit("close", 1);
    });
    await expect(
      runSession({
        cwd,
        signal: parentAbort.signal,
        input: new PassThrough(),
        output: new PassThrough(),
        inspect: async () => f.inspect(),
        invocation: () => launch(),
        launch: () => {
          queueMicrotask(() => {
            abortChild.stdout.write("T3HOST_CAGE/1\n");
            setTimeout(() => parentAbort.abort(), 10);
          });
          return abortChild as unknown as ChildProcessWithoutNullStreams;
        },
        onAudit: (entry) => events.push(entry),
      }),
    ).rejects.toThrow("disconnected");
    expect(events).toEqual([
      expect.objectContaining({ outcome: "started", mode: "chat" }),
      expect.objectContaining({ outcome: "terminated", mode: "chat", issue: "disconnected" }),
    ]);

    // Parent abort during lease renewal inspect records terminated + disconnected, not unavailable (M3).
    events.length = 0;
    const renewAbort = new AbortController();
    const renewChild = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: 4322,
      exitCode: null as number | null,
      signalCode: null,
    });
    renewChild.stdin.once("close", () => {
      renewChild.exitCode = 1;
      renewChild.stdout.end();
      renewChild.stderr.end();
      renewChild.emit("close", 1);
    });
    let inspectCount = 0;
    await expect(
      runSession({
        cwd,
        signal: renewAbort.signal,
        input: new PassThrough(),
        output: new PassThrough(),
        inspect: async (sig) => {
          inspectCount++;
          if (inspectCount === 1) {
            const snap = f.inspect();
            snap.lease = Date.now() + 400;
            return snap;
          }
          return new Promise((_, reject) => {
            queueMicrotask(() => renewAbort.abort());
            sig.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        },
        invocation: () => launch(),
        launch: () => {
          queueMicrotask(() => renewChild.stdout.write("T3HOST_CAGE/1\n"));
          return renewChild as unknown as ChildProcessWithoutNullStreams;
        },
        onAudit: (entry) => events.push(entry),
      }),
    ).rejects.toThrow("disconnected");
    expect(events).toEqual([
      expect.objectContaining({ outcome: "started", mode: "chat" }),
      expect.objectContaining({ outcome: "terminated", mode: "chat", issue: "disconnected" }),
    ]);
  });
});
