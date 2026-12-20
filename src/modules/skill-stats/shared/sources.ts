// Where an installed skill comes from. This decides who manages it:
// - personal: a folder the user put in a skills directory; they can clean it up themselves.
// - plugin:   shipped inside a plugin the user installed; removed by uninstalling that plugin.
// - system:   bundled with a client or runtime (Codex `.system`, Antigravity built-ins, Codex
//             bundled plugins); updated with the client, nothing for the user to manage.

export type SkillSource = "personal" | "plugin" | "system";

/** Display and sort order: the skills the user can act on come first. */
export const SKILL_SOURCES: readonly SkillSource[] = ["personal", "plugin", "system"];

export function isSkillSource(value: unknown): value is SkillSource {
  return typeof value === "string" && (SKILL_SOURCES as readonly string[]).includes(value);
}

/**
 * Normalizes a source filter from RPC params or the CLI (an array or a comma-separated string).
 * Unknown values are dropped; nothing valid left means "all sources".
 */
export function normalizeSources(input: unknown): SkillSource[] {
  const raw = Array.isArray(input) ? input : typeof input === "string" ? input.split(",") : [];
  const picked = new Set(
    raw.map((v) => (typeof v === "string" ? v.trim().toLowerCase() : v)).filter(isSkillSource),
  );
  return picked.size ? SKILL_SOURCES.filter((s) => picked.has(s)) : [...SKILL_SOURCES];
}

export function sourceRank(source: SkillSource | null | undefined): number {
  const i = source ? SKILL_SOURCES.indexOf(source) : -1;
  return i === -1 ? SKILL_SOURCES.length : i;
}

/** `remotion@openai-curated-remote` → `remotion`. */
export function pluginDisplayName(plugin: string | null | undefined): string {
  if (!plugin) return "";
  const at = plugin.lastIndexOf("@");
  return at > 0 ? plugin.slice(0, at) : plugin;
}

export function emptySourceCounts(): Record<SkillSource, number> {
  return { personal: 0, plugin: 0, system: 0 };
}
