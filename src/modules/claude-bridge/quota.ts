import { array, freshDiagnosis, type Identity, type Issue, object } from "./contract";

export interface Limit {
  used: number;
  resetsAt: string | null;
}

interface QuotaWindows {
  session?: Limit;
  weekly?: Limit;
}

export type QuotaReading = QuotaWindows & { checkedAt: number };

export type Diagnosis =
  | { login: false; issue: Issue }
  | {
      login: true;
      issue: "unavailable" | "timeout" | "unsupported";
      previous?: QuotaReading;
    }
  | ({ login: true; issue: null } & QuotaWindows);

function limit(utilization: unknown, reset: number): Limit | undefined {
  if (
    typeof utilization !== "number" ||
    !Number.isFinite(utilization) ||
    utilization < 0 ||
    utilization > 100
  )
    return;
  return { used: utilization, resetsAt: Number.isFinite(reset) ? new Date(reset).toISOString() : null };
}

export const quotaFreshMs = 30_000;

// Resolve only the account already verified against the launcher pin.
export function accountRow(registry: unknown, account: Identity) {
  const rows = array(object(registry).accounts)
    .map(object)
    .filter((a) => a.number === Number(account.name));
  const row = rows[0];
  if (
    rows.length !== 1 ||
    row.status !== "ready" ||
    row.code_unlinked ||
    (row.profile_id ?? row.id) !== account.profile
  )
    return;
  return row;
}

// The guest samples each window; the host timestamps completion separately.
// A partial report must not make a retained window look newly observed.
export function reportedQuota(registry: unknown, account: Identity, now: number): QuotaReading | undefined {
  const row = accountRow(registry, account);
  if (!row || (row.usage_status !== "reported" && row.usage_status !== "partial")) return;
  const quota = object(row.quota);
  const at = quota.observed_at;
  if (
    typeof at !== "number" ||
    !Number.isSafeInteger(at) ||
    typeof row.usage_checked_at !== "number" ||
    !Number.isSafeInteger(row.usage_checked_at) ||
    row.usage_checked_at < at ||
    row.usage_checked_at * 1000 > now ||
    !freshDiagnosis(at * 1000, now)
  )
    return;
  const window = (raw: unknown) => {
    const { observed_at, used_percentage, resets_at } = object(raw);
    if (observed_at !== at || typeof resets_at !== "number" || !Number.isSafeInteger(resets_at)) return;
    if (resets_at === 0) return limit(used_percentage, NaN);
    const reset = new Date(resets_at * 1000).getTime();
    if (reset > now) return limit(used_percentage, reset);
  };
  const session = window(quota.five_hour);
  const weekly = window(quota.seven_day);
  if (session || weekly) return { checkedAt: at * 1000, session, weekly };
}

// Account windows only. A model-specific weekly row must never replace weekly_all.
export function sdkWindows(raw: unknown) {
  const rates = object(raw);
  function window(value: unknown, kind: string) {
    const { utilization, resets_at } = object(value);
    const direct = limit(utilization, typeof resets_at === "string" ? Date.parse(resets_at) : NaN);
    if (direct) return direct;
    let candidate: Limit | undefined;
    for (const entry of array(rates.limits)) {
      const row = object(entry);
      if (row.kind !== kind) continue;
      const reset = typeof row.resets_at === "string" ? Date.parse(row.resets_at) : NaN;
      if (row.resets_at != null && !Number.isFinite(reset)) continue;
      const next = limit(row.percent, reset);
      if (!next) continue;
      if (candidate && (candidate.used !== next.used || candidate.resetsAt !== next.resetsAt)) return;
      candidate = next;
    }
    return candidate;
  }
  return { session: window(rates.five_hour, "session"), weekly: window(rates.seven_day, "weekly_all") };
}

// T3 asks the guest for get_usage (percentages), not rate_limit_event (fractions).
export function readLimits(raw: unknown): Diagnosis {
  const { rate_limits_available, rate_limits } = object(raw);
  if (rate_limits_available === false) return { login: true, issue: "unsupported" };
  const { session, weekly } = sdkWindows(rate_limits);
  if (rate_limits_available !== true || (!session && !weekly)) return { login: true, issue: "unavailable" };
  return { login: true, issue: null, session, weekly };
}
