// Transport-agnostic RPC: the CDP binding inside T3 Code, or fetch() in the web dashboard.
import { createContext, use } from "react";

export type RpcCall = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;

export interface HostEnvironment {
  rpc: RpcCall;
  /** "t3": injected into T3 Code; "web": standalone dashboard in a browser tab. */
  mode: "t3" | "web";
  version: string;
}

export const HostContext = createContext<HostEnvironment | null>(null);

export function useHost(): HostEnvironment {
  const ctx = use(HostContext);
  if (!ctx) throw new Error("HostContext missing");
  return ctx;
}

/** Shadow-root element that Base UI portals render into (never the page's document.body). */
export const PortalContainerContext = createContext<HTMLElement | null>(null);

export function usePortalContainer(): HTMLElement | null {
  return use(PortalContainerContext);
}
