import { ArrowLeftIcon, CheckIcon, CopyIcon, FolderOpenIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import type { InstalledSkill, SkillReport } from "../../../../modules/skill-stats/shared/types";
import { formatCount, formatDateTime, formatRelative } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useHost } from "../../lib/rpc";
import { useAsync } from "../../lib/use-async";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Card, CardHeader, EmptyState, Skeleton } from "../../ui/card";
import { Segmented } from "../../ui/segmented";
import { useToast } from "../shared/toast";
import { Legend, ProviderBreakdown, type RangeKey, RecentList, rangeOptions } from "./parts";
import { ProjectBadge, SourceBadge } from "./sources";
import { UsageChart } from "./UsageChart";

interface DetailPayload {
  report: SkillReport;
  installed: InstalledSkill | null;
}

export function SkillDetail({
  name,
  initialRange,
  onBack,
}: {
  name: string;
  initialRange: RangeKey;
  onBack: () => void;
}) {
  const { rpc } = useHost();
  const toast = useToast();
  const [range, setRange] = useState<RangeKey>(initialRange);
  const [copied, setCopied] = useState(false);
  const detail = useAsync(
    () => rpc<DetailPayload>("skill-stats:getSkillDetail", { name, range }),
    `${name}|${range}`,
  );
  const data = detail.data;
  const s = data?.report.summary;
  const skillRow = data?.report.skills[0];
  const providers = data?.report.providerOrder ?? [];

  const copyTrigger = async () => {
    try {
      await navigator.clipboard.writeText(`$${name}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
      toast.show(t(`已复制 $${name}，可直接粘贴到对话使用`, `Copied $${name} — paste in chat to invoke`));
    } catch (err) {
      toast.show(String((err as Error).message || err), "error");
    }
  };

  const openFolder = async () => {
    const res = await rpc<{ opened: boolean }>("skill-stats:openSkillFolder", { name }).catch(() => ({
      opened: false,
    }));
    if (!res.opened) toast.show(t("找不到这个 Skill 的目录", "Could not find this skill's folder"), "error");
  };

  return (
    <div className="flex flex-col gap-4" data-slot="skill-detail">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" onClick={onBack} className="-ms-2">
          <ArrowLeftIcon />
          {t("全部 Skill", "All skills")}
        </Button>
        <Segmented
          className="ms-auto"
          aria-label={t("时间范围", "Range")}
          value={range}
          onChange={setRange}
          options={rangeOptions()}
        />
      </div>

      <div className="flex items-start justify-between gap-4 max-md:flex-col">
        <div className="min-w-0 max-w-full">
          <div className="flex flex-wrap items-center gap-1.5">
            <h2 className="truncate font-semibold text-lg">{name}</h2>
            {data?.installed ? (
              data.installed.project ? (
                <ProjectBadge
                  name={name}
                  projectName={data.installed.installedIn[0]}
                  pathHint={data.installed.path}
                />
              ) : (
                <SourceBadge source={data.installed.source} plugin={data.installed.plugin} />
              )
            ) : null}
            {data && !data.installed ? <Badge tone="warning">{t("未安装", "Not installed")}</Badge> : null}
            {data?.installed && !data.installed.project
              ? data.installed.installedIn.map((w) => (
                  <Badge key={w} tone="info">
                    {w}
                  </Badge>
                ))
              : null}
          </div>
          <p className="mt-1 text-muted-foreground text-sm [overflow-wrap:anywhere]">
            {data?.installed?.description || (data ? t("没有描述", "No description") : " ")}
          </p>
        </div>
        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" className="max-w-full" onClick={copyTrigger}>
            {copied ? <CheckIcon className="text-success-foreground" /> : <CopyIcon />}
            <span className="truncate">{copied ? t("已复制", "Copied") : `$${name}`}</span>
          </Button>
          {data?.installed ? (
            <Button size="sm" variant="outline" onClick={openFolder}>
              <FolderOpenIcon />
              {t("打开目录", "Open folder")}
            </Button>
          ) : null}
        </div>
      </div>

      {detail.error ? (
        <Card>
          <EmptyState
            icon={<TriangleAlertIcon />}
            title={t("读取失败", "Failed to load")}
            hint={detail.error}
          />
          <div className="flex justify-center pb-4">
            <Button size="sm" variant="outline" onClick={detail.reload}>
              {t("重试", "Retry")}
            </Button>
          </div>
        </Card>
      ) : !data || !s ? (
        <>
          <Skeleton className="h-20 rounded-xl" />
          <Skeleton className="h-64 rounded-xl" />
        </>
      ) : (
        <>
          <Card className="grid grid-cols-2 divide-border sm:grid-cols-4 sm:divide-x">
            {[
              [t("调用", "Invocations"), formatCount(s.totalInvocations)],
              [
                t("手动 / 自动", "Manual / auto"),
                `${formatCount(s.manualCount)} / ${formatCount(s.autoCount)}`,
              ],
              [t("线程", "Threads"), formatCount(s.activeThreads)],
              [
                t("最近使用", "Last used"),
                s.lastEventAt ? formatRelative(s.lastEventAt) : t("从未", "Never"),
              ],
            ].map(([label, value]) => (
              <div key={label} className="px-4 py-3">
                <div className="text-muted-foreground text-xs">{label}</div>
                <div className="mt-0.5 font-semibold text-base tabular-nums">{value}</div>
              </div>
            ))}
          </Card>

          <Card>
            <CardHeader
              title={t("每日调用", "Daily invocations")}
              description={
                skillRow
                  ? t(
                      `首次 ${formatDateTime(skillRow.firstUsedAt)} · 最近 ${formatDateTime(skillRow.lastUsedAt)}`,
                      `First ${formatDateTime(skillRow.firstUsedAt)} · last ${formatDateTime(skillRow.lastUsedAt)}`,
                    )
                  : undefined
              }
            />
            <div className="px-4 pb-4">
              {s.totalInvocations === 0 ? (
                <EmptyState
                  title={
                    range === "all"
                      ? t("从未被调用过", "Never invoked yet")
                      : t("这段时间没有调用", "Not invoked in this period")
                  }
                  hint={
                    range === "all"
                      ? t(
                          "这个 Skill 目前还没有任何调用记录。",
                          "No invocations have been recorded for this skill yet.",
                        )
                      : t("换成「全部」看看历史记录。", "Switch to All to see its history.")
                  }
                />
              ) : data.report.dailySeries.length < 2 ? (
                <ProviderBreakdown totals={s.providers} providers={providers} />
              ) : (
                <>
                  <UsageChart series={data.report.dailySeries} providers={providers} />
                  <Legend totals={s.providers} providers={providers} />
                </>
              )}
            </div>
          </Card>

          <Card>
            <CardHeader
              title={t("调用记录", "Invocations")}
              description={t(
                `最近 ${data.report.recentEvents.length} 次`,
                `Latest ${data.report.recentEvents.length}`,
              )}
            />
            <RecentList events={data.report.recentEvents} showSkill={false} />
          </Card>
        </>
      )}
    </div>
  );
}
