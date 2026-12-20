import type { Range } from "./types";

export const RANGE_DAYS: Record<Range, number | null> = {
  today: 0,
  "7d": 7,
  "30d": 30,
  all: null,
};

/** `YYYY-MM-DD` in the local time zone, or null for invalid input. */
export function localDateKey(isoOrDate: string | Date | null | undefined): string | null {
  if (isoOrDate === null || isoOrDate === undefined || isoOrDate === "") return null;
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function startOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

/** First instant included in `range` (local midnight), or null for "all". */
export function getRangeCutoff(range: string | undefined, now: Date = new Date()): Date | null {
  if (!range || range === "all") return null;
  if (range === "today") return startOfLocalDay(now);
  const days = RANGE_DAYS[range as Range];
  if (typeof days === "number" && days > 0) {
    const start = startOfLocalDay(now);
    start.setDate(start.getDate() - (days - 1));
    return start;
  }
  return null;
}
