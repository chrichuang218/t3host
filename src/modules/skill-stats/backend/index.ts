import fs from "node:fs";
import path from "node:path";
import { revealInFileManager } from "../../../core/open";
import type { BackendModule, ModuleContext } from "../../types";
import { buildReport } from "../shared/report";
import type { InstalledSkill, ReportOptions, SkillReport } from "../shared/types";
import { discoverInstalledSkills, resolveStateDbPath } from "./inventory";
import { exportReport, type SyncOptions, syncArchive } from "./service";

const CACHE_TTL_MS = 30_000;
const DETAIL_RECENT_LIMIT = 200;

export interface SkillDetail {
  report: SkillReport;
  installed: InstalledSkill | null;
}

export type SyncedSnapshot = Awaited<ReturnType<typeof syncArchive>>;

export interface SkillStatsModuleOptions {
  /** Injectable for tests: reveals a SKILL.md in the OS file manager. */
  reveal?: (file: string) => void;
  /** Injectable for tests: overrides the archive + inventory sync step. */
  sync?: (opts: SyncOptions) => Promise<SyncedSnapshot>;
}

function reportOptions(params: Record<string, unknown>): ReportOptions {
  const { forceRefresh: _f, name: _n, ...options } = params;
  return options as ReportOptions;
}

function buildFromSnapshot(snap: SyncedSnapshot, options: ReportOptions): SkillReport {
  return buildReport({
    allEvents: Object.values(snap.archive.events || {}),
    installedMap: snap.installed,
    options,
    meta: {
      dbFound: snap.dbFound,
      dbPath: snap.dbPath,
      archivePath: snap.archivePath,
      lastSyncedAt: snap.syncedAt || snap.archive.updatedAt || new Date().toISOString(),
    },
  });
}

/** RPC surface of the skill-stats module (`skill-stats:<method>`). */
export function createSkillStatsModule({
  reveal = revealInFileManager,
  sync = syncArchive,
}: SkillStatsModuleOptions = {}): BackendModule {
  let cached: { ctxKey: string; at: number; snap: SyncedSnapshot } | null = null;
  let inFlight: { ctxKey: string; resetArchive: boolean; promise: Promise<SyncedSnapshot> } | null = null;

  const keyFor = (ctx: ModuleContext) => `${ctx.dataDir}\0${ctx.dbPath ?? ""}`;

  const getSnapshot = async (
    ctx: ModuleContext,
    { force = false, resetArchive = false }: { force?: boolean; resetArchive?: boolean } = {},
  ): Promise<SyncedSnapshot> => {
    const ctxKey = keyFor(ctx);
    // Never let two writers race on the same archive. A rebuild must follow any older scan.
    const previous = inFlight?.ctxKey === ctxKey ? inFlight : null;
    if (previous && (!resetArchive || previous.resetArchive)) return previous.promise;
    if (
      !force &&
      !resetArchive &&
      cached &&
      cached.ctxKey === ctxKey &&
      Date.now() - cached.at < CACHE_TTL_MS
    ) {
      return cached.snap;
    }
    const run = () => sync({ dataDir: ctx.dataDir, dbPathOverride: ctx.dbPath, resetArchive });
    const promise = (previous ? previous.promise.then(run, run) : run()).then((snap) => {
      if (inFlight?.promise === promise) cached = { ctxKey, at: Date.now(), snap };
      return snap;
    });
    inFlight = { ctxKey, resetArchive, promise };
    const clear = () => {
      if (inFlight?.promise === promise) inFlight = null;
    };
    promise.then(clear, clear);
    return promise;
  };

  return {
    id: "skill-stats",
    methods: {
      prewarm: {
        async handler(_params, ctx) {
          // Hover only needs the snapshot. The first real query chooses the filters.
          await getSnapshot(ctx);
          return null;
        },
      },
      getReport: {
        async handler(params, ctx) {
          const snap = await getSnapshot(ctx, { force: Boolean(params.forceRefresh) });
          return buildFromSnapshot(snap, reportOptions(params));
        },
      },
      getSkillDetail: {
        async handler(params, ctx): Promise<SkillDetail> {
          const name = typeof params.name === "string" ? params.name : "";
          if (!name) throw new Error("skill name is required");
          const snap = await getSnapshot(ctx, { force: Boolean(params.forceRefresh) });
          const report = buildFromSnapshot(snap, {
            ...reportOptions(params),
            skill: name,
            query: "",
            recentLimit: DETAIL_RECENT_LIMIT,
            sources: undefined,
          });
          return { report, installed: snap.installed.get(name) ?? null };
        },
      },
      openSkillFolder: {
        async handler(params, ctx) {
          // Only paths discovered by the inventory scan can be opened, never caller-supplied paths.
          const name = typeof params.name === "string" ? params.name : "";
          const ctxKey = keyFor(ctx);
          let skill =
            cached && cached.ctxKey === ctxKey && Date.now() - cached.at < CACHE_TTL_MS
              ? cached.snap.installed.get(name)
              : undefined;
          if (!skill) {
            const dbPath = resolveStateDbPath({ dbPathOverride: ctx.dbPath });
            skill = discoverInstalledSkills({ dbPath }).installed.get(name);
          }
          if (!skill) {
            const snap = await getSnapshot(ctx);
            skill = snap.installed.get(name);
          }
          if (!skill?.path) return { opened: false };
          reveal(skill.path);
          return { opened: true };
        },
      },
      rebuildArchive: {
        dangerous: true,
        async handler(params, ctx) {
          cached = null;
          const snap = await getSnapshot(ctx, { force: true, resetArchive: true });
          return buildFromSnapshot(snap, reportOptions(params));
        },
      },
      saveExport: {
        // Writes the export under ~/.t3host/exports and shows it in the file manager, which works
        // the same in every T3 Code build (no reliance on Electron's download handling).
        async handler(params, ctx) {
          const format = params.format === "csv" ? "csv" : "json";
          const { format: _fmt, ...rest } = params;
          const snap = await getSnapshot(ctx);
          const file = exportReport(buildFromSnapshot(snap, reportOptions(rest)), format);
          const dir = path.join(ctx.dataDir, "exports");
          fs.mkdirSync(dir, { recursive: true });
          const out = path.join(dir, file.filename);
          fs.writeFileSync(out, file.content, "utf8");
          reveal(out);
          return { path: out, filename: file.filename };
        },
      },
      exportData: {
        async handler(params, ctx) {
          const format = params.format === "csv" ? "csv" : "json";
          const { format: _fmt, ...rest } = params;
          const snap = await getSnapshot(ctx);
          return exportReport(buildFromSnapshot(snap, reportOptions(rest)), format);
        },
      },
    },
  };
}
