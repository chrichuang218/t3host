// Incremental, deduplicated archive of skill events so deleting old T3 threads never drops counts.

import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { moduleDataDir } from "../../../core/paths";
import type { SkillEvent } from "../shared/types";

export const ARCHIVE_VERSION = 1;
export const ARCHIVE_FILENAME = "archive.json";

export interface SkillArchive {
  version: number;
  updatedAt: string | null;
  events: Record<string, SkillEvent>;
  /** legacy archive path -> "size:mtimeMs" signature already merged */
  legacyImports?: Record<string, string>;
}

export function skillStatsArchivePath(dataDir?: string | null): string {
  return path.join(moduleDataDir("skill-stats", dataDir), ARCHIVE_FILENAME);
}

/** Archives written by the pre-rename `t3-skill-stats` releases (merged once, never deleted). */
export function legacyArchiveCandidates(): string[] {
  const candidates: string[] = [];
  if (process.env.T3_SKILL_STATS_DIR) {
    candidates.push(path.join(process.env.T3_SKILL_STATS_DIR, ARCHIVE_FILENAME));
  }
  candidates.push(path.join(os.homedir(), ".t3-skill-stats", ARCHIVE_FILENAME));
  return [...new Set(candidates.map((c) => path.resolve(c)))];
}

export function emptyArchive(): SkillArchive {
  return { version: ARCHIVE_VERSION, updatedAt: null, events: {} };
}

export async function readArchive(archivePath: string): Promise<SkillArchive> {
  try {
    const parsed = JSON.parse(await fsp.readFile(archivePath, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.events && typeof parsed.events === "object") {
      return parsed as SkillArchive;
    }
  } catch {}
  return emptyArchive();
}

export async function writeArchiveAtomic(archivePath: string, archive: SkillArchive): Promise<void> {
  await fsp.mkdir(path.dirname(archivePath), { recursive: true });
  const tmpPath = `${archivePath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmpPath, JSON.stringify(archive, null, 2), "utf8");
  await fsp.rename(tmpPath, archivePath);
}

export function mergeEventsIntoArchive(archive: SkillArchive, freshEvents: SkillEvent[]): boolean {
  let changed = false;
  const map = archive.events || {};

  for (const ev of freshEvents) {
    const prev = map[ev.key];
    if (!prev) {
      map[ev.key] = ev;
      changed = true;
      continue;
    }
    let updated = false;
    const next: SkillEvent = { ...prev };
    if (prev.trigger !== "manual" && ev.trigger === "manual") {
      next.trigger = "manual";
      updated = true;
    }
    if (prev.evidence === "manual" && ev.evidence !== "manual") {
      next.evidence = "manual+tool";
      updated = true;
    }
    if (!prev.threadTitle && ev.threadTitle) {
      next.threadTitle = ev.threadTitle;
      updated = true;
    }
    if ((!prev.provider || prev.provider === "unknown") && ev.provider && ev.provider !== "unknown") {
      next.provider = ev.provider;
      updated = true;
    }
    if (updated) {
      map[ev.key] = next;
      changed = true;
    }
  }

  if (changed) {
    archive.version = ARCHIVE_VERSION;
    archive.updatedAt = new Date().toISOString();
    archive.events = map;
  }
  return changed;
}

/** Merges each legacy archive once (keyed by size+mtime); idempotent by event key. */
export async function importLegacyArchives(
  archive: SkillArchive,
  archivePath: string,
  legacyPaths: string[],
): Promise<boolean> {
  let changed = false;
  const imports = { ...(archive.legacyImports || {}) };
  for (const legacyPath of legacyPaths) {
    if (path.resolve(legacyPath) === path.resolve(archivePath)) continue;
    let stat: Awaited<ReturnType<typeof fsp.stat>>;
    try {
      stat = await fsp.stat(legacyPath);
    } catch {
      continue;
    }
    const signature = `${stat.size}:${Math.floor(stat.mtimeMs)}`;
    if (imports[legacyPath] === signature) continue;
    const legacy = await readArchive(legacyPath);
    mergeEventsIntoArchive(archive, Object.values(legacy.events || {}));
    imports[legacyPath] = signature;
    changed = true;
  }
  if (changed) archive.legacyImports = imports;
  return changed;
}
