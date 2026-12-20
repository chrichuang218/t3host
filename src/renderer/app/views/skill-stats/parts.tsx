import { HistoryIcon } from "lucide-react";
import { useState } from "react";
import type { SkillReport } from "../../../../modules/skill-stats/shared/types";
import { ProviderIcon, providerColor, providerLabel } from "../../icons/providers";
import { formatCount, formatDateTime, formatPercent, formatRelative } from "../../lib/format";
import { t } from "../../lib/i18n";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { EmptyState } from "../../ui/card";
import { Tooltip } from "../../ui/tooltip";
import { ProviderShareBar } from "./UsageChart";

export type RangeKey = "today" | "7d" | "30d" | "all";

export function rangeOptions() {
  return [
    { value: "today" as const, label: t("今天", "Today") },
    { value: "7d" as const, label: t("7 天", "7D") },
    { value: "30d" as const, label: t("30 天", "30D") },
    { value: "all" as const, label: t("全部", "All") },
  ];
}

/** Engine totals under the chart. Display only: the toolbar's filter is the one engine control. */
export function Legend({ totals, providers }: { totals: Record<string, number>; providers: string[] }) {
  return (
    <div className="mt-3 flex flex-wrap gap-1.5" data-slot="chart-legend">
      {providers.map((p) => (
        <span key={p} className="inline-flex items-center gap-1.5 px-1.5 py-0.5 text-xs">
          <span className="size-2 rounded-full" style={{ background: providerColor(p) }} />
          <ProviderIcon provider={p} className="size-3.5" />
          <span className="text-muted-foreground">{providerLabel(p)}</span>
          <span className="font-medium tabular-nums">{formatCount(totals[p] || 0)}</span>
        </span>
      ))}
    </div>
  );
}

export function ProviderBreakdown({
  totals,
  providers,
}: {
  totals: Record<string, number>;
  providers: string[];
}) {
  const sum = providers.reduce((acc, p) => acc + (totals[p] || 0), 0);
  return (
    <div className="flex flex-col gap-2.5 py-2">
      <ProviderShareBar totals={totals} providers={providers} className="h-2" />
      {providers.map((p) => (
        <div key={p} className="flex items-center gap-2 text-sm">
          <ProviderIcon provider={p} />
          <span className="flex-1">{providerLabel(p)}</span>
          <span className="text-muted-foreground text-xs tabular-nums">
            {formatPercent(totals[p] || 0, sum)}
          </span>
          <span className="w-12 text-end tabular-nums">{formatCount(totals[p] || 0)}</span>
        </div>
      ))}
    </div>
  );
}

export function RecentList({
  events,
  onSelect,
  showSkill = true,
}: {
  events: SkillReport["recentEvents"];
  onSelect?: (n: string) => void;
  /** False in a skill's detail view, where every row is the same skill. */
  showSkill?: boolean;
}) {
  const [limit, setLimit] = useState(30);
  if (!events.length)
    return <EmptyState icon={<HistoryIcon />} title={t("没有最近调用", "No recent invocations")} />;
  return (
    <div className="pb-2" data-slot="recent">
      {events.slice(0, limit).map((e) => (
        <div key={e.key} className="flex items-center gap-3 px-4 py-1.5 text-sm hover:bg-accent/60">
          <ProviderIcon provider={e.provider} className="size-3.5" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              {!showSkill ? (
                <span className="truncate">{e.threadTitle || t("（无标题线程）", "(untitled thread)")}</span>
              ) : onSelect ? (
                <button
                  type="button"
                  className="cursor-pointer truncate font-medium hover:underline"
                  onClick={() => onSelect(e.skill)}
                >
                  {e.skill}
                </button>
              ) : (
                <span className="truncate font-medium">{e.skill}</span>
              )}
              <Badge tone={e.trigger === "manual" ? "info" : "default"}>
                {e.trigger === "manual" ? t("手动", "Manual") : t("自动", "Auto")}
              </Badge>
            </div>
            {showSkill ? (
              <div className="truncate text-muted-foreground text-xs">
                {e.threadTitle || t("（无标题线程）", "(untitled thread)")}
              </div>
            ) : null}
          </div>
          <Tooltip content={formatDateTime(e.timestamp)}>
            <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
              {formatRelative(e.timestamp)}
            </span>
          </Tooltip>
        </div>
      ))}
      {events.length > limit ? (
        <div className="px-4 pt-1">
          <Button size="xs" variant="ghost-muted" onClick={() => setLimit((l) => l + 50)}>
            {t(
              `再显示 ${Math.min(50, events.length - limit)} 条`,
              `Show ${Math.min(50, events.length - limit)} more`,
            )}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
