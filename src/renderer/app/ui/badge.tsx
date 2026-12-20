// Badge in the style of T3 Code's `components/ui/badge.tsx` (MIT, (c) T3 Tools Inc.): a tinted
// fill without a coloured outline, a notch stronger in dark mode.
import type { ComponentProps } from "react";
import { cn } from "../lib/cn";

const tones = {
  default: "border-border/80 bg-background/60 text-muted-foreground dark:bg-input/24",
  info: "bg-info/8 text-info-foreground dark:bg-info/16",
  success: "bg-success/8 text-success-foreground dark:bg-success/16",
  warning: "bg-warning/8 text-warning-foreground dark:bg-warning/16",
  destructive: "bg-destructive/8 text-destructive-foreground dark:bg-destructive/16",
} as const;

export type BadgeTone = keyof typeof tones;

export function Badge({
  className,
  tone = "default",
  dot = false,
  children,
  ...props
}: ComponentProps<"span"> & {
  tone?: BadgeTone;
  /** A leading status dot in the badge's own colour. */
  dot?: boolean;
}) {
  return (
    <span
      data-slot="badge"
      data-tone={tone}
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded-sm border border-transparent px-1.5 font-medium text-2xs leading-none [&_svg:not([class*='opacity-'])]:opacity-80 [&_svg:not([class*='size-'])]:size-3 [&_svg]:shrink-0",
        tones[tone],
        className,
      )}
      {...props}
    >
      {dot ? (
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current opacity-80" />
      ) : null}
      {children}
    </span>
  );
}
