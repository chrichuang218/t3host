// Tooltip in the style of T3 Code's `components/ui/tooltip.tsx` (MIT).
import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import type { ReactElement, ReactNode } from "react";
import { usePortalContainer } from "../lib/rpc";

export const TooltipProvider = TooltipPrimitive.Provider;

export function Tooltip({
  content,
  children,
  side = "top",
}: {
  content: ReactNode;
  children: ReactElement;
  side?: TooltipPrimitive.Positioner.Props["side"];
}) {
  const container = usePortalContainer();
  return (
    <TooltipPrimitive.Root>
      <TooltipPrimitive.Trigger render={children} />
      <TooltipPrimitive.Portal container={container}>
        <TooltipPrimitive.Positioner side={side} sideOffset={6} positionMethod="fixed" className="z-[140]">
          <TooltipPrimitive.Popup
            data-slot="tooltip-popup"
            className="dropdown-glass w-max max-w-72 origin-(--transform-origin) rounded-md px-2 py-1 text-popover-foreground text-xs shadow-md transition-[scale,opacity] duration-100 data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0"
          >
            {content}
          </TooltipPrimitive.Popup>
        </TooltipPrimitive.Positioner>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}
