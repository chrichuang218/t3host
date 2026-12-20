// Grouped surfaces in the style of T3 Code's settings groups (MIT, (c) T3 Tools Inc.): a quiet
// hairline, the card fill and a soft drop that disappears in dark mode.
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/cn";

export function Card({ className, ...props }: ComponentProps<"section">) {
  return (
    <section
      data-slot="card"
      className={cn(
        "rounded-xl border border-border/70 bg-card text-card-foreground shadow-xs/5 dark:border-border dark:shadow-none",
        className,
      )}
      {...props}
    />
  );
}

export function CardHeader({
  title,
  description,
  actions,
  icon,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  /** A small glyph before the title, muted like T3 Code's section icons. */
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-slot="card-header"
      className={cn("flex items-start justify-between gap-3 px-4 pt-3.5 pb-2.5", className)}
    >
      <div className="min-w-0">
        <h3 className="flex min-h-5 items-center gap-2 font-medium text-sm leading-5">
          {icon ? (
            <span className="flex shrink-0 text-icon-muted [&_svg:not([class*='size-'])]:size-4">{icon}</span>
          ) : null}
          <span className="min-w-0">{title}</span>
        </h3>
        {description ? (
          <p className="mt-0.5 text-pretty text-muted-foreground text-xs leading-normal">{description}</p>
        ) : null}
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-1.5">{actions}</div> : null}
    </div>
  );
}

/** A label and value row for diagnostics: the label muted, the value end-aligned and tabular. */
export function KeyValue({
  label,
  children,
  mono = false,
  className,
}: {
  label: ReactNode;
  children: ReactNode;
  mono?: boolean;
  className?: string;
}) {
  return (
    <div
      data-slot="key-value"
      className={cn(
        "grid min-w-0 grid-cols-[minmax(7rem,38%)_minmax(0,1fr)] items-baseline gap-4 px-4 py-2 text-sm max-[440px]:grid-cols-1 max-[440px]:gap-0.5",
        className,
      )}
    >
      <dt className="min-w-0 truncate text-muted-foreground text-xs">{label}</dt>
      <dd
        className={cn(
          "min-w-0 truncate text-end tabular-nums max-[440px]:text-start",
          mono && "font-mono text-xs",
        )}
      >
        {children}
      </dd>
    </div>
  );
}

export function EmptyState({ icon, title, hint }: { icon?: ReactNode; title: ReactNode; hint?: ReactNode }) {
  return (
    <div
      data-slot="empty"
      className="flex flex-col items-center justify-center gap-1.5 text-balance px-6 py-10 text-center"
    >
      {icon ? (
        <div className="mb-2 flex size-9 items-center justify-center rounded-md border bg-card text-icon-muted shadow-sm/5 [&_svg]:size-4.5">
          {icon}
        </div>
      ) : null}
      <p className="font-medium text-sm">{title}</p>
      {hint ? <p className="max-w-sm text-muted-foreground text-xs leading-normal">{hint}</p> : null}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return (
    <div
      data-slot="skeleton"
      className={cn("rounded-md bg-muted-foreground/12 motion-safe:animate-skeleton", className)}
    />
  );
}
