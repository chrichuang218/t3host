import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostLanguageForTests } from "../../src/core/i18n";
import { answerBlocked, blockedText, isChatLaunch } from "../../src/modules/claude-bridge/blocked";
import { type Admission, CageError } from "../../src/modules/claude-bridge/contract";
import { sharedProject } from "../../src/modules/claude-bridge/guard";
import {
  CageBusy,
  changeTrustedRoots,
  type HostFiles,
  openFailure,
  type Preflight,
  prepareProject,
  readTrustedRoots,
  repositoryToShare,
  type SharePolicy,
  sharePolicy,
  TRUST_FILENAME,
  validRoot,
} from "../../src/modules/claude-bridge/share";
import { cageFixture } from "../helpers/claude-bridge";

const home = "C:\\Users\\owner";
const settings = `${home}\\.t3\\userdata\\settings.json`;
const trees = `${home}\\.t3\\worktrees`;
const root = "E:\\Develop";
const repo = `${root}\\app`;
const checkout = `${trees}\\app\\feature`;
const admin = `${repo}\\.git\\worktrees\\feature`;
const policy: SharePolicy = {
  roots: [root],
  worktrees: [trees],
  reserved: [`${home}\\.t3host`, `${home}\\.t3\\userdata`, `${home}\\.t3\\scratch`, `${home}\\.claude-cage`],
};

/** An in-memory Windows disk. `links` maps a directory to its real location. */
function disk(extra: Record<string, string> = {}, links: Record<string, string> = {}): HostFiles {
  const content: Record<string, string> = {
    [`${repo}\\.git\\HEAD`]: "ref: refs/heads/main\n",
    [`${repo}\\packages\\web\\index.ts`]: "",
    [`${root}\\notes\\todo.txt`]: "",
    [`${checkout}\\.git`]: "gitdir: E:/Develop/app/.git/worktrees/feature\n",
    [`${admin}\\gitdir`]: `${checkout.replaceAll("\\", "/")}/.git\n`,
    ...extra,
  };
  const files = new Map(Object.entries(content).map(([file, text]) => [file.toLowerCase(), text]));
  return {
    read: (file) => files.get(file.toLowerCase()) ?? null,
    realPath: (dir) => {
      const prefix = `${dir.toLowerCase()}\\`;
      if (![...files.keys()].some((file) => file.startsWith(prefix))) throw Error("ENOENT");
      return links[dir] ?? dir;
    },
  };
}
const projects = (...names: string[]) => names.flatMap(sharedProject);
function reason(run: () => unknown) {
  try {
    run();
  } catch (error) {
    if (error instanceof CageError && error.issue === "project") return error.detail ?? "";
    throw error;
  }
  throw Error("Expected the folder to be refused");
}

beforeEach(() => setHostLanguageForTests("en"));
afterEach(() => setHostLanguageForTests(null));

