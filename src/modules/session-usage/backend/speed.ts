// Output speed of a turn, measured only from what T3 Code records.
//
// T3 Code keeps token usage per provider turn (every model request of the turn summed) and the
// start and end of each execution node. It does not keep when hidden reasoning starts: Codex
// reasoning is stored from its first visible summary, and Claude's default display streams empty
// thinking blocks that are never stored. So a pure decoding rate (tokens over streaming time)
// cannot be measured without guessing, and is not shown.
//
// Estimate output speed by subtracting recorded blocking waits. The remaining time includes
// request latency and reasoning. Missing or concurrent events can bias this estimate either way.

/** Candidate waits. A subagent can run concurrently with its parent. */
export const WAIT_NODE_KINDS = ["tool_call", "approval_request", "user_input_request", "hook"] as const;
export const OUTPUT_NODE_KINDS = ["assistant_message", "reasoning"] as const;

export interface Interval {
  start: number;
  end: number;
}

export interface TurnTiming {
  /** Start to completion. */
  wallMs: number;
  /** Tools and waits, overlaps counted once. */
  waitMs: number;
  /** wallMs - waitMs: generation plus time to first token. */
  modelMs: number;
}

/** Shorter model time is mostly timestamp granularity (T3 Code flushes streamed text every 50 ms). */
export const MIN_MODEL_MS = 1_000;
/** Above this the records are inconsistent, not fast. */
const MAX_TOKENS_PER_SECOND = 5_000;
/** A tool that ends this long after its turn ran in the background while the model kept working. */
const BACKGROUND_GRACE_MS = 1_000;

/** Count each waiting millisecond once. Ignore a whole tool interval if output overlaps it:
 * the log cannot tell us how long the model was actually blocked by that background job. */
export function coveredMs(
  intervals: readonly Interval[],
  from: number,
  to: number,
  output: readonly Interval[] = [],
): number {
  const clipped = intervals
    .map((i) => ({ start: Math.max(from, i.start), end: Math.min(to, i.end) }))
    .filter((i) => i.end > i.start)
    .sort((a, b) => a.start - b.start);
  const active = output.filter((i) => i.end > i.start).sort((a, b) => a.start - b.start);
  let cursor = 0;
  let total = 0;
  let end = from;
  for (const i of clipped) {
    while (cursor < active.length && active[cursor].end <= i.start) cursor++;
    if (cursor < active.length && active[cursor].start < i.end) continue;
    total += Math.max(0, i.end - Math.max(i.start, end));
    end = Math.max(end, i.end);
  }
  return total;
}

export function turnTiming(
  startedAt: number | null,
  completedAt: number | null,
  waits: readonly Interval[],
  output: readonly Interval[] = [],
): TurnTiming | null {
  if (startedAt === null || completedAt === null || completedAt <= startedAt) return null;
  const blocking = waits.filter((w) => w.end <= completedAt + BACKGROUND_GRACE_MS);
  const waitMs = coveredMs(blocking, startedAt, completedAt, output);
  const wallMs = completedAt - startedAt;
  return { wallMs, waitMs, modelMs: wallMs - waitMs };
}

/** Output tokens per second of model time, or null when the turn is too short to tell. */
export function outputRate(outputTokens: number, timing: TurnTiming | null): number | null {
  if (!timing || outputTokens <= 0 || timing.modelMs < MIN_MODEL_MS) return null;
  const rate = outputTokens / (timing.modelMs / 1000);
  return !Number.isFinite(rate) || rate > MAX_TOKENS_PER_SECOND ? null : rate;
}
