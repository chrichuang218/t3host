import { KNOWN_PROVIDERS } from "../shared/providers";
import type { ProviderTotals, SkillReport } from "../shared/types";

/** Escapes a CSV cell and neutralises spreadsheet formula injection (=, +, -, @, tab, CR). */
export function csvCell(val: unknown): string {
  const s = val === null || val === undefined ? "" : String(val);
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function providerCells(totals: ProviderTotals): (number | string)[] {
  const known = KNOWN_PROVIDERS as readonly string[];
  const other = Object.entries(totals)
    .filter(([p, n]) => !known.includes(p) && n > 0)
    .map(([p, n]) => `${p}:${n}`)
    .join(";");
  return [...known.map((p) => totals[p] || 0), other];
}

export function reportToCsv(report: Pick<SkillReport, "skills" | "unusedSkills">): string {
  const headers = [
    "skill",
    "count",
    "manual_count",
    "auto_count",
    "threads_count",
    ...KNOWN_PROVIDERS,
    "other_engines",
    "installed",
    "source",
    "plugin",
    "installed_in",
    "last_used_at",
    "description",
  ];
  const lines = [headers.join(",")];
  for (const s of report.skills) {
    lines.push(
      [
        s.name,
        s.count,
        s.manualCount,
        s.autoCount,
        s.threadsCount,
        ...providerCells(s.providers),
        s.installed ? "yes" : "no",
        s.source || "",
        s.plugin || "",
        (s.installedIn || []).join(";"),
        s.lastUsedAt || "",
        s.description || "",
      ]
        .map(csvCell)
        .join(","),
    );
  }
  for (const u of report.unusedSkills) {
    lines.push(
      [
        u.name,
        0,
        0,
        0,
        0,
        ...providerCells({}),
        "yes",
        u.source,
        u.plugin || "",
        (u.installedIn || []).join(";"),
        u.lastUsedAt || "",
        u.description || "",
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return `﻿${lines.join("\r\n")}\r\n`;
}
