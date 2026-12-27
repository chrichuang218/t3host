import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostLanguageForTests } from "../../src/core/i18n";
import { CageError, type Invocation } from "../../src/modules/claude-bridge/contract";
import { checkProviders, sharedProject } from "../../src/modules/claude-bridge/guard";
import { below, belowAnyCase, localPath, physical } from "../../src/modules/claude-bridge/host-path";
import { CageImageCache } from "../../src/modules/claude-bridge/image-cache";
import { providerSettings } from "../../src/modules/claude-bridge/install";
import { invocation, sharedCwd } from "../../src/modules/claude-bridge/invocation";
import { sdkInput, sdkOutput } from "../../src/modules/claude-bridge/sdk";
import {
  changeTrustedRoots,
  type HostFiles,
  prepareProject,
  repositoryToShare,
  type SharePolicy,
  sharePolicy,
  validRoot,
} from "../../src/modules/claude-bridge/share";
import { cageFixture } from "../helpers/claude-bridge";

const home = "/Users/owner";
const settings = `${home}/.t3/userdata/settings.json`;
const root = `${home}/Code`;
const repo = `${root}/app`;
const chat = (cwd: string) => [
  "--output-format=stream-json",
  "--input-format=stream-json",
  "--model=claude-opus-5-5",
  "--permission-prompt-tool=stdio",
  "--session-id=uuid-test",
  `--add-dir=${cwd}`,
  `--add-dir=${home}/.t3/userdata/attachments`,
];
const projects = (...names: string[]) => names.flatMap(sharedProject);

/** A Mac volume. `strict` tells names apart by case, as some external drives do. */
function volume(names: string[], strict = false) {
  const key = (file: string) => (strict ? file : file.normalize("NFC").toLowerCase());
  const known = new Map<string, string>();
  for (const name of names)
    for (let dir = name; dir !== "/"; dir = path.posix.dirname(dir)) known.set(key(dir), dir);
  return (file: string) => {
    const real = known.get(key(file));
    if (!real) throw Error("ENOENT");
    return real;
  };
}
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

describe("Mac folder names", () => {
  it("accepts plain local folders only", () => {
    for (const file of [repo, "/Volumes/Work/项目", "/private/tmp/a b", `${root}/C:\\odd`, `${root}/dots...`])
      expect(localPath(file), file).toBe(true);
    for (const file of [
      "/",
      `${repo}/`,
      `${root}//app`,
      `${root}/../other`,
      `${root}/./app`,
      `${root}/a\nb`,
      "relative",
      "~/Code",
      "\\\\nas\\code",
      // The data volume repeats every user folder under this name.
      "/System/Volumes/Data/Users/owner",
      "/system/volumes/data/Users/owner",
    ])
      expect(localPath(file), file).toBe(false);
  });

  it("never relates folders of different platforms", () => {
    expect(below(root, repo)).toBe("app");
    expect(below(repo, repo)).toBe("");
    for (const [parent, file] of [
      [repo, root],
      [root, `${root}-old/app`],
      ["C:\\Users", repo],
      [root, "C:\\Users"],
      ["relative", repo],
    ])
      expect(belowAnyCase(parent, file), parent).toBeNull();
    expect(below(root, repo.toLowerCase())).toBeNull();
    expect(belowAnyCase(root, repo.toLowerCase())).toBe("app");
  });

  it("registers a launcher without the Windows extension", () => {
    const dir = `${home}/.t3host/claude-native/abc`;
    const provider = providerSettings(dir);
    expect(provider.config).toEqual({
      binaryPath: `${dir}/t3host-claude`,
      homePath: `${dir}/desktop-config`,
    });
    const data = { providerInstances: { claudeAgent: { enabled: false }, "claude-cage": provider } };
    expect(() => checkProviders(data, dir)).not.toThrow();
    provider.config.binaryPath += ".exe";
    expect(() => checkProviders(data, dir)).toThrow("settings");
  });
});

