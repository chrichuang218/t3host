// Pure, isomorphic report builder: used by the Node bridge, the CLI and the standalone dashboard.
// It must not import Node built-ins.

import { getRangeCutoff, localDateKey, RANGE_DAYS, startOfLocalDay } from "./dates";
import { addProvider, sortProviders } from "./providers";
import { emptySourceCounts, normalizeSources, sourceRank } from "./sources";
import type {
  DailyBucket,
  InstalledSkill,
  ProviderTotals,
  Range,
  RecentEvent,
  ReportMeta,
  ReportOptions,
  SkillEvent,
  SkillReport,
  SkillUsage,
  UnusedSkill,
} from "./types";

export const MAX_RECENT_EVENTS = 80;
const RECENT_EVENTS_CAP = 500;
const MAX_ALL_RANGE_DAYS = 90;

function emptyDay(day: string): DailyBucket {
  return { day, total: 0, manual: 0, auto: 0, providers: {} };
}

interface SkillAgg {
  name: string;
  count: number;
  manualCount: number;
  autoCount: number;
  threads: Set<string>;
  providers: ProviderTotals;
  firstUsedAt: string;
  lastUsedAt: string;
}

export function buildReport({
  allEvents,
  installedMap,
  options = {},
  meta = {},
}: {
  allEvents: SkillEvent[];
  installedMap: Map<string, InstalledSkill>;
  options?: ReportOptions;
  meta?: ReportMeta;
}): SkillReport {
  const range = options.range || "all";
  const providerFilter = options.provider || "all";
  const triggerFilter = options.trigger || "all";
  const query = String(options.query || "")
    .trim()
    .toLowerCase();
  const sources = normalizeSources(options.sources);
  // Skills no longer installed have no known source. Most were personal folders the user
  // deleted, so their history shows only when personal skills are included: a plugin-only or
  // built-in-only view never mixes in skills of unknown origin.
  const keepUninstalled = sources.includes("personal");
  const inScope = (inst: InstalledSkill | undefined) =>
    inst ? sources.includes(inst.source) : keepUninstalled;
  const skillFilter = typeof options.skill === "string" && options.skill ? options.skill : null;
  const recentLimit = Math.min(
    RECENT_EVENTS_CAP,
    Math.max(1, Number(options.recentLimit) || MAX_RECENT_EVENTS),
  );
  const now = options.now instanceof Date ? options.now : new Date();
  const cutoff = getRangeCutoff(range, now);

  const allTimeCounts = new Map<string, number>();
  const allTimeLastUsed = new Map<string, string>();
  for (const ev of allEvents) {
    allTimeCounts.set(ev.skill, (allTimeCounts.get(ev.skill) || 0) + 1);
    const prevLast = allTimeLastUsed.get(ev.skill);
    if (!prevLast || (ev.timestamp && ev.timestamp > prevLast)) {
      allTimeLastUsed.set(ev.skill, ev.timestamp || "");
    }
  }

  const filtered: SkillEvent[] = [];
  const providerTotals: ProviderTotals = {};
  const threadSet = new Set<string>();
  const dailyMap = new Map<string, DailyBucket>();
  const skillAgg = new Map<string, SkillAgg>();
  // Skills used under every filter except the source filter (for per-source unused counts).
  const usedAnySource = new Set<string>();

  let manualCount = 0;
  let autoCount = 0;
  let firstEventAt: string | null = null;
  let lastEventAt: string | null = null;

  for (const ev of allEvents) {
    const inst = installedMap.get(ev.skill);
    if (skillFilter && ev.skill !== skillFilter) continue;

    const ts = ev.timestamp ? new Date(ev.timestamp) : null;
    if (cutoff && (!ts || Number.isNaN(ts.getTime()) || ts < cutoff)) continue;
    if (providerFilter !== "all" && ev.provider !== providerFilter) continue;
    if (triggerFilter !== "all" && ev.trigger !== triggerFilter) continue;
    if (query) {
      const hay = `${ev.skill} ${inst?.description || ""} ${ev.threadTitle || ""}`.toLowerCase();
      if (!hay.includes(query)) continue;
    }
    usedAnySource.add(ev.skill);
    if (!inScope(inst)) continue;

    filtered.push(ev);
    if (ev.threadId) threadSet.add(ev.threadId);
    if (ev.trigger === "manual") manualCount++;
    else autoCount++;
    addProvider(providerTotals, ev.provider);

    if (ev.timestamp) {
      if (!firstEventAt || ev.timestamp < firstEventAt) firstEventAt = ev.timestamp;
      if (!lastEventAt || ev.timestamp > lastEventAt) lastEventAt = ev.timestamp;
    }

    const dayKey = localDateKey(ev.timestamp);
    if (dayKey) {
      let dayRec = dailyMap.get(dayKey);
      if (!dayRec) {
        dayRec = emptyDay(dayKey);
        dailyMap.set(dayKey, dayRec);
      }
      dayRec.total++;
      addProvider(dayRec.providers, ev.provider);
      if (ev.trigger === "manual") dayRec.manual++;
      else dayRec.auto++;
    }

    let agg = skillAgg.get(ev.skill);
    if (!agg) {
      agg = {
        name: ev.skill,
        count: 0,
        manualCount: 0,
        autoCount: 0,
        threads: new Set(),
        providers: {},
        firstUsedAt: ev.timestamp || "",
        lastUsedAt: ev.timestamp || "",
      };
      skillAgg.set(ev.skill, agg);
    }
    agg.count++;
    if (ev.trigger === "manual") agg.manualCount++;
    else agg.autoCount++;
    if (ev.threadId) agg.threads.add(ev.threadId);
    addProvider(agg.providers, ev.provider);
    if (ev.timestamp && (!agg.firstUsedAt || ev.timestamp < agg.firstUsedAt)) agg.firstUsedAt = ev.timestamp;
    if (ev.timestamp && (!agg.lastUsedAt || ev.timestamp > agg.lastUsedAt)) agg.lastUsedAt = ev.timestamp;
  }

  const skills: SkillUsage[] = [...skillAgg.values()]
    .map((a) => {
      const inst = installedMap.get(a.name);
      return {
        name: a.name,
        count: a.count,
        manualCount: a.manualCount,
        autoCount: a.autoCount,
        threadsCount: a.threads.size,
        providers: a.providers,
        firstUsedAt: a.firstUsedAt,
        lastUsedAt: a.lastUsedAt,
        installed: Boolean(inst),
        project: Boolean(inst?.project),
        installedIn: inst?.installedIn || [],
        source: inst?.source ?? null,
        plugin: inst?.plugin ?? null,
        description: inst?.description || "",
      };
    })
    .sort(
      (a, b) => b.count - a.count || b.lastUsedAt.localeCompare(a.lastUsedAt) || a.name.localeCompare(b.name),
    );

  const installedBySource = emptySourceCounts();
  const unusedBySource = emptySourceCounts();
  const unusedAnySource: InstalledSkill[] = [];
  for (const s of installedMap.values()) {
    if (s.project || s.remote) continue;
    installedBySource[s.source]++;
    if (skillFilter && s.name !== skillFilter) continue;
    if (usedAnySource.has(s.name)) continue;
    if (query && !`${s.name} ${s.description || ""}`.toLowerCase().includes(query)) continue;
    unusedBySource[s.source]++;
    unusedAnySource.push(s);
  }
  const eligibleInstalled = [...installedMap.values()].filter(
    (s) => !s.project && !s.remote && inScope(s) && (!skillFilter || s.name === skillFilter),
  );
  // Personal first, then plugin, then system: the ones the user can act on lead the list.
  const unusedSkills: UnusedSkill[] = unusedAnySource
    .filter((s) => inScope(s))
    .map((s) => ({
      name: s.name,
      description: s.description || "",
      installedIn: s.installedIn,
      source: s.source,
      plugin: s.plugin,
      allTimeCount: allTimeCounts.get(s.name) || 0,
      lastUsedAt: allTimeLastUsed.get(s.name) || null,
    }))
    .sort(
      (a, b) =>
        sourceRank(a.source) - sourceRank(b.source) ||
        a.allTimeCount - b.allTimeCount ||
        a.name.localeCompare(b.name),
    );

  const dailySeries = buildDailySeries(range, dailyMap, now);

  const recentEvents: RecentEvent[] = filtered
    .slice()
    .sort((a, b) => (b.timestamp || "").localeCompare(a.timestamp || ""))
    .slice(0, recentLimit)
    .map((ev) => ({
      key: ev.key,
      timestamp: ev.timestamp,
      skill: ev.skill,
      provider: ev.provider,
      trigger: ev.trigger,
      evidence: ev.evidence,
      threadId: ev.threadId,
      threadTitle: ev.threadTitle,
    }));

  const usedInstalledCount = eligibleInstalled.filter((s) => skillAgg.has(s.name)).length;

  return {
    filters: {
      range,
      provider: providerFilter,
      trigger: triggerFilter,
      query,
      sources,
      skill: skillFilter,
    },
    providerOrder: sortProviders(providerTotals),
    summary: {
      totalInvocations: filtered.length,
      uniqueSkillsUsed: skills.length,
      installedCount: eligibleInstalled.length,
      usedInstalledCount,
      unusedCount: unusedSkills.length,
      neverUsedCount: eligibleInstalled.filter((s) => (allTimeCounts.get(s.name) || 0) === 0).length,
      manualCount,
      autoCount,
      activeThreads: threadSet.size,
      providers: providerTotals,
      archiveTotal: allEvents.length,
      dbFound: Boolean(meta.dbFound),
      dbPath: meta.dbPath || "",
      archivePath: meta.archivePath || "",
      lastSyncedAt: meta.lastSyncedAt || new Date().toISOString(),
      firstEventAt,
      lastEventAt,
      installedBySource,
      unusedBySource,
    },
    dailySeries,
    skills,
    unusedSkills,
    recentEvents,
  };
}

function buildDailySeries(range: string, dailyMap: Map<string, DailyBucket>, now: Date): DailyBucket[] {
  const series: DailyBucket[] = [];
  const pick = (d: Date) => {
    const k = localDateKey(d) as string;
    series.push(dailyMap.get(k) || emptyDay(k));
  };
  if (range === "7d" || range === "30d") {
    const days = RANGE_DAYS[range as Range] as number;
    for (let i = days - 1; i >= 0; i--) {
      const d = startOfLocalDay(now);
      d.setDate(d.getDate() - i);
      pick(d);
    }
  } else if (range === "today") {
    pick(now);
  } else {
    const sortedDays = [...dailyMap.keys()].sort();
    if (sortedDays.length > 0) {
      const start = new Date(`${sortedDays[0]}T00:00:00`);
      const end = startOfLocalDay(now);
      const maxSpanStart = new Date(end);
      maxSpanStart.setDate(maxSpanStart.getDate() - (MAX_ALL_RANGE_DAYS - 1));
      const cur = start < maxSpanStart ? maxSpanStart : start;
      while (cur <= end) {
        pick(cur);
        cur.setDate(cur.getDate() + 1);
      }
    }
  }
  return series;
}
