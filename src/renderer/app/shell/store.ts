// Tiny external store so the vanilla boot script can drive the React UI.
import { createContext, useSyncExternalStore } from "react";

export type ViewKey = "skill-stats" | "claude-cage" | "about";

// The standalone page renders only its active view.
export const ViewActiveContext = createContext(true);

export interface ShellState {
  dialogOpen: boolean;
  view: ViewKey;
}

let state: ShellState = { dialogOpen: false, view: "skill-stats" };
const listeners = new Set<() => void>();

export function getShellState(): ShellState {
  return state;
}

export function setShellState(patch: Partial<ShellState>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export function subscribeShellState(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useShellState(): ShellState {
  return useSyncExternalStore(subscribeShellState, () => state);
}
