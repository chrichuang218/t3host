// Popover in the style of T3 Code's floating surfaces, anchored to an element outside React.
import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { cn } from "../lib/cn";
import { usePortalContainer } from "../lib/rpc";

export const Popover = PopoverPrimitive.Root;
export const PopoverTitle = PopoverPrimitive.Title;

export function PopoverPopup({
  className,
  children,
  anchor,
  side = "top",
  align = "end",
  sideOffset = 8,
  ...props
}: PopoverPrimitive.Popup.Props & {
  anchor?: PopoverPrimitive.Positioner.Props["anchor"];
  side?: PopoverPrimitive.Positioner.Props["side"];
  align?: PopoverPrimitive.Positioner.Props["align"];
  sideOffset?: number;
}) {
  const container = usePortalContainer();
  return (
    <PopoverPrimitive.Portal container={container}>
      <PopoverPrimitive.Positioner
        anchor={anchor}
        side={side}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={8}
        positionMethod="fixed"
        className="z-[125] data-anchor-hidden:pointer-events-none data-anchor-hidden:opacity-0"
        data-slot="popover-positioner"
      >
        <PopoverPrimitive.Popup
          className={cn(
            "dropdown-glass relative flex max-h-[min(var(--available-height),40rem)] w-[min(24rem,calc(100vw-1rem))] origin-(--transform-origin) flex-col overflow-hidden rounded-xl text-popover-foreground shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)] outline-none transition-[scale,opacity] duration-150 data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0 dark:shadow-[0_18px_44px_-18px_rgb(0_0_0/80%)]",
            className,
          )}
          data-slot="popover-popup"
          {...props}
        >
          {children}
        </PopoverPrimitive.Popup>
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  );
}
