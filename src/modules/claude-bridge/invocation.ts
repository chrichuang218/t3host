import path from "node:path";
import { openStateDbReadOnly } from "../../core/statedb";
import { CageError, type Invocation, isThreadId, type Json, object, type Project } from "./contract";
import { below, belowAnyCase, canonical, directoryPath, hostPath, localPath, physical } from "./host-path";

const delegatedPrefix = "thread:delegated-task:";

// T3 gives shared delegates the parent's worktree but a distinct SDK thread ID.
// Follow only app-owned delegation edges in the pinned desktop's state snapshot.
function delegatedOwner(state: string, cwd: string, threadId: string) {
  try {
    const db = openStateDbReadOnly(hostPath(state).join(state, "statev2.sqlite"));
    try {
      db.exec("BEGIN");
      const parent = db.prepare(`
        SELECT p.thread_id AS owner, json_extract(c.payload_json, '$.worktreePath') AS folder
        FROM orchestration_v2_projection_threads c
        JOIN orchestration_v2_projection_subagents s ON s.child_thread_id = c.thread_id
        JOIN orchestration_v2_projection_threads p ON p.thread_id = s.thread_id
        WHERE c.thread_id = ? AND s.origin = 'app_owned'
          AND c.deleted_at IS NULL AND p.deleted_at IS NULL AND c.project_id = p.project_id
          AND json_extract(c.payload_json, '$.lineage.relationshipToParent') = 'subagent'
          AND json_extract(c.payload_json, '$.lineage.parentThreadId') = p.thread_id
          AND json_extract(c.payload_json, '$.worktreePath') = json_extract(p.payload_json, '$.worktreePath')
      `);
      const seen = new Set<string>();
      let id = threadId;
      while (id.startsWith(delegatedPrefix)) {
        if (seen.has(id)) throw new CageError("project");
        seen.add(id);
        const row = parent.get(id);
        if (
          !isThreadId(row?.owner) ||
          typeof row.folder !== "string" ||
          !localPath(row.folder) ||
          below(physical(row.folder), cwd) !== ""
        )
          throw new CageError("project");
        id = row.owner;
      }
      return id;
    } finally {
      db.close();
    }
  } catch {
    // An unavailable or incompatible projection cannot grant a different thread's directory.
    throw new CageError("project");
  }
}

// ManagedProjectFolders.folderForThread uses the ISO date, up to five words,
// then the short thread id (full id and optional UUID prefix on collision).
function scratchFolder(cwd: string, settings: string, threadId: string, realPath: (file: string) => string) {
  const { basename, dirname, join } = hostPath(settings);
  const state = dirname(settings);
  if (!localPath(settings) || basename(state) !== "userdata" || basename(settings) !== "settings.json")
    return false;
  const root = join(dirname(state), "scratch");
  if (belowAnyCase(root, cwd) === null) return false;
  const folder = below(canonical(root, realPath), canonical(cwd, realPath));
  if (folder === null) throw new CageError("project");
  let owner = threadId;
  if (threadId.startsWith(delegatedPrefix)) {
    canonical(state, realPath);
    owner = delegatedOwner(state, cwd, threadId);
  }
  const id = owner.toLowerCase().replace(/[^a-z0-9]/g, "");
  const date = folder.slice(0, 10);
  const timestamp = Date.parse(date);
  const tail = folder.slice(11);
  const suffixes = [id.slice(-8), id];
  if (/-[a-f0-9]{8}$/.test(tail)) suffixes.push(id + tail.slice(-9));
  if (
    !id ||
    !/^\d{4}-\d{2}-\d{2}-/.test(folder) ||
    !Number.isFinite(timestamp) ||
    new Date(timestamp).toISOString().slice(0, 10) !== date ||
    !suffixes.some((suffix) => {
      if (tail === suffix) return true;
      if (!tail.endsWith("-" + suffix)) return false;
      const words = tail.slice(0, -suffix.length - 1);
      return words.length <= 48 && /^[a-z0-9]+(?:-[a-z0-9]+){0,4}$/.test(words);
    })
  )
    throw new CageError("project");
  return owner;
}

// Match a real path and the spelling supplied to T3 against the SAME share.
// A junction under a shared project cannot opt a different directory into Cage.
export function sharedCwd(
  cwd: string,
  projects: Project[],
  realPath: (file: string) => string = directoryPath,
) {
  if (!localPath(cwd)) throw new CageError("project");
  const matches = projects
    .filter((p) => belowAnyCase(p.name, cwd) !== null)
    .sort((a, b) => b.name.length - a.name.length);
  if (!matches.length) throw new CageError("project");
  const folder = canonical(cwd, realPath);
  for (const match of matches) {
    // Case folding only finds candidates. Two distinct shares may differ by case.
    const sub = below(canonical(match.name, realPath), folder);
    if (sub !== null) return path.posix.join(match.guest, sub.replaceAll(hostPath(cwd).sep, "/"));
  }
  throw new CageError("project");
}

const switches = new Set([
  "-p",
  "--print",
  "--verbose",
  "--include-partial-messages",
  "--include-hook-events",
  "--no-session-persistence",
  "--disable-slash-commands",
  "--allow-dangerously-skip-permissions",
  "--fork-session",
  "--replay-user-messages",
  "--strict-mcp-config",
]);
const values = new Set([
  "--model",
  "--input-format",
  "--output-format",
  "--thinking",
  "--thinking-display",
  "--effort",
  "--max-thinking-tokens",
  "--permission-prompt-tool",
  "--permission-mode",
  "--tools",
  "--allowedTools",
  "--disallowedTools",
  "--allowed-tools",
  "--disallowed-tools",
  "--session-id",
  "--resume",
  "--resume-session-at",
  "--setting-sources",
  "--add-dir",
  "--settings",
  "--json-schema",
  "--max-turns",
  "--max-budget-usd",
]);

