// Discovers installed skills and the T3 Code state database location.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pluginDisplayName, type SkillSource, sourceRank } from "../shared/sources";
import type { InstalledSkill, SkillEvent } from "../shared/types";
import { parseCodexPlugins } from "./codex-config";
import type { AliasMap } from "./extract";
import { parseFrontmatter, type SkillFrontmatter } from "./frontmatter";
import type { ProjectWorkspace } from "./statedb";

export interface SkillRoot {
  dir: string;
  label?: string;
  /** Defaults to `personal`. */
  source?: SkillSource;
  /** `plugin@marketplace` when the root belongs to a plugin. */
  plugin?: string | null;
}

/** Codex marketplaces that ship with the Codex app itself rather than being installed by the user. */
export const CODEX_SYSTEM_MARKETPLACES: ReadonlySet<string> = new Set([
  "openai-bundled",
  "openai-primary-runtime",
]);

/** Front matter lives at the top; long descriptions need more than a couple of KB. */
function safeReadHead(filePath: string, maxBytes = 16 * 1024): string {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function readFrontmatter(filePath: string): SkillFrontmatter | null {
  try {
    if (!fs.statSync(filePath).isFile()) return null;
  } catch {
    return null;
  }
  return parseFrontmatter(safeReadHead(filePath));
}

/** Candidate locations of T3 Code's `statev2.sqlite`, most specific first. */
export { resolveStateDbPath, stateDbCandidates } from "../../../core/statedb";

interface MutableSkill {
  name: string;
  dirName: string;
  description: string;
  source: SkillSource;
  plugin: string | null;
  installedIn: Set<string>;
  paths: string[];
}

function scanSkillRoot(
  rootDir: string,
  sourceLabel: string,
  source: SkillSource,
  plugin: string | null,
  skillsByName: Map<string, MutableSkill>,
  aliasToCanonical: AliasMap,
): void {
  if (!rootDir || !fs.existsSync(rootDir)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.name === ".system") {
      scanSkillRoot(full, `${sourceLabel}/.system`, "system", null, skillsByName, aliasToCanonical);
      continue;
    }
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(full).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;

    const skillMd = path.join(full, "SKILL.md");
    const fm = readFrontmatter(skillMd);
    if (!fm) continue;
    const dirName = entry.name;
    const canonical = (fm.name || dirName).trim();

    aliasToCanonical.set(dirName.toLowerCase(), canonical);
    aliasToCanonical.set(canonical.toLowerCase(), canonical);
    if (dirName.includes("_")) aliasToCanonical.set(dirName.replaceAll("_", "-").toLowerCase(), canonical);
    if (plugin) {
      const pluginName = pluginDisplayName(plugin);
      if (pluginName) {
        aliasToCanonical.set(`${pluginName}:${dirName}`.toLowerCase(), canonical);
        aliasToCanonical.set(`${pluginName}:${canonical}`.toLowerCase(), canonical);
      }
    }

    let rec = skillsByName.get(canonical);
    if (!rec) {
      rec = {
        name: canonical,
        dirName,
        description: fm.description || "",
        source,
        plugin,
        installedIn: new Set(),
        paths: [],
      };
      skillsByName.set(canonical, rec);
    } else {
      if (!rec.description && fm.description) rec.description = fm.description;
      // The same name in several places: the most user-managed copy decides (personal > plugin > system).
      if (sourceRank(source) < sourceRank(rec.source)) {
        rec.source = source;
        rec.plugin = plugin;
      }
    }
    rec.installedIn.add(sourceLabel);
    rec.paths.push(skillMd);
  }
}

type ResolvedRoot = { dir: string; label: string; source: SkillSource; plugin: string | null };

function listDirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/** `<cache>/<marketplace>/<plugin>/[<version>/]skills`, skipping versions Claude Code marked orphaned. */
function pluginCacheRoots(
  cacheDir: string,
  label: string,
  classify: (marketplace: string) => SkillSource,
): ResolvedRoot[] {
  const roots: ResolvedRoot[] = [];
  for (const market of listDirs(cacheDir)) {
    const source = classify(market);
    const rootLabel = source === "system" ? label.replace(/-plugin$/, "-builtin") : label;
    for (const plugin of listDirs(path.join(cacheDir, market))) {
      const pluginDir = path.join(cacheDir, market, plugin);
      const id = `${plugin}@${market}`;
      if (fs.existsSync(path.join(pluginDir, "skills")))
        roots.push({ dir: path.join(pluginDir, "skills"), label: rootLabel, source, plugin: id });
      for (const ver of listDirs(pluginDir)) {
        if (ver === "skills") continue;
        const verDir = path.join(pluginDir, ver);
        if (fs.existsSync(path.join(verDir, ".orphaned_at"))) continue;
        if (fs.existsSync(path.join(verDir, "skills")))
          roots.push({ dir: path.join(verDir, "skills"), label: rootLabel, source, plugin: id });
      }
    }
  }
  return roots;
}

