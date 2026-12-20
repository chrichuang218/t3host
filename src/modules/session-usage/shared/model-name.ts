// Model ids as engines report them carry suffixes that prices do not: a context-size variant
// (`glm-5.4[1m]`) or a thinking level (`gemini-4-neon-xhigh`).

const EFFORT_SUFFIX = /-(?:none|minimal|low|medium|high|xhigh|max|extra|thinking)$/;

/** Lookup keys for a model id, most specific first (lower-cased, without duplicates). */
export function modelKeys(raw: string): string[] {
  const keys: string[] = [];
  const push = (key: string) => {
    if (key && !keys.includes(key)) keys.push(key);
  };
  const full = raw.trim().toLowerCase();
  push(full);
  const noVariant = full.replace(/\[[^\]]*\]$/, "");
  push(noVariant);
  push(noVariant.replace(EFFORT_SUFFIX, ""));
  return keys;
}

/** The name usage is grouped and priced under: no variant, no thinking level. */
export function baseModelName(raw: string): string {
  const keys = modelKeys(raw);
  return keys[keys.length - 1] ?? "";
}
