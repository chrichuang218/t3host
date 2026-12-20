// T3Host boot script (dist/renderer-boot.js): injected by the bridge into the private isolated
// world of every top-level T3 Code document. It stays tiny and dependency-free: it owns the RPC
// channel and the sidebar entry, and loads the React app (dist/renderer-app.js) on first use.
import { APP_GLOBAL, BINDING_NAME, BOOT_GLOBAL, DISPATCH_NAME, RPC_GLOBAL } from "../../shared/protocol";
import { watchCageLimits } from "./cage-limits";
import { CAPSULE_ATTR, createUsageCapsule, type UsageAppApi } from "./session-usage";

declare const __T3HOST_VERSION__: string;
declare const __T3HOST_CAGE__: boolean;

interface AppApi extends UsageAppApi {
  version: string;
  open(view?: string): void;
  dispose(): void;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

type Win = Window & Record<string, unknown>;

const VERSION = __T3HOST_VERSION__;
// The entry's id ("menu") predates the one-click entry; it is kept so that every build
// recognises (and never duplicates) an entry left behind by another one.
const ITEM_ATTR = "data-t3host-item";
const STYLE_ID = "t3host-boot-style";
// Lucide `layers-2` (ISC): a light two-stroke mark, as airy as the footer's own 16px icons.
// Keep in sync with `T3HostMark` in src/renderer/app/icons/providers.tsx.
const MARK_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="size-4"><path d="M13 13.74a2 2 0 0 1-2 0L2.5 8.87a1 1 0 0 1 0-1.74L11 2.26a2 2 0 0 1 2 0l8.5 4.87a1 1 0 0 1 0 1.74z"/><path d="m20 14.285 1.5.845a1 1 0 0 1 0 1.74L13 21.74a2 2 0 0 1-2 0l-8.5-4.87a1 1 0 0 1 0-1.74l1.5-.845"/></svg>';

function boot(w: Win): string {
  if (w.top !== w) return "skip:subframe";
  const existing = w[BOOT_GLOBAL] as
    | { version?: string; ensure?: () => void; reattach?: () => void }
    | undefined;
  if (existing?.version === VERSION) {
    (existing.reattach ?? existing.ensure)?.();
    return "already-mounted";
  }
  // A dispose request is only honoured while the bridge has set this private-world flag.
  w.__t3hostDisposing = false;

  // --- RPC over the CDP binding (only callable from this private world) ---
  let seq = 0;
  const pending = new Map<string, Pending>();
  w[DISPATCH_NAME] = (reqId: string, ok: boolean, data: unknown, errorMessage: string | null) => {
    const entry = pending.get(reqId);
    if (!entry) return;
    pending.delete(reqId);
    clearTimeout(entry.timer);
    if (ok) entry.resolve(data);
    else entry.reject(new Error(errorMessage || "T3Host request failed"));
  };
  const rpc = (method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000) =>
    new Promise<unknown>((resolve, reject) => {
      const send = w[BINDING_NAME];
      if (typeof send !== "function") {
        reject(
          new Error(
            t(
              "T3Host 已断开，请用「T3Host」重新打开 T3 Code。",
              "T3Host is disconnected. Reopen T3 Code with “T3Host”.",
            ),
          ),
        );
        return;
      }
      const reqId = `r${Date.now().toString(36)}-${++seq}`;
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new Error(`T3Host request timed out: ${method}`));
      }, timeoutMs);
      pending.set(reqId, { resolve, reject, timer });
      try {
        (send as (payload: string) => void)(JSON.stringify({ reqId, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(reqId);
        reject(err as Error);
      }
    });
  w[RPC_GLOBAL] = (method: string, params?: Record<string, unknown>) => rpc(method, params);

  function isZh(): boolean {
    const lang = (document.documentElement.lang || "").toLowerCase();
    if (lang.startsWith("zh")) return true;
    if (lang && !lang.startsWith("en")) return false;
    if (
      document.querySelector(
        'button[aria-label="设置"], button[aria-label="用量"], button[aria-label="使用量"]',
      )
    )
      return true;
    return (navigator.language || "").toLowerCase().startsWith("zh");
  }
  function t(zh: string, en: string): string {
    return isZh() ? zh : en;
  }

  // --- Lazy app loading: the bridge evaluates dist/renderer-app.js into this same world ---
  let appPromise: Promise<AppApi> | null = null;
  const loadApp = (): Promise<AppApi> => {
    const ready = w[APP_GLOBAL] as AppApi | undefined;
    if (ready?.version === VERSION) return Promise.resolve(ready);
    appPromise ??= rpc("host:loadApp", { version: VERSION }, 60_000)
      .then(() => {
        const app = w[APP_GLOBAL] as AppApi | undefined;
        if (!app) throw new Error("T3Host UI failed to load");
        return app;
      })
      .catch((err) => {
        appPromise = null;
        throw err;
      });
    return appPromise;
  };

  // --- Minimal tooltip matching T3 Code's popover tokens ---
  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
.t3host-tip{position:fixed;z-index:2147483001;pointer-events:none;padding:4px 8px;border-radius:6px;font-size:12px;line-height:16px;white-space:normal;max-width:min(26rem,calc(100vw - 2rem));overflow-wrap:anywhere;
color:var(--popover-foreground,#18181b);background:color-mix(in srgb,var(--popover,#fff) 92%,transparent);
border:1px solid color-mix(in srgb,var(--foreground,#18181b) 10%,transparent);box-shadow:0 8px 24px -12px rgb(0 0 0/45%);
-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);opacity:0;transform:translateY(2px);transition:opacity .12s,transform .12s}
.t3host-tip[data-show]{opacity:1;transform:none}
[data-t3host-btn][aria-busy=true] svg,[data-t3host-limits-pending] svg{animation:t3host-pulse 1s ease-in-out infinite}
[data-t3host-limits-pending]{cursor:progress}
@keyframes t3host-pulse{50%{opacity:.35}}`;
    (document.head || document.documentElement).appendChild(style);
  }
  let tip: HTMLDivElement | null = null;
  let tipTimer: ReturnType<typeof setTimeout> | null = null;
  function showTip(anchor: HTMLElement, text: string, ms = 0) {
    ensureStyles();
    if (!tip) {
      tip = document.createElement("div");
      tip.className = "t3host-tip";
      tip.setAttribute("role", "tooltip");
      document.body.appendChild(tip);
    }
    tip.textContent = text;
    const r = anchor.getBoundingClientRect();
    tip.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - tip.offsetWidth - 8))}px`;
    tip.style.top = `${Math.max(8, r.top - tip.offsetHeight - 6)}px`;
    tip.setAttribute("data-show", "");
    if (tipTimer) clearTimeout(tipTimer);
    tipTimer = ms ? setTimeout(hideTip, ms) : null;
  }
  function hideTip() {
    tip?.removeAttribute("data-show");
  }

  // --- Session usage capsule in the composer footer ---
  const capsule = createUsageCapsule({
    rpc,
    loadApp,
    loadedApp: () => {
      const app = w[APP_GLOBAL] as AppApi | undefined;
      return app?.version === VERSION ? app : undefined;
    },
    t,
    showTip,
    hideTip,
  });

  // --- Sidebar footer entry, right after T3 Code's own Usage/Settings buttons ---
  function findAnchor(): HTMLButtonElement | null {
    const label = (b: Element) => (b.getAttribute("aria-label") || "").trim();
    for (const footer of document.querySelectorAll('[data-slot="sidebar-footer"], [data-sidebar="footer"]')) {
      const buttons = [...footer.querySelectorAll("button")].filter((b) => !b.closest(`[${ITEM_ATTR}]`));
      if (!buttons.length) continue;
      const usage =
        buttons.find((b) => /^(usage|用量|使用量)$/i.test(label(b))) ||
        buttons.find((b) =>
          b.querySelector("svg.lucide-chart-no-axes-column, svg.lucide-bar-chart-2, svg.lucide-bar-chart"),
        );
      if (usage) return usage;
      const settings = buttons.find(
        (b) => /^(settings|设置)$/i.test(label(b)) || b.querySelector("svg.lucide-settings"),
      );
      const menu = settings?.closest("ul");
      if (menu) {
        // The last regular item, skipping ones pushed to the far end (such as "Check for updates").
        const pushedRight = (el: Element | null) =>
          !!el && (el.classList.contains("ml-auto") || el.classList.contains("ms-auto"));
        const items = [
          ...menu.querySelectorAll<HTMLButtonElement>(`:scope > li:not([${ITEM_ATTR}]) button`),
        ].filter((b) => !pushedRight(b) && !pushedRight(b.closest("li")));
        if (items.length) return items[items.length - 1] as HTMLButtonElement;
      }
    }
    return (
      document.querySelector<HTMLButtonElement>(
        'button[aria-label="Usage"], button[aria-label="用量"], button[aria-label="使用量"]',
      ) ||
      document.querySelector("svg.lucide-chart-no-axes-column")?.closest("button") ||
      null
    );
  }

  let lastWarmup = -Infinity;
  function prepareStats() {
    // The capsule may already have loaded the UI. Warm the inventory independently.
    void loadApp().catch(() => {}); // A click retries and shows any error.
    const now = performance.now();
    if (now - lastWarmup < 5000) return;
    lastWarmup = now;
    void rpc("skill-stats:prewarm").catch(() => {
      lastWarmup = -Infinity;
    });
  }

  function createButton(like: HTMLButtonElement): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = like.className;
    btn.setAttribute("aria-label", "T3Host");
    btn.setAttribute("aria-haspopup", "dialog");
    btn.setAttribute("data-t3host-btn", "menu");
    btn.innerHTML = MARK_ICON;
    btn.addEventListener("pointerenter", () => {
      showTip(btn, "T3Host");
      prepareStats();
    });
    btn.addEventListener("pointerleave", hideTip);
    btn.addEventListener("focus", prepareStats);
    btn.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      hideTip();
      btn.setAttribute("aria-busy", "true");
      try {
        // One click opens the dialog, like T3 Code's own Settings and Usage buttons.
        (await loadApp()).open("skill-stats");
      } catch (err) {
        showTip(btn, (err as Error).message || String(err), 4000);
      } finally {
        btn.removeAttribute("aria-busy");
      }
    });
    return btn;
  }

  // The button the entry was last placed after: while it still precedes the entry, nothing moved.
  let placedAfter: Element | null = null;
  let entry: HTMLElement | null = null;

  function ensureEntry(): boolean {
    // Most mutations are streamed chat content. Never scan that tree on the steady path.
    if (entry?.isConnected && placedAfter?.isConnected && entry.previousElementSibling?.contains(placedAfter))
      return true;
    if (!entry?.isConnected) entry = document.querySelector<HTMLElement>(`[${ITEM_ATTR}="menu"]`);
    const anchor = findAnchor();
    if (!anchor) return !!entry;
    if (!entry) {
      entry = createButton(anchor);
      entry.setAttribute(ITEM_ATTR, "menu");
    }
    const li = anchor.closest("li");
    if (li?.parentElement) {
      if (entry.tagName !== "LI") {
        // Wrap the button like its neighbours (also an entry mounted before the list existed).
        const item = document.createElement("li");
        item.className = li.className || "shrink-0";
        item.setAttribute("data-slot", "sidebar-menu-item");
        item.setAttribute(ITEM_ATTR, "menu");
        entry.removeAttribute(ITEM_ATTR);
        item.appendChild(entry);
        entry = item;
      }
      // T3 Code's React re-renders can re-append its own items after ours, leaving the entry in
      // front of Settings. Move the same node back (its listeners survive); once it is in place,
      // the next check finds nothing to do, so this never loops.
      if (li.nextElementSibling !== entry) li.after(entry);
    } else if (anchor.nextElementSibling !== entry) {
      anchor.after(entry);
    }
    placedAfter = anchor;
    return true;
  }

  // An update installed from Settings replaces the bridge, which closes the dialog.
  // This script is then injected by the new bridge: once the update job records success, say so
  // on the footer button. Only an install that finishes after this script started counts, so a
  // later reload says nothing.
  const bootStartedAt = Date.now();
  let updateTimer: ReturnType<typeof setTimeout> | null = null;
  interface InstallJob {
    kind?: string;
    running?: boolean;
    finishedAt?: string | null;
    result?: { ok?: boolean; updated?: boolean; hotSwapped?: boolean; latest?: string | null } | null;
  }
  function announceUpdate(tries = 30) {
    rpc("host:updateInfo")
      .then((info) => {
        const job = (info as { job?: InstallJob | null } | null)?.job;
        if (job?.kind !== "install") return;
        if (job.running) {
          if (tries > 0) updateTimer = setTimeout(() => announceUpdate(tries - 1), 1000);
          return;
        }
        const r = job.result;
        if (!r?.ok || !r.updated || !r.hotSwapped) return;
        if (!(Date.parse(job.finishedAt ?? "") >= bootStartedAt)) return;
        const btn = entry?.querySelector<HTMLElement>("button") ?? entry;
        if (!btn?.isConnected || !btn.getBoundingClientRect().width) return;
        const version = r.latest || VERSION;
        showTip(btn, t(`T3Host 已更新到 ${version}`, `T3Host updated to ${version}`), 6000);
      })
      .catch(() => {});
  }

  let readyReported = false;
  let updateAsked = false;
  const reportReady = () => {
    if (readyReported || !entry?.isConnected) return;
    readyReported = true;
    rpc("host:rendererReady", { renderer: "boot", version: VERSION }).catch(() => {
      readyReported = false;
    });
    if (!updateAsked) {
      updateAsked = true;
      announceUpdate();
    }
  };

  const limits =
    typeof __T3HOST_CAGE__ !== "undefined" && __T3HOST_CAGE__ ? watchCageLimits(rpc, showTip, t) : undefined;
  let frame = 0;
  const observer = new MutationObserver(() => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      ensureEntry();
      reportReady();
      capsule.ensure();
      limits?.ensure();
    });
  });
  const start = () => {
    // Remove legacy UI once, before observing the current document.
    for (const el of document.querySelectorAll(
      `[data-t3-skill-stats-item], [${ITEM_ATTR}="skill-stats"], #t3ss-modal-backdrop`,
    ))
      el.remove();
    ensureEntry();
    reportReady();
    if (limits) ensureStyles();
    capsule.start();
    observer.observe(document.documentElement, { childList: true, subtree: true });
  };

  // Hot update / `t3host stop`: the bridge sets the private flag, then dispatches this event.
  const onDispose = () => {
    if (!w.__t3hostDisposing) return;
    w.__t3hostDisposing = false;
    document.removeEventListener("t3host:dispose", onDispose);
    observer.disconnect();
    cancelAnimationFrame(frame);
    document.removeEventListener("DOMContentLoaded", start);
    if (tipTimer) clearTimeout(tipTimer);
    if (updateTimer) clearTimeout(updateTimer);
    capsule.dispose();
    limits?.dispose();
    (w[APP_GLOBAL] as AppApi | undefined)?.dispose();
    for (const el of document.querySelectorAll(
      `[${ITEM_ATTR}], [data-t3host-btn], [${CAPSULE_ATTR}], .t3host-tip, #${STYLE_ID}`,
    ))
      el.remove();
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    for (const key of [APP_GLOBAL, RPC_GLOBAL, BOOT_GLOBAL, DISPATCH_NAME]) delete w[key];
  };
  document.addEventListener("t3host:dispose", onDispose);

  w[BOOT_GLOBAL] = {
    version: VERSION,
    ensure: () => {
      ensureEntry();
      reportReady();
    },
    reattach: () => {
      readyReported = false;
      if (!w[APP_GLOBAL]) appPromise = null;
      for (const el of document.querySelectorAll('[data-t3host-btn][aria-busy="true"]')) {
        el.removeAttribute("aria-busy");
      }
      ensureEntry();
      reportReady();
      capsule.refresh();
    },
    open: (view?: string) => loadApp().then((app) => app.open(view)),
    /** The app asks for fresh numbers after a price or setting change. */
    usage: { refresh: () => capsule.refresh() },
  };

  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
  return `mounted:${VERSION}`;
}

boot(window as unknown as Win);
