import {
  ActivityIcon,
  ArrowUpDownIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  EllipsisIcon,
  FolderOpenIcon,
  ListFilterIcon,
  MessagesSquareIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  SparklesIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import {
  Fragment,
  memo,
  type ReactNode,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { KNOWN_PROVIDERS } from "../../../../modules/skill-stats/shared/providers";
import type { SkillSource } from "../../../../modules/skill-stats/shared/sources";
import type { SkillReport, SkillUsage } from "../../../../modules/skill-stats/shared/types";
import { ProviderIcon, providerColor, providerLabel } from "../../icons/providers";
import { cn } from "../../lib/cn";
import { formatCount, formatPercent, formatRelative } from "../../lib/format";
import { t } from "../../lib/i18n";
import { type RpcCall, useHost } from "../../lib/rpc";
import { useAsync } from "../../lib/use-async";
import { useStuck } from "../../lib/use-stuck";
import { ViewActiveContext } from "../../shell/store";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Card, CardHeader, EmptyState, Skeleton } from "../../ui/card";
import { Input } from "../../ui/input";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../../ui/menu";
import { Segmented } from "../../ui/segmented";
import { Tooltip } from "../../ui/tooltip";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { useToast } from "../shared/toast";
import { Legend, ProviderBreakdown, type RangeKey, RecentList, rangeOptions } from "./parts";
import { SkillDetail } from "./SkillDetail";
import {
  ALL_SOURCES,
  ProjectBadge,
  SOURCE_ICON,
  SourceBadge,
  type SourceKey,
  sourceAdvice,
  sourceLabel,
  sourceOptions,
} from "./sources";
import { UsageChart } from "./UsageChart";

type TriggerKey = "all" | "manual" | "auto";
type TabKey = "ranking" | "unused" | "recent";
type SortKey = "count" | "recent";

export interface StatsFilters {
  range: RangeKey;
  provider: string;
  trigger: TriggerKey;
  query: string;
  sources: SkillSource[];
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return v;
}

// Keep one default view per bridge in memory. Reopening always revalidates it in the background.
const lastOverview = new WeakMap<RpcCall, SkillReport>();

export function SkillStatsView() {
  const { rpc, mode } = useHost();
  const visible = use(ViewActiveContext);
  const toast = useToast();
  const [range, setRange] = useState<RangeKey>("30d");
  const [provider, setProvider] = useState("all");
  const [trigger, setTrigger] = useState<TriggerKey>("all");
  const [queryInput, setQueryInput] = useState("");
  const query = useDebounced(queryInput.trim(), 80);
  const [source, setSource] = useState<SourceKey>("all");
  const sources = useMemo<SkillSource[]>(() => (source === "all" ? ALL_SOURCES : [source]), [source]);
  // Unused groups the user opened or closed; kept here to survive switching tabs and the detail view.
  const [unusedOpen, setUnusedOpen] = useState<Partial<Record<SkillSource, boolean>>>({});
  const [tab, setTab] = useState<TabKey>("ranking");
  const [sortBy, setSortBy] = useState<SortKey>("count");
  const [selected, setSelected] = useState<string | null>(null);
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [seen, setSeen] = useState<string[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const previousList = useRef<{ scrollTop: number; focus: HTMLElement | null } | null>(null);
  const selectSkill = useCallback((name: string) => {
    const root = rootRef.current;
    if (!root) return;
    const scroller = root.closest('[data-slot="view-scroll"]') ?? document.scrollingElement;
    const tree = root.getRootNode() as ShadowRoot | Document;
    previousList.current = {
      scrollTop: scroller?.scrollTop ?? 0,
      focus: tree.activeElement as HTMLElement | null,
    };
    setSelected(name);
  }, []);
  useLayoutEffect(() => {
    const root = rootRef.current;
    const previous = previousList.current;
    if (!root || !previous) return;
    const scroller = root.closest('[data-slot="view-scroll"]') ?? document.scrollingElement;
    if (scroller) scroller.scrollTop = selected ? 0 : previous.scrollTop;
    if (selected)
      root.querySelector<HTMLElement>('[data-slot="skill-detail"] button')?.focus({ preventScroll: true });
    else {
      previous.focus?.focus({ preventScroll: true });
      previousList.current = null;
    }
  }, [selected]);
  const toggleUnused = useCallback(
    (s: SkillSource, open: boolean) => setUnusedOpen((cur) => ({ ...cur, [s]: open })),
    [],
  );
  const handledRefreshRef = useRef(0);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const toolbarSentinelRef = useRef<HTMLDivElement>(null);
  const toolbarStuck = useStuck(toolbarSentinelRef, toolbarRef, !selected);

  // The list card's tabs pin right below the toolbar, whose height grows when it wraps.
  useEffect(() => {
    const el = toolbarRef.current;
    const root = rootRef.current;
    if (!visible || selected || !el || !root) return;
    const ro = new ResizeObserver(() => root.style.setProperty("--stats-toolbar-h", `${el.offsetHeight}px`));
    ro.observe(el);
    return () => ro.disconnect();
  }, [visible, selected]);

  const hasFilters = provider !== "all" || trigger !== "all" || queryInput.trim() !== "" || source !== "all";
  const resetFilters = () => {
    setProvider("all");
    setTrigger("all");
    setQueryInput("");
    setSource("all");
  };

  // Power-user keyboard ergonomics:
  // - `/` focuses search when viewing the list.
  // - `Escape` inside SkillDetail returns to All skills before closing the dialog.
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || (e.key !== "Escape" && e.key !== "/")) return;
      const rootNode = rootRef.current?.getRootNode() as ShadowRoot | Document | undefined;
      const hasInnerLayer = Boolean(
        rootNode?.querySelector('[data-slot="menu-popup"], [data-slot="confirm"]'),
      );
      if (hasInnerLayer) return;

      if (e.key === "Escape" && selected) {
        e.preventDefault();
        e.stopPropagation();
        setSelected(null);
        return;
      }
      if (
        e.key === "/" &&
        !selected &&
        !confirmRebuild &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        // This listener sits on `document`, outside our closed shadow root, so `composedPath()`
        // stops at the shadow host. Check the shadow root's own focused element as well, or a
        // `/` typed into the search box (or any field in the dialog) would be swallowed.
        const isField = (el: Element | null | undefined) =>
          !!el && ((el as HTMLElement).isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
        if (isField(e.composedPath()[0] as Element | undefined) || isField(rootNode?.activeElement)) {
          return;
        }
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [visible, selected, confirmRebuild]);

  const filters: StatsFilters = { range, provider, trigger, query, sources };
  const key = JSON.stringify({ ...filters, refreshNonce });
  const report = useAsync(() => {
    const forceRefresh = refreshNonce > handledRefreshRef.current;
    handledRefreshRef.current = refreshNonce;
    return rpc<SkillReport>("skill-stats:getReport", {
      ...filters,
      forceRefresh,
    });
  }, key);
  const initial = !hasFilters && range === "30d" ? lastOverview.get(rpc) : null;
  const data = report.data ?? initial;
  const loading = report.loading && (!initial || !!report.data || refreshNonce > 0);
  useEffect(() => {
    const result = report.data;
    if (!result) return;
    const f = result.filters;
    if (
      f.range === "30d" &&
      f.provider === "all" &&
      f.trigger === "all" &&
      !f.query &&
      f.sources.length === ALL_SOURCES.length
    ) {
      lastOverview.set(rpc, result);
    }
  }, [report.data, rpc]);

  useEffect(() => {
    if (!data || provider !== "all") return;
    setSeen((prev) => {
      const next = [...new Set([...prev, ...data.providerOrder])];
      return next.length === prev.length ? prev : next;
    });
  }, [data, provider]);

  const providerChoices = useMemo(() => {
    const known = KNOWN_PROVIDERS as readonly string[];
    return [...seen].sort((a, b) => {
      const ia = known.indexOf(a);
      const ib = known.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
    });
  }, [seen]);

  const exportAs = async (format: "json" | "csv") => {
    try {
      if (mode === "t3") {
        const res = await rpc<{ path: string; filename: string }>("skill-stats:saveExport", {
          format,
          ...filters,
        });
        toast.show(
          t(
            `已导出 ${res.filename}，已在文件管理器中显示`,
            `Exported ${res.filename} (shown in your file manager)`,
          ),
        );
      } else {
        const res = await rpc<{ filename: string; mime: string; content: string }>("skill-stats:exportData", {
          format,
          ...filters,
        });
        const url = URL.createObjectURL(new Blob([res.content], { type: res.mime }));
        const a = document.createElement("a");
        a.href = url;
        a.download = res.filename;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (err) {
      toast.show(String((err as Error).message || err), "error");
    }
  };

  const rebuild = async () => {
    await rpc("skill-stats:rebuildArchive", { __confirmed: true, ...filters });
    toast.show(t("已从 T3 Code 当前数据重建归档", "Archive rebuilt from T3 Code's current data"));
    lastOverview.delete(rpc);
    report.reload();
  };

  return (
    <div ref={rootRef}>
      {selected ? (
        <SkillDetail name={selected} initialRange={range} onBack={() => setSelected(null)} />
      ) : null}
      {/* Preserve expanded groups, pagination, and keyboard focus when returning from a skill. */}
      <div className={selected ? "hidden" : "flex flex-col"} data-slot="skill-stats">
        <div ref={toolbarSentinelRef} aria-hidden />
        {/* One row, pinned while scrolling: every filter on the page lives here and applies to all of it. */}
        <div
          ref={toolbarRef}
          data-slot="stats-toolbar"
          data-stuck={toolbarStuck ? "" : undefined}
          className="sticky top-[var(--t3host-sticky-top,0px)] z-20 -mx-[var(--t3host-gutter,0px)] -mt-2 mb-2 flex flex-wrap items-center gap-2 border-transparent border-b px-[var(--t3host-gutter,0px)] py-2 transition-colors data-stuck:surface-glass data-stuck:border-border"
        >
          <Segmented
            aria-label={t("时间范围", "Range")}
            data-slot="range-filter"
            size="sm"
            value={range}
            onChange={setRange}
            options={rangeOptions()}
          />
          <Segmented
            aria-label={t("Skill 来源", "Skill source")}
            data-slot="source-filter"
            size="sm"
            value={source}
            onChange={setSource}
            options={sourceOptions(data?.summary.installedBySource)}
          />
          <EngineTriggerFilter
            provider={provider}
            onProvider={setProvider}
            trigger={trigger}
            onTrigger={setTrigger}
            providers={providerChoices}
          />
          {/* Search and actions wrap as one group, never leaving a lone button on a second row. */}
          <div className="ms-auto flex flex-1 items-center justify-end gap-1 max-sm:basis-full">
            <div className="relative me-1 min-w-28 max-w-48 flex-1 max-sm:max-w-none">
              <SearchIcon className="pointer-events-none absolute start-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                ref={searchRef}
                value={queryInput}
                onChange={(e) => setQueryInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && queryInput) {
                    e.preventDefault();
                    e.stopPropagation();
                    e.nativeEvent.stopPropagation();
                    setQueryInput("");
                  }
                }}
                placeholder={t("搜索 Skill 或线程", "Search skills or threads")}
                className="ps-7 pe-7"
                aria-label={t("搜索", "Search")}
              />
              {queryInput ? (
                <button
                  type="button"
                  aria-label={t("清空搜索", "Clear search")}
                  onClick={() => {
                    setQueryInput("");
                    searchRef.current?.focus();
                  }}
                  className="absolute end-1.5 top-1/2 flex size-4 -translate-y-1/2 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <XIcon className="size-3" />
                </button>
              ) : (
                <kbd
                  aria-hidden
                  className="pointer-events-none absolute end-2 top-1/2 -translate-y-1/2 rounded border bg-muted px-1 font-mono text-3xs text-muted-foreground"
                >
                  /
                </kbd>
              )}
            </div>
            {hasFilters ? (
              <Tooltip content={t("重置所有筛选条件", "Reset all filters")}>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t("重置筛选", "Reset filters")}
                  onClick={resetFilters}
                >
                  <RotateCcwIcon />
                </Button>
              </Tooltip>
            ) : null}
            <Tooltip
              content={
                data
                  ? t(
                      `刷新（重新读取 T3 Code 数据）· 同步于 ${formatRelative(data.summary.lastSyncedAt)}`,
                      `Refresh (re-read T3 Code data) · synced ${formatRelative(data.summary.lastSyncedAt)}`,
                    )
                  : t("刷新（重新读取 T3 Code 数据）", "Refresh (re-read T3 Code data)")
              }
            >
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t("刷新", "Refresh")}
                aria-busy={loading}
                onClick={() => setRefreshNonce((n) => n + 1)}
              >
                <RefreshCwIcon className={cn(loading && "animate-spin")} />
              </Button>
            </Tooltip>
            <Menu modal={false}>
              <MenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label={t("更多", "More")} />}>
                <EllipsisIcon />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem disabled={loading || query !== queryInput.trim()} onClick={() => exportAs("csv")}>
                  <DownloadIcon />
                  {t("导出 CSV", "Export CSV")}
                </MenuItem>
                <MenuItem disabled={loading || query !== queryInput.trim()} onClick={() => exportAs("json")}>
                  <DownloadIcon />
                  {t("导出 JSON", "Export JSON")}
                </MenuItem>
                <MenuSeparator />
                <MenuItem variant="destructive" onClick={() => setConfirmRebuild(true)}>
                  <TriangleAlertIcon />
                  {t("重建归档…", "Rebuild archive…")}
                </MenuItem>
              </MenuPopup>
            </Menu>
          </div>
        </div>

        <div className="flex flex-col gap-4" aria-busy={loading}>
          {report.error ? (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-lg border border-destructive/25 bg-destructive/5 px-3 py-2 text-xs"
            >
              <TriangleAlertIcon className="size-4 shrink-0 text-destructive-foreground" />
              <span className="min-w-0 flex-1 break-words">
                {data
                  ? t("刷新失败，仍显示上次结果", "Refresh failed. Showing the previous results.")
                  : t("读取统计失败", "Could not load stats")}{" "}
                · {report.error}
              </span>
              <Button
                size="xs"
                variant="outline"
                aria-busy={loading}
                onClick={() => setRefreshNonce((n) => n + 1)}
              >
                {t("重试", "Retry")}
              </Button>
            </div>
          ) : null}
          {!data ? (
            report.error ? null : (
              <LoadingState />
            )
          ) : (
            <ReportBody
              data={data}
              tab={tab}
              onTab={setTab}
              sortBy={sortBy}
              onSortBy={setSortBy}
              onSelect={selectSkill}
              provider={provider}
              sources={sources}
              unusedOpen={unusedOpen}
              onUnusedOpen={toggleUnused}
            />
          )}
        </div>
      </div>
      <ConfirmDialog
        open={confirmRebuild}
        onOpenChange={setConfirmRebuild}
        destructive
        title={t("重建 Skill 归档？", "Rebuild the skill archive?")}
        description={t(
          "归档会清空，并只从 T3 Code 当前仍保留的线程重新统计。T3 Code 已清理掉的历史记录将无法恢复。T3 Code 本身的数据不会被修改。",
          "The archive is cleared and recounted from the threads T3 Code still keeps. History T3 Code has already pruned cannot be recovered. T3 Code's own data is never modified.",
        )}
        confirmLabel={t("重建", "Rebuild")}
        onConfirm={rebuild}
      />
    </div>
  );
}

