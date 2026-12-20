import { providerLabel, sortProviders } from "../modules/skill-stats/shared/providers";
import { SKILL_SOURCES, type SkillSource } from "../modules/skill-stats/shared/sources";
import type { SkillReport } from "../modules/skill-stats/shared/types";

const SOURCE_LABEL: Record<SkillSource, string> = { personal: "个人", plugin: "插件", system: "内置" };
const SOURCE_MARK: Record<SkillSource, string> = { personal: "", plugin: " +", system: " *" };

function sourceBreakdown(counts: Record<SkillSource, number>, sources: SkillSource[]): string {
  return SKILL_SOURCES.filter((s) => sources.includes(s))
    .map((s) => `${SOURCE_LABEL[s]} ${counts[s]}`)
    .join(" / ");
}

/** Human-readable leaderboard for `t3host skills`. */
export function formatTerminalReport(report: SkillReport, topN: number): string {
  const out: string[] = [];
  const s = report.summary;
  const sources = report.filters.sources;
  const allSources = sources.length === SKILL_SOURCES.length;
  out.push(
    `\n✦ T3Host · Skill 使用统计 (range=${report.filters.range}, provider=${report.filters.provider}${
      allSources ? "" : `, source=${sources.join(",")}`
    })`,
  );
  out.push(
    `  总调用: ${s.totalInvocations} 次 (手动 ${s.manualCount} / 自动 ${s.autoCount}) | 已用 Skill: ${s.uniqueSkillsUsed} | 已装: ${s.installedCount} (${sourceBreakdown(s.installedBySource, sources)}) | 吃灰: ${s.unusedCount}`,
  );
  out.push(
    `  引擎分布: ${
      sortProviders(s.providers)
        .map((p) => `${providerLabel(p)} ${s.providers[p]}`)
        .join(" · ") || "-"
    } | 归档累计: ${s.archiveTotal} 条\n`,
  );

  if (report.skills.length === 0) {
    out.push("  当前筛选条件下暂无 Skill 调用记录。\n");
  } else {
    out.push("  排名  次数  Skill 名称                     引擎分布              触发(手/自)  最近使用");
    out.push("  ----  ----  -----------------------------  --------------------  -----------  ----------");
    for (const [idx, item] of report.skills.slice(0, topN).entries()) {
      const provParts = sortProviders(item.providers).map(
        (p) => `${providerLabel(p).split(" ")[0]}:${item.providers[p]}`,
      );
      const nameCol = (item.name + (item.source ? SOURCE_MARK[item.source] : "")).slice(0, 29).padEnd(29);
      const provCol = provParts.join(" ").padEnd(20);
      const trigCol = `${item.manualCount}/${item.autoCount}`.padEnd(11);
      const lastCol = item.lastUsedAt ? item.lastUsedAt.slice(0, 10) : "-";
      out.push(
        `  #${String(idx + 1).padEnd(3)}  ${String(item.count).padStart(4)}  ${nameCol}  ${provCol}  ${trigCol}  ${lastCol}`,
      );
    }
    if (report.skills.length > topN) {
      out.push(`  … 还有 ${report.skills.length - topN} 个，传 --top 100 或运行 t3host web 查看全部`);
    }
    out.push(
      "  (+ 插件 Skill · * 内置 Skill；--source personal,plugin,system 按来源筛选，--no-builtin 隐藏内置)\n",
    );
  }

  if (report.unusedSkills.length > 0) {
    const sample = report.unusedSkills
      .slice(0, 12)
      .map((u) => u.name)
      .join(", ");
    out.push(
      `  吃灰 Skill (${report.unusedSkills.length} 个: ${sourceBreakdown(s.unusedBySource, sources)}${
        sources.length > 1 ? "，个人在前" : ""
      }): ${sample}${report.unusedSkills.length > 12 ? " …" : ""}\n`,
    );
  }
  return out.join("\n");
}
