// Detail popover of the composer's usage capsule, in the row language of T3 Code's own thread
// details: three headline figures (cost, output speed, cache hit), then quiet label / value rows
// for context, engine hand-offs, tokens and per-model prices. How each figure is measured lives
// in its tooltip and in one footnote, not in extra rows.
import { CheckIcon, PencilIcon, XIcon } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";
import {
  compactTokens,
  formatRate,
  formatSpeed,
  formatUsd,
} from "../../../../modules/session-usage/shared/format";
import type {
  CostSummary,
  ModelPrice,
  ModelUsage,
  PriceSource,
  SegmentUsage,
  SessionUsage,
  TokenBreakdown,
} from "../../../../modules/session-usage/shared/types";
import { ProviderIcon, providerLabel } from "../../icons/providers";
import { cn } from "../../lib/cn";
import { formatCount, formatDateTime } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useHost } from "../../lib/rpc";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Popover, PopoverPopup, PopoverTitle } from "../../ui/popover";
import { Tooltip } from "../../ui/tooltip";
import { closeUsagePopover, refreshCapsule, useUsagePopover } from "./store";

export function UsagePopover() {
  const { open, anchor, data } = useUsagePopover();
  // Focus the header, not the first button further down (which would scroll the body).
  const headerRef = useRef<HTMLElement>(null);
  return (
    <Popover
      open={open && !!data && !!anchor}
      onOpenChange={(next, details) => {
        if (!next) closeUsagePopover(details.reason);
      }}
    >
      <PopoverPopup
        anchor={anchor}
        initialFocus={headerRef}
        className="w-[min(21rem,calc(100vw-1rem))]"
        data-t3host-usage-popover=""
      >
        {data ? <UsageDetail data={data} headerRef={headerRef} /> : null}
      </PopoverPopup>
    </Popover>
  );
}

export function costText(cost: CostSummary): string {
  if (cost.usd === null) return t("未定价", "Unpriced");
  return `${formatUsd(cost.usd)}${cost.unpricedTurns ? "+" : ""}`;
}

function formatDuration(ms: number): string {
  if (ms < 60_000) return t(`${formatCount(ms / 1000)} 秒`, `${formatCount(ms / 1000)}s`);
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  if (m < 60) return t(`${m} 分 ${s % 60} 秒`, `${m}m ${s % 60}s`);
  return t(`${Math.floor(m / 60)} 小时 ${m % 60} 分`, `${Math.floor(m / 60)}h ${m % 60}m`);
}

function turnsText(n: number): string {
  return t(`${n} 轮`, n === 1 ? "1 turn" : `${n} turns`);
}

/** Tooltip body: the first line reads as the title, the rest as muted detail. */
function Tip({ lines }: { lines: (string | null | false | undefined)[] }) {
  const shown = lines.filter((l): l is string => !!l);
  return (
    <div className="flex flex-col gap-0.5">
      {shown.map((line, i) => (
        <span key={line} className={i === 0 ? "text-foreground" : "text-muted-foreground"}>
          {line}
        </span>
      ))}
    </div>
  );
}

// Same hover treatment as T3 Code's thread-details rows. Tooltips only add detail: every figure
// and its meaning (footnote) are on screen.
const ROW_INTERACTIVE = "rounded-lg hover:bg-black/[0.035] dark:hover:bg-white/[0.08]";

