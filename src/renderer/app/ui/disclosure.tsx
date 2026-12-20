// A native disclosure row, quiet until opened, in the rhythm of T3 Code's settings groups.
import { ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../lib/cn";

export function Disclosure({
  icon,
  title,
  meta,
  children,
  slot,
  open,
  flush = false,
}: {
  icon?: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  children: ReactNode;
  slot?: string;
  /** Opens the row; it stays as the user leaves it until this changes. */
  open?: boolean;
  /** Let the content run edge to edge, for lists with their own row padding. */
  flush?: boolean;
}) {
  return (
    <details className="group" data-slot={slot} open={open}>
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2.5 px-4 py-2.5 font-medium text-sm outline-none transition-colors hover:bg-accent/40 focus-visible:bg-accent/50 [&::-webkit-details-marker]:hidden">
        {icon ? (
          <span className="flex shrink-0 text-icon-muted [&_svg]:size-4" aria-hidden="true">
            {icon}
          </span>
        ) : null}
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {meta ? (
          <span className="flex shrink-0 items-center gap-1.5 font-normal text-muted-foreground text-xs">
            {meta}
          </span>
        ) : null}
        <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-90" />
      </summary>
      <div
        className={cn(
          "text-muted-foreground text-xs leading-relaxed motion-safe:group-open:animate-rise",
          !flush && "px-4 pb-4",
        )}
      >
        {children}
      </div>
    </details>
  );
}
