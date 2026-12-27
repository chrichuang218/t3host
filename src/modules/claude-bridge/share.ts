// Shares one repository on demand, only below folders the user listed with
// `t3host claude-trust`. Without that file nothing here can add a grant.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { tr } from "../../core/i18n";
import { readJsonFile, writeJsonFileAtomic } from "../../core/json-file";
import { type Admission, array, CageError, object, type Project } from "./contract";
import { readCageStatus, sharedProject } from "./guard";
import {
  below,
  belowAnyCase,
  canonical,
  directoryPath,
  hostPath,
  localPath,
  physical,
  quoted,
} from "./host-path";
import { invocation, sharedCwd } from "./invocation";
import { lstatBigIntIfExists, readSafeFile } from "./safe-file";

export const TRUST_FILENAME = "trusted-roots.json";

export interface HostFiles {
  /** Real path of a directory. Throws for links and anything else. */
  realPath: (dir: string) => string;
  /** Contents of a small regular file, or null. */
  read: (file: string) => string | null;
}

export interface SharePolicy {
  roots: string[];
  /** Folders in which T3 creates `<repository>/<branch>` worktrees. */
  worktrees: string[];
  /** Never shared: T3Host, T3 and Cage state, including this policy. */
  reserved: string[];
}

const hostFiles: HostFiles = {
  realPath: directoryPath,
  read(file) {
    try {
      const stat = fs.lstatSync(file);
      return stat.isFile() && stat.size <= 4096 ? fs.readFileSync(file, "utf8") : null;
    } catch {
      return null;
    }
  },
};

const blocked = (zh: string, en: string) => new CageError("project", tr(zh, en));

export function validRoot(dir: unknown, home = os.homedir()): dir is string {
  if (typeof dir !== "string" || dir.length > 1024 || !localPath(dir)) return false;
  const { normalize, dirname } = hostPath(dir);
  return (
    normalize(dir) === dir &&
    dirname(dir) !== dir &&
    // A Mac mounts its other drives here.
    !/^\/volumes(?:\/[^/]+)?$/i.test(dir) &&
    belowAnyCase(dir, home) === null &&
    belowAnyCase(dir, physical(home)) === null
  );
}

export function readTrustedRoots(file: string, home?: string): string[] {
  if (lstatBigIntIfExists(file) === null) return [];
  try {
    const roots = object(JSON.parse(readSafeFile(file, 65536) ?? "")).roots;
    if (Array.isArray(roots) && roots.every((dir) => validRoot(dir, home))) return roots;
  } catch {
    // Handled with every other unusable file below.
  }
  throw blocked(
    `可信根目录配置无法读取，已停止自动共享。请检查或删除 ${file}。`,
    `The trusted folder list is unreadable, so automatic sharing is off. Check or delete ${file}.`,
  );
}

export function sharePolicy(nativeDir: string, settingsFile: string): SharePolicy {
  const { dirname, join } = hostPath(settingsFile);
  const state = dirname(settingsFile);
  const t3 = dirname(state);
  const settings = object(readJsonFile(settingsFile));
  const custom = [settings.worktreesDirectory, ...array(settings.previousWorktreesDirectories)]
    .filter((dir) => typeof dir === "string")
    .map((dir) => dir.replace(/^~(?=[\\/])/, () => os.homedir()))
    .map((dir) =>
      hostPath(dir)
        .normalize(dir)
        .replace(/(?<=.)[\\/]$/, ""),
    )
    .filter((dir) => validRoot(dir));
  const reserved = [dirname(nativeDir), state, join(t3, "scratch"), join(dirname(t3), ".claude-cage")];
  return {
    roots: readTrustedRoots(path.join(nativeDir, TRUST_FILENAME)),
    worktrees: [join(t3, "worktrees"), ...custom].map(physical),
    reserved: [...new Set([...reserved, ...reserved.map(physical)])],
  };
}

const gitPointer = (dir: string, files: HostFiles) =>
  /^gitdir: (.+?)\s*$/.exec(files.read(hostPath(dir).join(dir, ".git")) ?? "")?.[1];