function UsageDetail({ data, headerRef }: { data: SessionUsage; headerRef: RefObject<HTMLElement | null> }) {
  const [editing, setEditing] = useState<string | null>(null);
  const hasUsage = data.turnsWithUsage > 0;
  const active = data.active;
  return (
    <>
      <header
        ref={headerRef}
        tabIndex={-1}
        className="flex shrink-0 items-center gap-2 px-4 pt-3 pb-1.5 outline-none"
      >
        <PopoverTitle className="min-w-0 flex-1 truncate font-medium text-sm">
          {t("会话用量", "Session usage")}
        </PopoverTitle>
        {active ? (
          <span
            className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs"
            data-slot="usage-engine"
          >
            <ProviderIcon provider={active.provider} className="size-3.5 shrink-0" />
            <span className="truncate">{active.model ?? providerLabel(active.provider)}</span>
          </span>
        ) : null}
        {data.running ? (
          <span
            role="img"
            aria-label={t("运行中", "Running")}
            className="size-1.5 shrink-0 rounded-full bg-success motion-safe:animate-pulse"
          />
        ) : null}
      </header>
      <div className="scrollbar-thin flex min-h-0 flex-1 flex-col overflow-y-auto">
        {hasUsage ? <Headline data={data} /> : null}
        <RowGroup>
          <ContextRow data={data} />
          <HandOffRow segments={data.segments} />
        </RowGroup>
        {hasUsage ? <TokenSection tokens={data.tokens} /> : null}
        {hasUsage ? <Models models={data.models} editing={editing} setEditing={setEditing} /> : null}
      </div>
      <p
        className="shrink-0 border-border/65 border-t px-4 py-2 text-2xs text-muted-foreground"
        data-slot="usage-footnote"
      >
        {!hasUsage ? (
          t(
            "引擎尚未上报本次会话的 Token 用量。",
            "The engine hasn't reported token totals for this thread yet.",
          )
        ) : (
          <>
            {data.pricing.t3Rates
              ? t("费用按 T3 Code 价格表和自定义单价估算。", "Estimates use T3 Code and custom prices.")
              : t(
                  "打开 T3 Code「用量」获取价格表，或设置单价。",
                  "Open Usage for prices or set custom rates.",
                )}
            {data.speed?.last
              ? t(
                  "速度已扣除可识别的等待，含首字延迟和思考。",
                  " Speed excludes detected waits and includes latency and reasoning.",
                )
              : null}
          </>
        )}
      </p>
    </>
  );
}

function Figure({
  slot,
  label,
  value,
  unit,
  sub,
  tip,
}: {
  slot: string;
  label: string;
  value: string;
  unit?: string;
  sub?: string;
  tip: ReactNode;
}) {
  return (
    <Tooltip content={tip}>
      <button
        type="button"
        className={cn(
          "min-w-0 cursor-help px-2.5 py-1.5 text-start focus-visible:outline-1 focus-visible:outline-ring",
          ROW_INTERACTIVE,
        )}
        data-slot={slot}
      >
        <span className="block truncate text-2xs text-muted-foreground">{label}</span>
        <span className="block truncate font-semibold text-base tabular-nums leading-6">
          {value}
          {unit ? <span className="ms-1 font-normal text-muted-foreground text-xs">{unit}</span> : null}
        </span>
        <span className="block truncate text-2xs text-muted-foreground tabular-nums">{sub || "\u00a0"}</span>
      </button>
    </Tooltip>
  );
}

