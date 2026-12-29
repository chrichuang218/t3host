import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { diagnosisTtlMs, freshDiagnosis, quotaStaleMs } from "../../../../modules/claude-bridge/contract";
import type { CageStatus } from "../../../../modules/claude-bridge/dashboard";
import { useHost } from "../../lib/rpc";
import { isStaleReading, limitsReadAt, nextLimitResetMs } from "./limits";

type Action = "status" | "prepare" | "check" | "setProbeRefresh";
type Pending = { action: Action; background: boolean };

// Owned by the desktop shell. Switching views or closing the dialog preserves
// the last response and any user-initiated check, disposing the shell drops both.
export function useCageStatus(active: boolean) {
  const { rpc } = useHost();
  const [snapshot, setSnapshot] = useState<CageStatus | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [error, setError] = useState(false);
  const [revalidating, setRevalidating] = useState(true);
  const [, tick] = useState(0);
  const inFlight = useRef<Pending | null>(null);
  const request = useCallback(
    async (action: Action, account?: string, background = false) => {
      // Coalesce automatic reads, but never swallow a click behind a slow read.
      if (inFlight.current && (background || !inFlight.current.background)) return;
      const current = { action, background };
      inFlight.current = current;
      setPending(current);
      setError(false);
      let next: CageStatus | null;
      try {
        next = await rpc<CageStatus>(`claude-cage:${action}`, {
          account,
          __confirmed: action !== "status",
        });
      } catch {
        next = null;
      }
      if (inFlight.current !== current) return;
      inFlight.current = null;
      setError(next === null);
      setSnapshot(next);
      setPending(null);
      setRevalidating(false);
    },
    [rpc],
  );

  const setProbeRefresh = useCallback(
    async (enabled: boolean): Promise<boolean> => {
      if (inFlight.current && !inFlight.current.background) return false;
      const current: Pending = { action: "setProbeRefresh", background: false };
      inFlight.current = current;
      setPending(current);
      setError(false);
      let next: CageStatus | null;
      try {
        next = await rpc<CageStatus>("claude-cage:setProbeRefresh", {
          enabled,
          __confirmed: true,
        });
      } catch {
        next = null;
      }
      if (inFlight.current !== current) return false;
      inFlight.current = null;
      setError(next === null);
      if (next !== null) setSnapshot(next);
      setPending(null);
      setRevalidating(false);
      return next !== null;
    },
    [rpc],
  );

  useEffect(() => {
    if (!active && !pending) setRevalidating(true);
  }, [active, pending]);

  const readStatus = useEffectEvent(() => {
    // Preserve a setup selection until the provider is registered.
    const account =
      snapshot?.stage === "launcher" || snapshot?.stage === "provider" ? snapshot.account : undefined;
    void request("status", account, true);
  });
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => readStatus(), 0);
    return () => clearTimeout(timer);
  }, [active]);

  const now = Date.now();
  const lease = snapshot?.expiresAt;
  const expired =
    (snapshot?.stage === "check" && !snapshot.issue && lease === undefined) ||
    (lease !== undefined && (!Number.isFinite(lease) || lease <= now));
  const checkedAt = snapshot?.diagnosisCheckedAt;
  const valid =
    snapshot?.stage === "check" &&
    !snapshot.issue &&
    lease !== undefined &&
    !expired &&
    freshDiagnosis(checkedAt, now);
  const state =
    snapshot?.diagnosis && !valid
      ? { ...snapshot, diagnosis: undefined, diagnosisCheckedAt: undefined }
      : snapshot;

  // Revoke a verdict at the deadline (or transition an expired quota window, or
  // mark an old reading out of date) even when local status RPC is slow.
  const diagnosis = snapshot?.diagnosis;
  const previousAt = diagnosis?.login && diagnosis.issue ? diagnosis.previous?.checkedAt : undefined;
  const readAt = valid ? limitsReadAt(snapshot, now) : undefined;
  const deadline = Math.min(
    expired ? Infinity : (lease ?? Infinity),
    valid && checkedAt ? checkedAt + diagnosisTtlMs : Infinity,
    valid && previousAt && freshDiagnosis(previousAt, now) ? previousAt + diagnosisTtlMs : Infinity,
    valid ? nextLimitResetMs(snapshot?.diagnosis, now) : Infinity,
    readAt !== undefined && !isStaleReading(readAt, now) ? readAt + quotaStaleMs : Infinity,
  );
  useEffect(() => {
    if (!active || !Number.isFinite(deadline)) return;
    const timer = setTimeout(() => tick((n) => n + 1), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [active, deadline]);

  useEffect(() => {
    // Only the local management snapshot is refreshed. A guest probe always
    // requires the trusted check button, even after the diagnosis TTL expires.
    if (!active || pending || snapshot?.stage !== "check" || snapshot.issue || !lease) return;
    const remaining = lease - Date.now();
    if (remaining <= 0) return;
    const delay =
      remaining > 15_000
        ? Math.min(30_000, remaining - 10_000)
        : remaining > 5000
          ? remaining - 3000
          : remaining;
    const timer = setTimeout(() => readStatus(), delay);
    return () => clearTimeout(timer);
  }, [active, pending, snapshot, lease]);

  const busy = pending?.background && snapshot && !expired ? null : (pending?.action ?? null);
  return {
    state,
    busy,
    error,
    expired,
    revalidating: revalidating || (expired && busy === "status"),
    request,
    setProbeRefresh,
  };
}
