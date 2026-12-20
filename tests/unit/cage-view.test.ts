// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { diagnosisTtlMs, quotaStaleMs, safetyCheckIds } from "../../src/modules/claude-bridge/contract";
import type { CageStatus } from "../../src/modules/claude-bridge/dashboard";
import { HostContext, type HostEnvironment } from "../../src/renderer/app/lib/rpc";
import { CageView } from "../../src/renderer/app/views/claude-cage/CageView";
import { useCageStatus } from "../../src/renderer/app/views/claude-cage/useCageStatus";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type View = ReturnType<typeof useCageStatus>;

function Shell({ active, onRender }: { active: boolean; onRender: (view: View) => void }) {
  const view = useCageStatus(active);
  useLayoutEffect(() => onRender(view), [onRender, view]);
  return null;
}

function harness() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const root = createRoot(document.createElement("div"));
  const rpc = vi.fn<(method: string) => Promise<CageStatus>>();
  const env: HostEnvironment = { rpc: rpc as HostEnvironment["rpc"], mode: "t3", version: "fixture" };
  let view!: View;
  const onRender = (next: View) => {
    view = next;
  };
  const mount = (active: boolean, key = "session") =>
    act(() => {
      root.render(
        createElement(HostContext, { value: env, key }, createElement(Shell, { active, onRender })),
      );
    });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const close = () => act(() => root.unmount());
  return { rpc, mount, advance, close, current: () => view };
}

function verified(): CageStatus {
  return {
    stage: "check",
    account: "01",
    accounts: ["01"],
    checkedAt: Date.now(),
    diagnosis: { login: true, issue: null, session: { used: 32, resetsAt: null } },
    expiresAt: Date.now() + 180_000,
    diagnosisCheckedAt: Date.now(),
  };
}

it("paints cached data before revalidation, stops hidden reads and isolates desktop roots", async () => {
  const { rpc, mount, advance, close, current } = harness();
  try {
    const first = verified();
    rpc.mockResolvedValueOnce(first);
    await mount(true);
    await advance(0);
    expect(current().state).toBe(first);
    await mount(false);
    await advance(60_000);
    expect(rpc).toHaveBeenCalledTimes(1);
    let release!: (value: CageStatus) => void;
    rpc.mockImplementationOnce(
      () =>
        new Promise<CageStatus>((resolve) => {
          release = resolve;
        }),
    );
    await mount(true);
    expect(current()).toMatchObject({ state: first, revalidating: true });
    await advance(0);
    expect(current().state).toBe(first);
    expect(current().busy).toBeNull();
    const html = renderToStaticMarkup(createElement(CageView, current()));
    expect(html).toContain("68%");
    expect(html).not.toMatch(/aria-busy="true"|disabled=""|animate-spin|Refreshing|刷新中|正在刷新/);
    await mount(false);
    await mount(true);
    await advance(0);
    expect(rpc).toHaveBeenCalledTimes(2);
    await act(async () => release({ ...first, issue: "offline" }));
    expect(current().state?.diagnosis).toBeUndefined();
    await mount(true, "other-session");
    expect(current().state).toBeNull();
    expect(rpc.mock.calls.map((args) => args.at(0))).toEqual(["claude-cage:status", "claude-cage:status"]);
  } finally {
    await close();
  }
});

it("lets a manual request supersede a slow automatic read without losing its result", async () => {
  const { rpc, mount, advance, close, current } = harness();
  try {
    const first = verified();
    let release!: (value: CageStatus) => void;
    rpc.mockResolvedValueOnce(first).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    await mount(true);
    await advance(0);
    await advance(30_000);
    expect(current().busy).toBeNull();

    const next = verified();
    rpc.mockResolvedValueOnce(next);
    await act(() => current().request("check", "01"));
    expect(rpc).toHaveBeenLastCalledWith("claude-cage:check", { account: "01", __confirmed: true });
    await act(() => release(first));
    expect(current().state).toBe(next);

    rpc.mockImplementationOnce(() => new Promise(() => {}));
    await act(() => {
      void current().request("status");
    });
    expect(current().busy).toBe("status");
    expect(renderToStaticMarkup(createElement(CageView, current()))).toContain("animate-spin");
  } finally {
    await close();
  }
});

