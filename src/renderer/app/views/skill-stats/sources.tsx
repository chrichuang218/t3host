import { BlocksIcon, PackageIcon, UserIcon } from "lucide-react";
import type { ReactNode } from "react";
import {
  pluginDisplayName,
  SKILL_SOURCES,
  type SkillSource,
} from "../../../../modules/skill-stats/shared/sources";
import { formatCount } from "../../lib/format";
import { t } from "../../lib/i18n";
import { Badge } from "../../ui/badge";

export const ALL_SOURCES: SkillSource[] = [...SKILL_SOURCES];

/** The toolbar's source choice: every source, or exactly one. */
export type SourceKey = SkillSource | "all";

export function sourceLabel(source: SkillSource): string {
  return source === "personal"
    ? t("个人", "Personal")
    : source === "plugin"
      ? t("插件", "Plugin")
      : t("内置", "Built-in");
}

export function sourceHint(source: SkillSource): string {
  return source === "personal"
    ? t("你放进 Skill 目录的，可自行清理", "Folders you added; yours to clean up")
    : source === "plugin"
      ? t(
          "随你安装的插件提供，卸载插件即移除",
          "Come with plugins you installed; uninstall the plugin to remove",
        )
      : t("随客户端或运行时分发和更新", "Ship and update with a client or runtime");
}

/** What to do about unused skills of a source (the Unused tab's group headers). */
export function sourceAdvice(source: SkillSource): string {
  return source === "personal"
    ? t(
        "可打开目录自行清理，T3Host 不会删除任何文件",
        "Open a folder to clean up; T3Host never deletes files",
      )
    : source === "plugin"
      ? t(
          "要移除请在 Codex 或 Claude Code 中卸载整个插件",
          "Uninstall the plugin in Codex or Claude Code to remove them",
        )
      : t("随客户端更新，一般无需处理", "Update with their client; usually nothing to do");
}

export const SOURCE_ICON: Record<SkillSource, ReactNode> = {
  personal: <UserIcon />,
  plugin: <PackageIcon />,
  system: <BlocksIcon />,
};

/** Options for the toolbar's source control; `counts` (installed skills) go in the tooltips. */
export function sourceOptions(counts?: Record<SkillSource, number>) {
  return [
    { value: "all" as SourceKey, label: t("全部来源", "All sources") },
    ...ALL_SOURCES.map((s) => ({
      value: s as SourceKey,
      label: sourceLabel(s),
      title: counts
        ? t(
            `${sourceHint(s)}（已安装 ${formatCount(counts[s])} 个）`,
            `${sourceHint(s)} (${formatCount(counts[s])} installed)`,
          )
        : sourceHint(s),
    })),
  ];
}

/** Badge for plugin and built-in skills; personal skills need none. */
export function SourceBadge({ source, plugin }: { source: SkillSource | null; plugin?: string | null }) {
  if (source === "system") {
    return <Badge title={sourceHint("system")}>{t("内置", "Built-in")}</Badge>;
  }
  if (source === "plugin") {
    const name = pluginDisplayName(plugin);
    return (
      <Badge tone="info" title={plugin ? `${sourceHint("plugin")} · ${plugin}` : sourceHint("plugin")}>
        {name ? t(`插件 · ${name}`, `Plugin · ${name}`) : t("插件", "Plugin")}
      </Badge>
    );
  }
  return null;
}

/** Badge for skills located inside a project repository rather than a global skills directory. */
export function ProjectBadge({
  name,
  projectName,
  pathHint,
}: {
  name: string;
  projectName?: string | null;
  pathHint?: string | null;
}) {
  const label =
    projectName && projectName !== name
      ? t(`项目 · ${projectName}`, `Project · ${projectName}`)
      : t("项目", "Project");
  const title = pathHint
    ? t(`项目级 Skill · ${pathHint}`, `Project skill · ${pathHint}`)
    : projectName
      ? t(`位于项目 ${projectName} 内的 Skill`, `Skill inside project ${projectName}`)
      : t("位于项目仓库内的 Skill", "Skill inside a project repository");
  return <Badge title={title}>{label}</Badge>;
}
