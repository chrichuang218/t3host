import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { macCage } from "../helpers/mac-cage";
import { waitFor } from "../helpers/native-t3";
import { prepareDesktopTest } from "../helpers/t3-test-profile";

// Setup, launcher, bridge and on-demand sharing on macOS, up to the point where Cage enters
// the VM. Linux runs the same code to catch mistakes without a Mac.
describe.skipIf(process.platform === "win32")("Claude · Cage on macOS", () => {
  const threadId = "thread:a:0123456789abcdef";
  let root: string;
  let project: string;
  let cage: Awaited<ReturnType<typeof macCage>>;

  beforeEach(async () => {
    const profile = prepareDesktopTest();
    root = profile.root;
    project = path.join(root, "code", "demo project");
    fs.mkdirSync(path.join(project, "src"), { recursive: true });
    fs.mkdirSync(path.join(root, ".t3/userdata/attachments"), { recursive: true });
    cage = await macCage(profile);
  }, 60_000);
  afterEach(async () => {
    await cage?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const starts = () => cage.events().flatMap((event) => (event.start ? [event.start] : []));
  const opened = () => cage.events().flatMap((event) => (event.open ? [event.open.workspace] : []));
  const finish = async (run: Awaited<ReturnType<typeof cage.chat>>) => {
    const result = await waitFor("a result", () => {
      const frame = run.frames().find((m) => m.type === "result");
      if (!frame && run.child.exitCode !== null)
        throw Error("Launcher exited before result: " + run.stderr());
      return frame;
    });
    run.child.stdin.end();
    return { result, frames: run.frames(), code: await run.exit };
  };

  it("creates a private launcher that setup can verify", async () => {
    expect(cage.launcher).toMatch(/\/\.t3host\/claude-native\/[a-f0-9]{16}\/t3host-claude$/);
    expect(fs.statSync(cage.launcher).mode & 0o777).toBe(0o700);
    expect(await cage.host("claude-setup", "--account", "01", "--check")).toMatchObject({
      account: "01",
      sharedProjects: 0,
    });
  });

  it("answers version and sign-in checks from a clean environment", async () => {
    const version = cage.start(root, ["--version"]);
    expect([await version.exit, version.stdout().trim()]).toEqual([0, "2.1.332 (Claude Code)"]);
    const status = cage.start(root, ["auth", "status", "--json"]);
    expect([await status.exit, JSON.parse(status.stdout())]).toEqual([0, { loggedIn: true }]);
    const update = cage.start(root, ["update"]);
    expect(await update.exit).toBe(1);
    expect(starts().map((start) => start.mode)).toEqual(["version", "status"]);
    for (const { env } of cage.events().filter((event) => event.env))
      expect(env.filter((name: string) => !/^(?:PWD|SHLVL|_|__CF_USER_TEXT_ENCODING)$/.test(name))).toEqual([
        "CLAUDE_CAGE_CONFIG",
        "HOME",
        "LANG",
        "PATH",
        "TMPDIR",
      ]);
  });

  it("explains an unshared project, then shares only its repository once trusted", async () => {
    const refused = await finish(await cage.chat(path.join(project, "src"), threadId, "hello"));
    expect(refused.code).toBe(1);
    expect(refused.result).toMatchObject({ is_error: true });
    expect(refused.result.errors[0]).toContain(`claude-trust --add '${project}'`);
    fs.mkdirSync(path.join(project, ".git"));
    fs.writeFileSync(path.join(project, ".git/HEAD"), "ref: refs/heads/main\n");
    const code = path.dirname(project);
    expect(await cage.host("claude-trust", "--add", code)).toMatchObject({ roots: [code] });
    expect(await cage.host("claude-trust", "--test", project)).toMatchObject({
      result: "would-share",
      repository: project,
    });
    const alias = path.join(root, "alias");
    fs.symlinkSync(project, alias);
    expect(await cage.host("claude-trust", "--test", alias)).toMatchObject({ result: "blocked" });
    expect((await finish(await cage.chat(alias, threadId, "hello"))).code).toBe(1);
    expect(opened()).toEqual([]);

    const {
      result,
      frames,
      code: exit,
    } = await finish(await cage.chat(path.join(project, "src"), threadId, "hello"));
    expect([exit, opened()]).toEqual([0, [project]]);
    expect(starts().at(-1)).toMatchObject({ mode: "chat", threadId, cwd: path.join(project, "src") });
    expect(starts().at(-1).args.join(" ")).not.toMatch(/add-dir|attachments/);
    // Project images open from the Mac. Other guest images become local previews.
    const [own, guest, sibling] = frames.find((frame) => frame.type === "assistant").message.content;
    expect(own.input.file_path).toBe(path.join(project, "src", "shot.png"));
    expect(sibling.input.file_path).toBe(path.join(project, "assets", "logo.png"));
    const preview = guest.input.file_path;
    expect(path.dirname(preview)).toBe(path.join(cage.dataDir, "claude-native", "image-cache"));
    expect(fs.readFileSync(preview).equals(fs.readFileSync("assets/t3host.png"))).toBe(true);
    expect(result.result).toContain(path.basename(preview));
    expect(await cage.host("claude-trust", "--test", project)).toMatchObject({
      result: "shared",
      guest: project,
    });
  });

  it("runs in the real folder when T3 knows the project by a link", async () => {
    cage.setProjects([project]);
    const link = path.join(root, "link");
    fs.symlinkSync(project, link);
    const { code } = await finish(await cage.chat(link, threadId, "hello"));
    expect([code, starts().at(-1).cwd, opened()]).toEqual([0, project, []]);
    const typed = path.join(root, "CODE", "Demo Project");
    if (fs.existsSync(typed)) {
      // Most Mac volumes ignore case.
      expect((await finish(await cage.chat(typed, threadId, "hello"))).code).toBe(0);
      expect([starts().at(-1).cwd, opened()]).toEqual([project, []]);
    }
    // A link below a shared project must not lead a chat out of it.
    const secret = path.join(root, "secret");
    fs.mkdirSync(secret);
    fs.symlinkSync(secret, path.join(project, "alias"));
    const count = starts().length;
    const refused = await finish(await cage.chat(path.join(project, "alias"), threadId, "hello"));
    expect(refused.result.errors[0]).toContain(secret);
    expect([refused.code, starts().length, opened()]).toEqual([1, count, []]);
  });

  it("gives a chat without a project its own guest folder and no share", async () => {
    const scratch = path.join(root, ".t3/scratch/2026-12-13-hello-89abcdef");
    fs.mkdirSync(scratch, { recursive: true });
    const { code, frames } = await finish(await cage.chat(scratch, threadId, "hello"));
    const start = starts().at(-1);
    expect([code, start.cwd, start.scratchThreadId, opened()]).toEqual([0, null, threadId, []]);
    expect(JSON.stringify(start)).not.toContain(root);
    expect(frames.find((frame) => frame.type === "control_response").response.response.prompt).not.toContain(
      root,
    );
    const other = path.join(root, ".t3/scratch/2026-12-13-hello-12345678");
    fs.mkdirSync(other);
    expect((await finish(await cage.chat(other, threadId, "hello"))).code).toBe(1);
  });

  it("keeps a delegate in its owner's scratch directory when the T3 home is a link", async () => {
    const home = path.join(root, ".t3");
    const target = path.join(root, "relocated");
    fs.renameSync(home, target);
    fs.symlinkSync(target, home);
    const scratch = path.join(home, "scratch/2026-12-13-hello-89abcdef");
    fs.mkdirSync(scratch, { recursive: true });
    const child = "thread:delegated-task:example";
    const db = new DatabaseSync(path.join(home, "userdata/statev2.sqlite"));
    try {
      db.exec(
        "CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY, project_id TEXT, payload_json TEXT, deleted_at TEXT);" +
          "CREATE TABLE orchestration_v2_projection_subagents(thread_id TEXT, child_thread_id TEXT PRIMARY KEY, origin TEXT);",
      );
      const add = db.prepare(
        "INSERT INTO orchestration_v2_projection_threads VALUES (?, 'scratch', ?, NULL)",
      );
      add.run(threadId, JSON.stringify({ worktreePath: scratch }));
      const lineage = { parentThreadId: threadId, relationshipToParent: "subagent" };
      add.run(child, JSON.stringify({ worktreePath: scratch, lineage }));
      db.prepare("INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, 'app_owned')").run(
        threadId,
        child,
      );
    } finally {
      db.close();
    }
    expect((await finish(await cage.chat(scratch, child, "hello"))).code).toBe(0);
    expect(starts().at(-1)).toMatchObject({ threadId: child, scratchThreadId: threadId, cwd: null });
    expect(opened()).toEqual([]);
  });

  it("closes the guest when Cage stops passing its checks or T3 stops the group", async () => {
    cage.setProjects([project]);
    const closed = () => cage.events().filter((event) => event.closed).length;
    for (const stop of ["gate", "signal"]) {
      const before = closed();
      const run = await cage.chat(project, threadId, "hold");
      await waitFor("the prompt", () => run.frames().find((frame) => frame.subtype === "init"));
      if (stop === "gate") fs.writeFileSync(path.join(cage.profile, "blocked"), "");
      else process.kill(-run.child.pid!, "SIGTERM");
      expect(await run.exit).not.toBe(0);
      if (stop === "gate") {
        expect(run.stderr()).toContain("Claude Cage [offline]");
        await waitFor("guest shutdown", () => (closed() > before ? true : undefined));
      }
      fs.rmSync(path.join(cage.profile, "blocked"), { force: true });
    }
  });
});
