// Attribution of skill usage from T3 Code turn items and user messages.
// Regression guards (do not weaken): Codex PowerShell `\\` paths, Antigravity `Read` with a
// leading `/C:/...`, Claude `Skill` tool calls, and SQL/audit commands that merely mention SKILL.md.

export type AliasMap = Map<string, string>;

export interface SkillHit {
  skill: string;
  sourcePath: string;
  evidence?: "tool";
}

const SKILL_PATH_RE =
  /(?:^|[\s'"`(=,;])((?:[A-Za-z]:[\\/]+|~[\\/]+|[\\/]+|[./\\]{1,3})[^\s'"`|;&><\r\n]*?[\\/]+skills[\\/]+(?:\.system[\\/]+)?([^\\/'"`\s*?<>|]+)[\\/]+SKILL\.md)(?=$|[\s'"`|;&><)\r\n,;:])/gi;

const READ_TOOL_NAMES = new Set(["read", "read_file", "view_file", "readfile", "file_read"]);

const READ_CMD_HINTS =
  /\b(?:get-content|gc|cat|type|head|tail|sed|less|more|bat|nl|awk|readalltext|read_text|open\s*\(|fs\.readfile)/i;

const WRITE_OR_AUDIT_CMD_HINTS =
  /\b(?:set-content|out-file|add-content|remove-item|copy-item|move-item|new-item|get-childitem|select-string|sqlite3|skills-sync|rm\s+-|mv\s+|cp\s+|rg\s+|grep\s+|find\s+)/i;

type Json = Record<string, any>;

export function canonicalizeSkillName(rawName: unknown, aliasToCanonical?: AliasMap): string | null {
  if (!rawName || typeof rawName !== "string") return null;
  let cleaned = rawName.trim();
  const alias = (s: string) => aliasToCanonical?.get(s.toLowerCase());
  if (alias(cleaned)) return alias(cleaned) as string;
  if (cleaned.includes(":")) {
    const shortPart = (cleaned.split(":").pop() || "").trim();
    if (shortPart && alias(shortPart)) return alias(shortPart) as string;
    if (shortPart) cleaned = shortPart;
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(cleaned)) return null;
  return alias(cleaned) ?? cleaned;
}

export function extractSkillPathsFromString(str: unknown, aliasToCanonical?: AliasMap): SkillHit[] {
  if (!str || typeof str !== "string") return [];
  const found: SkillHit[] = [];
  const seen = new Set<string>();
  SKILL_PATH_RE.lastIndex = 0;
  for (let m = SKILL_PATH_RE.exec(str); m !== null; m = SKILL_PATH_RE.exec(str)) {
    const fullPath = m[1];
    const dirSegment = m[2];
    if (!dirSegment || dirSegment === "." || dirSegment === "..") continue;
    const name = canonicalizeSkillName(dirSegment, aliasToCanonical);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    found.push({ skill: name, sourcePath: fullPath });
  }
  return found;
}

const stripLeadingSlashDrive = (p: string) => p.replace(/^\/([A-Za-z]:\/)/, "$1");

export function extractToolSkills(
  itemType: string,
  payload: unknown,
  aliasToCanonical?: AliasMap,
): SkillHit[] {
  if (!payload || typeof payload !== "object") return [];
  const p = payload as Json;

  if (itemType === "dynamic_tool") {
    const toolName = String(p.toolName || "").trim();
    const toolLower = toolName.toLowerCase();

    if (toolLower === "skill" || toolLower === "use_skill" || toolLower === "invoke_skill") {
      const rawSkill =
        p.input?.skill ||
        p.input?.skillName ||
        p.input?.name ||
        (typeof p.title === "string" ? p.title.replace(/^Skill:\s*/i, "") : "");
      const name = canonicalizeSkillName(rawSkill, aliasToCanonical);
      return name ? [{ skill: name, sourcePath: `tool:${toolName}`, evidence: "tool" }] : [];
    }

    if (READ_TOOL_NAMES.has(toolLower)) {
      const candidates = [
        p.input?.Path,
        p.input?.path,
        p.input?.file_path,
        p.input?.filePath,
        p.input?.target_file,
        p.title,
      ].filter((v): v is string => typeof v === "string" && /skill\.md/i.test(v));

      for (const candidate of candidates) {
        const hits = extractSkillPathsFromString(` ${stripLeadingSlashDrive(candidate)} `, aliasToCanonical);
        if (hits.length > 0) return hits.map((h) => ({ ...h, evidence: "tool" as const }));
      }
    }
    return [];
  }

  if (itemType === "file_read") {
    const candidate = p.input?.Path || p.input?.path || p.input?.file_path || p.path || p.title;
    if (typeof candidate === "string" && /skill\.md/i.test(candidate)) {
      return extractSkillPathsFromString(` ${stripLeadingSlashDrive(candidate)} `, aliasToCanonical).map(
        (h) => ({ ...h, evidence: "tool" as const }),
      );
    }
    return [];
  }

  if (itemType === "command_execution") {
    const cmd: string =
      typeof p.input === "string"
        ? p.input
        : typeof p.input?.command === "string"
          ? p.input.command
          : typeof p.input?.cmd === "string"
            ? p.input.cmd
            : "";
    if (!cmd || !/skill\.md/i.test(cmd)) return [];
    if (/statev2\.sqlite|orchestration_v2_|SELECT\s+.*FROM/i.test(cmd)) return [];

    const wholeHasRead = READ_CMD_HINTS.test(cmd);
    const segments = cmd.split(/(?:\r?\n|&&|\|\||;)/);
    const results: SkillHit[] = [];
    const seen = new Set<string>();

    for (const seg of segments) {
      if (!/skill\.md/i.test(seg)) continue;
      if (
        WRITE_OR_AUDIT_CMD_HINTS.test(seg) &&
        !/\b(?:get-content|gc|cat|sed|head|tail|bat|type)\b/i.test(seg)
      ) {
        continue;
      }
      const isVarAssign = /^\s*\$[a-zA-Z_]\w*\s*=/.test(seg) || /\b[a-zA-Z_]\w*\s*=\s*['"]/.test(seg);
      if (
        !READ_CMD_HINTS.test(seg) &&
        !(isVarAssign && wholeHasRead && !WRITE_OR_AUDIT_CMD_HINTS.test(cmd))
      ) {
        continue;
      }
      for (const hit of extractSkillPathsFromString(seg, aliasToCanonical)) {
        if (!seen.has(hit.skill)) {
          seen.add(hit.skill);
          results.push({ ...hit, evidence: "tool" });
        }
      }
    }
    return results;
  }

  return [];
}

export interface ManualHit {
  skill: string;
  sigil: string;
}

/**
 * `$skill` / `/skill` (including registered `$plugin:skill` / `/plugin:skill` aliases) mentions
 * in user messages, matched only against installed skill names.
 */
export function extractManualSkills(text: unknown, aliasToCanonical?: AliasMap): ManualHit[] {
  if (!text || typeof text !== "string" || !aliasToCanonical || aliasToCanonical.size === 0) return [];
  const cleaned = text
    .replace(/\[Assistant quote\]\(t3-citation:\/\/[^)]+\)/g, " ")
    .replace(/https?:\/\/[^\s)]+/g, " ")
    .replace(/file:\/\/\/[^\s)]+/g, " ");

  const found: ManualHit[] = [];
  const seen = new Set<string>();
  const re =
    /(?:^|[\s([（【「,，。:：;；])([$/])([a-zA-Z][a-zA-Z0-9_-]{1,63}(?::[a-zA-Z][a-zA-Z0-9_-]{1,63})?)(?=$|[\s)\]）】」,，。:：;；!?！？])/g;
  for (let m = re.exec(cleaned); m !== null; m = re.exec(cleaned)) {
    const sigil = m[1];
    const token = m[2].toLowerCase();
    const canonical = aliasToCanonical.get(token);
    if (!canonical || seen.has(canonical)) continue;
    const shortLen = token.includes(":") ? token.slice(token.indexOf(":") + 1).length : token.length;
    if (sigil === "/" && shortLen < 3) continue;
    seen.add(canonical);
    found.push({ skill: canonical, sigil });
  }
  return found;
}
