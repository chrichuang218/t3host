// T3Host app bundle (dist/renderer-app.js). Loaded on demand by the boot script inside T3 Code's
// private world, or by the standalone dashboard page. Renders into a closed Shadow DOM so neither
// side's styles leak into the other.
import { StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SessionUsage, SessionUsageResult } from "../../modules/session-usage/shared/types";
import { APP_GLOBAL, RPC_GLOBAL } from "../../shared/protocol";
import { setUiLanguage } from "./lib/i18n";
import { HostContext, type HostEnvironment, PortalContainerContext, type RpcCall } from "./lib/rpc";
import { HostShell } from "./shell/HostShell";
import { PageShell } from "./shell/PageShell";
import { getShellState, setShellState, subscribeShellState, type ViewKey } from "./shell/store";
import { TooltipProvider } from "./ui/tooltip";
import {
  closeUsagePopover,
  getUsagePopover,
  subscribeUsagePopover,
  toggleUsagePopover,
  updateUsagePopover,
} from "./views/session-usage/store";
import { ToastProvider } from "./views/shared/toast";

declare const __T3HOST_VERSION__: string;
declare const __T3HOST_APP_CSS__: string;

const VERSION = __T3HOST_VERSION__;
const PROPERTY_STYLE_ID = "t3host-properties";
const PROPERTY_RULE = /@property\s*--[\w-]+\s*\{[^}]*\}/g;

export interface T3HostAppApi {
  version: string;
  open(view?: ViewKey): void;
  close(): void;
  /** The composer capsule's click: opens or closes the usage popover anchored to it. */
  toggleUsage(anchor: HTMLElement, data: SessionUsage, onOpenChange: (open: boolean) => void): void;
  /** Fresh numbers from the capsule (null: nothing to show, which closes the popover). */
  updateUsage(data: SessionUsageResult | null): void;
  mountPage(el: HTMLElement, opts: { rpc: RpcCall; view?: ViewKey }): void;
  dispose(): void;
}

interface Mounted {
  root: Root;
  host: HTMLElement;
  cleanup: () => void;
}

/** `@property` is ignored inside shadow trees, so Tailwind's registrations go to the document. */
function hoistProperties(css: string): string {
  const rules = css.match(PROPERTY_RULE) ?? [];
  if (rules.length && !document.getElementById(PROPERTY_STYLE_ID)) {
    const style = document.createElement("style");
    style.id = PROPERTY_STYLE_ID;
    style.textContent = rules.join("\n");
    (document.head || document.documentElement).appendChild(style);
  }
  return css.replace(PROPERTY_RULE, "");
}