function Headline({ data }: { data: SessionUsage }) {
  const { cost, speed } = data;
  const last = speed?.last ?? null;
  const several = !!speed && speed.measuredTurns > 1 && speed.average !== null;
  return (
    <div className="grid grid-cols-3 gap-0.5 px-1.5 pb-2" data-slot="usage-headline">
      <Figure
        slot="usage-cost"
        label={t("估算费用", "Est. cost")}
        value={costText(cost)}
        sub={
          cost.unpricedTurns
            ? t(`${cost.unpricedTurns} 轮未定价`, `${cost.unpricedTurns} unpriced`)
            : turnsText(data.turns)
        }
        tip={
          <Tip
            lines={[
              t("按公开 API 单价估算，不是账单", "Estimated at public API prices, not a bill"),
              data.pricing.t3Rates &&
                data.pricing.t3RatesFetchedAt &&
                t(
                  `T3 Code 价格表更新于 ${formatDateTime(data.pricing.t3RatesFetchedAt)}`,
                  `T3 Code rates updated ${formatDateTime(data.pricing.t3RatesFetchedAt)}`,
                ),
              cost.unpricedTurns > 0 &&
                t(
                  `${cost.unpricedTurns} 轮所用模型没有单价，实际费用更高。可在下方为模型设置单价。`,
                  `${turnsText(cost.unpricedTurns)} ran on a model without a price, so the real cost is higher. Set a price below.`,
                ),
            ]}
          />
        }
      />
      <Figure
        slot="usage-speed"
        label={t("输出速度", "Output speed")}
        value={last ? formatSpeed(last.rate) : "—"}
        unit={last ? "tok/s" : undefined}
        sub={
          several && speed?.average != null
            ? t(`平均 ${formatSpeed(speed.average)}`, `avg ${formatSpeed(speed.average)}`)
            : last
              ? t("最近可测轮次", "last measured")
              : speed
                ? t("暂无可测轮次", "Nothing measured")
                : t("未记录计时", "No timings")
        }
        tip={
          !speed ? (
            <Tip
              lines={[
                t("无法计算速度", "Speed unavailable"),
                t(
                  "这个 T3 Code 版本没有记录工具的执行时间。",
                  "This T3 Code version does not record when tools run.",
                ),
              ]}
            />
          ) : !last ? (
            <Tip
              lines={[
                t("还没有可测量的轮次", "No measured turn yet"),
                t(
                  "需要已完成的主代理轮次、输出用量和至少 1 秒的有效计时。",
                  "Requires a completed main-agent turn with output and at least one second of usable timing.",
                ),
              ]}
            />
          ) : (
            <Tip
              lines={[
                t(
                  `最近可测轮次约 ${formatSpeed(last.rate)} tok/s`,
                  `Last measured turn ≈ ${formatSpeed(last.rate)} tok/s`,
                ),
                t(
                  `${formatCount(last.outputTokens)} 输出 Token ÷ ${formatCount(last.modelMs / 1000)} 秒`,
                  `${formatCount(last.outputTokens)} output tokens ÷ ${formatCount(last.modelMs / 1000)}s`,
                ),
                t(
                  `整轮 ${formatDuration(last.wallMs)}，扣除等待 ${formatDuration(last.wallMs - last.modelMs)}`,
                  `Total ${formatDuration(last.wallMs)}, minus ${formatDuration(last.wallMs - last.modelMs)} in waits`,
                ),
                several &&
                  speed.average !== null &&
                  t(
                    `会话平均 ${formatSpeed(speed.average)} tok/s（${speed.measuredTurns} 轮）`,
                    `Thread average ${formatSpeed(speed.average)} tok/s (${speed.measuredTurns} turns)`,
                  ),
                t(
                  "含首字延迟和思考。并行工具会影响估算精度。",
                  "Includes latency and reasoning. Parallel tools can affect this estimate.",
                ),
              ]}
            />
          )
        }
      />
      <Figure
        slot="usage-cache"
        label={t("缓存命中", "Cache hit")}
        value={data.cacheHitRate === null ? "—" : formatRate(data.cacheHitRate)}
        sub={
          data.lastCacheHitRate === null
            ? undefined
            : t(`最近一轮 ${formatRate(data.lastCacheHitRate)}`, `last ${formatRate(data.lastCacheHitRate)}`)
        }
        tip={
          <Tip
            lines={[
              t("缓存读取 ÷ 输入，按 token 加权", "Cache reads ÷ input, token-weighted"),
              data.lastCacheHitRate !== null &&
                t(
                  `最近一轮 ${formatRate(data.lastCacheHitRate)}：骤降通常意味着缓存失效`,
                  `Last turn ${formatRate(data.lastCacheHitRate)}: a sudden drop usually means the cache was lost`,
                ),
            ]}
          />
        }
      />
    </div>
  );
}

function RowGroup({ title, aside, children }: { title?: string; aside?: ReactNode; children: ReactNode }) {
  return (
    // An empty group (no context, no hand-off) collapses together with its divider.
    <section className="border-border/65 border-t px-1.5 pt-1.5 pb-2 has-[>div:last-child:empty]:hidden">
      {title ? (
        <div className="flex h-7 items-center justify-between gap-2 px-2.5 text-2xs">
          <h4 className="font-medium text-muted-foreground">{title}</h4>
          {aside ? <span className="text-muted-foreground tabular-nums">{aside}</span> : null}
        </div>
      ) : null}
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">{children}</div>
    </section>
  );
}

