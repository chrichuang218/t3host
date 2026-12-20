import fs from "node:fs";
import { localDateKey } from "../shared/dates";
import { buildReport } from "../shared/report";
import type { ReportOptions, SkillReport } from "../shared/types";
import {
  ARCHIVE_VERSION,
  importLegacyArchives,
  legacyArchiveCandidates,
  mergeEventsIntoArchive,
  readArchive,
  type SkillArchive,
  skillStatsArchivePath,
  writeArchiveAtomic,
} from "./archive";
import { reportToCsv } from "./csv";
import {
  discoverInstalledSkills,
  discoverProjectSkillCandidates,
  discoverRemoteCodexSkillCandidates,
  resolveStateDbPath,
  resolveUsedProjectSkills,
  type SkillRoot,
} from "./inventory";
import { readProjectWorkspaces, scanStateDb } from "./statedb";

export interface SyncOptions {
  dataDir?: string | null;
  dbPathOverride?: string | null;
  customSkillRoots?: SkillRoot[] | null;
  options?: ReportOptions;
  resetArchive?: boolean;
  legacyArchivePaths?: string[];
}

/** Scans statev2.sqlite, merges into the archive and returns the archive + inventory. */
export async function syncArchive({
  dataDir,
  dbPathOverride,
  customSkillRoots,
  resetArchive = false,
  legacyArchivePaths = legacyArchiveCandidates(),
}: SyncOptions = {}) {
  const dbPath = resolveStateDbPath({ dbPathOverride });
  const archivePath = skillStatsArchivePath(dataDir);
  const { installed, aliasToCanonical } = discoverInstalledSkills({ dbPath, customRoots: customSkillRoots });
  const projectCandidates = customSkillRoots
    ? new Map()
    : discoverProjectSkillCandidates({
        dbPath,
        projects: readProjectWorkspaces(dbPath),
        aliasToCanonical,
      });
  const remoteCandidates = customSkillRoots
    ? new Map()
    : discoverRemoteCodexSkillCandidates({ aliasToCanonical });

  const existing = await readArchive(archivePath);
  // A rebuild discards history but remembers which legacy archives were already merged,
  // so they are not resurrected on the next sync.
  const archive: SkillArchive = resetArchive
    ? { version: ARCHIVE_VERSION, updatedAt: null, events: {}, legacyImports: existing.legacyImports || {} }
    : existing;

  const migrated = resetArchive
    ? false
    : await importLegacyArchives(archive, archivePath, legacyArchivePaths);
  const scanned = scanStateDb(dbPath, aliasToCanonical);
  const changed = mergeEventsIntoArchive(archive, scanned.events) || migrated;
  resolveUsedProjectSkills({
    events: Object.values(archive.events || {}),
    installed,
    projectCandidates,
    remoteCandidates,
    dbPath,
  });

  const syncedAt = new Date().toISOString();
  if (changed || resetArchive || !fs.existsSync(archivePath)) {
    archive.updatedAt = syncedAt;
    await writeArchiveAtomic(archivePath, archive);
  }
  return { archive, archivePath, installed, dbPath, dbFound: scanned.dbFound, syncedAt };
}

export async function syncAndBuildReport(opts: SyncOptions = {}): Promise<SkillReport> {
  return (await syncAndBuild(opts)).report;
}

/** Like {@link syncAndBuildReport} but also returns the skill inventory it used. */
export async function syncAndBuild(opts: SyncOptions = {}) {
  const { archive, archivePath, installed, dbPath, dbFound, syncedAt } = await syncArchive(opts);
  const report = buildReport({
    allEvents: Object.values(archive.events || {}),
    installedMap: installed,
    options: opts.options || {},
    meta: { dbFound, dbPath, archivePath, lastSyncedAt: syncedAt },
  });
  return { report, installed };
}

export function exportFileName(format: "csv" | "json", now = new Date()): string {
  return `t3host-skill-stats-${localDateKey(now) || "export"}.${format}`;
}

export function exportReport(report: SkillReport, format: "csv" | "json") {
  return format === "csv"
    ? { filename: exportFileName("csv"), mime: "text/csv;charset=utf-8", content: reportToCsv(report) }
    : {
        filename: exportFileName("json"),
        mime: "application/json;charset=utf-8",
        content: JSON.stringify(report, null, 2),
      };
}
