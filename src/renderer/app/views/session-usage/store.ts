// State of the usage popover, driven by the boot script's capsule.
import { useSyncExternalStore } from "react";
import type { SessionUsage } from "../../../../modules/session-usage/shared/types";
import { BOOT_GLOBAL } from "../../../../shared/protocol";

export interface UsagePopoverState {
  open: boolean;
  anchor: HTMLElement | null;
  data: SessionUsage | null;
}

let state: UsagePopoverState = { open: false, anchor: null, data: null };
let onOpenChange: ((open: boolean) => void) | null = null;
let closedByOutsidePressAt = 0;
const listeners = new Set<() => void>();

function set(patch: Partial<UsagePopoverState>) {
  const wasOpen = state.open;
  state = { ...state, ...patch };
  if (wasOpen !== state.open) onOpenChange?.(state.open);
  for (const l of listeners) l();
}

export function getUsagePopover(): UsagePopoverState {
  return state;
}

export function subscribeUsagePopover(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useUsagePopover(): UsagePopoverState {
  return useSyncExternalStore(subscribeUsagePopover, () => state);
}

/**
 * The capsule's click. Pressing it while the popover is open first reads as an outside press
 * (the capsule is outside the popup), which closes the popover: do not reopen it right away.
 */
export function toggleUsagePopover(
  anchor: HTMLElement,
  data: SessionUsage,
  cb: (open: boolean) => void,
): void {
  if (state.open) {
    closeUsagePopover();
    return;
  }
  if (performance.now() - closedByOutsidePressAt < 300) return;
  onOpenChange = cb;
  set({ open: true, anchor, data });
}

export function closeUsagePopover(reason?: string): void {
  if (reason === "outside-press") closedByOutsidePressAt = performance.now();
  if (state.open) set({ open: false });
}

/** Fresh numbers from the capsule's polling; nothing (another thread, no data) closes the popover. */
export function updateUsagePopover(data: SessionUsage | null): void {
  // A click always supplies fresh data. Closed popovers need no polling renders.
  if (!state.open) return;
  if (!data || data.threadId !== state.data?.threadId) {
    set({ open: false, data: null, anchor: null });
    return;
  }
  set({ data });
}

/** Asks the boot script's capsule to fetch again (after a price or setting change). */
export function refreshCapsule(): void {
  const boot = (window as unknown as Record<string, unknown>)[BOOT_GLOBAL] as
    | { usage?: { refresh?: () => void } }
    | undefined;
  boot?.usage?.refresh?.();
}