/** One row of T3 Code's thread details: label, optional thin bar, value. */
function Row({
  slot,
  label,
  fill = null,
  tone = null,
  value,
  tip,
}: {
  slot: string;
  label: ReactNode;
  fill?: number | null;
  tone?: "warning" | "error" | null;
  value: ReactNode;
  tip: ReactNode;
}) {
  return (
    <Tooltip content={tip} side="left">
      <div
        className={cn("col-span-3 grid h-6 grid-cols-subgrid items-center px-2.5", ROW_INTERACTIVE)}
        data-slot={slot}
      >
        <span className="flex min-w-0 max-w-36 items-center gap-1.5 truncate text-muted-foreground">
          {label}
        </span>
        {fill !== null ? (
          <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20">
            {fill > 0 ? (
              <span
                className={cn(
                  "absolute inset-y-0 left-0 rounded-full",
                  tone === "error"
                    ? "bg-destructive"
                    : tone === "warning"
                      ? "bg-warning"
                      : "bg-foreground/80",
                )}
                style={{ width: `max(${Math.min(100, fill)}%, 6px)` }}
              />
            ) : null}
          </span>
        ) : null}
        <span
          className={cn(
            "min-w-0 truncate text-end font-medium tabular-nums",
            fill === null && "col-span-2",
            tone === "error"
              ? "text-destructive-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : "text-foreground/80",
          )}
        >
          {value}
        </span>
      </div>
    </Tooltip>
  );
}

function ContextRow({ data }: { data: SessionUsage }) {
  const active = data.active;
  const ctx = active?.context ?? null;
  const engine = active
    ? `${providerLabel(active.provider)}${active.model ? ` · ${active.model}` : ""}`
    : null;
  if (!ctx) {
    return (
      <Row
        slot="usage-context"
        label={t("上下文", "Context")}
        value={<span className="font-normal text-muted-foreground">{t("未上报", "Not reported")}</span>}
        tip={
          <Tip
            lines={[t("这个引擎没有上报上下文窗口", "This engine did not report its context window"), engine]}
          />
        }
      />
    );
  }
  const rate = ctx.maxTokens ? ctx.usedTokens / ctx.maxTokens : null;
  return (
    <Row
      slot="usage-context"
      label={t("上下文", "Context")}
      fill={rate === null ? null : rate * 100}
      tone={rate === null ? null : rate >= 0.9 ? "error" : rate >= 0.75 ? "warning" : null}
      value={
        ctx.maxTokens
          ? `${compactTokens(ctx.usedTokens)} / ${compactTokens(ctx.maxTokens)}`
          : compactTokens(ctx.usedTokens)
      }
      tip={
        <Tip
          lines={[
            rate !== null
              ? t(`上下文已用 ${formatRate(rate)}`, `Context: ${formatRate(rate)} used`)
              : t("上下文", "Context"),
            ctx.maxTokens
              ? `${formatCount(ctx.usedTokens)} / ${formatCount(ctx.maxTokens)} tokens`
              : `${formatCount(ctx.usedTokens)} tokens`,
            engine && t(`当前引擎：${engine}`, `Engine: ${engine}`),
          ]}
        />
      }
    />
  );
}

/**
 * Engines in hand-off order, only when there was a hand-off (or subagents ran): a row of engine
 * icons that names only the active engine; the full sequence is in the tooltip.
 */
