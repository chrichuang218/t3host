import { freshDiagnosis, quotaStaleMs } from "../../../../modules/claude-bridge/contract";
import type { CageStatus } from "../../../../modules/claude-bridge/dashboard";
import type { Diagnosis, Limit } from "../../../../modules/claude-bridge/diagnostic";

export function displayLimits(d: Diagnosis | undefined, now: number) {
  if (!d?.login) return;
  if (!d.issue) return d;
  if (d.previous && freshDiagnosis(d.previous.checkedAt, now)) return d.previous;
}

/** When the shown quota was read: a failed refresh's prior reading, a synced sample, or the check itself. */
export function limitsReadAt(state: CageStatus | null | undefined, now: number): number | undefined {
  const limits = displayLimits(state?.diagnosis, now);
  if (!limits) return;
  return "checkedAt" in limits ? limits.checkedAt : (state?.quotaCheckedAt ?? state?.diagnosisCheckedAt);
}

/** Whether a shown quota reading is old enough to be marked out of date. */
export function isStaleReading(readAt: number | undefined, now: number): boolean {
  return readAt !== undefined && now - readAt >= quotaStaleMs;
}

/** Parses a limit's ISO reset timestamp into epoch ms, or null if absent/invalid. */
export function limitResetMs(limit: Limit | undefined): number | null {
  if (!limit?.resetsAt) return null;
  const reset = Date.parse(limit.resetsAt);
  return Number.isFinite(reset) ? reset : null;
}

/** Whether a quota window has already reached or passed its reset time. */
export function isExpiredLimit(limit: Limit | undefined, now: number): boolean {
  const reset = limitResetMs(limit);
  return reset !== null && reset <= now;
}

/** Earliest future reset timestamp across session and weekly limits, or Infinity if none. */
export function nextLimitResetMs(diagnosis: Diagnosis | undefined, now: number): number {
  const limits = displayLimits(diagnosis, now);
  if (!limits) return Infinity;
  let earliest = Infinity;
  for (const limit of [limits.session, limits.weekly]) {
    const reset = limitResetMs(limit);
    if (reset !== null && reset > now && reset < earliest) earliest = reset;
  }
  return earliest;
}