it("does not flash a pending check or an expired verdict when returning after an old lease", async () => {
  const { rpc, mount, advance, close, current } = harness();
  try {
    const first = verified();
    rpc.mockResolvedValueOnce(first);
    await mount(true);
    await advance(0);
    await mount(false);
    await advance(200_000);
    rpc.mockResolvedValueOnce({ ...first, checkedAt: Date.now(), expiresAt: Date.now() + 180_000 });
    await mount(true);
    expect(current().state?.diagnosis).toBeUndefined();
    const html = renderToStaticMarkup(createElement(CageView, current()));
    expect(html).toContain("cage-view");
    expect(html).toMatch(/Refreshing Cage status|正在刷新 Cage 状态/);
    expect(html).not.toMatch(/Not checked|待检查|Ready to use|可以使用|68%/);
    await advance(0);
    expect(current().state?.diagnosisCheckedAt).toBe(first.diagnosisCheckedAt);
    expect(current().expired).toBe(false);
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(["claude-cage:status", "claude-cage:status"]);
  } finally {
    await close();
  }
});

it("silently refreshes the live lease, revoking diagnosis at TTL and lease expiry even during a slow read", async () => {
  const { rpc, mount, advance, close, current } = harness();
  try {
    const first = verified();
    first.expiresAt = Date.now() + 35_000;
    first.diagnosisCheckedAt = Date.now() - diagnosisTtlMs + 40_000;
    rpc
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ ...first, expiresAt: Date.now() + 70_000 })
      .mockImplementation(() => new Promise(() => {}));
    await mount(true);
    await advance(0);
    await advance(25_000);
    expect(current().state?.diagnosisCheckedAt).toBe(first.diagnosisCheckedAt);
    await advance(10_000);
    expect(current().expired).toBe(false);
    expect(current().state?.diagnosis).toEqual(first.diagnosis);
    await advance(5000);
    expect(current().state?.diagnosis).toBeUndefined();
    await advance(30_000);
    expect(current().busy).toBe("status");
    expect(current().expired).toBe(true);
    expect(rpc.mock.calls.map((args) => args.at(0))).toEqual(Array(3).fill("claude-cage:status"));
  } finally {
    await close();
  }
});

it("keeps a verified sign-in and greys out an old quota reading instead of reverting to Not checked", async () => {
  const { rpc, mount, advance, close, current } = harness();
  try {
    rpc.mockResolvedValueOnce({ ...verified(), diagnosisCheckedAt: Date.now() - quotaStaleMs + 10_000 });
    await mount(true);
    await advance(0);
    const html = () => renderToStaticMarkup(createElement(CageView, current()));
    expect(html()).toContain('data-limit-state="active"');
    expect(html()).not.toMatch(/读数较旧|Out of date/);
    await advance(10_000);
    expect(html()).toContain('data-limit-state="stale"');
    expect(html()).toMatch(/读数较旧|Out of date/);
    expect(html()).toMatch(/可以使用|Ready to use/);
    expect(html()).toContain("68%");
    expect(html()).not.toMatch(/待检查|Not checked/);
    expect(rpc).toHaveBeenCalledTimes(1);
  } finally {
    await close();
  }
});

it("labels prior quotas after a failed refresh and expires them from the original reading", async () => {
  const { rpc, mount, advance, close, current } = harness();
  try {
    rpc.mockResolvedValueOnce({
      ...verified(),
      diagnosis: {
        login: true,
        issue: "unavailable",
        previous: {
          checkedAt: Date.now() - diagnosisTtlMs + 20_000,
          session: { used: 32, resetsAt: new Date(Date.now() + 10_000).toISOString() },
          weekly: { used: 52, resetsAt: null },
        },
      },
    });
    await mount(true);
    await advance(0);
    const html = () => renderToStaticMarkup(createElement(CageView, current()));
    expect(html()).toMatch(/上次成功|Last successful/);
    expect(html()).toContain("68%");
    await advance(10_000);
    expect(html()).not.toContain("68%");
    expect(html()).toContain("48%");
    await advance(10_000);
    expect(html()).not.toContain("48%");
    expect(html()).toMatch(/暂不可用|Unavailable/);
    expect(rpc).toHaveBeenCalledTimes(1);
  } finally {
    await close();
  }
});

