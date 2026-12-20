// Session usage capsule: a small read-out next to the model picker in T3 Code's composer footer
// (context used, output speed, estimated cost, last cache hit rate). Part of the boot script, so it costs no
// React; the detail popover lives in the lazily loaded app.
//
// - Lives in its own closed shadow root: no page CSS, and its updates never wake T3 Code's
//   composer-layout observers (they watch the controls subtree, which shadow trees are outside of).
// - Shrinks first and drops parts when space runs out, then hides: T3's own controls keep
//   every pixel they measured for themselves.
// - Polls only while it can matter: every 3 s while a turn runs, every 15 s while the window is
//   focused, never in the background. Thread switches and sends refresh right away.

import {
  compactTokens as compact,
  formatSpeed,
  formatUsd,
  formatRate as percent,
} from "../../modules/session-usage/shared/format";
import type { SessionUsage, SessionUsageResult } from "../../modules/session-usage/shared/types";

export const CAPSULE_ATTR = "data-t3host-usage";

const POLL_RUNNING_MS = 3_000;
const POLL_FOCUSED_MS = 15_000;
const RETRY_MS = 30_000;
const AFTER_SEND_MS = 1_200;

export interface UsageAppApi {
  toggleUsage(anchor: HTMLElement, data: SessionUsage, onOpenChange: (open: boolean) => void): void;
  updateUsage(data: SessionUsageResult | null): void;
}

export interface CapsuleDeps {
  rpc: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
  loadApp: () => Promise<UsageAppApi>;
  /** The app, only if it is already loaded (updates never load it). */
  loadedApp: () => UsageAppApi | undefined;
  t: (zh: string, en: string) => string;
  showTip: (anchor: HTMLElement, text: string, ms?: number) => void;
  hideTip: () => void;
}

const CSS = `
button{all:unset;box-sizing:border-box;display:inline-flex;flex:none;align-items:center;gap:6px;
height:var(--t3host-capsule-h,28px);padding:0 8px;border-radius:var(--t3host-capsule-r,8px);
font:inherit;font-size:12px;line-height:16px;font-variant-numeric:tabular-nums;white-space:nowrap;
color:var(--muted-foreground,#71717a);cursor:pointer;transition:background-color .12s,color .12s}
button:hover,button[aria-expanded=true]{background:var(--accent,#f4f4f5);color:var(--foreground,#18181b)}
button:focus-visible{outline:2px solid var(--ring,#3b82f6);outline-offset:-2px}
.p{display:inline-flex;align-items:center;gap:4px}
.s{opacity:.45}
.k{opacity:.7}
svg{width:14px;height:14px;flex:none;transform:rotate(-90deg)}
.track{stroke:currentColor;opacity:.22}
.fill{stroke:currentColor;transition:stroke-dasharray .3s}
[data-tone=warn] .fill{stroke:var(--warning,#f59e0b)}
[data-tone=danger] .fill{stroke:var(--destructive,#ef4444)}
.live{width:6px;height:6px;border-radius:50%;background:var(--success,#10b981);animation:pulse 1.2s ease-in-out infinite}
@keyframes pulse{50%{opacity:.3}}
@media (prefers-reduced-motion:reduce){.live{animation:none}.fill{transition:none}}`;

/** `#/<environmentId>/<threadId>`: T3 Code's thread route. */
export function routeThreadId(hash: string): string | null {
  const m = /^#\/([^/?#]+)\/([^/?#]+)/.exec(hash);
  if (!m?.[2]) return null;
  try {
    return decodeURIComponent(m[2]);
  } catch {
    return null;
  }
}

interface Part {
  key: "ctx" | "tps" | "cost" | "ch" | "tok";
  /** Lower shows first when space runs out. */
  priority: number;
  html: string;
  label: string;
  tone?: "warn" | "danger";
}