describe("Mac chats", () => {
  const threadId = "thread:a:0123456789abcdef";
  const start = (cwd: string, shared: string[], realPath: (file: string) => string, args = chat(cwd)) =>
    invocation(args, cwd, threadId, projects(...shared), settings, realPath);

  it("keeps a shared project's own path in the guest", () => {
    const disk = volume([`${repo}/src/设置`]);
    const opts = start(`${repo}/src/设置`, [repo], disk);
    expect(opts).toMatchObject({ mode: "chat", cwd: `${repo}/src/设置`, threadId });
    expect(opts.args.join(" ")).not.toMatch(/add-dir|attachments/);
    for (const extra of [`--add-dir=${root}`, "--add-dir=/etc", `--add-dir=${repo}/../other`])
      expect(() => start(repo, [repo], disk, [...chat(repo), extra])).toThrow("project");
  });

  it("enters the share under the name Cage mounted, whatever its case or Unicode form", () => {
    const disk = volume([`${root}/Café/src`]);
    const cwd = `${root}/Café/src`;
    for (const name of [`${home}/code/café`, `${root}/Café`.normalize("NFD")])
      expect(sharedCwd(cwd, projects(name), disk)).toBe(`${name}/src`);
  });

  it("tells folders apart that differ only in case where the volume does", () => {
    const disk = volume(["/Volumes/Work/App/src", "/Volumes/Work/app/src"], true);
    expect(sharedCwd("/Volumes/Work/App/src", projects("/Volumes/Work/App"), disk)).toBe(
      "/Volumes/Work/App/src",
    );
    expect(() => sharedCwd("/Volumes/Work/app/src", projects("/Volumes/Work/App"), disk)).toThrow("project");
    const both = projects("/Volumes/Work/App", "/Volumes/Work/app");
    expect(sharedCwd("/Volumes/Work/app/src", both, disk)).toBe("/Volumes/Work/app/src");
    expect(sharedCwd("/Volumes/Work/App/src", both.reverse(), disk)).toBe("/Volumes/Work/App/src");
  });

  it("refuses folders outside a share, replaced shares and missing ones", () => {
    const disk = volume([`${repo}/src`, `${root}/app-two`, "/private/secret"]);
    for (const cwd of [root, `${root}/app-two`, `${root}/gone`, "/private/secret", "/"])
      expect(() => sharedCwd(cwd, projects(repo), disk), cwd).toThrow("project");
    const replaced = (file: string) => (file === repo ? "/private/secret" : disk(file));
    expect(() => sharedCwd(`${repo}/src`, projects(repo), replaced)).toThrow("project");
  });

  it("recognizes only this thread's folder of a chat without a project", () => {
    const scratch = `${home}/.t3/scratch`;
    const own = `${scratch}/2026-12-13-hello-89abcdef`;
    const disk = volume([
      own,
      `${scratch}/2026-12-13-hello-12345678`,
      `${own}/child`,
      `${home}/.t3/userdata/attachments`,
    ]);
    const opts = start(own, [], disk);
    expect(opts).toMatchObject({ mode: "chat", cwd: null, scratchThreadId: threadId });
    expect(JSON.stringify(opts)).not.toMatch(/Users|attachments|hello/);
    for (const cwd of [scratch, `${scratch}/2026-12-13-hello-12345678`, `${own}/child`])
      expect(() => start(cwd, [scratch], disk), cwd).toThrow("project");
    const linked = (file: string) => (file === scratch ? "/private/secret" : disk(file));
    expect(() => start(own, [], linked)).toThrow("project");
  });

  it("runs title requests without a project", () => {
    const cwd = `${home}/.t3/caches/claude-title`;
    const args = ["-p", "--json-schema={}", "--tools=", "--permission-mode=dontAsk", "--output-format=json"];
    const title = (dir: string) =>
      invocation(args, dir, undefined, [], settings, volume([cwd, "/private/tmp/claude-title"]));
    expect(title(cwd)).toMatchObject({ mode: "text", cwd: null });
    expect(() => title("/private/tmp/claude-title")).toThrow("project");
  });

  // Previews are stored through the native path functions.
  const unix = it.skipIf(process.platform === "win32");
  unix("leaves shared paths alone in tool calls and keeps host folders out of scratch chats", async () => {
    const launch: Invocation = { mode: "chat", cwd: repo, threadId, args: [] };
    const cache = new CageImageCache("/Users/owner/.t3host/claude-native/image-cache", threadId, repo);
    const read = (file_path: string) =>
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: file_path, name: "Read", input: { file_path } }] },
      });
    // T3 opens project images itself. An image of another share is previewed like any guest file.
    expect(await sdkOutput(read(`${repo}/a.png`), repo, repo, cache)).toBe(read(`${repo}/a.png`));
    const preview = JSON.parse(await sdkOutput(read(`${root}/other/a.png`), repo, repo, cache));
    const shown = preview.message.content[0].input.file_path;
    expect(shown).toContain("/image-cache/");
    // A share mounted under another spelling is still translated both ways.
    const guest = `${home}/code/app`;
    const mapped = JSON.parse(await sdkOutput(read(`${guest}/a.ts`), guest, repo));
    expect(mapped.message.content[0].input.file_path).toBe(`${repo}/a.ts`);

    const reply = (file_path: string) =>
      JSON.stringify({ type: "control_response", response: { response: { updatedInput: { file_path } } } });
    const answer = (file: string, opts: Invocation, cwd: string) =>
      sdkInput(reply(file), opts, cwd, cache).input;
    expect(answer(`${repo}/a.ts`, launch, repo)).toBe(reply(`${repo}/a.ts`));
    expect(
      JSON.parse(answer(`${repo}/a.ts`, { ...launch, cwd: guest }, repo)!).response.response.updatedInput,
    ).toEqual({
      file_path: `${guest}/a.ts`,
    });
    const scratch = `${home}/.t3/scratch/2026-12-13-hello-89abcdef`;
    const none: Invocation = { ...launch, cwd: null, scratchThreadId: threadId };
    for (const file of [`${repo}/a.ts`, "/home/guest/a.ts"])
      expect(answer(file, none, scratch)).toBe(reply(file));
    for (const file of [`${scratch}/a.ts`, shown])
      expect(() => answer(file, none, scratch)).toThrow("protocol");
  });
});