/**
 * Claude Code records installed plugins in `installed_plugins.json`; its cache can also hold
 * versions or plugins that are no longer installed. Returns null when the file is missing or
 * unreadable, so the caller falls back to walking the cache.
 */
function claudeInstalledPluginRoots(pluginsDir: string): ResolvedRoot[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(pluginsDir, "installed_plugins.json"), "utf8"));
  } catch {
    return null;
  }
  const plugins = (parsed as { plugins?: unknown })?.plugins;
  if (!plugins || typeof plugins !== "object") return null;
  const roots: ResolvedRoot[] = [];
  for (const [id, entries] of Object.entries(plugins as Record<string, unknown>)) {
    for (const entry of Array.isArray(entries) ? entries : [entries]) {
      const installPath = (entry as { installPath?: unknown })?.installPath;
      if (typeof installPath !== "string" || !installPath) continue;
      roots.push({
        dir: path.join(installPath, "skills"),
        label: "claude-plugin",
        source: "plugin",
        plugin: id,
      });
    }
  }
  return roots;
}

/**
 * Codex caches every marketplace plugin it has seen, installed or not. When `config.toml` lists
 * plugins, a user plugin counts only if it is listed and enabled; bundled (system) plugins are
 * dropped only when explicitly disabled, in case a Codex version does not list them. Without any
 * plugin entries in the config, the whole cache counts.
 */
function codexPluginRoots(codexHome: string): ResolvedRoot[] {
  const roots = pluginCacheRoots(path.join(codexHome, "plugins", "cache"), "codex-plugin", (market) =>
    CODEX_SYSTEM_MARKETPLACES.has(market) ? "system" : "plugin",
  );
  let config: Map<string, boolean> | null = null;
  try {
    config = parseCodexPlugins(fs.readFileSync(path.join(codexHome, "config.toml"), "utf8"));
  } catch {}
  if (!config) return roots;
  const enabled = config;
  return roots.filter((r) =>
    r.source === "system" ? enabled.get(r.plugin ?? "") !== false : enabled.get(r.plugin ?? "") === true,
  );
}

function defaultSkillRoots(userdataDir: string): ResolvedRoot[] {
  const home = os.homedir();
  const personal = (dir: string, label: string): ResolvedRoot => ({
    dir,
    label,
    source: "personal",
    plugin: null,
  });
  const roots: ResolvedRoot[] = [
    personal(path.join(home, ".agents", "skills"), "shared"),
    personal(path.join(home, ".codex", "skills"), "codex"),
    personal(path.join(home, ".claude", "skills"), "claude"),
    personal(path.join(home, ".gemini", "config", "skills"), "gemini"),
  ];

  const agyBase = path.join(userdataDir, "providers", "antigravity");
  for (const sub of listDirs(agyBase)) {
    roots.push(personal(path.join(agyBase, sub, "config", "skills"), "antigravity"));
    roots.push({
      dir: path.join(agyBase, sub, "antigravity-acp", "builtin", "skills"),
      label: "antigravity-builtin",
      source: "system",
      plugin: null,
    });
  }

  // Plugin skills are managed by uninstalling the plugin, so they are neither personal nor
  // built-in. Codex's own bundled marketplaces ship with the app and count as system.
  roots.push(...codexPluginRoots(path.join(home, ".codex")));
  const claudePlugins = path.join(home, ".claude", "plugins");
  roots.push(
    ...(claudeInstalledPluginRoots(claudePlugins) ??
      pluginCacheRoots(path.join(claudePlugins, "cache"), "claude-plugin", () => "plugin")),
  );
  return roots;
}

export function discoverInstalledSkills({
  dbPath,
  customRoots,
}: {
  dbPath?: string | null;
  customRoots?: SkillRoot[] | null;
} = {}): { installed: Map<string, InstalledSkill>; aliasToCanonical: AliasMap } {
  const userdataDir = dbPath ? path.dirname(dbPath) : path.join(os.homedir(), ".t3", "userdata");
  const skillsByName = new Map<string, MutableSkill>();
  const aliasToCanonical: AliasMap = new Map();

  const roots: ResolvedRoot[] =
    Array.isArray(customRoots) && customRoots.length > 0
      ? customRoots.map((r) => ({
          dir: r.dir,
          label: r.label || "custom",
          source: r.source ?? "personal",
          plugin: r.plugin ?? null,
        }))
      : defaultSkillRoots(userdataDir);

  for (const r of roots) scanSkillRoot(r.dir, r.label, r.source, r.plugin, skillsByName, aliasToCanonical);

  const installed = new Map<string, InstalledSkill>();
  for (const [name, rec] of skillsByName.entries()) {
    installed.set(name, {
      name: rec.name,
      dirName: rec.dirName,
      description: rec.description,
      source: rec.source,
      plugin: rec.plugin,
      installedIn: [...rec.installedIn].sort(),
      path: rec.paths[0] || "",
    });
  }
  return { installed, aliasToCanonical };
}

