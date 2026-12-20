import { useState } from "react";
import { T3HostMark } from "../icons/providers";
import { cn } from "../lib/cn";
import { t } from "../lib/i18n";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Segmented } from "../ui/segmented";
import { AboutView } from "../views/about/AboutView";
import { CageView } from "../views/claude-cage/CageView";
import { useCageStatus } from "../views/claude-cage/useCageStatus";
import { UsagePopover } from "../views/session-usage/UsagePopover";
import { SkillStatsView } from "../views/skill-stats/SkillStatsView";
import { setShellState, useShellState, ViewActiveContext, type ViewKey } from "./store";

// The desktop host declares this in the private world only for the registered module.
declare const __T3HOST_CAGE__: boolean;
const hasCage = typeof __T3HOST_CAGE__ !== "undefined" && __T3HOST_CAGE__;

export function viewOptions({ cage = false }: { cage?: boolean } = {}) {
  return [
    { value: "skill-stats" as const, label: t("Skill 统计", "Skill stats") },
    ...(cage ? [{ value: "claude-cage" as const, label: "Claude · Cage" }] : []),
    { value: "about" as const, label: t("设置", "Settings") },
  ];
}

export function ViewContent({ view }: { view: ViewKey }) {
  return view === "about" ? <AboutView /> : <SkillStatsView />;
}

// This list lives inside the dialog portal, so closing it releases the panels.
function ViewPanels({
  view,
  open,
  cageStatus,
}: {
  view: ViewKey;
  open: boolean;
  cageStatus: ReturnType<typeof useCageStatus>;
}) {
  const [visited, setVisited] = useState([view]);
  if (!visited.includes(view)) setVisited([...visited, view]);

  // Stack scrollers without display:none, which replays entry animations on return.
  // Only the visible scroller is a target for focus, scrolling and DOM lookups.
  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-1">
      {visited.map((key) => {
        const selected = key === view;
        return (
          <div
            key={key}
            data-slot={selected ? "view-scroll" : undefined}
            aria-hidden={!selected}
            inert={!selected}
            className={cn(
              "scrollbar-thin col-start-1 row-start-1 min-h-0 min-w-0 scroll-pt-28 overflow-y-auto overscroll-contain",
              !selected && "invisible",
            )}
          >
            <div className="px-[var(--t3host-gutter)] py-4 [--t3host-gutter:1.25rem] max-sm:[--t3host-gutter:0.75rem] [--t3host-sticky-top:0px]">
              <ViewActiveContext value={open && selected}>
                {hasCage && key === "claude-cage" ? <CageView {...cageStatus} /> : <ViewContent view={key} />}
              </ViewActiveContext>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** The product mark and name, sized like T3 Code's own panel titles. */
export function ShellBrand({ className }: { className?: string }) {
  return (
    <span className={cn("flex min-w-0 items-center gap-2", className)}>
      <span className="grid size-6 shrink-0 place-items-center rounded-md border border-border/80 bg-background shadow-xs/5 dark:bg-input/32">
        <T3HostMark className="size-3.5" />
      </span>
      <span className="truncate font-semibold text-sm tracking-tight max-sm:sr-only">T3Host</span>
    </span>
  );
}

/** In-app UI: the T3-style dialog that the footer entry opens in one click, and the usage popover. */
export function HostShell() {
  const shell = useShellState();
  const cage = hasCage && shell.view === "claude-cage";
  const cageStatus = useCageStatus(cage && shell.dialogOpen);
  return (
    <>
      <UsagePopover />
      <Dialog open={shell.dialogOpen} onOpenChange={(open) => setShellState({ dialogOpen: open })}>
        {/*
          One frame for every page, so switching tabs never resizes the dialog. 960px gives the
          Skill stats tables room and the single-column pages a comfortable measure.
        */}
        <DialogPopup
          className="h-[min(860px,calc(100vh-3rem))] max-w-[960px]"
          data-t3host-dialog=""
          data-view={shell.view}
        >
          {/* 48px tall so the title, the tabs and the close button share one centre line. */}
          <header className="relative flex h-12 shrink-0 items-center gap-3 border-b px-4 pe-14 max-sm:gap-2 max-sm:ps-3 max-[540px]:pe-11 max-[440px]:pe-10 max-[440px]:ps-2">
            <DialogTitle className="flex min-w-0 shrink-0 items-center text-base max-[440px]:sr-only">
              <ShellBrand />
            </DialogTitle>
            <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border max-sm:hidden" />
            <Segmented
              aria-label={t("页面", "Page")}
              value={shell.view}
              onChange={(view) => setShellState({ view })}
              options={viewOptions({ cage: hasCage })}
              className="min-w-0 max-[540px]:overflow-x-auto max-[540px]:[scrollbar-width:none] max-[540px]:[&_button]:shrink-0 max-[540px]:[&_button]:px-1.5"
            />
          </header>
          <ViewPanels view={shell.view} open={shell.dialogOpen} cageStatus={cageStatus} />
        </DialogPopup>
      </Dialog>
    </>
  );
}