function settingsArg(raw: string) {
  let input: Json;
  try {
    input = object(JSON.parse(raw));
  } catch {
    throw new CageError("settings");
  }
  // Keep model options. Never let host settings supply auth, proxy variables,
  // shell hooks, plugins or a path to a settings file in the guest.
  const settings: Json = {};
  // The SDK may opt out of hooks but must not re-enable them against the account's settings.
  if (input.disableAllHooks === true) settings.disableAllHooks = true;
  for (const name of ["showThinkingSummaries", "alwaysThinkingEnabled", "fastMode", "ultracode"]) {
    if (typeof input[name] === "boolean") settings[name] = input[name];
  }
  if (typeof input.autoCompactWindow === "number") settings.autoCompactWindow = input.autoCompactWindow;
  return JSON.stringify(settings);
}

export function invocation(
  args: string[],
  cwd: string,
  threadId: string | undefined,
  projects: Project[],
  settingsFile: string,
  realPath: (file: string) => string = directoryPath,
  openingShare = false,
): Invocation {
  if (args.length === 1 && args[0] === "--version")
    return { mode: "version", args: ["--version"], cwd: null };
  if (args.join(" ") === "auth status --json" || args.join(" ") === "auth status")
    return { mode: "status", args: [], cwd: null };
  const host = hostPath(settingsFile);
  const state = host.dirname(settingsFile);
  const scratch =
    isThreadId(threadId) && localPath(cwd) && scratchFolder(cwd, settingsFile, threadId, realPath);
  const out: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (switches.has(raw)) {
      flags.set(raw, "");
      if (raw !== "--strict-mcp-config") out.push(raw);
      continue;
    }
    const eq = raw.indexOf("=");
    const key = eq < 0 ? raw : raw.slice(0, eq);
    if (!values.has(key)) throw new CageError("command");
    const value = eq < 0 ? args[++i] : raw.slice(eq + 1);
    if (value == null || value.startsWith("-") || value.includes("\0")) throw new CageError("command");
    if (flags.has(key) && key !== "--add-dir" && key !== "--thinking-display") throw new CageError("command");
    flags.set(key, value);
    if (key === "--setting-sources") continue;
    if (key === "--add-dir") {
      // T3 supplies the project and a host-only attachments directory.
      // Neither grant should widen the VM's existing project mounts.
      if (!localPath(value)) throw new CageError("project");
      const dir = physical(value);
      if (below(cwd, dir) === "") {
        // T3 enters a physical cwd on macOS. A link can name an existing
        // share, but must never authorize a new persistent mount.
        if (openingShare) canonical(value, realPath);
      } else if (below(host.join(state, "attachments"), dir) !== "") {
        throw new CageError("project");
      }
      if (scratch) canonical(dir, realPath);
      continue;
    }
    if (key === "--settings") {
      out.push(key, settingsArg(value));
      continue;
    }
    if (key === "--model" && !/^(?:claude-[\w.-]+|opus|sonnet|haiku)(?:\[1m\])?$/i.test(value))
      throw new CageError("command");
    if (["--session-id", "--resume", "--resume-session-at"].includes(key) && !/^[\w-]{1,160}$/.test(value))
      throw new CageError("command");
    if (key === "--permission-prompt-tool" && value !== "stdio") throw new CageError("command");
    if ((key === "--allowedTools" || key === "--allowed-tools") && value === "mcp__t3-code__*") continue;
    out.push(...(eq < 0 ? [key, value] : [raw]));
  }
  out.push("--strict-mcp-config");
  const stream =
    flags.get("--input-format") === "stream-json" && flags.get("--output-format") === "stream-json";
  if (flags.has("-p") || flags.has("--print")) {
    if (
      scratch ||
      !flags.has("--json-schema") ||
      flags.get("--tools") !== "" ||
      flags.get("--permission-mode") !== "dontAsk" ||
      (!stream && flags.get("--output-format") !== "json")
    )
      throw new CageError("command");
    out.push("--setting-sources=");
    if (!flags.has("--no-session-persistence")) out.push("--no-session-persistence");
    const title =
      localPath(cwd) && belowAnyCase(host.join(host.dirname(state), "caches", "claude-title"), cwd) === "";
    if (title) canonical(cwd, realPath);
    return { mode: "text", args: out, cwd: title ? null : sharedCwd(cwd, projects, realPath) };
  }
  if (!stream) throw new CageError("command");
  if (
    flags.has("--no-session-persistence") &&
    !flags.has("--model") &&
    !flags.has("--session-id") &&
    !flags.has("--resume")
  ) {
    out.push("--setting-sources=");
    return { mode: "probe", args: out, cwd: null };
  }
  if (
    !isThreadId(threadId) ||
    !flags.has("--model") ||
    flags.get("--permission-prompt-tool") !== "stdio" ||
    flags.has("--session-id") === flags.has("--resume")
  )
    throw new CageError("command");
  // Only chats inherit the verified guest account's settings. Never load
  // project or local settings from a shared folder.
  out.push("--setting-sources=user");
  if (scratch) return { mode: "chat", args: out, cwd: null, scratchThreadId: scratch, threadId };
  return { mode: "chat", args: out, cwd: sharedCwd(cwd, projects, realPath), threadId };
}
