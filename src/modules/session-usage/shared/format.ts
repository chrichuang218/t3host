// Number formats shared by the capsule (boot script) and the popover (app).

/** 940 · 9.4k · 94k · 1.2M, like T3 Code's own context-window read-out. */
export function compactTokens(n: number): string {
  if (n < 1_000) return String(Math.round(n));
  if (n < 10_000) return `${Math.round(n / 100) / 10}k`;
  if (n < 999_500) return `${Math.round(n / 1_000)}k`;
  return `${Math.round(n / 100_000) / 10}M`;
}

export function formatRate(rate: number): string {
  const p = rate * 100;
  if (p > 0 && p < 1) return "<1%";
  if (p > 99 && p < 100) return "99%";
  return `${Math.round(p)}%`;
}

export function formatUsd(usd: number): string {
  if (usd > 0 && usd < 0.01) return "<$0.01";
  if (usd < 10) return `$${usd.toFixed(2)}`;
  if (usd < 100) return `$${usd.toFixed(1)}`;
  return `$${Math.round(usd).toLocaleString("en-US")}`;
}

/** 8.4 · 86 · 1,240 tokens per second. */
export function formatSpeed(rate: number): string {
  if (rate < 10) return (Math.round(rate * 10) / 10).toFixed(1);
  return Math.round(rate).toLocaleString("en-US");
}
