// Daily invocations per engine. The curve, scale and tooltip follow T3 Code's
// `components/usage/UsageProviderChart.tsx` (MIT, (c) T3 Tools Inc.).
import { type PointerEvent, useId, useMemo, useState } from "react";
import type { DailyBucket } from "../../../../modules/skill-stats/shared/types";
import { ProviderIcon, providerColor, providerLabel } from "../../icons/providers";
import { formatCount, formatDayLong, formatDayShort } from "../../lib/format";
import { t } from "../../lib/i18n";

const VIEW_WIDTH = 960;
const VIEW_HEIGHT = 220;
const PLOT_TOP = 8;
const TICK_COUNT = 4;

interface Point {
  x: number;
  y: number;
}

function monotoneTangents(points: readonly Point[]): number[] {
  const count = points.length;
  if (count < 2) return [0];
  const slopes: number[] = [];
  for (let i = 0; i < count - 1; i++) {
    const a = points[i] as Point;
    const b = points[i + 1] as Point;
    const dx = b.x - a.x;
    slopes.push(dx === 0 ? 0 : (b.y - a.y) / dx);
  }
  const tangents = Array.from({ length: count }, () => 0);
  tangents[0] = slopes[0] ?? 0;
  tangents[count - 1] = slopes[count - 2] ?? 0;
  for (let i = 1; i < count - 1; i++) {
    const prev = slopes[i - 1] ?? 0;
    const next = slopes[i] ?? 0;
    tangents[i] = prev * next <= 0 ? 0 : (prev + next) / 2;
  }
  for (let i = 0; i < count - 1; i++) {
    const slope = slopes[i] ?? 0;
    if (slope === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
      continue;
    }
    const a = (tangents[i] ?? 0) / slope;
    const b = (tangents[i + 1] ?? 0) / slope;
    const magnitude = a * a + b * b;
    if (magnitude > 9) {
      const scale = 3 / Math.sqrt(magnitude);
      tangents[i] = scale * a * slope;
      tangents[i + 1] = scale * b * slope;
    }
  }
  return tangents;
}