const isRepository = (dir: string, files: HostFiles) =>
  files.read(hostPath(dir).join(dir, ".git", "HEAD")) !== null || gitPointer(dir, files) !== undefined;

function nearestRepository(cwd: string, files: HostFiles, root?: string) {
  const { dirname } = hostPath(cwd);
  for (let dir = cwd; dirname(dir) !== dir && (!root || below(root, dir)); dir = dirname(dir))
    if (isRepository(dir, files)) return dir;
}

// The most specific root wins, so a trusted folder is never shared as a whole.
const trustedRoot = (dir: string, roots: string[]) =>
  roots.filter((root) => below(root, dir) !== null).sort((a, b) => b.length - a.length)[0];

// T3 keeps linked worktrees outside the repository. Both of Git's pointers have
// to agree before a checkout can rely on the trust given to its repository.
function linkedWorktree(cwd: string, worktrees: string[], files: HostFiles) {
  const { basename, dirname, join, resolve, sep } = hostPath(cwd);
  // `<repository>/.git/worktrees/<name>`
  const repositoryOf = (admin: string) => {
    const main = dirname(dirname(dirname(admin)));
    if (below(join(main, ".git", "worktrees"), dirname(admin)) === "") return main;
  };
  for (const parent of worktrees) {
    const [repository, branch] = below(parent, cwd)?.split(sep) ?? [];
    if (!repository || !branch) continue;
    const checkout = join(parent, repository, branch);
    const pointer = gitPointer(checkout, files);
    const admin = pointer && resolve(checkout, pointer);
    if (!admin || !localPath(admin)) continue;
    const owner = repositoryOf(admin);
    if (!owner || !isRepository(owner, files)) continue;
    const back = files.read(join(admin, "gitdir"))?.trim();
    const link = back && resolve(admin, back);
    if (!link || belowAnyCase(link, join(checkout, ".git")) !== "") continue;
    const target = join(canonical(dirname(link), files.realPath), basename(link));
    if (below(target, join(checkout, ".git")) !== "") continue;
    const main = repositoryOf(canonical(admin, files.realPath));
    if (main) return { checkout, main };
  }
}

/** The single repository to share for an unshared `cwd`. Throws with a user-facing reason. */
export function repositoryToShare(
  cwd: string,
  projects: Project[],
  policy: SharePolicy,
  files: HostFiles = hostFiles,
): string {
  if (!localPath(cwd))
    throw blocked(
      "Cage 只能共享本机磁盘上的文件夹。请将项目移到本地磁盘。",
      "Cage can only share folders on a local drive. Move the project to a local drive.",
    );
  let folder: string;
  try {
    folder = canonical(cwd, files.realPath);
  } catch {
    throw blocked(
      `项目文件夹不存在，或路径经过了链接：${cwd}。请在 T3 中改用它的真实路径。`,
      `The project folder is missing or reached through a link: ${cwd}. Use its real path in T3.`,
    );
  }
  const manual = tr("请在 Cage 中手动共享该文件夹", "Share the folder yourself in Cage");
  const root = trustedRoot(folder, policy.roots);
  const linked = root ? undefined : linkedWorktree(folder, policy.worktrees, files);
  const source = linked?.main ?? folder;
  const trusted = root ?? trustedRoot(source, policy.roots);
  if (!trusted) {
    const parent = hostPath(folder).dirname(linked?.main ?? nearestRepository(folder, files) ?? folder);
    const command = `t3host claude-trust --add ${quoted(parent)}`;
    throw validRoot(parent)
      ? blocked(
          `Cage 尚未共享此项目：${cwd}。${manual}，或运行 ${command}，信任上级目录后其中的 Git 仓库会在使用时单独共享。完成后重新发送消息。`,
          `Cage does not share this project yet: ${cwd}. ${manual}, or run ${command} to share Git repositories below that folder one at a time as you use them. Then send the message again.`,
        )
      : blocked(
          `Cage 尚未共享此项目：${cwd}。${manual}，再重新发送消息。`,
          `Cage does not share this project yet: ${cwd}. ${manual}, then send the message again.`,
        );
  }
  const repository = linked
    ? below(trusted, linked.main) && linked.checkout
    : nearestRepository(folder, files, trusted);
  if (!repository)
    throw blocked(
      `${cwd} 不在可信根目录下的 Git 仓库中，不会自动共享。${manual}，或先在项目中运行 git init。可信根目录本身不会被共享。`,
      `${cwd} is not inside a Git repository below a trusted folder, so it is not shared automatically. ${manual}, or run git init in the project first. A trusted folder itself is never shared.`,
    );
  try {
    for (const dir of [trusted, source, repository]) canonical(dir, files.realPath);
  } catch {
    throw blocked(
      `可信根目录或仓库路径经过了链接：${repository}。请改用真实路径。`,
      `The trusted folder or repository is reached through a link: ${repository}. Use the real path.`,
    );
  }
  if (
    policy.reserved.some(
      (dir) => belowAnyCase(dir, repository) !== null || belowAnyCase(repository, dir) !== null,
    )
  )
    throw blocked(
      `${repository} 包含 T3、T3Host 或 Cage 的数据，不能共享。请将项目移到其他文件夹。`,
      `${repository} holds T3, T3Host or Cage data and cannot be shared. Move the project elsewhere.`,
    );
  // Mounting over an existing share would hide it from the sessions using it.
  const nested = projects.find((p) => localPath(p.name) && belowAnyCase(repository, p.name));
  if (nested)
    throw blocked(
      `Cage 已单独共享子文件夹 ${nested.name}，自动共享 ${repository} 会覆盖它。请等相关会话结束后，在 Cage 中移除子文件夹，再重试。`,
      `Cage already shares the subfolder ${nested.name}. Sharing ${repository} would cover it. Once its sessions finish, remove the subfolder in Cage and try again.`,
    );
  return repository;
}