function HandOffRow({ segments }: { segments: SegmentUsage[] }) {
  const main = segments.filter((s) => !s.subagent);
  const subagents = segments.filter((s) => s.subagent);
  if (main.length < 2 && !subagents.length) return null;
  return (
    <Row
      slot="usage-handoffs"
      label={t("引擎交接", "Hand-offs")}
      value={
        <span className="inline-flex max-w-full items-center justify-end gap-1 font-normal">
          {main.map((s, i) => (
            <span
              key={s.providerThreadId}
              className="inline-flex min-w-0 items-center gap-1"
              data-provider={s.provider}
              data-active={s.active ? "" : undefined}
            >
              {i > 0 ? <span className="text-muted-foreground/60">→</span> : null}
              <ProviderIcon
                provider={s.provider}
                className={cn("size-3.5 shrink-0", !s.active && "opacity-75")}
              />
              {s.active ? <span className="truncate font-medium">{providerLabel(s.provider)}</span> : null}
            </span>
          ))}
          {subagents.length ? (
            <span className="ms-1 truncate text-muted-foreground">+{t("子代理", "subagents")}</span>
          ) : null}
        </span>
      }
      tip={
        <Tip
          lines={[
            t("按交接顺序", "In hand-off order"),
            ...main.map(
              (s, i) =>
                `${i + 1}. ${providerLabel(s.provider)}${s.models.length ? ` · ${s.models.join(", ")}` : ""} · ${turnsText(s.turns)} · ${costText(s.cost)}${s.active ? t("（当前）", " (active)") : ""}`,
            ),
            ...subagents.map(
              (s) =>
                `↳ ${t("子代理", "Subagents")} · ${providerLabel(s.provider)} · ${turnsText(s.turns)} · ${costText(s.cost)}`,
            ),
          ]}
        />
      }
    />
  );
}

const TOKEN_PARTS = [
  { key: "cacheRead", zh: "缓存读取", en: "Cache read", className: "bg-foreground/25" },
  { key: "uncachedInput", zh: "未缓存输入", en: "Uncached input", className: "bg-foreground/55" },
  { key: "cacheWrite", zh: "缓存写入", en: "Cache write", className: "bg-foreground/75" },
  { key: "output", zh: "输出", en: "Output", className: "bg-foreground" },
] as const;

function TokenSection({ tokens }: { tokens: TokenBreakdown }) {
  const total = tokens.total || 1;
  const other = tokens.otherInput + tokens.otherOutput;
  // Cache writes are often zero (engines that never report them): no empty legend slot.
  const parts = TOKEN_PARTS.filter((p) => p.key !== "cacheWrite" || tokens.cacheWrite > 0);
  return (
    <RowGroup title="Token" aside={formatCount(tokens.total)}>
      <div className="col-span-3 px-2.5 pt-0.5 pb-1.5">
        <div className="flex h-1.5 gap-px overflow-hidden rounded-full" role="presentation">
          {parts.map((p) =>
            tokens[p.key] > 0 ? (
              <div
                key={p.key}
                className={p.className}
                style={{ width: `${(tokens[p.key] / total) * 100}%` }}
              />
            ) : null,
          )}
        </div>
      </div>
      <dl className="col-span-3 grid grid-cols-2 gap-x-1 tabular-nums" data-slot="usage-tokens">
        {parts.map((p) => (
          <Tooltip
            key={p.key}
            side="left"
            content={
              <Tip
                lines={[
                  `${t(p.zh, p.en)} ${formatCount(tokens[p.key])}`,
                  `${formatRate(tokens[p.key] / total)} ${t("占总量", "of the total")}`,
                  p.key === "output" &&
                    tokens.reasoning > 0 &&
                    t(
                      `其中思考 ${formatCount(tokens.reasoning)}`,
                      `of which reasoning ${formatCount(tokens.reasoning)}`,
                    ),
                ]}
              />
            }
          >
            <div className={cn("flex h-6 items-center justify-between gap-2 px-2.5", ROW_INTERACTIVE)}>
              <dt className="flex min-w-0 items-center gap-1.5 truncate text-muted-foreground">
                <span className={cn("size-2 shrink-0 rounded-[2px]", p.className)} />
                {t(p.zh, p.en)}
              </dt>
              <dd className="font-medium text-foreground/80">{compactTokens(tokens[p.key])}</dd>
            </div>
          </Tooltip>
        ))}
      </dl>
      {other ? (
        <p className="col-span-3 px-2.5 pt-1 text-2xs text-muted-foreground">
          {t(
            `另有子代理 / 压缩 ${compactTokens(other)} tokens，未计入总量与费用`,
            `Subagents / compaction used another ${compactTokens(other)} tokens, not in the totals or cost`,
          )}
        </p>
      ) : null}
    </RowGroup>
  );
}