describe("sharing repositories on a Mac", () => {
  const trees = `${home}/.t3/worktrees`;
  const checkout = `${trees}/app/feature`;
  const admin = `${repo}/.git/worktrees/feature`;
  const policy: SharePolicy = {
    roots: [root],
    worktrees: [trees],
    reserved: [`${home}/.t3host`, `${home}/.t3/userdata`, `${home}/.t3/scratch`, `${home}/.claude-cage`],
  };
  function disk(extra: Record<string, string> = {}, strict = false): HostFiles {
    const files: Record<string, string> = {
      [`${repo}/.git/HEAD`]: "ref: refs/heads/main\n",
      [`${repo}/src/index.ts`]: "",
      [`${checkout}/.git`]: `gitdir: ${admin}\n`,
      [`${admin}/gitdir`]: `${checkout}/.git\n`,
      ...extra,
    };
    return { read: (file) => files[file] ?? null, realPath: volume(Object.keys(files), strict) };
  }
  const pick = (cwd: string, p = policy, files = disk(), shared: string[] = []) =>
    repositoryToShare(cwd, projects(...shared), p, files);

  it("trusts neither drives nor the home folder, under any name", () => {
    for (const dir of [
      "/",
      "/Users",
      "/users/OWNER",
      home,
      "/Volumes",
      "/Volumes/Work",
      "/System/Volumes/Data/Users",
      "/System/Volumes/Data/Users/owner/Code",
      `${root}/`,
    ])
      expect(validRoot(dir, home), dir).toBe(false);
    for (const dir of [root, "/Volumes/Work/code", "/private/tmp/work"])
      expect(validRoot(dir, home), dir).toBe(true);
  });

  it("picks one trusted repository or its own worktree", () => {
    expect(pick(`${repo}/src`)).toBe(repo);
    expect(pick(checkout)).toBe(checkout);
    // `git worktree add --relative-paths`
    const relative = disk({
      [`${checkout}/.git`]: "gitdir: ../../../../Code/app/.git/worktrees/feature\n",
      [`${admin}/gitdir`]: "../../../../../.t3/worktrees/app/feature/.git\n",
    });
    expect(pick(checkout, policy, relative)).toBe(checkout);
    expect(reason(() => pick(root))).toContain("never shared");
    const other = disk({ [`${admin}/gitdir`]: `${trees}/app/other/.git\n` });
    expect(reason(() => pick(checkout, policy, other))).toContain("claude-trust");
  });

  it("requires Git's actual admin directory and .git file on a case-sensitive volume", () => {
    const wrongFile = disk({ [`${admin}/gitdir`]: `${checkout}/.GIT\n` }, true);
    expect(() => pick(checkout, policy, wrongFile)).toThrow("project");
    for (const other of [admin.replace(".git", ".GIT"), admin.replace("worktrees", "WORKTREES")]) {
      const wrongAdmin = disk(
        { [`${checkout}/.git`]: `gitdir: ${other}\n`, [`${other}/gitdir`]: `${checkout}/.git\n` },
        true,
      );
      expect(() => pick(checkout, policy, wrongAdmin)).toThrow("project");
    }
  });

  it("suggests a command that is safe to paste", () => {
    const odd = `${home}/it's $(whoami)/app`;
    const text = reason(() => pick(odd, policy, disk({ [`${odd}/.git/HEAD`]: "ref" })));
    expect(text).toContain(`claude-trust --add '${home}/it'\\''s $(whoami)'`);
  });

  it("does not extend trust to a folder that differs in case on a strict volume", () => {
    const files = disk(
      { "/Volumes/W/Trusted/a/.git/HEAD": "ref", "/Volumes/W/trusted/b/.git/HEAD": "ref" },
      true,
    );
    const p = { ...policy, roots: ["/Volumes/W/Trusted"] };
    expect(pick("/Volumes/W/Trusted/a", p, files)).toBe("/Volumes/W/Trusted/a");
    expect(reason(() => pick("/Volumes/W/trusted/b", p, files))).toContain("claude-trust");
  });

  it("can share a second trusted repository with a distinct on-disk name", async () => {
    const other = `${root}/App`;
    const files = disk({ [`${other}/.git/HEAD`]: "ref" }, true);
    const state = { ...cageFixture().inspect(), projects: projects(other) };
    const granted = { ...state, projects: projects(other, repo) };
    const open = vi.fn(async (dir: string) => dir);
    const current = await prepareProject(state, {
      cwd: repo,
      args: chat(repo),
      threadId: "thread:example",
      settings,
      policy: () => policy,
      inspect: async () => granted,
      open,
      files,
      signal: new AbortController().signal,
    });
    expect(open.mock.calls).toEqual([[repo]]);
    expect(current).toBe(granted);
  });

  it("keeps app data and existing shares out of reach in any spelling", () => {
    const dotfiles = `${home}/dotfiles`;
    const files = disk({ [`${dotfiles}/.git/HEAD`]: "ref" });
    const p = { ...policy, roots: [home] };
    expect(pick(dotfiles, p, files)).toBe(dotfiles);
    for (const reserved of [`${home}/Dotfiles/.t3host`, dotfiles.toUpperCase(), home])
      expect(reason(() => pick(dotfiles, { ...p, reserved: [reserved] }, files))).toContain(
        "cannot be shared",
      );
    expect(reason(() => pick(repo, policy, disk(), [`${repo.toLowerCase()}/src`]))).toContain(
      "already shares",
    );
  });

  it("derives T3's folders from the pinned settings", () => {
    expect(sharePolicy(`${home}/.t3host/claude-native`, settings)).toEqual({ ...policy, roots: [] });
  });
});

