// Segmented control in the style of T3 Code's `ToggleGroup variant="segmented"` (MIT).
import { Toggle } from "@base-ui/react/toggle";
import { ToggleGroup } from "@base-ui/react/toggle-group";
import type { ReactNode } from "react";
import { cn } from "../lib/cn";

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  title?: string;
}

export function Segmented<T extends string>({
  value,
  onChange,
  options,
  className,
  "aria-label": ariaLabel,
  "data-slot": slot,
  size = "default",
}: {
  value: T;
  onChange: (value: T) => void;
  options: SegmentedOption<T>[];
  className?: string;
  "aria-label"?: string;
  "data-slot"?: string;
  /** `sm` trims the segment padding for crowded toolbars. */
  size?: "default" | "sm";
}) {
  return (
    <ToggleGroup
      aria-label={ariaLabel}
      data-slot={slot}
      className={cn("flex w-fit gap-0.5 rounded-lg bg-input/40 p-0.5", className)}
      value={[value]}
      onValueChange={(next) => {
        const picked = next[0] as T | undefined;
        if (picked) onChange(picked);
      }}
    >
      {options.map((opt) => (
        <Toggle
          key={opt.value}
          value={opt.value}
          data-value={opt.value}
          title={opt.title}
          className={cn(
            "relative inline-flex h-6 min-w-0 cursor-pointer select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-transparent font-medium text-muted-foreground text-xs outline-none transition-colors hover:bg-background/55 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-pressed:bg-background data-pressed:text-foreground data-pressed:shadow-xs/10 dark:data-pressed:bg-input/72 dark:hover:bg-input/32 [&_svg]:size-3.5 [&_svg]:shrink-0",
            size === "sm" ? "px-2" : "px-2.5",
          )}
        >
          {opt.label}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}
