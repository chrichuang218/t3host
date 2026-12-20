// Strictly read-only scan of T3 Code's statev2.sqlite projections.

import fs from "node:fs";
import { openStateDbReadOnly, stateTables } from "../../../core/statedb";
import { normalizeProvider } from "../shared/providers";
import type { SkillEvent } from "../shared/types";
import { type AliasMap, extractManualSkills, extractToolSkills } from "./extract";

/** Projection tables skill-stats depends on (checked by `t3host doctor`). */
export const REQUIRED_TABLES = [
  "orchestration_v2_projection_threads",
  "orchestration_v2_projection_provider_threads",
  "orchestration_v2_projection_messages",
  "orchestration_v2_projection_turn_items",
] as const;

interface ThreadMeta {
  title: string;
  provider: string;
  createdAt: string;
}

type Row = Record<string, any>;

export { openStateDbReadOnly };

/** Lists which required projection tables are missing (empty array = schema compatible). */
export function missingStateTables(dbPath: string): string[] {
  const db = openStateDbReadOnly(dbPath);
  try {
    const present = stateTables(db);
    return REQUIRED_TABLES.filter((t) => !present.has(t));
  } finally {
    db.close();
  }
}

export interface ProjectWorkspace {
  title: string;
  root: string;
}

/** Reads active project workspace roots registered in T3 Code (best-effort; empty if table absent). */
export function readProjectWorkspaces(dbPath: string): ProjectWorkspace[] {
  if (!dbPath || !fs.existsSync(dbPath)) return [];
  const db = openStateDbReadOnly(dbPath);
  try {
    const rows = db
      .prepare("SELECT title, workspace_root FROM projection_projects WHERE deleted_at IS NULL")
      .all() as Row[];
    const seen = new Set<string>();
    const out: ProjectWorkspace[] = [];
    for (const r of rows) {
      const root = typeof r.workspace_root === "string" ? r.workspace_root.trim() : "";
      if (!root) continue;
      const key = process.platform === "win32" ? root.toLowerCase() : root;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ title: typeof r.title === "string" ? r.title.trim() : "", root });
    }
    return out;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

export function scanStateDb(
  dbPath: string,
  aliasToCanonical: AliasMap,
): { dbFound: boolean; events: SkillEvent[] } {
  if (!dbPath || !fs.existsSync(dbPath)) return { dbFound: false, events: [] };

  const db = openStateDbReadOnly(dbPath);
  try {
    const threadMeta = new Map<string, ThreadMeta>();
    for (const r of db
      .prepare(
        "SELECT thread_id, title, default_provider, created_at FROM orchestration_v2_projection_threads",
      )
      .all() as Row[]) {
      threadMeta.set(r.thread_id, {
        title: r.title || "",
        provider: normalizeProvider(r.default_provider),
        createdAt: r.created_at || "",
      });
    }

    const providerThreadMap = new Map<string, string>();
    for (const r of db
      .prepare("SELECT provider_thread_id, provider FROM orchestration_v2_projection_provider_threads")
      .all() as Row[]) {
      providerThreadMap.set(r.provider_thread_id, normalizeProvider(r.provider));
    }

    // run key -> (skill -> manual event)
    const manualByRun = new Map<string, Map<string, SkillEvent>>();
    for (const r of db
      .prepare(
        `SELECT message_id, thread_id, run_id, created_at, payload_json
         FROM orchestration_v2_projection_messages
         WHERE role = 'user'
           AND (payload_json LIKE '%$%' OR payload_json LIKE '%/%')`,
      )
      .iterate() as Iterable<Row>) {
      let payload: Row;
      try {
        payload = JSON.parse(r.payload_json);
      } catch {
        continue;
      }
      const text = typeof payload?.text === "string" ? payload.text : "";
      if (!text) continue;
      const mentions = extractManualSkills(text, aliasToCanonical);
      if (mentions.length === 0) continue;

      const meta = threadMeta.get(r.thread_id) || { title: "", provider: "unknown" };
      const runKey: string = r.run_id || `msg:${r.message_id}`;
      let skillMap = manualByRun.get(runKey);
      if (!skillMap) {
        skillMap = new Map();
        manualByRun.set(runKey, skillMap);
      }
      for (const m of mentions) {
        if (skillMap.has(m.skill)) continue;
        skillMap.set(m.skill, {
          key: `${runKey}::${m.skill}`,
          skill: m.skill,
          provider: meta.provider,
          trigger: "manual",
          evidence: "manual",
          timestamp: r.created_at || payload.createdAt || new Date().toISOString(),
          threadId: r.thread_id || "",
          threadTitle: meta.title || "",
          runId: r.run_id || "",
          sourcePath: `${m.sigil}${m.skill}`,
        });
      }
    }

    const eventsByKey = new Map<string, SkillEvent>();
    for (const r of db
      .prepare(
        `SELECT turn_item_id, thread_id, run_id, provider_thread_id, type, updated_at, payload_json
         FROM orchestration_v2_projection_turn_items
         WHERE type IN ('dynamic_tool', 'command_execution', 'file_read')
           AND payload_json LIKE '%skill%'`,
      )
      .iterate() as Iterable<Row>) {
      // SQLite LIKE folds ASCII case. One pass over large tool outputs is enough.
      // Only the three item types above are understood by extractToolSkills.
      if (
        typeof r.payload_json !== "string" ||
        !/skill\.md|"skill"|"use_skill"|"invoke_skill"/i.test(r.payload_json)
      )
        continue;
      let payload: Row;
      try {
        payload = JSON.parse(r.payload_json);
      } catch {
        continue;
      }
      const hits = extractToolSkills(r.type, payload, aliasToCanonical);
      if (hits.length === 0) continue;

      const meta = threadMeta.get(r.thread_id) || { title: "", provider: "unknown" };
      const provider =
        (r.provider_thread_id && providerThreadMap.get(r.provider_thread_id)) || meta.provider || "unknown";
      const runId: string = r.run_id || payload.runId || "";
      const timestamp: string = payload.startedAt || payload.completedAt || r.updated_at || "";

      for (const hit of hits) {
        // Paginated reads of the same SKILL.md within one run count once.
        const key = runId ? `${runId}::${hit.skill}` : `${r.turn_item_id}::${hit.skill}`;
        const manualInfo = runId ? manualByRun.get(runId)?.get(hit.skill) : null;
        const trigger = manualInfo ? "manual" : "auto";

        const existing = eventsByKey.get(key);
        if (!existing) {
          eventsByKey.set(key, {
            key,
            skill: hit.skill,
            provider,
            trigger,
            evidence: manualInfo ? "manual+tool" : "tool",
            timestamp,
            threadId: r.thread_id || "",
            threadTitle: meta.title || "",
            runId,
            sourcePath: hit.sourcePath || "",
          });
        } else {
          if (trigger === "manual") {
            existing.trigger = "manual";
            existing.evidence = "manual+tool";
          }
          if (timestamp && (!existing.timestamp || timestamp < existing.timestamp))
            existing.timestamp = timestamp;
        }
      }
    }

    for (const skillMap of manualByRun.values()) {
      for (const ev of skillMap.values()) {
        if (!eventsByKey.has(ev.key)) eventsByKey.set(ev.key, ev);
      }
    }

    return { dbFound: true, events: [...eventsByKey.values()] };
  } finally {
    try {
      db.close();
    } catch {}
  }
}