function mount(host: HTMLElement, env: HostEnvironment, page: boolean, view?: ViewKey): Mounted {
  const shadow = host.attachShadow({ mode: "closed" });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(hoistProperties(__T3HOST_APP_CSS__));
  shadow.adoptedStyleSheets = [sheet];

  const theme = document.createElement("div");
  theme.setAttribute("data-t3host-theme", "");
  shadow.appendChild(theme);

  // Mirror T3 Code's `html.dark` into the shadow tree (class selectors cannot cross it).
  const syncTheme = () => theme.classList.toggle("dark", document.documentElement.classList.contains("dark"));
  syncTheme();

  // Mirror the open dialog (or usage popover) onto the closed-shadow host so T3 Code's capture-phase
  // shortcut & type-to-focus listeners recognise T3Host as an active floating layer instead
  // of treating keystrokes as bare-page typing and stealing focus back to the chat composer.
  const syncHostLayer = () => {
    if (page) return;
    if (getShellState().dialogOpen) {
      host.setAttribute("role", "dialog");
      host.setAttribute("aria-modal", "true");
      host.setAttribute("data-keybinding-capture", "");
    } else if (getUsagePopover().open) {
      host.setAttribute("role", "dialog");
      host.removeAttribute("aria-modal");
      host.setAttribute("data-keybinding-capture", "");
    } else {
      host.removeAttribute("role");
      host.removeAttribute("aria-modal");
      host.removeAttribute("data-keybinding-capture");
    }
  };
  syncHostLayer();
  const unsubShell = page ? () => {} : subscribeShellState(syncHostLayer);
  const unsubUsage = page ? () => {} : subscribeUsagePopover(syncHostLayer);

  // Keep T3 Code's global bubble-phase shortcuts from firing while the user types into T3Host
  // fields or interacts with an open T3Host modal dialog (Escape still reaches Base UI Dialog).
  const isolateKeys = (e: Event) => {
    if ((e as KeyboardEvent).key === "Escape") return;
    const target = e.composedPath()[0] as HTMLElement | undefined;
    const editable = target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
    if (editable || (!page && getShellState().dialogOpen)) e.stopPropagation();
  };
  for (const type of ["keydown", "keyup", "keypress"]) theme.addEventListener(type, isolateKeys);

  const root = createRoot(theme);
  const render = () =>
    root.render(
      <StrictMode>
        <HostContext value={env}>
          <PortalContainerContext value={theme}>
            <TooltipProvider delay={400}>
              <ToastProvider>{page ? <PageShell initialView={view} /> : <HostShell />}</ToastProvider>
            </TooltipProvider>
          </PortalContainerContext>
        </HostContext>
      </StrictMode>,
    );
  render();
  // T3 can switch languages without a reload. Keep the same root and any open draft.
  const themeObserver = new MutationObserver((mutations) => {
    syncTheme();
    if (mutations.some((m) => m.attributeName === "lang")) {
      setUiLanguage(null);
      render();
    }
  });
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "lang"] });
  return {
    root,
    host,
    cleanup: () => {
      unsubShell();
      unsubUsage();
      themeObserver.disconnect();
      root.unmount();
    },
  };
}

function createApi(): T3HostAppApi {
  let inApp: Mounted | null = null;
  const pages: Mounted[] = [];

  const ensureInApp = () => {
    if (inApp?.host.isConnected) return;
    inApp?.cleanup();
    const rpc = (window as unknown as Record<string, unknown>)[RPC_GLOBAL] as RpcCall | undefined;
    if (typeof rpc !== "function") throw new Error("T3Host bridge is not connected");
    const host = document.createElement("div");
    host.id = "t3host-root";
    host.setAttribute("data-t3host-root", "");
    host.style.cssText = "position:fixed;top:0;left:0;width:0;height:0;z-index:2147483000;";
    document.body.appendChild(host);
    inApp = mount(host, { rpc, mode: "t3", version: VERSION }, false);
  };

  return {
    version: VERSION,
    open(view = getShellState().view) {
      ensureInApp();
      setShellState({ dialogOpen: true, view });
    },
    close() {
      setShellState({ dialogOpen: false });
    },
    toggleUsage(anchor, data, onOpenChange) {
      ensureInApp();
      // The dialog is modal: the popover would sit under its backdrop.
      if (getShellState().dialogOpen) return;
      toggleUsagePopover(anchor, data, onOpenChange);
    },
    updateUsage(data) {
      updateUsagePopover(data?.found ? data : null);
    },
    mountPage(el, { rpc, view }) {
      pages.push(mount(el, { rpc, mode: "web", version: VERSION }, true, view));
    },
    dispose() {
      setShellState({ dialogOpen: false });
      closeUsagePopover();
      inApp?.cleanup();
      inApp?.host.remove();
      inApp = null;
      for (const p of pages.splice(0)) p.cleanup();
      document.getElementById(PROPERTY_STYLE_ID)?.remove();
    },
  };
}

const w = window as unknown as Record<string, unknown>;
const previous = w[APP_GLOBAL] as T3HostAppApi | undefined;
if (previous && previous.version !== VERSION) previous.dispose();
if (!previous || previous.version !== VERSION) w[APP_GLOBAL] = createApi();