describe("trusted folders", () => {
  it("rejects drives, the home folder and anything above it", () => {
    for (const dir of [
      "E:\\",
      "C:\\",
      "C:\\Users",
      home,
      "\\\\nas\\code",
      "E:Develop",
      "E:\\a\\..\\b",
      "",
      1,
    ])
      expect(validRoot(dir, home), String(dir)).toBe(false);
    expect(validRoot(root, home)).toBe(true);
    expect(validRoot(`${home}\\source`, home)).toBe(true);
  });

  it("grants nothing without a list and refuses a damaged one", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-trust-"));
    const file = path.join(dir, TRUST_FILENAME);
    try {
      expect(readTrustedRoots(file, home)).toEqual([]);
      fs.writeFileSync(file, JSON.stringify({ roots: [root] }));
      expect(readTrustedRoots(file, home)).toEqual([root]);
      for (const text of [
        "",
        "{",
        "{}",
        '{"roots":"E:\\\\Develop"}',
        JSON.stringify({ roots: [root, "E:\\"] }),
      ]) {
        fs.writeFileSync(file, text);
        expect(reason(() => readTrustedRoots(file, home))).toContain(file);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finds custom T3 worktree folders and protects its own state", () => {
    expect(sharePolicy(`${home}\\.t3host\\claude-native`, settings)).toEqual({ ...policy, roots: [] });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t3host-trust-"));
    const file = path.join(dir, "settings.json");
    try {
      fs.writeFileSync(
        file,
        JSON.stringify({
          worktreesDirectory: "D:/trees",
          previousWorktreesDirectories: ["F:\\old", "D:\\", 3],
        }),
      );
      expect(sharePolicy(path.join(dir, "native"), file).worktrees.slice(1)).toEqual([
        "D:\\trees",
        "F:\\old",
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("edits the list only through real folders", () => {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "t3host-trust-")));
    const code = path.join(dir, "code");
    try {
      fs.mkdirSync(code);
      fs.symlinkSync(code, path.join(dir, "link"), "junction");
      expect(changeTrustedRoots(dir, {}).roots).toEqual([]);
      expect(fs.existsSync(path.join(dir, "claude-native"))).toBe(false);
      expect(changeTrustedRoots(dir, { add: code }).roots).toEqual([code]);
      if (process.platform === "win32")
        expect(changeTrustedRoots(dir, { add: code.toUpperCase() }).roots).toEqual([code]);
      for (const add of [
        path.join(dir, "link"),
        path.join(dir, "missing"),
        os.homedir(),
        path.parse(dir).root,
      ])
        reason(() => changeTrustedRoots(dir, { add }));
      reason(() => changeTrustedRoots(dir, { remove: path.join(dir, "other") }));
      expect(changeTrustedRoots(dir, { remove: code }).roots).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("choosing the repository to share", () => {
  const pick = (cwd: string, shared: string[] = [], p = policy, files = disk()) =>
    repositoryToShare(cwd, projects(...shared), p, files);

  it("picks one repository, never the trusted folder", () => {
    expect(pick(repo)).toBe(repo);
    expect(pick(`${repo}\\packages\\web`)).toBe(repo);
    // Even when the trusted folder is a repository itself.
    const files = disk({ [`${root}\\.git\\HEAD`]: "ref: refs/heads/main\n" });
    expect(reason(() => pick(root, [], policy, files))).toContain("never shared");
    expect(reason(() => pick(`${root}\\notes`, [], policy, files))).toContain("git init");
  });

  it("explains how to allow an untrusted project", () => {
    const text = reason(() => pick(`${repo}\\packages\\web`, [], { ...policy, roots: [] }));
    expect(text).toContain(`t3host claude-trust --add "${root}"`);
    expect(reason(() => pick(repo, [], { ...policy, roots: ["E:\\Dev"] }))).toContain("claude-trust");
    // A repository directly on a drive has no parent that may be trusted.
    const files = disk({ "E:\\solo\\.git\\HEAD": "ref: refs/heads/main\n" });
    expect(reason(() => pick("E:\\solo", [], { ...policy, roots: [] }, files))).not.toContain("claude-trust");
  });

  it("refuses links, missing folders and network paths", () => {
    expect(reason(() => pick(`${root}\\gone`))).toContain("missing");
    expect(reason(() => pick("\\\\nas\\code\\app"))).toContain("local drive");
    const outside = "D:\\private";
    expect(reason(() => pick(repo, [], policy, disk({}, { [repo]: outside })))).toContain("link");
    expect(reason(() => pick(repo, [], policy, disk({}, { [root]: outside })))).toContain("link");
  });

  it("does not hide existing shares or expose T3, T3Host and Cage data", () => {
    expect(reason(() => pick(repo, [`${repo}\\packages\\web`]))).toContain("packages\\web");
    expect(pick(repo, [`${root}\\app-two`])).toBe(repo);
    const profile = `${home}\\dotfiles`;
    const files = disk({ [`${profile}\\.git\\HEAD`]: "ref: refs/heads/main\n" });
    const p = { ...policy, roots: [home] };
    expect(pick(profile, [], p, files)).toBe(profile);
    expect(reason(() => pick(profile, [], { ...p, reserved: [`${profile}\\.t3host`] }, files))).toContain(
      "cannot be shared",
    );
    expect(reason(() => pick(repo, [], { ...policy, reserved: [root] }))).toContain("cannot be shared");
  });

  it("extends a repository's trust to its own T3 worktree only", () => {
    expect(pick(checkout)).toBe(checkout);
    expect(reason(() => pick(checkout, [], { ...policy, roots: [] }))).toContain(`--add "${root}"`);
    // Git's two pointers must agree. The repository itself must be trusted.
    for (const files of [
      disk({ [`${admin}\\gitdir`]: `${trees}\\app\\other\\.git\n` }),
      disk({ [`${checkout}\\.git`]: "gitdir: E:/Develop/app/.git/modules/feature\n" }),
      disk({}, { [admin]: "D:\\private" }),
    ])
      expect(() => pick(checkout, [], policy, files)).toThrow(CageError);
    expect(reason(() => pick(checkout, [], { ...policy, roots: ["D:\\work"] }))).toContain("claude-trust");
    // A trusted folder that is the repository itself is still never shared.
    expect(reason(() => pick(checkout, [], { ...policy, roots: [repo] }))).toContain("never shared");
  });
});

describe("sharing before a chat", () => {
  const chat = [
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
    "--model=claude-opus-5-5",
    "--permission-prompt-tool=stdio",
    "--session-id=uuid-test",
  ];
  const state = (...names: string[]): Admission => ({
    ...cageFixture().inspect(),
    projects: projects(...names),
  });
  function preflight(change: Partial<Preflight> = {}, grants: string[] = []) {
    const open = vi.fn(async (repository: string) => {
      grants.push(repository);
      return repository;
    });
    const inspect = vi.fn(async () => state(...grants));
    const p: Preflight = {
      args: chat,
      cwd: repo,
      threadId: "thread:project:example",
      settings,
      policy: () => policy,
      inspect,
      open,
      signal: new AbortController().signal,
      files: disk(),
      wait: 1,
      ...change,
    };
    return { p, open, inspect, grants };
  }

  it("shares only the current repository and verifies the live list", async () => {
    const { p, open, inspect } = preflight({ cwd: `${repo}\\packages\\web` });
    expect((await prepareProject(state(), p)).projects.map((x) => x.name)).toEqual([repo]);
    expect(open.mock.calls).toEqual([[repo]]);
    expect(inspect).toHaveBeenCalledOnce();
  });

  it("changes nothing when the folder is shared, trust is missing or the launch is not a chat", async () => {
    const never = vi.fn(() => {
      throw Error("The policy must not be read");
    });
    const scratch = `${home}\\.t3\\scratch\\2026-12-25-hello-12345678`;
    const title = ["-p", "--output-format=json", "--json-schema={}", "--tools=", "--permission-mode=dontAsk"];
    for (const [current, change] of [
      [state(root), { policy: never }],
      [state(repo), { cwd: `${repo}\\gone`, policy: never }],
      [state(), { cwd: scratch, policy: never, files: disk({ [`${scratch}\\a`]: "" }) }],
      [state(), { args: ["--version"], policy: never }],
      [state(), { args: title }],
    ] as [Admission, Partial<Preflight>][]) {
      const { p, open } = preflight(change);
      expect(await prepareProject(current, p)).toBe(current);
      expect(open).not.toHaveBeenCalled();
    }
    const { p, open } = preflight({ policy: () => ({ ...policy, roots: [] }) });
    await expect(prepareProject(state(), p)).rejects.toMatchObject({
      issue: "project",
      detail: expect.stringContaining("claude-trust"),
    });
    // An invalid launch must not leave a grant behind.
    const invalid = preflight({ args: [...chat, `--add-dir=${root}`] });
    await expect(prepareProject(state(), invalid.p)).rejects.toMatchObject({ issue: "project" });
    for (const fn of [open, invalid.open]) expect(fn).not.toHaveBeenCalled();
  });

  it("waits for a busy Cage and accepts a share made by a parallel launch", async () => {
    const busy = new CageBusy("project", "busy");
    const retry = preflight();
    retry.open.mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
    expect((await prepareProject(state(), retry.p)).projects).toHaveLength(1);
    expect(retry.open).toHaveBeenCalledTimes(3);
    const stuck = preflight();
    stuck.open.mockRejectedValue(busy);
    await expect(prepareProject(state(), stuck.p)).rejects.toBe(busy);
    expect(stuck.open).toHaveBeenCalledTimes(5);
    const parallel = preflight({}, [repo]);
    parallel.open.mockRejectedValue(new CageError("project", "timeout"));
    expect((await prepareProject(state(), parallel.p)).projects).toHaveLength(1);
    expect(parallel.open).toHaveBeenCalledOnce();
  });

  it("stops on refusals, missing grants, wrong replies and cancellation", async () => {
    const denied = preflight();
    denied.open.mockRejectedValue(new CageError("project", "denied"));
    await expect(prepareProject(state(), denied.p)).rejects.toMatchObject({ detail: "denied" });
    expect(denied.open).toHaveBeenCalledOnce();
    const missing = preflight();
    missing.open.mockImplementation(async (repository) => repository);
    await expect(prepareProject(state(), missing.p)).rejects.toMatchObject({
      detail: expect.stringContaining("does not list"),
    });
    const wrong = preflight();
    wrong.open.mockResolvedValue(root);
    await expect(prepareProject(state(), wrong.p)).rejects.toMatchObject({
      detail: expect.stringContaining("different folder"),
    });
    const abort = new AbortController();
    const cancelled = preflight({ signal: abort.signal });
    cancelled.open.mockImplementation(async (repository) => {
      abort.abort();
      return repository;
    });
    await expect(prepareProject(state(), cancelled.p)).rejects.toMatchObject({ name: "AbortError" });
    expect(cancelled.inspect).not.toHaveBeenCalled();
  });

  it("tells a busy Cage from a refusal without repeating its reply", () => {
    const failure = (error: object) => openFailure(repo, { stdout: JSON.stringify({ error }) });
    const refused = failure({ code: "invalid_request", message: "folder\nnot allowed" });
    expect(refused).not.toBeInstanceOf(CageBusy);
    expect(refused.detail).toContain(`could not share ${repo}`);
    expect(refused.detail).not.toContain("not allowed");
    for (const code of ["state_conflict", "service_busy"]) expect(failure({ code })).toBeInstanceOf(CageBusy);
    expect(failure({ code: "account_locked" }).issue).toBe("locked");
    expect(openFailure(repo, new Error("timeout")).detail).toContain("Share the folder yourself");
    const offline = new CageError("not-installed");
    expect(openFailure(repo, offline)).toBe(offline);
  });
});

describe("telling T3 why a chat was blocked", () => {
  const args = ["--output-format", "stream-json", "--input-format=stream-json", "--session-id=uuid-test"];

  it("only answers streaming chats", () => {
    expect(isChatLaunch(args, "thread:project:example")).toBe(true);
    expect(isChatLaunch(args, undefined)).toBe(false);
    expect(isChatLaunch(["-p", ...args], "thread:project:example")).toBe(false);
    expect(isChatLaunch(["auth", "status", "--json"], "thread:project:example")).toBe(false);
  });

  it("answers setup requests, then ends the prompt with the reason", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const text = blockedText(new CageError("project", "Share it first."));
    for (const message of [
      { type: "control_request", request_id: "1", request: { subtype: "initialize" } },
      {
        type: "control_request",
        request_id: "2",
        request: {
          subtype: "mcp_set_servers",
          servers: { "t3-code": { type: "http", headers: { Authorization: "Bearer secret" } } },
        },
      },
      { type: "user", uuid: "prompt", message: { role: "user", content: "private prompt" } },
      { type: "user", uuid: "later", message: { role: "user", content: "ignored" } },
    ])
      input.write(`${JSON.stringify(message)}\n`);
    await answerBlocked(input, output, args, repo, text);
    const raw = String(output.read());
    expect(raw).not.toMatch(/secret|private prompt/);
    const replies = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(replies.slice(0, 2).map((m) => [m.type, m.response.request_id])).toEqual([
      ["control_response", "1"],
      ["control_response", "2"],
    ]);
    expect(replies).toHaveLength(3);
    expect(replies[2]).toMatchObject({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["Claude · Cage [project] Share it first."],
      session_id: "uuid-test",
      user_message_uuids: ["prompt"],
      total_cost_usd: 0,
    });
  });

  it("gives every failure a next step that T3 does not mistake for a stop", () => {
    for (const language of ["zh", "en"] as const) {
      setHostLanguageForTests(language);
      for (const issue of ["project", "locked", "offline", "no-account", "settings", "timeout"] as const)
        expect(blockedText(new CageError(issue))).not.toMatch(/interrupt|cancel/i);
    }
    expect(blockedText(new CageError("project", "E:\\cancel-flow is not shared"))).toContain(
      "Cage cannot use",
    );
  });
});
