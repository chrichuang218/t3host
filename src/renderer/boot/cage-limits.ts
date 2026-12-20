// T3 uses one of two header layouts depending on window width. Stay in
// the isolated world and use the native control, never the page's JS store.
const labels = new Set([
  "Refresh limits",
  "刷新限制",
  "Limits aktualisieren",
  "Actualizar límites",
  "Actualiser les limites",
  "上限を更新",
  "한도 새로 고침",
  "Odśwież limity",
  "Atualizar limites",
  "Обновить лимиты",
  "Uppdatera gränser",
]);
function refreshButton() {
  if (document.hidden || !(location.pathname === "/usage" || /^#\/usage(?:[?#]|$)/.test(location.hash)))
    return;
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    "[data-app-modal] header button[aria-label]",
  )) {
    if (labels.has(button.getAttribute("aria-label")!) && button.getClientRects().length) return button;
  }
}

export function watchCageLimits(
  rpc: (method: string, params: Record<string, unknown>, timeout: number) => Promise<unknown>,
  notice: (button: HTMLElement, message: string, ms: number) => void,
  t: (zh: string, en: string) => string,
) {
  let active: HTMLElement | null = null;
  let gestureUntil = 0;
  let generation = 0;
  let running = false;
  let manual = false;
  let lastSync = -Infinity;
  let configured: boolean | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pendingButton: HTMLButtonElement | undefined;

  function clearPending() {
    pendingButton?.removeAttribute("data-t3host-limits-pending");
    pendingButton = undefined;
  }

  async function refresh(force: boolean) {
    manual ||= force;
    if (running) return;
    running = true;
    pendingButton = refreshButton();
    pendingButton?.setAttribute("data-t3host-limits-pending", "");
    const ticket = generation;
    // An explicit click is replayed once after Cage finishes, including on
    // failure, so the other selected providers still receive their refresh.
    const request = (force: boolean) =>
      rpc("claude-cage:refreshLimits", { force, __confirmed: true }, 40_000);
    let outcome: unknown;
    try {
      outcome = await request(force);
      if (ticket === generation && manual && outcome === "recent") outcome = await request(true);
    } catch {
      outcome = "failed";
    }
    if (ticket !== generation) return;
    clearPending();
    configured = outcome !== "inactive";
    running = false;
    const clicked = manual;
    manual = false;
    const button = refreshButton();
    if (!button || button.closest("[data-app-modal]") !== active) return;
    if (outcome === "failed" || outcome === "partial") {
      notice(
        button,
        outcome === "partial"
          ? t("Cage 仅更新了部分额度", "Cage returned partial limits")
          : t("Cage 刷新失败，可能显示上次额度", "Cage refresh failed. Limits may be stale."),
        4000,
      );
    }
    if (
      clicked ||
      outcome === "updated" ||
      outcome === "partial" ||
      (outcome === "recent" && performance.now() - lastSync >= 30000)
    ) {
      if (!button.disabled) {
        lastSync = performance.now();
        button.click();
      }
    }
  }

  function ensure() {
    const modal = refreshButton()?.closest<HTMLElement>("[data-app-modal]") ?? null;
    if (modal === active) return;
    clearPending();
    generation++;
    running = false;
    manual = false;
    configured = undefined;
    active = modal;
    if (!modal || performance.now() > gestureUntil) return;
    gestureUntil = 0;
    void refresh(false);
  }
  function gesture(e: Event) {
    if (!e.isTrusted || !(e.target instanceof Element)) return;
    if (e.type === "click" && e.target.closest("button") === refreshButton()) {
      ensure();
      if (configured !== false) {
        e.preventDefault();
        e.stopImmediatePropagation();
        void refresh(true);
      }
      return;
    }
    if (e instanceof KeyboardEvent) {
      if (e.repeat || !(e.ctrlKey || e.metaKey || e.altKey || location.hash.startsWith("#/usage"))) return;
    } else if (
      !e.target.closest(
        '[data-sidebar="footer"],[data-slot="sidebar-footer"],[data-app-modal] header,[role="option"],[role="menuitem"]',
      )
    )
      return;
    gestureUntil = performance.now() + 4000;
    clearTimeout(timer);
    timer = setTimeout(ensure, 0);
  }
  document.addEventListener("click", gesture, true);
  document.addEventListener("keydown", gesture, true);
  document.addEventListener("visibilitychange", ensure);
  return {
    ensure,
    dispose() {
      generation++;
      clearPending();
      clearTimeout(timer);
      document.removeEventListener("click", gesture, true);
      document.removeEventListener("keydown", gesture, true);
      document.removeEventListener("visibilitychange", ensure);
    },
  };
}
