// Minimal YAML front-matter reader for SKILL.md. Only the top-level `name` and `description`
// scalars are needed, but they come in every form skill authors use: plain (possibly spanning
// several lines), 'single' or "double" quoted, and `|` / `>` block scalars with chomping
// indicators. No dependency on a YAML library (the published package has none).

export interface SkillFrontmatter {
  name: string;
  description: string;
}

const KEY_RE = /^([A-Za-z0-9_.-]+)[ \t]*:(?:[ \t]*(.*))?$/;
const BLOCK_RE = /^([|>])(?:[+-]?\d?|\d[+-])?[ \t]*(?:#.*)?$/;

/** Lines between the opening `---` and the closing `---` / `...` (or the end of a truncated head). */
function frontmatterLines(text: string): string[] | null {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;
  const out: string[] = [];
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) return out;
    out.push(lines[i]);
  }
  return out;
}

const isBlank = (line: string) => line.trim() === "";
const indentOf = (line: string) => line.match(/^[ \t]*/)?.[0].length ?? 0;
const stripComment = (s: string) => s.replace(/(^|[ \t])#.*$/, "").trimEnd();

/** The indented (or blank) lines that belong to the value of the top-level key on line `i`. */
function valueBody(lines: string[], i: number): { body: string[]; next: number } {
  let j = i + 1;
  while (j < lines.length && (isBlank(lines[j]) || /^[ \t]/.test(lines[j]))) j++;
  return { body: lines.slice(i + 1, j), next: j };
}

/** YAML line folding: a single line break becomes a space, each blank line a newline. */
function fold(parts: string[]): string {
  let out = "";
  let pendingBreaks = 0;
  let started = false;
  for (const part of parts) {
    if (part === "") {
      pendingBreaks++;
      continue;
    }
    if (started) out += pendingBreaks > 0 ? "\n".repeat(pendingBreaks) : " ";
    out += part;
    started = true;
    pendingBreaks = 0;
  }
  return out;
}

function blockScalar(indicator: string, body: string[]): string {
  const digit = indicator.match(/\d/)?.[0];
  const firstContent = body.find((l) => !isBlank(l));
  const indent = digit ? Number(digit) : firstContent ? indentOf(firstContent) : 0;
  const lines = body.map((l) => (isBlank(l) ? "" : l.slice(Math.min(indent, indentOf(l)))));
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (indicator.startsWith("|")) return lines.join("\n");
  // Folded: more-indented lines keep their line breaks, as in YAML.
  let out = "";
  let prev: "start" | "text" | "more" | "blank" = "start";
  for (const line of lines) {
    if (line === "") {
      out += "\n";
      prev = "blank";
    } else if (/^[ \t]/.test(line)) {
      out += (prev === "text" || prev === "more" ? "\n" : "") + line;
      prev = "more";
    } else {
      out += (prev === "text" ? " " : prev === "more" ? "\n" : "") + line;
      prev = "text";
    }
  }
  return out;
}

const ESCAPES: Record<string, string> = {
  "0": "\0",
  a: "\x07",
  b: "\b",
  t: "\t",
  "\t": "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  e: "\x1b",
  " ": " ",
  '"': '"',
  "/": "/",
  "\\": "\\",
  N: "\u0085",
  _: " ",
  L: " ",
  P: " ",
};

function quotedScalar(first: string, body: string[]): string {
  const quote = first[0];
  const raw = [first.slice(1), ...body].join("\n");
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (quote === '"' && ch === "\\") {
      const next = raw[i + 1] ?? "";
      if (next === "\n") {
        // Escaped line break: join without a space, dropping the next line's indentation.
        i += 2;
        while (raw[i] === " " || raw[i] === "\t") i++;
        continue;
      }
      const hex = next === "x" ? 2 : next === "u" ? 4 : next === "U" ? 8 : 0;
      if (hex) {
        const code = Number.parseInt(raw.slice(i + 2, i + 2 + hex), 16);
        if (Number.isFinite(code)) out += String.fromCodePoint(code);
        i += 2 + hex;
        continue;
      }
      out += ESCAPES[next] ?? next;
      i += 2;
      continue;
    }
    if (quote === "'" && ch === "'") {
      if (raw[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      break;
    }
    if (quote === '"' && ch === '"') break;
    if (ch === "\n") {
      // Fold the line break: trailing/leading whitespace goes, blank lines become newlines.
      out = out.replace(/[ \t]+$/, "");
      let breaks = 0;
      while (i < raw.length && (raw[i] === "\n" || raw[i] === " " || raw[i] === "\t")) {
        if (raw[i] === "\n") breaks++;
        i++;
      }
      out += breaks > 1 ? "\n".repeat(breaks - 1) : " ";
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function plainScalar(first: string, body: string[]): string {
  const parts = [stripComment(first).trim()];
  for (const line of body) {
    if (isBlank(line)) parts.push("");
    else if (/^[ \t]*#/.test(line)) break;
    else parts.push(stripComment(line).trim());
  }
  while (parts.length && parts[parts.length - 1] === "") parts.pop();
  while (parts.length && parts[0] === "") parts.shift();
  return fold(parts);
}

function scalarValue(rest: string, body: string[]): string {
  const value = rest.trim();
  if (BLOCK_RE.test(value)) return blockScalar(value, body);
  if (value.startsWith('"') || value.startsWith("'")) return quotedScalar(value, body);
  if (!stripComment(value)) {
    // `description:` with the value starting on the next (indented) line, e.g. a quoted string.
    const k = body.findIndex((l) => !isBlank(l) && !/^[ \t]*#/.test(l));
    const start = k === -1 ? "" : body[k].trim();
    if (start.startsWith('"') || start.startsWith("'")) return quotedScalar(start, body.slice(k + 1));
  }
  return plainScalar(value, body);
}

/** Reads the top-level `name` and `description` of a SKILL.md (empty strings when absent). */
export function parseFrontmatter(text: string): SkillFrontmatter {
  const result: SkillFrontmatter = { name: "", description: "" };
  const lines = frontmatterLines(text);
  if (!lines) return result;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(KEY_RE);
    if (!m) continue;
    const key = m[1];
    if (key !== "name" && key !== "description") continue;
    const { body, next } = valueBody(lines, i);
    if (!result[key]) result[key] = scalarValue(m[2] ?? "", body).trim();
    i = next - 1;
  }
  return result;
}