const SOURCE_LABEL: Record<PriceSource, [string, string]> = {
  custom: ["T3Host 自定义单价", "your T3Host price"],
  "t3-override": ["你在 T3 Code 设置的单价", "your T3 Code price override"],
  "t3-rates": ["T3 Code 价格表", "T3 Code's price table"],
};

function Models({
  models,
  editing,
  setEditing,
}: {
  models: ModelUsage[];
  editing: string | null;
  setEditing: (key: string | null) => void;
}) {
  if (!models.length) return null;
  return (
    <section className="border-border/65 border-t px-1.5 pt-1.5 pb-2">
      <div className="flex h-7 items-center px-2.5 text-2xs">
        <h4 className="font-medium text-muted-foreground">{t("模型", "Models")}</h4>
      </div>
      <ul className="flex flex-col text-xs" data-slot="usage-models">
        {models.map((m) => {
          const key = `${m.provider}\0${m.model}`;
          const unpriced = m.cost.usd === null;
          return (
            <li
              key={key}
              className="flex flex-col"
              data-model={m.model}
              data-priced={unpriced ? "false" : "true"}
            >
              <div className="grid h-7 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-2 ps-2.5 pe-1">
                <Tooltip
                  side="left"
                  content={
                    <Tip
                      lines={[
                        `${providerLabel(m.provider)} · ${m.model || t("未知模型", "Unknown model")}`,
                        m.rawModels.length > 1 && m.rawModels.join(", "),
                        `${turnsText(m.turns)} · ${formatCount(m.tokens.total)} tokens`,
                        m.cacheHitRate !== null &&
                          t(
                            `缓存命中 ${formatRate(m.cacheHitRate)}`,
                            `Cache hit ${formatRate(m.cacheHitRate)}`,
                          ),
                        m.outputRate !== null &&
                          t(
                            `输出速度 ${formatSpeed(m.outputRate)} tok/s`,
                            `Output speed ${formatSpeed(m.outputRate)} tok/s`,
                          ),
                        m.priceSource &&
                          !unpriced &&
                          t(
                            `单价来自${SOURCE_LABEL[m.priceSource][0]}`,
                            `Priced with ${SOURCE_LABEL[m.priceSource][1]}`,
                          ),
                      ]}
                    />
                  }
                >
                  <span className={cn("-ms-1 flex h-6 min-w-0 items-center gap-1.5 px-1", ROW_INTERACTIVE)}>
                    <ProviderIcon provider={m.provider} className="size-3.5 shrink-0" />
                    <span className="truncate">{m.model || t("未知模型", "Unknown model")}</span>
                  </span>
                </Tooltip>
                <span className="text-muted-foreground tabular-nums">{compactTokens(m.tokens.total)}</span>
                <span className="flex items-center justify-end gap-0.5">
                  {unpriced ? (
                    <>
                      <span className="text-warning-foreground">{t("未定价", "Unpriced")}</span>
                      {m.model ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          data-slot="set-price"
                          onClick={() => setEditing(editing === key ? null : key)}
                        >
                          {t("设置单价", "Set price")}
                        </Button>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <span className="font-medium text-foreground/80 tabular-nums">{costText(m.cost)}</span>
                      {m.model ? (
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          className="text-muted-foreground"
                          aria-label={t(`修改 ${m.model} 的单价`, `Edit the price of ${m.model}`)}
                          onClick={() => setEditing(editing === key ? null : key)}
                        >
                          <PencilIcon />
                        </Button>
                      ) : null}
                    </>
                  )}
                </span>
              </div>
              {editing === key ? <PriceEditor model={m.model} onDone={() => setEditing(null)} /> : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

const FIELDS = [
  { key: "input", zh: "输入", en: "Input", required: true },
  { key: "output", zh: "输出", en: "Output", required: true },
  { key: "cacheRead", zh: "缓存读取", en: "Cache read", required: false },
  { key: "cacheWrite", zh: "缓存写入", en: "Cache write", required: false },
] as const;

type PriceFields = Record<(typeof FIELDS)[number]["key"], string>;

/** Inline editor for one model's custom price (USD per million tokens). */
export function PriceEditor({
  model,
  onDone,
  editableModel = false,
}: {
  model: string;
  onDone: () => void;
  editableModel?: boolean;
}) {
  const { rpc } = useHost();
  const uid = useId();
  const [name, setName] = useState(model);
  const [fields, setFields] = useState<PriceFields>({ input: "", output: "", cacheRead: "", cacheWrite: "" });
  const [hasCustom, setHasCustom] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!model) return;
    let live = true;
    rpc<{ custom: Record<string, ModelPrice> }>("session-usage:getSettings")
      .then((info) => {
        const price = info.custom[model.toLowerCase()];
        if (!live || !price) return;
        setHasCustom(true);
        setFields({
          input: String(price.input),
          output: String(price.output),
          cacheRead: price.cacheRead === undefined ? "" : String(price.cacheRead),
          cacheWrite: price.cacheWrite === undefined ? "" : String(price.cacheWrite),
        });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [rpc, model]);

  const save = async (price: ModelPrice | null) => {
    setBusy(true);
    setError(null);
    try {
      await rpc("session-usage:setPrice", { model: name.trim(), price });
      refreshCapsule();
      onDone();
    } catch (err) {
      setError((err as Error).message || String(err));
    } finally {
      setBusy(false);
    }
  };

  const submit = () => {
    const price: Record<string, number> = {};
    for (const f of FIELDS) {
      const raw = fields[f.key].trim();
      if (!raw) {
        if (f.required) {
          setError(t("请填写输入和输出单价。", "Enter the input and output prices."));
          return;
        }
        continue;
      }
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) {
        setError(t("单价必须是不小于 0 的数字。", "Prices must be numbers of 0 or more."));
        return;
      }
      price[f.key] = n;
    }
    if (!name.trim()) {
      setError(t("请填写模型名。", "Enter a model name."));
      return;
    }
    void save(price as unknown as ModelPrice);
  };

  return (
    <form
      className="mx-1.5 mb-1.5 flex flex-col gap-2 rounded-lg border bg-muted/40 p-2"
      data-slot="price-editor"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {editableModel ? (
        <label htmlFor={`${uid}-model`} className="flex flex-col gap-1 text-[11px] text-muted-foreground">
          {t("模型名", "Model")}
          <Input
            id={`${uid}-model`}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="glm-5.4"
            data-price-field="model"
            autoFocus
          />
        </label>
      ) : null}
      <div className="grid grid-cols-4 gap-1.5">
        {FIELDS.map((f, i) => (
          <label
            key={f.key}
            htmlFor={`${uid}-${f.key}`}
            className="flex min-w-0 flex-col gap-1 text-[11px] text-muted-foreground"
          >
            <span className="truncate">{t(f.zh, f.en)}</span>
            <Input
              id={`${uid}-${f.key}`}
              inputMode="decimal"
              value={fields[f.key]}
              placeholder={f.required ? "0.00" : t("同输入", "= input")}
              onChange={(e) => setFields((s) => ({ ...s, [f.key]: e.target.value }))}
              data-price-field={f.key}
              autoFocus={!editableModel && i === 0}
            />
          </label>
        ))}
      </div>
      <div className="flex items-center gap-1.5">
        <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
          {error ? (
            <span className="text-destructive-foreground">{error}</span>
          ) : (
            t(
              "美元 / 每百万 tokens，仅存于本机 ~/.t3host",
              "USD per million tokens, stored only in ~/.t3host",
            )
          )}
        </span>
        {hasCustom ? (
          <Button size="xs" variant="ghost" type="button" disabled={busy} onClick={() => void save(null)}>
            <XIcon />
            {t("清除", "Clear")}
          </Button>
        ) : null}
        <Button size="xs" variant="ghost" type="button" onClick={onDone}>
          {t("取消", "Cancel")}
        </Button>
        <Button size="xs" type="submit" disabled={busy} data-slot="save-price">
          <CheckIcon />
          {t("保存", "Save")}
        </Button>
      </div>
    </form>
  );
}