it("transitions expired quota windows cleanly at reset time without faking 100% or polling the guest", async () => {
  const { rpc, mount, advance, close, current } = harness();
  try {
    const start = Date.now();
    const status: CageStatus = {
      stage: "check",
      account: "01",
      accounts: ["01"],
      checkedAt: start,
      expiresAt: start + 180_000,
      diagnosisCheckedAt: start,
      diagnosis: {
        login: true,
        issue: null,
        session: { used: 88, resetsAt: new Date(start + 10_000).toISOString() },
        weekly: { used: 52, resetsAt: new Date(start + 3_600_000).toISOString() },
      },
    };
    rpc.mockResolvedValueOnce(status);
    await mount(true);
    await advance(0);

    const beforeReset = renderToStaticMarkup(createElement(CageView, current()));
    expect(beforeReset).toContain("12%");
    expect(beforeReset).toContain("48%");
    expect(beforeReset).toContain('data-limit-state="active"');
    expect(beforeReset).not.toContain('data-limit-state="expired"');

    // Crossing the 5-hour reset timestamp transitions only that window, without calling claude-cage:check.
    await advance(10_000);
    const afterReset = renderToStaticMarkup(createElement(CageView, current()));
    expect(afterReset).toContain('data-limit-state="expired"');
    expect(afterReset).toMatch(/已到重置时间，等待最新额度|Reset time passed · waiting for updated quota/);
    expect(afterReset).not.toContain("12%");
    expect(afterReset).not.toContain("100%");
    expect(afterReset).not.toContain("text-warning-foreground");
    // Valid weekly limit and verified sign-in status stay intact.
    expect(afterReset).toContain("48%");
    expect(afterReset).toMatch(/可以使用|Ready to use/);
    expect(rpc.mock.calls.map(([method]) => method)).toEqual(["claude-cage:status"]);
  } finally {
    await close();
  }
});

it("folds safety into one row that opens itself, failures first, only when a check fails", async () => {
  const checks = (failing: string[]) => safetyCheckIds.map((id) => ({ id, passed: !failing.includes(id) }));
  const status = (failing: string[]): CageStatus => ({
    ...verified(),
    safety: {
      checks: checks(failing),
      gateOpen: true,
      routeLocked: true,
      udpBlocked: true,
      ipv6Blocked: true,
      exitIpMasked: "203.0.113.*",
      projectNames: ["t3host", "notes"],
    },
    audit: [{ at: Date.now(), outcome: "blocked", mode: "chat", issue: "offline" }],
  });
  const render = (state: CageStatus) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(
      createElement(CageView, {
        state,
        busy: null,
        error: null,
        expired: false,
        revalidating: false,
        request: async () => {},
      } as unknown as Parameters<typeof CageView>[0]),
    );
    return host;
  };

  const healthy = render(status([]));
  const row = healthy.querySelector<HTMLDetailsElement>('[data-slot="cage-safety"]')!;
  expect(row.open).toBe(false);
  expect(row.querySelector("summary")?.textContent).toMatch(/203\.0\.113\.\*.*11\/11/);
  // Every fact once: no separate network, provider or sign-in rows, no static footer.
  expect(healthy.querySelectorAll('[data-slot="cage-safety"], [data-slot="cage-shared"]')).toHaveLength(2);
  expect(healthy.textContent).not.toMatch(
    /网络出口|Network\b|本机 Claude 已停用|Local Claude off|断网时停止|Stops when offline/,
  );
  expect(healthy.querySelector('[data-slot="cage-shared"] summary')?.textContent).toMatch(/2/);
  // A block is counted, not raised as a red alarm.
  const audit = healthy.querySelector('[data-slot="cage-audit-log"] summary')!;
  expect(audit.textContent).toMatch(/拦截 1 次|1 blocked/);
  expect(audit.querySelector('[data-tone="destructive"]')).toBeNull();

  const failing = render(status(["dns_transport"]));
  const open = failing.querySelector<HTMLDetailsElement>('[data-slot="cage-safety"]')!;
  expect(open.open).toBe(true);
  const first = open.querySelector('[data-slot="cage-safety-checks"] li');
  expect(first?.getAttribute("data-check")).toBe("dns_transport");
  expect(first?.getAttribute("data-passed")).toBe("false");
  expect(open.querySelector("summary")?.textContent).toMatch(/10\/11/);
});
