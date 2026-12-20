// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { buildReport } from "../../src/modules/skill-stats/shared/report";
import { HostContext, type HostEnvironment, PortalContainerContext } from "../../src/renderer/app/lib/rpc";
import { setShellState, type ViewKey } from "../../src/renderer/app/shell/store";

afterEach(() => {
  setShellState({ dialogOpen: false, view: "skill-stats" });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps visited views and their scroll, filters and drafts while only the current view is active", async () => {
  vi.stubGlobal("__T3HOST_CAGE__", true);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { HostShell } = await import("../../src/renderer/app/shell/HostShell");
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  let reopening = false;
  const rpc = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (reopening && (method === "host:doctor" || method === "skill-stats:getReport"))
      return new Promise<never>(() => {});
    switch (method) {
      case "skill-stats:getReport":
        return buildReport({ allEvents: [], installedMap: new Map(), options: params });
      case "host:doctor":
        return { checks: [] };
      case "host:updateInfo":
        return {
          channel: "git",
          repo: "chrichuang218/t3host",
          canInstall: true,
          job: reopening ? null : { running: true, kind: "check" },
        };
      case "session-usage:getSettings":
        return { capsule: true, t3Rates: { available: false } };
      case "claude-cage:status":
        return { stage: "launcher", accounts: ["01", "02"], account: "02", checkedAt: Date.now(), audit: [] };
      default:
        throw new Error(method);
    }
  });
  const env: HostEnvironment = { rpc: rpc as HostEnvironment["rpc"], mode: "t3", version: "fixture" };
  const reads = (method: string) => rpc.mock.calls.filter(([name]) => name === method).length;
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const show = async (view: ViewKey) => {
    await act(async () => setShellState({ view, dialogOpen: true }));
    await advance(0);
    const panels = container.querySelectorAll<HTMLElement>('[data-slot="view-scroll"]');
    expect(panels).toHaveLength(1);
    expect(panels[0].hasAttribute("inert")).toBe(false);
    return panels[0];
  };
  try {
    await act(() =>
      root.render(
        createElement(
          HostContext,
          { value: env },
          createElement(PortalContainerContext, { value: container }, createElement(HostShell)),
        ),
      ),
    );
    const stats = await show("skill-stats");
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(["skill-stats:getReport"]);
    const week = stats.querySelector<HTMLButtonElement>('[data-value="7d"]')!;
    await act(async () => week.click());
    stats.scrollTop = 120;

    const about = await show("about");
    expect(stats.isConnected).toBe(true);
    expect(stats.getAttribute("aria-hidden")).toBe("true");
    expect(stats.hasAttribute("inert")).toBe(true);
    const slash = new KeyboardEvent("keydown", { key: "/", cancelable: true });
    document.dispatchEvent(slash);
    expect(slash.defaultPrevented).toBe(false);
    await act(() => about.querySelector<HTMLButtonElement>('[data-slot="add-price"]')!.click());
    const draft = about.querySelector<HTMLInputElement>('[data-price-field="model"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(draft, "unfinished");
      draft.dispatchEvent(new Event("input", { bubbles: true }));
    });
    about.scrollTop = 57;

    const cage = await show("claude-cage");
    const details = cage.querySelector("details")!;
    details.open = true;
    expect(await show("skill-stats")).toBe(stats);
    expect(stats.scrollTop).toBe(120);
    expect(week.getAttribute("aria-pressed")).toBe("true");
    window.dispatchEvent(new Event("focus"));
    await advance(60_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(reads("skill-stats:getReport")).toBe(2);
    expect(reads("host:updateInfo")).toBe(1);
    expect(reads("claude-cage:status")).toBe(1);

    expect(await show("about")).toBe(about);
    expect(about.scrollTop).toBe(57);
    expect(about.querySelector<HTMLInputElement>('[data-price-field="model"]')?.value).toBe("unfinished");
    expect(reads("host:doctor")).toBe(1);
    expect(reads("session-usage:getSettings")).toBe(1);
    expect(await show("claude-cage")).toBe(cage);
    expect(cage.querySelector("details")).toBe(details);
    expect(details.open).toBe(true);
    expect(rpc).toHaveBeenLastCalledWith("claude-cage:status", { account: "02", __confirmed: false });
    await act(() => setShellState({ dialogOpen: false }));
    await advance(60_000);
    expect(stats.isConnected).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(reads("claude-cage:status")).toBe(2);

    // Reopening starts fresh reads without spinning over a cached report.
    reopening = true;
    const reopened = await show("skill-stats");
    expect(reopened).not.toBe(stats);
    expect(reads("skill-stats:getReport")).toBe(3);
    expect(reopened.querySelector('[aria-busy="true"], .animate-spin, .animate-skeleton')).toBeNull();
    const diagnostics = await show("about");
    expect(reads("host:doctor")).toBe(2);
    expect(diagnostics.querySelector('[data-slot="doctor-checks"]')).toBeTruthy();
    expect(diagnostics.querySelector(".animate-spin")).toBeNull();
  } finally {
    await act(() => root.unmount());
    container.remove();
  }
});