const PROJECT_SKILL_SUBDIRS = [
  "skills",
  path.join(".agents", "skills"),
  path.join(".claude", "skills"),
  path.join(".codex", "skills"),
  path.join(".gemini", "skills"),
];

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isUnderDir(filePath: string, dirPath: string): boolean {
  const file = normalizePathKey(filePath);
  const dir = normalizePathKey(dirPath);
  return file === dir || file.startsWith(dir + path.sep);
}

/**
 * Directories managed by global skill/plugin installations rather than user repositories.
 * Excluding them prevents disabled plugin cache entries (e.g. `~/.codex/plugins/cache/...`)
 * from being misclassified as project skills simply because their cached SKILL.md still exists.
 */
function globalExcludedDirs(userdataDir: string): string[] {
  const home = os.homedir();
  return [
    path.join(home, ".agents"),
    path.join(home, ".codex"),
    path.join(home, ".claude"),
    path.join(home, ".gemini"),
    path.join(userdataDir, "providers"),
    path.join(home, ".t3", "scratch"),
  ];
}

function deriveProjectLabel(skillMdPath: string): string {
  const skillDir = path.dirname(skillMdPath);
  const parent = path.dirname(skillDir);
  if (path.basename(parent).toLowerCase() === "skills") {
    const grand = path.dirname(parent);
    if (/^\.(agents|claude|codex|gemini)$/i.test(path.basename(grand))) {
      return path.basename(path.dirname(grand));
    }
    return path.basename(grand);
  }
  return path.basename(parent);
}

/**
 * Scans skill folders inside T3 Code's registered project workspaces without adding them to the
 * global installed/unused pool. Aliases are registered only when not already claimed globally so
 * pure manual mentions (`$project-skill`) can still be matched.
 */
export function discoverProjectSkillCandidates({
  dbPath,
  projects,
  aliasToCanonical,
}: {
  dbPath?: string | null;
  projects: ProjectWorkspace[];
  aliasToCanonical?: AliasMap;
}): Map<string, InstalledSkill> {
  const userdataDir = dbPath ? path.dirname(dbPath) : path.join(os.homedir(), ".t3", "userdata");
  const excluded = globalExcludedDirs(userdataDir);
  const skillsByName = new Map<string, MutableSkill>();
  const projectAliases: AliasMap = new Map();

  for (const proj of projects) {
    if (!proj.root || excluded.some((dir) => isUnderDir(proj.root, dir))) continue;
    const label = proj.title || path.basename(proj.root);
    for (const rel of PROJECT_SKILL_SUBDIRS) {
      scanSkillRoot(path.join(proj.root, rel), label, "personal", null, skillsByName, projectAliases);
    }
  }

  if (aliasToCanonical) {
    for (const [alias, canonical] of projectAliases.entries()) {
      if (!aliasToCanonical.has(alias)) aliasToCanonical.set(alias, canonical);
    }
  }

  const out = new Map<string, InstalledSkill>();
  for (const [name, rec] of skillsByName.entries()) {
    out.set(name, {
      name: rec.name,
      dirName: rec.dirName,
      description: rec.description,
      source: "personal",
      plugin: null,
      project: true,
      installedIn: [...rec.installedIn].sort(),
      path: rec.paths[0] || "",
    });
  }
  return out;
}

const CODEX_REMOTE_CURATED_MARKETPLACES: ReadonlySet<string> = new Set(["openai-curated-remote"]);

/**
 * Codex syncs cloud-curated remote plugins under `~/.codex/plugins/cache/openai-curated-remote/`
 * with a `.codex-remote-plugin-install.json` marker without writing them into `config.toml`.
 * We keep them out of global installed/unused totals so dozens of pre-cached connectors do not
 * flood the Unused list, while still resolving any that were actually invoked as built-in skills.
 */