function ring(rate: number): string {
  const c = 2 * Math.PI * 9;
  const filled = Math.max(0, Math.min(1, rate)) * c;
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><circle class="track" cx="12" cy="12" r="9" fill="none" stroke-width="3"/><circle class="fill" cx="12" cy="12" r="9" fill="none" stroke-width="3" stroke-linecap="round" stroke-dasharray="${filled.toFixed(2)} ${c.toFixed(2)}"/></svg>`;
}

export function capsuleParts(u: SessionUsage, t: CapsuleDeps["t"]): Part[] {
  const parts: Part[] = [];
  const ctx = u.active?.context;
  if (ctx) {
    if (ctx.maxTokens) {
      const rate = ctx.usedTokens / ctx.maxTokens;
      parts.push({
        key: "ctx",
        priority: 0,
        html: `${ring(rate)}<span>${percent(rate)}</span>`,
        label: t(
          `上下文 ${percent(rate)}（${compact(ctx.usedTokens)} / ${compact(ctx.maxTokens)}）`,
          `Context ${percent(rate)} (${compact(ctx.usedTokens)} / ${compact(ctx.maxTokens)})`,
        ),
        tone: rate >= 0.9 ? "danger" : rate >= 0.75 ? "warn" : undefined,
      });
    } else {
      parts.push({
        key: "ctx",
        priority: 0,
        html: `<span>${compact(ctx.usedTokens)}</span>`,
        label: t(`上下文 ${compact(ctx.usedTokens)} tokens`, `Context ${compact(ctx.usedTokens)} tokens`),
      });
    }
  }
  const speed = u.speed?.last;
  if (speed) {
    const rate = formatSpeed(speed.rate);
    parts.push({
      key: "tps",
      priority: 2,
      html: `<span>${rate}</span><span class="k">tok/s</span>`,
      label: t(
        `输出速度约 ${rate} tok/s（最近可测轮次）`,
        `Estimated output speed ${rate} tok/s (last measured turn)`,
      ),
    });
  }
  if (u.cost.usd !== null) {
    // "+": some turns ran on a model without a price, so the real cost is higher.
    const more = u.cost.unpricedTurns > 0 ? "+" : "";
    parts.push({
      key: "cost",
      priority: 1,
      html: `<span>${formatUsd(u.cost.usd)}${more}</span>`,
      label: more
        ? t(
            `估算费用 ${formatUsd(u.cost.usd)} 起（部分模型未定价）`,
            `Est. cost ${formatUsd(u.cost.usd)}+ (some models unpriced)`,
          )
        : t(`估算费用 ${formatUsd(u.cost.usd)}`, `Est. cost ${formatUsd(u.cost.usd)}`),
    });
  }
  if (u.lastCacheHitRate !== null) {
    parts.push({
      key: "ch",
      priority: 3,
      html: `<span class="k">CH</span><span>${percent(u.lastCacheHitRate)}</span>`,
      label: t(
        `最近一轮缓存命中 ${percent(u.lastCacheHitRate)}`,
        `Last cache hit ${percent(u.lastCacheHitRate)}`,
      ),
    });
  }
  if (!parts.length && u.turnsWithUsage > 0) {
    parts.push({
      key: "tok",
      priority: 0,
      html: `<span>${compact(u.tokens.total)}</span><span class="k">tok</span>`,
      label: t(`共 ${compact(u.tokens.total)} tokens`, `${compact(u.tokens.total)} tokens in total`),
    });
  }
  return parts;
}

export function createUsageCapsule(deps: CapsuleDeps) {
  const { t } = deps;
  let threadId: string | null = null;
  let routeKey: string | null = null;
  let data: SessionUsageResult | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inflight = false;
  let again = false;
  let started = false;
  let disposed = false;
  let host: HTMLElement | null = null;
  let button: HTMLButtonElement | null = null;
  let summary = "";
  let lastMarkup = "";
  let signature = "";
  let parts: Part[] = [];
  let observed: HTMLElement | null = null;
  let observedWidth = -1;
  const resize = new ResizeObserver((entries) => {
    const width = Math.round(entries[entries.length - 1]?.contentRect.width ?? 0);
    if (width === observedWidth) return;
    observedWidth = width;
    fitToRow();
  });

  const usage = (): SessionUsage | null => (data?.found && data.turns > 0 ? data : null);

  function clearTimer() {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function schedule(delay: number | null) {
    clearTimer();
    if (disposed || delay === null) return;
    timer = setTimeout(() => void refresh(), delay);
  }

  function nextDelay(failed: boolean): number | null {
    if (!threadId || document.visibilityState === "hidden") return null;
    // Turned off: stay idle until the window is focused again or T3Host asks.
    if (data && !data.found && !data.enabled) return null;
    if (failed) return RETRY_MS;
    if (data?.found && data.running) return POLL_RUNNING_MS;
    return document.hasFocus() ? POLL_FOCUSED_MS : null;
  }

  async function refresh(): Promise<void> {
    if (disposed) return;
    clearTimer();
    if (inflight) {
      again = true;
      return;
    }
    if (!threadId) {
      data = null;
      render();
      return;
    }
    if (document.visibilityState === "hidden") return;
    inflight = true;
    const asked = threadId;
    let failed = false;
    try {
      const res = (await deps.rpc(
        "session-usage:getThreadUsage",
        { threadId: asked },
        15_000,
      )) as SessionUsageResult;
      if (asked === threadId) data = res;
    } catch {
      failed = true;
      if (asked === threadId) data = null;
    } finally {
      inflight = false;
    }
    if (disposed) return;
    render();
    deps.loadedApp()?.updateUsage(usage());
    if (again) {
      again = false;
      void refresh();
      return;
    }
    schedule(nextDelay(failed));
  }

  function onRoute() {
    const key = location.hash;
    if (key === routeKey) return;
    routeKey = key;
    const next = routeThreadId(key);
    if (next === threadId) return;
    threadId = next;
    // Never show one thread's numbers on another.
    data = null;
    render();
    deps.loadedApp()?.updateUsage(null);
    void refresh();
  }

  function findControls(): HTMLElement | null {
    for (const el of document.querySelectorAll<HTMLElement>('[data-chat-composer-footer-controls="true"]')) {
      if (el.getClientRects().length) return el;
    }
    return null;
  }

  function getHost(): HTMLElement {
    if (host) return host;
    const el = document.createElement("span");
    el.setAttribute(CAPSULE_ATTR, "");
    // Shrinks before anything else in the row, down to nothing.
    el.style.cssText =
      "display:inline-flex;flex:0 1000 auto;min-width:0;overflow:hidden;align-items:center;margin-inline-end:2px;";
    const shadow = el.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = CSS;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("aria-haspopup", "dialog");
    btn.setAttribute("aria-expanded", "false");
    shadow.append(style, btn);
    btn.addEventListener("pointerenter", () => {
      if (summary) deps.showTip(el, summary);
      deps.loadApp().catch(() => {});
    });
    btn.addEventListener("pointerleave", deps.hideTip);
    btn.addEventListener("focus", () => deps.loadApp().catch(() => {}));
    btn.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      deps.hideTip();
      const u = usage();
      if (!u) return;
      try {
        (await deps.loadApp()).toggleUsage(el, u, (open) => btn.setAttribute("aria-expanded", String(open)));
      } catch (err) {
        deps.showTip(el, (err as Error).message || String(err), 4000);
      }
    });
    host = el;
    button = btn;
    return el;
  }

  function detach() {
    if (host?.isConnected) host.remove();
    if (observed) resize.unobserve(observed);
    observed = null;
    observedWidth = -1;
  }

  /** Keeps the capsule as the first item of the composer's footer controls (left of the model picker). */
  function place(): boolean {
    for (const el of document.querySelectorAll(`[${CAPSULE_ATTR}]`)) if (el !== host) el.remove();
    const controls = findControls();
    if (!controls) {
      detach();
      return false;
    }
    const el = getHost();
    if (controls.firstElementChild !== el) controls.prepend(el);
    if (observed !== controls) {
      if (observed) resize.unobserve(observed);
      observed = controls;
      observedWidth = -1;
      resize.observe(controls);
    }
    // Match the model picker's height and corners.
    const like =
      controls.querySelector<HTMLElement>(
        "[data-chat-provider-model-picker] button, button[data-chat-provider-model-picker]",
      ) ?? controls.querySelector<HTMLElement>('button[data-slot="popover-trigger"]');
    if (like) {
      const h = like.offsetHeight;
      if (h) el.style.setProperty("--t3host-capsule-h", `${h}px`);
      const r = getComputedStyle(like).borderTopLeftRadius;
      if (r) el.style.setProperty("--t3host-capsule-r", r);
    }
    return true;
  }

  function paint(parts: Part[], keep: number) {
    if (!button) return;
    const shown = new Set(
      parts
        .slice()
        .sort((a, b) => a.priority - b.priority)
        .slice(0, keep)
        .map((p) => p.key),
    );
    const html = parts
      .filter((p) => shown.has(p.key))
      .map(
        (p) =>
          `<span class="p" data-part="${p.key}"${p.tone ? ` data-tone="${p.tone}"` : ""}>${p.html}</span>`,
      )
      .join('<span class="s" aria-hidden="true">·</span>');
    const u = usage();
    const live = u?.running ? '<span class="live" aria-hidden="true"></span>' : "";
    if (lastMarkup === live + html) return;
    lastMarkup = live + html;
    button.innerHTML = lastMarkup;
  }

  /** Drops the least important parts until the capsule fits, then hides it. */
  function fitToRow() {
    const u = usage();
    if (!u || !host?.isConnected || !button) return;
    host.style.display = "inline-flex";
    for (let keep = parts.length; keep >= 1; keep--) {
      paint(parts, keep);
      if (host.getBoundingClientRect().width + 0.5 >= button.getBoundingClientRect().width) return;
    }
    host.style.display = "none";
  }

  function inPlace() {
    return host?.isConnected && host.parentElement === observed && observed?.firstElementChild === host;
  }

  function render() {
    const u = usage();
    if (!u) {
      detach();
      summary = "";
      signature = "";
      return;
    }
    // Resolving the locale can require a sidebar lookup. Do it once per response.
    const localize: CapsuleDeps["t"] = t("zh", "en") === "zh" ? (zh) => zh : (_, en) => en;
    parts = capsuleParts(u, localize);
    const next = `${parts.map((p) => p.label).join(" · ")}${u.running ? localize(" · 运行中", " · running") : ""}`;
    const nextSignature = parts.map((p) => p.html + (p.tone ?? "")).join("");
    if (
      inPlace() &&
      summary === next &&
      signature === nextSignature &&
      host?.parentElement?.getClientRects().length
    )
      return;
    signature = nextSignature;
    if (!parts.length || !place()) {
      detach();
      return;
    }
    summary = next;
    button?.setAttribute("aria-label", `${localize("会话用量", "Session usage")}: ${summary}`);
    host?.setAttribute("data-running", String(u.running));
    fitToRow();
  }

  const onVisibility = () => {
    if (document.visibilityState === "visible") void refresh();
    else clearTimer();
  };
  const onFocus = () => {
    if (!inflight) void refresh();
  };
  const onBlur = () => schedule(nextDelay(false));
  // A send starts a turn: look again shortly instead of waiting for the next idle poll.
  const soon = () => {
    if (!threadId || inflight) return;
    schedule(AFTER_SEND_MS);
  };
  const onSubmit = (e: Event) => {
    if ((e.target as Element | null)?.closest?.("[data-chat-composer-form]")) soon();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
    if ((e.target as Element | null)?.closest?.("[data-chat-composer-form]")) soon();
  };
  const onClick = (e: MouseEvent) => {
    const btn = (e.target as Element | null)?.closest?.("button");
    if (btn?.closest("[data-chat-composer-actions]") && !btn.closest(`[${CAPSULE_ATTR}]`)) soon();
  };

  return {
    start() {
      if (started) return;
      started = true;
      window.addEventListener("hashchange", onRoute);
      window.addEventListener("popstate", onRoute);
      window.addEventListener("focus", onFocus);
      window.addEventListener("blur", onBlur);
      document.addEventListener("visibilitychange", onVisibility);
      document.addEventListener("submit", onSubmit, true);
      document.addEventListener("keydown", onKeyDown, true);
      document.addEventListener("click", onClick, true);
      onRoute();
    },
    /** Called on every (batched) DOM change: follows client-side navigation and React re-renders. */
    ensure() {
      if (!started || disposed) return;
      onRoute();
      if (usage() && parts.length && !inPlace()) render();
    },
    refresh() {
      void refresh();
    },
    dispose() {
      disposed = true;
      clearTimer();
      resize.disconnect();
      window.removeEventListener("hashchange", onRoute);
      window.removeEventListener("popstate", onRoute);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("submit", onSubmit, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("click", onClick, true);
      for (const el of document.querySelectorAll(`[${CAPSULE_ATTR}]`)) el.remove();
      host = null;
      button = null;
    },
  };
}
