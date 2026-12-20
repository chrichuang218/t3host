// Provider marks and series colors, matching T3 Code's usage page (MIT, (c) T3 Tools Inc.).
import { type CSSProperties, useId } from "react";
import { providerLabel } from "../../../modules/skill-stats/shared/providers";
import { cn } from "../lib/cn";
import { ANTIGRAVITY_ICON_DATA_URL, PROVIDER_ICON_DATA } from "./provider-icon-data";

const SERIES_COLORS: Record<string, string> = {
  codex: "var(--th-foreground)",
  claude: "#d97757",
  grok: "color-mix(in oklab, var(--th-foreground) 72%, var(--th-background))",
  cursor: "#8b8b8b",
  opencode: "#5b9bbd",
  antigravity: "#8c7bd1",
  pi: "#4d9f8a",
  muse: "#0866ff",
};

const FALLBACK_COLORS = ["#c2709a", "#b8954a", "#6b8fd6", "#5fa36b", "#a46cc4", "#d0805a"];

export function providerColor(provider: string): string {
  const known = SERIES_COLORS[provider];
  if (known) return known;
  let hash = 0;
  for (const ch of provider) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return FALLBACK_COLORS[hash % FALLBACK_COLORS.length] as string;
}

export { providerLabel };

export function ProviderIcon({ provider, className }: { provider: string; className?: string }) {
  const gradientId = useId();
  const label = providerLabel(provider);
  if (provider === "antigravity") {
    return (
      <svg
        viewBox="0 0 128 128"
        fill="none"
        role="img"
        aria-label={label}
        className={cn("size-4 shrink-0", className)}
      >
        <image href={ANTIGRAVITY_ICON_DATA_URL} width="128" height="128" />
      </svg>
    );
  }
  const icon = PROVIDER_ICON_DATA[provider];
  if (!icon) {
    return (
      <span
        role="img"
        aria-label={label}
        className={cn(
          "inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] font-semibold text-[9px] text-white uppercase leading-none",
          className,
        )}
        style={{ background: providerColor(provider) }}
      >
        {label.charAt(0)}
      </span>
    );
  }
  return (
    <svg
      viewBox={icon.viewBox}
      fill="none"
      role="img"
      aria-label={label}
      className={cn("size-4 shrink-0 fill-(--icon-light) dark:fill-(--icon-dark)", className)}
      style={{ "--icon-light": icon.fill.light, "--icon-dark": icon.fill.dark } as CSSProperties}
    >
      {icon.paths.some((p) => p.gradient) ? (
        <defs>
          {icon.paths.map((p, i) =>
            p.gradient ? (
              <linearGradient
                key={p.d}
                id={`${gradientId}-${i}`}
                x1={p.gradient.x1}
                y1={p.gradient.y1}
                x2={p.gradient.x2}
                y2={p.gradient.y2}
                gradientUnits="userSpaceOnUse"
              >
                {p.gradient.stops.map((s) => (
                  <stop key={s.offset} offset={s.offset} stopColor={s.color} />
                ))}
              </linearGradient>
            ) : null,
          )}
        </defs>
      ) : null}
      {icon.paths.map((p, i) => (
        <path
          key={p.d}
          d={p.d}
          fillRule={p.fillRule}
          fill={p.gradient ? `url(#${gradientId}-${i})` : undefined}
          className={p.fill ? "fill-(--path-light) dark:fill-(--path-dark)" : undefined}
          style={
            p.fill
              ? ({ "--path-light": p.fill.light, "--path-dark": p.fill.dark } as CSSProperties)
              : undefined
          }
        />
      ))}
    </svg>
  );
}

/** T3Host's own mark: lucide "layers-2" (ISC), the same glyph as the sidebar entry. */
export function T3HostMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn("size-4", className)}
    >
      <path d="M13 13.74a2 2 0 0 1-2 0L2.5 8.87a1 1 0 0 1 0-1.74L11 2.26a2 2 0 0 1 2 0l8.5 4.87a1 1 0 0 1 0 1.74z" />
      <path d="m20 14.285 1.5.845a1 1 0 0 1 0 1.74L13 21.74a2 2 0 0 1-2 0l-8.5-4.87a1 1 0 0 1 0-1.74l1.5-.845" />
    </svg>
  );
}