describe.skipIf(process.platform === "win32")("real folders and links", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "t3host-mac-")));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("accepts links to existing shares without using them for new grants", async () => {
    const real = path.join(dir, "code", "real");
    const link = path.join(dir, "link");
    fs.mkdirSync(path.join(real, ".git"), { recursive: true });
    fs.writeFileSync(path.join(real, ".git/HEAD"), "ref: refs/heads/main\n");
    fs.symlinkSync(real, link);
    const state = { ...cageFixture().inspect(), projects: [] };
    const open = vi.fn(async () => real);
    const p = {
      args: [...chat(link), "--add-dir", link],
      cwd: real,
      settings,
      threadId: "thread:example",
      policy: () => ({ roots: [path.dirname(real)], worktrees: [], reserved: [] }),
      open,
      inspect: async () => state,
      signal: new AbortController().signal,
    };
    expect(invocation(p.args, real, p.threadId, projects(real), settings).cwd).toBe(real);
    await expect(prepareProject(state, p)).rejects.toThrow("project");
    expect(open).not.toHaveBeenCalled();
    expect(physical(path.join(dir, "missing"))).toBe(path.join(dir, "missing"));
  });

  it("accepts the launcher when T3Host's data folder is a link", () => {
    const real = path.join(dir, "real");
    const link = path.join(dir, "link");
    fs.mkdirSync(path.join(real, "desktop-config"), { recursive: true });
    fs.writeFileSync(path.join(real, "t3host-claude"), "");
    fs.symlinkSync(real, link);
    const data = {
      providerInstances: { claudeAgent: { enabled: false }, "claude-cage": providerSettings(link) },
    };
    expect(() => checkProviders(data, real)).not.toThrow();
    expect(() => checkProviders(data, dir)).toThrow("settings");
  });

  it("names the real folder when a trusted one is a link", () => {
    const code = path.join(dir, "code");
    const link = path.join(dir, "link");
    fs.mkdirSync(code);
    fs.symlinkSync(code, link);
    expect(reason(() => changeTrustedRoots(dir, { add: link }))).toContain(`Use ${code} instead`);
    expect(changeTrustedRoots(dir, { add: code }).roots).toEqual([code]);
    expect(changeTrustedRoots(dir, { add: code }).roots).toEqual([code]);
    fs.rmdirSync(code);
    expect(changeTrustedRoots(dir, { remove: code }).roots).toEqual([]);
  });

  it("revokes only the requested root when two names differ in case", () => {
    const first = path.join(dir, "Code");
    const second = path.join(dir, "code");
    fs.mkdirSync(first);
    if (fs.existsSync(second)) {
      changeTrustedRoots(dir, { add: second });
      expect(changeTrustedRoots(dir, { remove: second }).roots).toEqual([]);
      return;
    }
    fs.mkdirSync(second);
    changeTrustedRoots(dir, { add: first });
    expect(changeTrustedRoots(dir, { add: second }).roots).toEqual([first, second]);
    expect(changeTrustedRoots(dir, { remove: first }).roots).toEqual([second]);
  });

  it("protects T3's data when ~/.t3 lives on another drive", () => {
    vi.stubEnv("HOME", path.join(dir, "home"));
    const t3 = path.join(dir, "drive", "t3");
    fs.mkdirSync(path.join(t3, "userdata"), { recursive: true });
    fs.mkdirSync(path.join(t3, "worktrees"));
    fs.mkdirSync(path.join(dir, "home"));
    fs.symlinkSync(t3, path.join(dir, "home", ".t3"));
    fs.writeFileSync(
      path.join(t3, "userdata/settings.json"),
      JSON.stringify({ worktreesDirectory: "~/trees/", previousWorktreesDirectories: ["relative", "/"] }),
    );
    const found = sharePolicy(
      path.join(dir, "home/.t3host/claude-native"),
      path.join(dir, "home/.t3/userdata/settings.json"),
    );
    expect(found.worktrees).toEqual([path.join(t3, "worktrees"), path.join(dir, "home/trees")]);
    expect(found.reserved).toContain(path.join(t3, "userdata"));
    expect(found.reserved).toContain(path.join(dir, "home/.claude-cage"));
  });

  it("refuses the physical home and its parents when HOME is a link", () => {
    const home = path.join(dir, "drive", "home");
    fs.mkdirSync(home, { recursive: true });
    const link = path.join(dir, "link");
    fs.symlinkSync(home, link);
    vi.stubEnv("HOME", link);
    expect(validRoot(home)).toBe(false);
    expect(validRoot(path.dirname(home))).toBe(false);
  });

  it("does not treat a linked ancestor as an alternate spelling of a trusted directory", () => {
    const actual = path.join(dir, "Code");
    const alias = path.join(dir, "code");
    fs.mkdirSync(path.join(actual, "apps"), { recursive: true });
    if (fs.existsSync(alias)) return;
    fs.symlinkSync(actual, alias);
    expect(() => changeTrustedRoots(dir, { add: path.join(alias, "apps") })).toThrow("project");
  });

  it.runIf(process.platform === "darwin")("uses the name on disk on a real Mac volume", () => {
    const real = path.join(dir, "Code", "App");
    fs.mkdirSync(real, { recursive: true });
    const typed = path.join(dir, "code", "app");
    if (!fs.existsSync(typed)) return; // A volume that tells case apart.
    expect(physical(typed)).toBe(real);
    expect(sharedCwd(real, projects(typed))).toBe(typed);
    expect(changeTrustedRoots(dir, { add: path.dirname(typed) }).roots).toEqual([path.dirname(real)]);
    expect(physical("/tmp")).toBe("/private/tmp");
  });
});
