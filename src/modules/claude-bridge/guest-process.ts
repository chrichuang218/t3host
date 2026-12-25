import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { CageError, isThreadId, object, type Start, validHash, validId } from "./contract";

const execute = promisify(execFile);

export function matchesAccount(value: unknown, directory: string, expected: string) {
  const data = object(value);
  const org = data.orgId || data.orgName || "";
  return (
    data.loggedIn === true &&
    data.authMethod === "claude.ai" &&
    data.apiProvider === "firstParty" &&
    data.configDirectory === directory &&
    typeof data.email === "string" &&
    !!data.email.trim() &&
    typeof org === "string" &&
    createHash("sha256")
      .update(data.email.trim().toLowerCase() + "\n" + org.trim())
      .digest("hex") === expected
  );
}

export function stopGroup(child: ChildProcess) {
  const pid = child.pid;
  if (!pid) return;
  const signal = (s: NodeJS.Signals | 0) => {
    try {
      process.kill(-pid, s);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") process.exitCode = 1;
      return false;
    }
  };
  if (!signal("SIGTERM")) return;
  const until = performance.now() + 1800;
  const reap = setInterval(() => {
    if (!signal(0)) clearInterval(reap);
    else if (performance.now() >= until) {
      signal("SIGKILL");
      clearInterval(reap);
    }
  }, 80);
}

// The owner and its shared delegates reuse files across turns. Guest tools
// still have the guest user's access to existing shares.
export function scratchDirectory(home: string, threadId: string) {
  const name = createHash("sha256").update(threadId).digest("hex");
  let dir = path.join(home, ".local", "share");
  try {
    const owner = fs.statSync(home);
    if (fs.realpathSync.native(dir) !== dir || fs.statSync(dir).dev !== owner.dev)
      throw new CageError("project");
    for (const part of ["t3host-cage", "scratch", name]) {
      dir = path.join(dir, part);
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir, { mode: 0o700 });
      const stat = fs.lstatSync(dir);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        stat.dev !== owner.dev ||
        stat.uid !== owner.uid ||
        (process.platform === "linux" && (stat.mode & 0o777) !== 0o700) ||
        fs.realpathSync.native(dir) !== dir
      )
        throw new CageError("project");
    }
    return dir;
  } catch {
    // Never include the guest home or a path supplied by the caller in errors.
    throw new CageError("project");
  }
}

export async function launchClaude(start: Start, signal: AbortSignal, authorized: () => boolean) {
  const home = os.homedir();
  if (!validId(start.profile) || !validHash(start.subject) || !Array.isArray(start.args))
    throw new CageError("identity");
  const root = path.join(home, ".local/share/workbench/claude-accounts", start.profile, "config");
  const cli = path.join(home, ".local/bin/claude");
  if (
    start.scratchThreadId !== undefined &&
    (start.mode !== "chat" ||
      start.cwd !== null ||
      !isThreadId(start.threadId) ||
      !isThreadId(start.scratchThreadId))
  )
    throw new CageError("project");
  const cwd = start.scratchThreadId
    ? scratchDirectory(home, start.scratchThreadId)
    : (start.cwd ?? path.join(home, ".local/share/t3host-cage/probe"));
  if (!start.cwd && !start.scratchThreadId) fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  if (!path.isAbsolute(cwd) || cwd === "/" || fs.realpathSync(cwd) !== cwd || !fs.statSync(cwd).isDirectory())
    throw new CageError("project");
  if (fs.realpathSync(root) !== root) throw new CageError("identity");
  fs.accessSync(cli, fs.constants.X_OK);
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
    SHELL: "/bin/bash",
    LANG: process.env.LANG || "C.UTF-8",
    TZ: process.env.TZ,
    PATH: path.join(home, ".local/bin") + ":/usr/local/bin:/usr/bin:/bin",
    CLAUDE_CONFIG_DIR: root,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_ENTRYPOINT: "t3-code",
  };
  if (start.mode === "chat") {
    if ((!start.cwd && !start.scratchThreadId) || !isThreadId(start.threadId)) throw new CageError("project");
    env.T3CODE_THREAD_ID = start.threadId;
    env.CLAUDE_CODE_TASK_LIST_ID =
      start.threadId.length <= 128 && /^[\w.-]+$/.test(start.threadId)
        ? start.threadId
        : "t3-" + createHash("sha256").update(start.threadId).digest("hex").slice(0, 32);
  }
  if (start.mode !== "version") {
    try {
      const { stdout } = await execute(cli, ["auth", "status", "--json"], {
        cwd,
        env,
        signal,
        timeout: 13000,
        maxBuffer: 65536,
        encoding: "utf8",
      });
      if (!matchesAccount(JSON.parse(stdout), root, start.subject)) throw new CageError("identity");
    } catch {
      throw new CageError("identity");
    }
  }
  signal.throwIfAborted();
  if (!authorized()) throw new CageError("offline");
  if (start.mode === "status") {
    // The host only needs sign-in state, not the guest account's profile data.
    process.stdout.write('{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}\n');
    return;
  }
  const child = spawn(cli, start.args, { cwd, env, stdio: ["pipe", "pipe", "ignore"], detached: true });
  return child;
}