export interface Preflight {
  args: string[];
  cwd: string;
  threadId: string | undefined;
  settings: string;
  policy: () => SharePolicy;
  inspect: () => Promise<Admission>;
  open: (repository: string) => Promise<string>;
  signal: AbortSignal;
  files?: HostFiles;
  wait?: number;
}

/**
 * Runs once per launch, after Cage passed every admission check. Returns the
 * admission to use. The session still resolves its folder against that alone.
 */
export async function prepareProject(state: Admission, p: Preflight): Promise<Admission> {
  const files = p.files ?? hostFiles;
  const resolve = (projects: Project[], openingShare = false) =>
    invocation(p.args, p.cwd, p.threadId, projects, p.settings, files.realPath, openingShare);
  const refused = (projects: Project[]) => {
    try {
      resolve(projects);
    } catch (error) {
      return error;
    }
  };
  const error = refused(state.projects);
  if (!(error instanceof CageError) || error.issue !== "project") return state;
  // No-project folders have their own ownership rules and never become shares.
  // A folder below an existing share failed for another reason than a grant.
  const { dirname, join } = hostPath(p.settings);
  const scratch = join(dirname(dirname(p.settings)), "scratch");
  if (belowAnyCase(scratch, p.cwd) !== null) return state;
  for (const { name } of state.projects) {
    if (!localPath(name) || belowAnyCase(name, p.cwd) === null) continue;
    if (below(name, p.cwd) !== null || below(canonical(name, files.realPath), p.cwd) !== null) return state;
  }

  const repository = repositoryToShare(p.cwd, state.projects, p.policy(), files);
  // Check the whole launch as if the folder were shared, before changing
  // anything. Title and commit message requests must not widen access.
  const expected = resolve([...state.projects, ...sharedProject(repository)], true);
  if (expected.mode !== "chat") return state;

  for (let attempt = 1; ; attempt++) {
    p.signal.throwIfAborted();
    if (attempt > 1) {
      const fresh = await p.inspect();
      if (!refused(fresh.projects)) return fresh;
      if (repositoryToShare(p.cwd, fresh.projects, p.policy(), files) !== repository)
        throw new CageError("changed");
    }
    let failure: unknown;
    try {
      const opened = await p.open(repository);
      if (belowAnyCase(opened, repository) !== "")
        failure = blocked(
          `Cage 返回的共享路径与 ${repository} 不一致。请在 Cage 的项目列表中核对。`,
          `Cage reported a different folder than ${repository}. Check the project list in Cage.`,
        );
    } catch (error) {
      failure = error;
    }
    p.signal.throwIfAborted();
    // Trust the live grant list, not the reply. A parallel launch may also have
    // shared the folder first, or the reply may have been lost.
    const current = await p.inspect();
    const missing = refused(current.projects);
    if (!missing) return current;
    if (!failure)
      throw blocked(
        `Cage 已接受共享请求，但项目列表中没有 ${repository}。请在 Cage 中核对后重试。`,
        `Cage accepted the request but does not list ${repository}. Check it in Cage and try again.`,
      );
    if (!(failure instanceof CageBusy) || attempt >= 5) throw failure;
    await delay(p.wait ?? 1500, undefined, { signal: p.signal });
  }
}