function LoadingState() {
  return (
    <div className="flex flex-col gap-4" role="status" aria-label={t("正在读取统计", "Loading statistics")}>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-[100px] rounded-xl" />
        ))}
      </div>
      <Skeleton className="h-[306px] rounded-xl" />
      <Skeleton className="h-48 rounded-xl" />
    </div>
  );
}

/** A summary number. Display only: the toolbar filters and the list card's tabs do the navigating. */
function Stat({
  label,
  value,
  sub,
  icon,
  bar,
}: {
  label: string;
  value: string;
  sub?: ReactNode;
  icon: ReactNode;
  bar?: ReactNode;
}) {
  return (
    <Card className="px-3.5 py-3" data-slot="stat">
      <div className="flex items-center gap-1.5 text-muted-foreground text-xs [&_svg]:size-3.5">
        {icon}
        {label}
      </div>
      <div className="mt-1 font-semibold text-xl tabular-nums leading-7">{value}</div>
      {sub ? <div className="text-pretty text-2xs text-muted-foreground">{sub}</div> : null}
      {bar}
    </Card>
  );
}

/** The toolbar's engine and trigger filters, folded into one menu. */
function EngineTriggerFilter({
  provider,
  onProvider,
  trigger,
  onTrigger,
  providers,
}: {
  provider: string;
  onProvider: (p: string) => void;
  trigger: TriggerKey;
  onTrigger: (t: TriggerKey) => void;
  providers: string[];
}) {
  const parts = [
    provider === "all" ? null : providerLabel(provider),
    trigger === "manual" ? t("手动", "Manual") : trigger === "auto" ? t("自动", "Auto") : null,
  ].filter(Boolean);
  const active = parts.length > 0;
  return (
    <Menu modal={false}>
      <MenuTrigger
        render={
          <Button
            size="xs"
            variant="outline"
            data-slot="engine-trigger-filter"
            title={t("按引擎和触发方式筛选", "Filter by engine and trigger")}
            className={cn("h-7", active && "border-ring/40 bg-accent/60 dark:bg-accent/60")}
          />
        }
      >
        {provider === "all" ? <ListFilterIcon /> : <ProviderIcon provider={provider} className="size-3.5" />}
        {active ? parts.join(" · ") : t("引擎 · 触发", "Engine · Trigger")}
      </MenuTrigger>
      <MenuPopup className="min-w-56">
        <MenuGroup>
          <MenuGroupLabel>{t("引擎", "Engine")}</MenuGroupLabel>
          <MenuRadioGroup value={provider} onValueChange={(v) => onProvider(String(v))}>
            <MenuRadioItem value="all">{t("全部引擎", "All engines")}</MenuRadioItem>
            {providers.map((p) => (
              <MenuRadioItem key={p} value={p}>
                <ProviderIcon provider={p} className="size-3.5" />
                {providerLabel(p)}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
        <MenuSeparator />
        <MenuGroup>
          <MenuGroupLabel>{t("触发方式", "Trigger")}</MenuGroupLabel>
          <MenuRadioGroup value={trigger} onValueChange={(v) => onTrigger(v as TriggerKey)}>
            <MenuRadioItem value="all">{t("全部", "Any")}</MenuRadioItem>
            <MenuRadioItem value="manual">
              <span className="flex-1">{t("手动", "Manual")}</span>
              <span className="ps-4 text-muted-foreground text-xs">
                {t("你在输入框里点名的", "Named in your prompt")}
              </span>
            </MenuRadioItem>
            <MenuRadioItem value="auto">
              <span className="flex-1">{t("自动", "Auto")}</span>
              <span className="ps-4 text-muted-foreground text-xs">
                {t("Agent 自己读取的", "Loaded by the agent")}
              </span>
            </MenuRadioItem>
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

const ReportBody = memo(function ReportBody({
  data,
  tab,
  onTab,
  sortBy,
  onSortBy,
  onSelect,
  provider,
  sources,
  unusedOpen,
  onUnusedOpen,
}: {
  data: SkillReport;
  tab: TabKey;
  onTab: (t: TabKey) => void;
  sortBy: SortKey;
  onSortBy: (s: SortKey) => void;
  onSelect: (name: string) => void;
  provider: string;
  sources: SkillSource[];
  unusedOpen: Partial<Record<SkillSource, boolean>>;
  onUnusedOpen: (source: SkillSource, open: boolean) => void;
}) {
  const s = data.summary;
  const query = data.filters.query;
  // The report's lifetime count covers the entire inventory. Search narrows the visible list.
  const neverUsed = query
    ? data.unusedSkills.filter((skill) => !skill.allTimeCount).length
    : s.neverUsedCount;
  const providers = data.providerOrder.length ? data.providerOrder : provider !== "all" ? [provider] : [];
  const manualPct = s.totalInvocations > 0 ? Math.round((s.manualCount / s.totalInvocations) * 100) : 0;
  const unusedSources = sources.filter((src) => s.unusedBySource[src] > 0);
  const headRef = useRef<HTMLDivElement>(null);
  const headSentinelRef = useRef<HTMLDivElement>(null);
  const headStuck = useStuck(headSentinelRef, headRef);
  return (
    <>
      {!s.dbFound ? (
        <div className="flex items-start gap-2 rounded-lg border border-warning/32 bg-warning/8 px-3 py-2 text-warning-foreground text-xs">
          <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
          <span>
            {t(
              "没有找到 T3 Code 的 statev2.sqlite，当前只显示已归档的数据。可在「设置 → 诊断」里查看原因。",
              "T3 Code's statev2.sqlite was not found; showing archived data only. See Settings → Diagnostics for details.",
            )}
          </span>
        </div>
      ) : null}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat
          icon={<ActivityIcon />}
          label={t("调用次数", "Invocations")}
          value={formatCount(s.totalInvocations)}
          sub={t(
            `手动 ${formatCount(s.manualCount)} · 自动 ${formatCount(s.autoCount)}`,
            `${formatCount(s.manualCount)} manual · ${formatCount(s.autoCount)} auto`,
          )}
          bar={
            s.totalInvocations > 0 ? (
              <div className="mt-2 flex h-1 overflow-hidden rounded-full bg-muted">
                <div className="h-full bg-info" style={{ width: `${manualPct}%` }} />
              </div>
            ) : null
          }
        />
        <Stat
          icon={<SparklesIcon />}
          label={t("用到的 Skill", "Skills used")}
          value={formatCount(s.uniqueSkillsUsed)}
          sub={
            !query && s.installedCount > 0
              ? t(
                  `已安装 ${formatCount(s.installedCount)} · 使用率 ${formatPercent(s.usedInstalledCount, s.installedCount)}`,
                  `${formatCount(s.installedCount)} installed · ${formatPercent(s.usedInstalledCount, s.installedCount)} active`,
                )
              : t(`已安装 ${formatCount(s.installedCount)} 个`, `${formatCount(s.installedCount)} installed`)
          }
        />
        <Stat
          icon={<MessagesSquareIcon />}
          label={t("涉及线程", "Threads")}
          value={formatCount(s.activeThreads)}
          sub={
            s.lastEventAt
              ? t(`最近 ${formatRelative(s.lastEventAt)}`, `Last ${formatRelative(s.lastEventAt)}`)
              : undefined
          }
        />
        <Stat
          icon={<FolderOpenIcon />}
          label={t("吃灰 Skill", "Unused skills")}
          value={formatCount(s.unusedCount)}
          sub={
            unusedSources.length > 1
              ? unusedSources.map((src, i) => (
                  <Fragment key={src}>
                    {i > 0 ? " · " : null}
                    <span className="whitespace-nowrap">
                      {`${sourceLabel(src)} ${formatCount(s.unusedBySource[src])}`}
                    </span>
                  </Fragment>
                ))
              : t(`${formatCount(neverUsed)} 个从未用过`, `${formatCount(neverUsed)} never used`)
          }
        />
      </div>

      {!query || s.totalInvocations > 0 ? (
        <Card>
          <CardHeader
            title={
              data.dailySeries.length < 2 ? t("引擎分布", "By engine") : t("每日调用", "Daily invocations")
            }
            description={
              data.dailySeries.length < 2
                ? t("所选时间段各引擎调用占比", "Share of invocations by engine in this period")
                : t(
                    "按引擎分色，悬停或用左右方向键查看每日明细",
                    "Hover or use the arrow keys to explore daily activity by engine",
                  )
            }
          />
          <div className="px-4 pb-4">
            {s.totalInvocations === 0 ? (
              <EmptyState
                icon={<ActivityIcon />}
                title={t("这段时间没有 Skill 调用", "No skill invocations in this period")}
                hint={t("换个时间范围或筛选条件试试。", "Try another range or filter.")}
              />
            ) : data.dailySeries.length < 2 ? (
              <ProviderBreakdown totals={s.providers} providers={providers} />
            ) : (
              <>
                <UsageChart series={data.dailySeries} providers={providers} />
                <Legend totals={s.providers} providers={providers} />
              </>
            )}
          </div>
        </Card>
      ) : null}

      <Card data-slot="stats-list">
        <div ref={headSentinelRef} aria-hidden />
        {/* The one place to switch lists; it pins below the toolbar while the list scrolls. */}
        <div
          ref={headRef}
          data-slot="stats-list-head"
          data-stuck={headStuck ? "" : undefined}
          className="sticky top-[calc(var(--t3host-sticky-top,0px)+var(--stats-toolbar-h,0px))] z-10 flex flex-wrap items-center justify-between gap-2 rounded-t-[11px] border-transparent border-b bg-card px-4 pt-3.5 pb-2 transition-colors data-stuck:rounded-none data-stuck:border-border"
        >
          <Segmented
            aria-label={t("列表", "List")}
            data-slot="list-tabs"
            value={tab}
            onChange={onTab}
            options={[
              { value: "ranking", label: t(`排行 ${s.uniqueSkillsUsed}`, `Ranking ${s.uniqueSkillsUsed}`) },
              { value: "unused", label: t(`吃灰 ${s.unusedCount}`, `Unused ${s.unusedCount}`) },
              { value: "recent", label: t("最近调用", "Recent") },
            ]}
          />
          {tab === "ranking" && data.skills.length > 1 ? (
            <Button
              size="xs"
              variant="ghost-muted"
              onClick={() => onSortBy(sortBy === "count" ? "recent" : "count")}
            >
              <ArrowUpDownIcon />
              {sortBy === "count" ? t("按次数", "By count") : t("按最近使用", "By recency")}
            </Button>
          ) : null}
        </div>
        {tab === "ranking" && query && !data.skills.length && s.unusedCount > 0 ? (
          <div className="flex flex-wrap items-center justify-center gap-2 px-4 py-6 text-sm">
            {t("匹配的 Skill 在这段时间没有调用记录。", "Matching skills have no calls in this period.")}
            <Button size="sm" variant="outline" onClick={() => onTab("unused")}>
              {t(
                `查看 ${s.unusedCount} 个匹配项`,
                s.unusedCount === 1 ? "View 1 match" : `View ${s.unusedCount} matches`,
              )}
              <ChevronRightIcon />
            </Button>
          </div>
        ) : tab === "ranking" && query && !data.skills.length ? (
          <EmptyState
            icon={<SearchIcon />}
            title={t("没有匹配的调用", "No matching invocations")}
            hint={t("换个关键词，或清空搜索条件。", "Try another keyword or clear the search.")}
          />
        ) : tab === "ranking" ? (
          <RankingList skills={data.skills} sortBy={sortBy} onSelect={onSelect} />
        ) : tab === "unused" ? (
          <UnusedList
            report={data}
            onSelect={onSelect}
            sources={sources}
            open={unusedOpen}
            onOpen={onUnusedOpen}
          />
        ) : (
          <RecentList events={data.recentEvents} onSelect={onSelect} />
        )}
      </Card>
      <p className="-mt-2 px-1 text-end text-2xs text-muted-foreground" data-slot="stats-footer">
        {t(
          `归档 ${formatCount(s.archiveTotal)} 条 · 同步于 ${formatRelative(s.lastSyncedAt)}`,
          `${formatCount(s.archiveTotal)} archived · synced ${formatRelative(s.lastSyncedAt)}`,
        )}
      </p>
    </>
  );
});

function RowButton({
  children,
  onClick,
  label,
}: {
  children: ReactNode;
  onClick: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="group flex w-full cursor-pointer items-center gap-3 px-4 py-2 max-sm:gap-2 max-sm:px-3 text-start outline-none transition-colors hover:bg-accent focus-visible:bg-accent"
    >
      {children}
      <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground/0 transition-colors group-hover:text-muted-foreground" />
    </button>
  );
}

function RankingList({
  skills,
  sortBy,
  onSelect,
}: {
  skills: SkillUsage[];
  sortBy: SortKey;
  onSelect: (n: string) => void;
}) {
  const [limit, setLimit] = useState(30);
  const sorted = useMemo(() => {
    if (sortBy === "count") return skills;
    return [...skills].sort(
      (a, b) => Date.parse(b.lastUsedAt || "") - Date.parse(a.lastUsedAt || "") || b.count - a.count,
    );
  }, [skills, sortBy]);
  if (!sorted.length) {
    return <EmptyState icon={<SparklesIcon />} title={t("没有调用记录", "No invocations")} />;
  }
  const max = skills[0]?.count || 1;
  return (
    <div className="pb-2" data-slot="ranking">
      {sorted.slice(0, limit).map((s, i) => {
        const providerEntries = Object.entries(s.providers).sort((a, b) => b[1] - a[1]);
        const barTitle = providerEntries.map(([p, n]) => `${providerLabel(p)} ${formatCount(n)}`).join(" · ");
        return (
          <RowButton key={s.name} onClick={() => onSelect(s.name)} label={s.name}>
            <span
              className={cn(
                "w-5 shrink-0 text-end text-xs tabular-nums",
                i < 3 ? "font-semibold text-foreground" : "text-muted-foreground",
              )}
            >
              {i + 1}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate font-medium text-sm" title={s.name}>
                  {s.name}
                </span>
                {s.project ? (
                  <ProjectBadge name={s.name} projectName={s.installedIn[0]} />
                ) : (
                  <SourceBadge source={s.source} plugin={s.plugin} />
                )}
                {!s.installed ? <Badge tone="warning">{t("已卸载", "Removed")}</Badge> : null}
              </div>
              <div className="mt-1 flex items-center gap-2">
                <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted" title={barTitle}>
                  <div className="flex h-full" style={{ width: `${(s.count / max) * 100}%` }}>
                    {providerEntries.map(([p, n]) => (
                      <div
                        key={p}
                        className="h-full"
                        style={{ width: `${(n / s.count) * 100}%`, background: providerColor(p) }}
                      />
                    ))}
                  </div>
                </div>
                <span className="flex shrink-0 items-center gap-1">
                  {providerEntries.map(([p]) => (
                    <ProviderIcon key={p} provider={p} className="size-3" />
                  ))}
                </span>
              </div>
            </div>
            <div className="w-24 shrink-0 text-end max-sm:w-16">
              <div className="font-medium text-sm tabular-nums">{formatCount(s.count)}</div>
              <div className="text-2xs text-muted-foreground">{formatRelative(s.lastUsedAt)}</div>
            </div>
          </RowButton>
        );
      })}
      {sorted.length > limit ? (
        <div className="px-4 pt-1">
          <Button size="xs" variant="ghost-muted" onClick={() => setLimit((l) => l + 50)}>
            {t(
              `再显示 ${Math.min(50, sorted.length - limit)} 个`,
              `Show ${Math.min(50, sorted.length - limit)} more`,
            )}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Unused skills grouped by source (personal, plugin, built-in), each group with what to do about
 * it. Built-in skills are rarely actionable, so their group starts collapsed when others show.
 */
function UnusedList({
  report,
  onSelect,
  sources,
  open,
  onOpen,
}: {
  report: SkillReport;
  onSelect: (n: string) => void;
  /** The toolbar's source filter; the unused list is already limited to it. */
  sources: SkillSource[];
  open: Partial<Record<SkillSource, boolean>>;
  onOpen: (source: SkillSource, open: boolean) => void;
}) {
  if (!report.unusedSkills.length) {
    return (
      <div className="pb-2">
        <EmptyState
          icon={<SparklesIcon />}
          title={
            report.filters.query
              ? t("没有匹配的吃灰 Skill", "No matching unused skills")
              : t("没有吃灰的 Skill", "No unused skills")
          }
          hint={
            report.filters.query
              ? t("换个关键词，或清空搜索条件。", "Try another keyword or clear the search.")
              : sources.length === ALL_SOURCES.length
                ? t(
                    "这段时间里，每个已安装的 Skill 都用到了。",
                    "Every installed skill was used in this period.",
                  )
                : t(
                    `这段时间里，每个已安装的${sourceLabel(sources[0])} Skill 都用到了。`,
                    `Every installed ${sourceLabel(sources[0]).toLowerCase()} skill was used in this period.`,
                  )
          }
        />
      </div>
    );
  }
  const groups = ALL_SOURCES.map((src) => ({
    source: src,
    items: report.unusedSkills.filter((u) => u.source === src),
  })).filter((g) => g.items.length > 0);
  const collapsible = groups.length > 1;
  return (
    <div className="pb-2" data-slot="unused">
      {groups.map((g) => {
        const expanded = !collapsible || (open[g.source] ?? g.source !== "system");
        const head = (
          <>
            {collapsible ? (
              <ChevronRightIcon
                className={cn("size-3.5 shrink-0 transition-transform", expanded && "rotate-90")}
              />
            ) : null}
            <span className="flex items-center gap-1.5 font-medium text-foreground text-xs [&_svg]:size-3.5 [&_svg]:text-muted-foreground">
              {SOURCE_ICON[g.source]}
              {sourceLabel(g.source)}
              <span className="tabular-nums">{formatCount(g.items.length)}</span>
            </span>
            <span className="min-w-0 truncate text-2xs">· {sourceAdvice(g.source)}</span>
          </>
        );
        return (
          <div key={g.source} data-slot="unused-group" data-source={g.source}>
            {collapsible ? (
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => onOpen(g.source, !expanded)}
                className="flex w-full cursor-pointer items-center gap-1.5 px-4 pt-2.5 pb-1.5 text-start text-muted-foreground outline-none hover:text-foreground focus-visible:bg-accent"
              >
                {head}
              </button>
            ) : (
              <div className="flex items-center gap-1.5 px-4 pt-2.5 pb-1.5 text-muted-foreground">{head}</div>
            )}
            {expanded ? <UnusedRows items={g.items} onSelect={onSelect} /> : null}
          </div>
        );
      })}
    </div>
  );
}

function UnusedRows({
  items,
  onSelect,
}: {
  items: SkillReport["unusedSkills"];
  onSelect: (n: string) => void;
}) {
  const { rpc } = useHost();
  const toast = useToast();
  const [limit, setLimit] = useState(40);
  const [copiedName, setCopiedName] = useState<string | null>(null);

  const copyTrigger = async (name: string) => {
    try {
      await navigator.clipboard.writeText(`$${name}`);
      setCopiedName(name);
      setTimeout(() => setCopiedName((cur) => (cur === name ? null : cur)), 1800);
      toast.show(t(`已复制 $${name}，可直接粘贴到对话使用`, `Copied $${name} — paste in chat to invoke`));
    } catch (err) {
      toast.show(String((err as Error).message || err), "error");
    }
  };
  const open = async (name: string) => {
    try {
      const res = await rpc<{ opened: boolean }>("skill-stats:openSkillFolder", { name });
      if (!res.opened)
        toast.show(t("找不到这个 Skill 的目录", "Could not find this skill's folder"), "error");
    } catch (err) {
      toast.show(String((err as Error).message || err), "error");
    }
  };
  return (
    <>
      {items.slice(0, limit).map((u) => (
        <div key={u.name} className="group flex items-center gap-2.5 px-4 py-2 hover:bg-accent/60">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className="cursor-pointer truncate font-medium text-sm hover:underline"
                onClick={() => onSelect(u.name)}
              >
                {u.name}
              </button>
              <SourceBadge source={u.source} plugin={u.plugin} />
              {u.installedIn.slice(0, 3).map((where) => (
                <Badge key={where} tone="info" className="max-sm:hidden">
                  {where}
                </Badge>
              ))}
            </div>
            {u.description ? (
              <p className="mt-0.5 line-clamp-1 text-muted-foreground text-xs">{u.description}</p>
            ) : null}
          </div>
          <div className="w-28 shrink-0 text-end text-2xs text-muted-foreground max-sm:hidden">
            {u.allTimeCount
              ? t(
                  `累计 ${u.allTimeCount} 次 · ${formatRelative(u.lastUsedAt)}`,
                  `${u.allTimeCount} total · ${formatRelative(u.lastUsedAt)}`,
                )
              : t("从未使用", "Never used")}
          </div>
          <Tooltip content={t(`复制 $${u.name}`, `Copy $${u.name}`)}>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t("复制调用名", "Copy invocation")}
              onClick={() => copyTrigger(u.name)}
            >
              {copiedName === u.name ? <CheckIcon className="text-success-foreground" /> : <CopyIcon />}
            </Button>
          </Tooltip>
          <Tooltip content={t("在文件管理器中显示", "Show in file manager")}>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t("打开目录", "Open folder")}
              onClick={() => open(u.name)}
            >
              <FolderOpenIcon />
            </Button>
          </Tooltip>
        </div>
      ))}
      {items.length > limit ? (
        <div className="px-4 pt-1">
          <Button size="xs" variant="ghost-muted" onClick={() => setLimit((l) => l + 50)}>
            {t(
              `再显示 ${Math.min(50, items.length - limit)} 个`,
              `Show ${Math.min(50, items.length - limit)} more`,
            )}
          </Button>
        </div>
      ) : null}
    </>
  );
}
