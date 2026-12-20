// Reads which plugins Codex has installed from `~/.codex/config.toml`. Codex's plugin cache also
// holds marketplace plugins that were only browsed or synced, never installed; the config lists
// the installed ones as `[plugins."<name>@<marketplace>"]` tables with `enabled = true|false`.
// This is a deliberately small TOML subset reader (no dependency): table headers, dotted keys,
// booleans and inline tables, skipping multi-line strings.

/** One key path segment: "quoted", 'literal' or bare. */
const KEY_SEGMENT = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*/y;

function parseKeyPath(text: string): string[] | null {
  const parts: string[] = [];
  let pos = 0;
  for (;;) {
    KEY_SEGMENT.lastIndex = pos;
    const m = KEY_SEGMENT.exec(text);
    if (!m) return null;
    parts.push(m[1] ?? m[2] ?? m[3]);
    pos = KEY_SEGMENT.lastIndex;
    if (pos >= text.length) return parts;
    if (text[pos] !== ".") return null;
    pos++;
  }
}

/** Index of the first `=` outside quotes, or -1. */
function assignmentIndex(line: string): number {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "=") return i;
    else if (ch === "#") return -1;
  }
  return -1;
}

function stripComment(value: string): string {
  return value.replace(/\s+#.*$/, "").trim();
}

/**
 * Maps `name@marketplace` to its `enabled` flag (true when the table has no `enabled` key).
 * Returns null when the config lists no plugins at all, so callers can fall back to the cache.
 */
export function parseCodexPlugins(configText: string): Map<string, boolean> | null {
  const plugins = new Map<string, boolean>();
  let table: string[] = [];
  let multiline: string | null = null;

  const record = (path: string[], value: string) => {
    if (path[0] !== "plugins") return;
    if (path.length === 2) {
      // `"<id>" = { enabled = false }` inside [plugins], or a bare `plugins."<id>" = { ... }`.
      if (!value.startsWith("{")) return;
      const enabled = /\benabled\s*=\s*(true|false)\b/.exec(value);
      plugins.set(path[1], enabled ? enabled[1] === "true" : true);
    } else if (path.length === 3 && path[2] === "enabled" && /^(true|false)$/.test(value)) {
      plugins.set(path[1], value === "true");
    }
  };

  for (const raw of configText.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (multiline) {
      if (line.includes(multiline)) multiline = null;
      continue;
    }
    if (!line || line.startsWith("#")) continue;

    const header = /^\[(?!\[)\s*(.+?)\s*\](?:\s*#.*)?$/.exec(line);
    if (header) {
      table = parseKeyPath(header[1]) ?? ["\0invalid"];
      if (table[0] === "plugins" && table.length === 2) plugins.set(table[1], plugins.get(table[1]) ?? true);
      continue;
    }
    if (line.startsWith("[[")) {
      table = ["\0array"];
      continue;
    }

    const eq = assignmentIndex(line);
    if (eq === -1) continue;
    const key = parseKeyPath(line.slice(0, eq).trim());
    const value = stripComment(line.slice(eq + 1).trim());
    for (const delim of ['"""', "'''"]) {
      if (value.startsWith(delim) && !value.slice(3).includes(delim)) multiline = delim;
    }
    if (!key || multiline) continue;
    record([...table, ...key], value);
  }
  return plugins.size ? plugins : null;
}
