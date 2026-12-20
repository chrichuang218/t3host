/** Engines T3 Code ships today, in T3's own usage-page order. Unknown ids are kept verbatim. */
export const KNOWN_PROVIDERS = [
  "codex",
  "claude",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "muse",
] as const;

export type ProviderTotals = Record<string, number>;

/** Maps T3 Code provider/driver identifiers onto stable stats keys. */
export function normalizeProvider(raw: unknown): string {
  if (!raw || typeof raw !== "string") return "unknown";
  const lower = raw.trim().toLowerCase();
  if (!lower) return "unknown";
  if (lower === "claudeagent" || lower === "claude-code" || lower === "claude_code") return "claude";
  if (lower.startsWith("codex")) return "codex";
  if (lower.startsWith("antigravity") || lower === "agy") return "antigravity";
  if (lower.startsWith("claude")) return "claude";
  return lower;
}

export function addProvider(totals: ProviderTotals, provider: string, n = 1): void {
  const key = provider || "unknown";
  totals[key] = (totals[key] || 0) + n;
}

/** Known engines first (T3 order), then any others by count. */
export function sortProviders(totals: ProviderTotals): string[] {
  const known = KNOWN_PROVIDERS as readonly string[];
  return Object.keys(totals)
    .filter((p) => (totals[p] || 0) > 0)
    .sort((a, b) => {
      const ia = known.indexOf(a);
      const ib = known.indexOf(b);
      if (ia >= 0 && ib >= 0) return ia - ib;
      if (ia >= 0) return -1;
      if (ib >= 0) return 1;
      return (totals[b] || 0) - (totals[a] || 0) || a.localeCompare(b);
    });
}

/** Display names used by T3 Code's own usage page. */
export const PROVIDER_LABELS: Record<string, string> = {
  codex: "Codex",
  claude: "Claude Code",
  grok: "Grok",
  cursor: "Grok Build",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  pi: "Pi",
  muse: "Muse Code",
  unknown: "Unknown",
};

export function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider.charAt(0).toUpperCase() + provider.slice(1);
}
