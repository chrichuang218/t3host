// Ported from T3 Code `components/ui/menu.tsx` (MIT, (c) T3 Tools Inc.), trimmed.
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { CheckIcon } from "lucide-react";
import { type ComponentProps, useRef } from "react";
import { cn } from "../lib/cn";
import { usePortalContainer } from "../lib/rpc";

/**
 * Inside a closed Shadow DOM, clicking an open MenuTrigger lets `pointerdown` retarget to the
 * shadow host on `document`, so Base UI closes on `outside-press` right before `click` reaches
 * the trigger and reopens it. Suppress that immediate `trigger-press` reopen per menu instance.
 */
export function Menu({ onOpenChange, ...props }: MenuPrimitive.Root.Props) {
  const lastOutsideClose = useRef(0);
  return (
    <MenuPrimitive.Root
      {...props}
      onOpenChange={(open, details) => {
        if (!open && details.reason === "outside-press") {
          lastOutsideClose.current = performance.now();
        } else if (
          open &&
          details.reason === "trigger-press" &&
          performance.now() - lastOutsideClose.current < 250
        ) {
          details.cancel();
          return;
        }
        onOpenChange?.(open, details);
      }}
    />
  );
}
export const MenuTrigger = MenuPrimitive.Trigger;
export const MenuGroup = MenuPrimitive.Group;
export const MenuRadioGroup = MenuPrimitive.RadioGroup;

export function MenuPopup({
  className,
  children,
  side = "bottom",
  align = "start",
  sideOffset = 4,
  anchor,
  ...props
}: MenuPrimitive.Popup.Props & {
  side?: MenuPrimitive.Positioner.Props["side"];
  align?: MenuPrimitive.Positioner.Props["align"];
  sideOffset?: number;
  anchor?: MenuPrimitive.Positioner.Props["anchor"];
}) {
  const container = usePortalContainer();
  return (
    <MenuPrimitive.Portal container={container}>
      <MenuPrimitive.Positioner
        align={align}
        anchor={anchor}
        positionMethod="fixed"
        className="z-[130] data-anchor-hidden:pointer-events-none data-anchor-hidden:opacity-0"
        data-slot="menu-positioner"
        side={side}
        sideOffset={sideOffset}
      >
        <MenuPrimitive.Popup
          className={cn(
            "dropdown-glass relative flex w-max min-w-[min(10rem,calc(100vw-2rem))] max-w-[calc(100vw-2rem)] origin-(--transform-origin) rounded-lg text-popover-foreground shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)] outline-none transition-[scale,opacity] duration-150 data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0 dark:shadow-[0_18px_44px_-18px_rgb(0_0_0/80%)]",
            className,
          )}
          data-slot="menu-popup"
          {...props}
          onClick={(event) => {
            // A portalled menu click retargets to the closed shadow host at the document.
            // Keep the enclosing dialog from treating a selection as an outside press.
            event.stopPropagation();
            props.onClick?.(event);
          }}
        >
          <div className="max-h-(--available-height) w-full overflow-y-auto p-1">{children}</div>
        </MenuPrimitive.Popup>
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}

const itemClass =
  "[&>svg]:-mx-0.5 flex min-h-7 cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1 text-sm text-foreground outline-none data-disabled:pointer-events-none data-disabled:opacity-64 data-highlighted:bg-accent data-highlighted:text-accent-foreground data-[variant=destructive]:text-destructive-foreground [&>svg:not([class*='opacity-'])]:opacity-80 [&>svg:not([class*='size-'])]:size-4 [&>svg:not([class*='text-'])]:text-muted-foreground [&>svg]:pointer-events-none [&>svg]:shrink-0";

export function MenuItem({
  className,
  variant = "default",
  ...props
}: MenuPrimitive.Item.Props & { variant?: "default" | "destructive" }) {
  return (
    <MenuPrimitive.Item
      className={cn(itemClass, className)}
      data-slot="menu-item"
      data-variant={variant}
      {...props}
    />
  );
}

export function MenuRadioItem({ className, children, ...props }: MenuPrimitive.RadioItem.Props) {
  return (
    <MenuPrimitive.RadioItem
      className={cn(itemClass, "pe-8", className)}
      data-slot="menu-radio-item"
      {...props}
    >
      {children}
      <MenuPrimitive.RadioItemIndicator className="absolute end-2 flex">
        <CheckIcon className="size-3.5" />
      </MenuPrimitive.RadioItemIndicator>
    </MenuPrimitive.RadioItem>
  );
}

export function MenuGroupLabel({ className, ...props }: MenuPrimitive.GroupLabel.Props) {
  return (
    <MenuPrimitive.GroupLabel
      className={cn("px-2 py-1.5 font-medium text-muted-foreground text-xs", className)}
      data-slot="menu-label"
      {...props}
    />
  );
}

export function MenuSeparator({ className, ...props }: MenuPrimitive.Separator.Props) {
  return <MenuPrimitive.Separator className={cn("mx-2 my-1 h-px bg-border", className)} {...props} />;
}

export function MenuShortcut({ className, ...props }: ComponentProps<"span">) {
  return (
    <span className={cn("ms-auto ps-4 text-muted-foreground text-xs tabular-nums", className)} {...props} />
  );
}
