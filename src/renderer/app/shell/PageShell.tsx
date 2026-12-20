import { useEffect, useState } from "react";
import { t } from "../lib/i18n";
import { Segmented } from "../ui/segmented";
import { ShellBrand, ViewContent, viewOptions } from "./HostShell";
import type { ViewKey } from "./store";

/** Standalone dashboard (`t3host web`): the same views as in T3 Code, laid out as a page. */
export function PageShell({ initialView = "skill-stats" }: { initialView?: ViewKey }) {
  const [view, setView] = useState<ViewKey>(initialView);
  // The page scrolls the document: keep a focused row clear of the sticky header and toolbars.
  useEffect(() => {
    const html = document.documentElement;
    const prev = html.style.scrollPaddingTop;
    html.style.scrollPaddingTop = "10.5rem";
    return () => {
      html.style.scrollPaddingTop = prev;
    };
  }, []);
  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="surface-glass sticky top-0 z-40 border-b">
        <div className="mx-auto flex h-14 max-w-5xl items-center gap-3 px-3 sm:px-6">
          <h1 className="flex shrink-0 items-center text-base">
            <ShellBrand />
          </h1>
          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border max-sm:hidden" />
          <Segmented
            className="min-w-0 max-sm:overflow-x-auto max-sm:[scrollbar-width:none] max-sm:[&_button]:shrink-0"
            aria-label={t("页面", "Page")}
            value={view}
            onChange={setView}
            options={viewOptions()}
          />
          <span className="ms-auto flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground max-md:hidden">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />
            {t("本地仪表盘 · 仅 127.0.0.1", "Local dashboard · 127.0.0.1 only")}
          </span>
        </div>
      </header>
      {/* Sticky toolbars pin right below the 3.5rem header and bleed over the 1.5rem gutter. */}
      <main className="mx-auto max-w-5xl px-[var(--t3host-gutter)] py-6 [--t3host-gutter:1.5rem] max-sm:[--t3host-gutter:0.75rem] [--t3host-sticky-top:3.5rem]">
        <ViewContent view={view} />
      </main>
    </div>
  );
}