export function curvePath(points: readonly Point[]): string {
  if (points.length < 2) return "";
  const tangents = monotoneTangents(points);
  const first = points[0] as Point;
  let d = `M${first.x.toFixed(2)},${first.y.toFixed(2)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const from = points[i] as Point;
    const to = points[i + 1] as Point;
    const dx = to.x - from.x;
    const c1y = from.y + ((tangents[i] ?? 0) * dx) / 3;
    const c2y = to.y - ((tangents[i + 1] ?? 0) * dx) / 3;
    d += ` C${(from.x + dx / 3).toFixed(2)},${c1y.toFixed(2)} ${(to.x - dx / 3).toFixed(2)},${c2y.toFixed(2)} ${to.x.toFixed(2)},${to.y.toFixed(2)}`;
  }
  return d;
}

export function niceScale(peak: number, count = TICK_COUNT): { max: number; ticks: number[] } {
  if (peak <= 0) return { max: count, ticks: Array.from({ length: count + 1 }, (_, i) => i) };
  const rawStep = peak / count;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const step = Math.max((normalized > 5 ? 10 : normalized > 2 ? 5 : normalized > 1 ? 2 : 1) * magnitude, 1);
  const max = Math.ceil(peak / step) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= max + step * 1e-6; v += step) ticks.push(v);
  return { max, ticks };
}

function labelIndexes(length: number): number[] {
  if (length <= 1) return [0];
  if (length <= 7) return Array.from({ length }, (_, i) => i);
  const picks = new Set([0, Math.round((length - 1) / 3), Math.round(((length - 1) * 2) / 3), length - 1]);
  return [...picks].sort((a, b) => a - b);
}

export function UsageChart({ series, providers }: { series: DailyBucket[]; providers: string[] }) {
  const gradPrefix = useId();
  const [hover, setHover] = useState<number | null>(null);
  const { scale, stepX, paths, toY } = useMemo(() => {
    const peak = series.reduce(
      (max, day) => providers.reduce((inner, p) => Math.max(inner, day.providers[p] || 0), max),
      0,
    );
    const scale = niceScale(peak);
    const stepX = series.length < 2 ? 0 : VIEW_WIDTH / (series.length - 1);
    const toY = (v: number) => VIEW_HEIGHT - (v / scale.max) * (VIEW_HEIGHT - PLOT_TOP);
    const paths = providers.map((provider) => {
      const line = curvePath(
        series.map((day, i) => ({ x: i * stepX, y: toY(day.providers[provider] || 0) })),
      );
      return {
        provider,
        line,
        area: line ? `${line} L${VIEW_WIDTH},${VIEW_HEIGHT} L0,${VIEW_HEIGHT} Z` : "",
      };
    });
    return { scale, stepX, paths, toY };
  }, [series, providers]);

  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (!box.width || series.length < 2) return;
    const fraction = Math.min(1, Math.max(0, (e.clientX - box.left) / box.width));
    setHover(Math.round(fraction * (series.length - 1)));
  };

  const hovered = hover !== null ? series[hover] : undefined;
  const selected = hovered ?? series.at(-1);
  const accessibleValue =
    selected &&
    [
      formatDayLong(selected.day),
      t(`共 ${selected.total} 次`, `${selected.total} total`),
      ...providers.map((p) => `${providerLabel(p)} ${selected.providers[p] || 0}`),
    ].join(", ");
  // Keep the selected day and its tooltip aligned while the window resizes.
  const xPct = hover === null || series.length < 2 ? 0 : (hover / (series.length - 1)) * 100;
  const tipLeft = xPct > 50 ? `${xPct}% - var(--tip-width) - 0.75rem` : `${xPct}% + 0.75rem`;

  return (
    <div className="flex flex-col gap-1">
      <div className="flex gap-2">
        <div aria-hidden className="relative h-44 w-10 shrink-0">
          {scale.ticks.map((tick) => (
            <span
              key={tick}
              className="absolute right-0 -translate-y-1/2 text-3xs text-muted-foreground tabular-nums"
              style={{ top: `${(toY(tick) / VIEW_HEIGHT) * 100}%` }}
            >
              {formatCount(tick)}
            </span>
          ))}
        </div>
        <div
          className="relative h-44 min-w-0 flex-1 rounded-sm has-[:focus-visible]:ring-1 has-[:focus-visible]:ring-ring"
          onPointerMove={onMove}
          onPointerLeave={(e) => {
            if (!e.currentTarget.matches(":focus-within")) setHover(null);
          }}
          data-slot="usage-chart"
        >
          <input
            type="range"
            min={0}
            max={series.length - 1}
            value={hovered && hover !== null ? hover : series.length - 1}
            aria-label={t("每日调用，按左右方向键切换日期", "Daily activity, use arrow keys to change dates")}
            aria-valuetext={accessibleValue}
            className="pointer-events-none absolute inset-0 h-full w-full opacity-0"
            onFocus={(e) => setHover(e.currentTarget.valueAsNumber)}
            onChange={(e) => setHover(e.currentTarget.valueAsNumber)}
            onBlur={() => setHover(null)}
          />
          <svg
            className="h-full w-full overflow-visible"
            viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
            preserveAspectRatio="none"
            aria-hidden
          >
            <defs>
              {providers.map((provider, i) => (
                <linearGradient key={provider} id={`${gradPrefix}-area-${i}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={providerColor(provider)} stopOpacity={0.22} />
                  <stop offset="100%" stopColor={providerColor(provider)} stopOpacity={0.01} />
                </linearGradient>
              ))}
            </defs>
            {scale.ticks.map((tick) => (
              <line
                key={tick}
                x1={0}
                x2={VIEW_WIDTH}
                y1={toY(tick)}
                y2={toY(tick)}
                stroke="currentColor"
                strokeWidth={1}
                className="text-border"
                vectorEffect="non-scaling-stroke"
              />
            ))}
            {paths.map(({ provider, area }, i) => (
              <path key={provider} d={area} fill={`url(#${gradPrefix}-area-${i})`} />
            ))}
            {paths.map(({ provider, line }) => (
              <path
                key={provider}
                d={line}
                fill="none"
                stroke={providerColor(provider)}
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
            ))}
            {hover !== null && hovered ? (
              <line
                x1={hover * stepX}
                x2={hover * stepX}
                y1={PLOT_TOP}
                y2={VIEW_HEIGHT}
                stroke="currentColor"
                strokeWidth={1}
                strokeDasharray="3 3"
                className="text-muted-foreground/70"
                vectorEffect="non-scaling-stroke"
              />
            ) : null}
          </svg>
          {hovered
            ? providers.map((p) => {
                const count = hovered.providers[p] || 0;
                if (count <= 0) return null;
                const yPct = (toY(count) / VIEW_HEIGHT) * 100;
                return (
                  <span
                    key={p}
                    aria-hidden
                    className="pointer-events-none absolute z-[5] size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-card"
                    style={{ left: `${xPct}%`, top: `${yPct}%`, background: providerColor(p) }}
                  />
                );
              })
            : null}
          {hovered ? (
            <div
              data-slot="chart-tooltip"
              className="surface-glass pointer-events-none absolute top-2 z-10 w-(--tip-width) max-w-full whitespace-nowrap rounded-xl border border-border/50 px-2.5 py-2 text-xs shadow-lg [--tip-width:11rem]"
              style={{ left: `clamp(0px, ${tipLeft}, 100% - var(--tip-width))` }}
            >
              <div className="mb-1.5 font-medium text-muted-foreground">{formatDayLong(hovered.day)}</div>
              {[...providers]
                .sort((a, b) => (hovered.providers[b] || 0) - (hovered.providers[a] || 0))
                .map((p) => {
                  const n = hovered.providers[p] || 0;
                  return (
                    <div
                      key={p}
                      className={`flex items-center justify-between gap-3 py-0.5 ${n === 0 ? "opacity-45" : ""}`}
                    >
                      <span className="flex items-center gap-1.5 text-muted-foreground">
                        <ProviderIcon provider={p} className="size-3" />
                        {providerLabel(p)}
                      </span>
                      <span className="font-medium text-foreground tabular-nums">{formatCount(n)}</span>
                    </div>
                  );
                })}
              <div className="mt-1 flex items-center justify-between gap-3 border-t border-border pt-1">
                <span className="text-muted-foreground">{t("合计", "Total")}</span>
                <span className="font-semibold text-foreground tabular-nums">
                  {formatCount(hovered.total)}
                </span>
              </div>
            </div>
          ) : null}
        </div>
      </div>
      <div aria-hidden className="relative ml-12 h-4 text-3xs text-muted-foreground uppercase">
        {labelIndexes(series.length).map((i) => {
          const day = series[i];
          if (!day) return null;
          const pct = series.length < 2 ? 0 : (i / (series.length - 1)) * 100;
          return (
            <span
              key={day.day}
              className={
                series.length === 7 && i % 2
                  ? "absolute whitespace-nowrap max-sm:hidden"
                  : "absolute whitespace-nowrap"
              }
              style={{
                left: `${pct}%`,
                transform:
                  i === 0 ? "none" : i === series.length - 1 ? "translateX(-100%)" : "translateX(-50%)",
              }}
            >
              {formatDayShort(day.day)}
            </span>
          );
        })}
      </div>
    </div>
  );
}

/** Share of invocations per engine (used for a single day, and next to the chart legend). */
export function ProviderShareBar({
  totals,
  providers,
  className,
}: {
  totals: Record<string, number>;
  providers: string[];
  className?: string;
}) {
  const sum = providers.reduce((s, p) => s + (totals[p] || 0), 0);
  if (!sum) return <div className={`h-1.5 rounded-full bg-muted ${className ?? ""}`} />;
  return (
    <div className={`flex h-1.5 gap-px overflow-hidden rounded-full bg-muted ${className ?? ""}`}>
      {providers.map((p) =>
        totals[p] ? (
          <div
            key={p}
            className="h-full first:rounded-s-full last:rounded-e-full"
            style={{ width: `${((totals[p] || 0) / sum) * 100}%`, background: providerColor(p) }}
          />
        ) : null,
      )}
    </div>
  );
}