/** Cage was handling another operation. Nothing was changed. */
export class CageBusy extends CageError {}

export function openFailure(repository: string, error: unknown): CageError {
  if (error instanceof CageError) return error;
  let reply: unknown;
  try {
    // Cage prints its JSON reply before exiting with an error code.
    reply = JSON.parse(String(object(error).stdout));
  } catch {
    // A timeout or a missing program leaves no reply.
  }
  const { code } = object(object(reply).error);
  if (code === "account_locked") return new CageError("locked");
  const text = tr(
    `Cage 未能共享 ${repository}。请在 Cage 中手动共享该文件夹后重试。`,
    `Cage could not share ${repository}. Share the folder yourself in Cage, then try again.`,
  );
  return code === "state_conflict" || code === "service_busy"
    ? new CageBusy("project", text)
    : new CageError("project", text);
}

export function changeTrustedRoots(dataDir: string, change: { add?: string | null; remove?: string | null }) {
  const file = path.join(dataDir, "claude-native", TRUST_FILENAME);
  let roots = readTrustedRoots(file);
  if (change.add) {
    let dir = path.resolve(change.add);
    if (!validRoot(dir))
      throw blocked(
        "请选择存放仓库的具体文件夹，不要使用磁盘根目录、主目录或其上级目录。",
        "Choose the folder that holds your repositories, not a drive root, your home folder or a parent of it.",
      );
    try {
      dir = canonical(dir);
    } catch {
      const real = physical(dir);
      const instead = real === dir ? "" : tr(`。请改用 ${real}`, `. Use ${real} instead`);
      throw blocked(
        `文件夹不存在，或路径经过了链接：${dir}${instead}`,
        `The folder is missing or reached through a link: ${dir}${instead}`,
      );
    }
    if (!roots.some((root) => below(root, dir) === "")) roots = [...roots, dir];
  }
  if (change.remove) {
    const dir = path.resolve(change.remove);
    // A deleted root can still be revoked by its exact name. For alternate
    // spellings, use the volume's actual name without following a different link.
    const target = roots.includes(dir) ? dir : physical(dir);
    const kept = roots.filter((root) => belowAnyCase(root, dir) !== "" || below(root, target) !== "");
    if (kept.length === roots.length)
      throw blocked(`不在可信列表中：${dir}`, `Not in the trusted list: ${dir}`);
    roots = kept;
  }
  if (change.add || change.remove) writeJsonFileAtomic(file, { roots });
  return { file, roots };
}

/** Read-only preview of what a chat in this folder would do. */
export async function previewShare(dataDir: string, dir: string) {
  const folder = physical(dir);
  const projects = array((await readCageStatus("status")).projects).flatMap(sharedProject);
  try {
    return { folder, result: "shared", guest: sharedCwd(folder, projects) };
  } catch {
    // Not covered by an existing share.
  }
  const settings = path.join(os.homedir(), ".t3", "userdata", "settings.json");
  try {
    const policy = sharePolicy(path.join(dataDir, "claude-native"), settings);
    return { folder, result: "would-share", repository: repositoryToShare(dir, projects, policy) };
  } catch (error) {
    if (!(error instanceof CageError)) throw error;
    return { folder, result: "blocked", reason: error.detail ?? error.issue };
  }
}