export function discoverRemoteCodexSkillCandidates({
  codexHome = path.join(os.homedir(), ".codex"),
  aliasToCanonical,
}: {
  codexHome?: string;
  aliasToCanonical?: AliasMap;
} = {}): Map<string, InstalledSkill> {
  let config: Map<string, boolean> | null = null;
  try {
    config = parseCodexPlugins(fs.readFileSync(path.join(codexHome, "config.toml"), "utf8"));
  } catch {}
  const cacheDir = path.join(codexHome, "plugins", "cache");
  const skillsByName = new Map<string, MutableSkill>();
  const remoteAliases: AliasMap = new Map();

  for (const market of CODEX_REMOTE_CURATED_MARKETPLACES) {
    const marketDir = path.join(cacheDir, market);
    for (const plugin of listDirs(marketDir)) {
      const pluginDir = path.join(marketDir, plugin);
      if (!fs.existsSync(path.join(pluginDir, ".codex-remote-plugin-install.json"))) continue;
      const id = `${plugin}@${market}`;
      if (config?.get(id) === false) continue;
      if (fs.existsSync(path.join(pluginDir, "skills"))) {
        scanSkillRoot(
          path.join(pluginDir, "skills"),
          "codex-builtin",
          "system",
          id,
          skillsByName,
          remoteAliases,
        );
      }
      for (const ver of listDirs(pluginDir)) {
        if (ver === "skills") continue;
        const verDir = path.join(pluginDir, ver);
        if (fs.existsSync(path.join(verDir, ".orphaned_at"))) continue;
        if (fs.existsSync(path.join(verDir, "skills"))) {
          scanSkillRoot(
            path.join(verDir, "skills"),
            "codex-builtin",
            "system",
            id,
            skillsByName,
            remoteAliases,
          );
        }
      }
    }
  }

  if (aliasToCanonical) {
    for (const [alias, canonical] of remoteAliases.entries()) {
      if (!aliasToCanonical.has(alias)) aliasToCanonical.set(alias, canonical);
    }
  }

  const out = new Map<string, InstalledSkill>();
  for (const [name, rec] of skillsByName.entries()) {
    out.set(name, {
      name: rec.name,
      dirName: rec.dirName,
      description: rec.description,
      source: "system",
      plugin: rec.plugin,
      remote: true,
      installedIn: [...rec.installedIn].sort(),
      path: rec.paths[0] || "",
    });
  }
  return out;
}

/**
 * For skills that were invoked but are not in the global inventory, checks whether they still live
 * in a Codex remote-curated plugin cache or a project repository (either a registered T3 Code
 * project or the archived `sourcePath`). Resolved entries are added to `installed` without
 * polluting global installed/unused counts.
 */
export function resolveUsedProjectSkills({
  events,
  installed,
  projectCandidates,
  remoteCandidates,
  dbPath,
}: {
  events: SkillEvent[];
  installed: Map<string, InstalledSkill>;
  projectCandidates: Map<string, InstalledSkill>;
  remoteCandidates?: Map<string, InstalledSkill>;
  dbPath?: string | null;
}): void {
  const userdataDir = dbPath ? path.dirname(dbPath) : path.join(os.homedir(), ".t3", "userdata");
  const excluded = globalExcludedDirs(userdataDir);

  // Group candidate SKILL.md paths per unmapped skill, newest event first.
  const pathsBySkill = new Map<string, Array<{ sourcePath: string; timestamp: string }>>();
  const usedUnmapped = new Set<string>();
  for (const ev of events) {
    if (installed.has(ev.skill)) continue;
    usedUnmapped.add(ev.skill);
    if (ev.sourcePath && path.isAbsolute(ev.sourcePath) && /[/\\]SKILL\.md$/i.test(ev.sourcePath)) {
      let list = pathsBySkill.get(ev.skill);
      if (!list) {
        list = [];
        pathsBySkill.set(ev.skill, list);
      }
      list.push({ sourcePath: ev.sourcePath, timestamp: ev.timestamp || "" });
    }
  }

  for (const skillName of usedUnmapped) {
    const fromRemote = remoteCandidates?.get(skillName);
    if (fromRemote) {
      installed.set(skillName, fromRemote);
      continue;
    }
    const fromProject = projectCandidates.get(skillName);
    if (fromProject) {
      installed.set(skillName, fromProject);
      continue;
    }
    const candidates = pathsBySkill.get(skillName);
    if (!candidates?.length) continue;
    candidates.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    for (const c of candidates) {
      const resolved = path.resolve(c.sourcePath);
      if (excluded.some((dir) => isUnderDir(resolved, dir))) continue;
      const fm = readFrontmatter(resolved);
      if (!fm) continue;
      const label = deriveProjectLabel(resolved);
      installed.set(skillName, {
        name: skillName,
        dirName: path.basename(path.dirname(resolved)),
        description: fm.description || "",
        source: "personal",
        plugin: null,
        project: true,
        installedIn: label ? [label] : [],
        path: resolved,
      });
      break;
    }
  }
}
