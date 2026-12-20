import { locale, t } from "./i18n";

// Intl constructors are expensive on long lists and during chart hover.
function createFormatters(lang: string) {
  return {
    count: new Intl.NumberFormat(lang),
    compact: new Intl.NumberFormat(lang, { notation: "compact", maximumFractionDigits: 1 }),
    short: new Intl.DateTimeFormat(lang, { month: "short", day: "numeric" }),
    long: new Intl.DateTimeFormat(lang, { weekday: "short", month: "short", day: "numeric" }),
    dateTime: new Intl.DateTimeFormat(lang, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }),
    relative: new Intl.RelativeTimeFormat(lang, { numeric: "auto" }),
  };
}
const byLocale = new Map<string, ReturnType<typeof createFormatters>>();
function formats() {
  const lang = locale();
  let value = byLocale.get(lang);
  if (!value) {
    value = createFormatters(lang);
    byLocale.set(lang, value);
  }
  return value;
}

export function formatCount(n: number): string {
  return formats().count.format(n);
}

export function formatCompact(n: number): string {
  return formats().compact.format(n);
}

export function formatPercent(part: number, total: number): string {
  if (!total) return "0%";
  const pct = (part / total) * 100;
  return `${pct >= 10 || pct === 0 ? Math.round(pct) : pct.toFixed(1)}%`;
}

/** "Dec 9" / "12月9日" from a local `YYYY-MM-DD` key. */
export function formatDayShort(day: string): string {
  const d = new Date(`${day}T00:00:00`);
  if (Number.isNaN(d.getTime())) return day;
  return formats().short.format(d);
}

export function formatDayLong(day: string): string {
  const d = new Date(`${day}T00:00:00`);
  if (Number.isNaN(d.getTime())) return day;
  return formats().long.format(d);
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return formats().dateTime.format(d);
}

export function formatRelative(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return t("从未", "never");
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "—";
  const diff = Math.round((then - now) / 1000);
  const abs = Math.abs(diff);
  const rtf = formats().relative;
  if (abs < 45) return t("刚刚", "just now");
  if (abs < 3600) return rtf.format(Math.round(diff / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(diff / 3600), "hour");
  if (abs < 86400 * 30) return rtf.format(Math.round(diff / 86400), "day");
  if (abs < 86400 * 365) return rtf.format(Math.round(diff / (86400 * 30)), "month");
  return rtf.format(Math.round(diff / (86400 * 365)), "year");
}
