import type { SkillSource } from "./sources";

export type { SkillSource } from "./sources";
export type Trigger = "manual" | "auto";
export type Evidence = "manual" | "tool" | "manual+tool";
export type Range = "today" | "7d" | "30d" | "all";

/** One deduplicated skill invocation (one skill per agent run). */
export interface SkillEvent {
  key: string;
  skill: string;
  provider: string;
  trigger: Trigger;
  evidence: Evidence;
  timestamp: string;
  threadId: string;
  threadTitle: string;
  runId: string;
  sourcePath: string;
}

export interface InstalledSkill {
  name: string;
  dirName: string;
  description: string;
  /** Who manages it; when a name is installed in several places, the most user-managed wins. */
  source: SkillSource;
  /** `plugin@marketplace` for plugin (and bundled-plugin) skills, otherwise null. */
  plugin: string | null;
  /** True when discovered inside a project repository rather than a global skills directory. */
  project?: boolean;
  /** True when resolved on-demand from a cloud/remote plugin cache (excluded from global counts). */
  remote?: boolean;
  installedIn: string[];
  path: string;
}

/** Invocation counts per normalized engine id (`codex`, `claude`, `antigravity`, ...). */
export type ProviderTotals = Record<string, number>;

export interface ReportOptions {
  range?: Range | string;
  provider?: string;
  trigger?: Trigger | "all" | string;
  query?: string;
  /**
   * Skill sources to include (array, or comma-separated in the CLI). Omitted or empty means all.
   * Applies to every aggregate. Events of skills that are no longer installed (unknown source) are
   * kept only when `personal` is selected.
   */
  sources?: SkillSource[] | string;
  /** Exact skill name: restricts every aggregate to that skill (detail view). */
  skill?: string;
  /** Max recent events to return (default 80, capped at 500). */
  recentLimit?: number;
  now?: Date;
}

export interface DailyBucket {
  day: string;
  total: number;
  manual: number;
  auto: number;
  providers: ProviderTotals;
}

export interface SkillUsage {
  name: string;
  count: number;
  manualCount: number;
  autoCount: number;
  threadsCount: number;
  providers: ProviderTotals;
  firstUsedAt: string;
  lastUsedAt: string;
  installed: boolean;
  /** True when the skill lives in a project repository rather than a global skills directory. */
  project?: boolean;
  installedIn: string[];
  /** null when the skill is no longer installed. */
  source: SkillSource | null;
  plugin: string | null;
  description: string;
}

export interface UnusedSkill {
  name: string;
  description: string;
  installedIn: string[];
  source: SkillSource;
  plugin: string | null;
  allTimeCount: number;
  lastUsedAt: string | null;
}

export interface RecentEvent {
  key: string;
  timestamp: string;
  skill: string;
  provider: string;
  trigger: Trigger;
  evidence: Evidence;
  threadId: string;
  threadTitle: string;
}

export interface ReportMeta {
  dbFound?: boolean;
  dbPath?: string;
  archivePath?: string;
  lastSyncedAt?: string;
}

export interface ReportSummary {
  totalInvocations: number;
  uniqueSkillsUsed: number;
  installedCount: number;
  usedInstalledCount: number;
  unusedCount: number;
  neverUsedCount: number;
  manualCount: number;
  autoCount: number;
  activeThreads: number;
  providers: ProviderTotals;
  archiveTotal: number;
  dbFound: boolean;
  dbPath: string;
  archivePath: string;
  lastSyncedAt: string;
  firstEventAt: string | null;
  lastEventAt: string | null;
  /** Installed skills per source, whatever the source filter (for filter counts). */
  installedBySource: Record<SkillSource, number>;
  /** Unused skills per source under the other filters, whatever the source filter. */
  unusedBySource: Record<SkillSource, number>;
}

export interface SkillReport {
  filters: {
    range: string;
    provider: string;
    trigger: string;
    query: string;
    sources: SkillSource[];
    skill: string | null;
  };
  /** Engines present in the filtered data, known engines first. */
  providerOrder: string[];
  summary: ReportSummary;
  dailySeries: DailyBucket[];
  skills: SkillUsage[];
  unusedSkills: UnusedSkill[];
  recentEvents: RecentEvent[];
}
