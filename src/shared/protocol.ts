// Contract shared by the Node bridge and the code injected into T3 Code.

/** CDP binding exposed only inside the private isolated world. */
export const BINDING_NAME = "__t3hostBridge";
/** Name of the isolated world T3Host renderer code runs in (top frame only). */
export const WORLD_NAME = "t3host";
/** Function the bridge calls (inside the private world) to resolve a pending RPC. */
export const DISPATCH_NAME = "__t3hostDispatch";
/** Custom schemes the official T3 Code desktop app serves its UI from. */
export const T3_APP_PROTOCOLS: readonly string[] = ["t3code:", "t3code-dev:"];

export interface RpcRequest {
  reqId: string;
  method: string;
  params?: unknown;
}

export type RpcHandler = (method: string, params: Record<string, unknown>) => Promise<unknown>;

/** Private-world global exposing the boot script's RPC function to the lazily loaded app. */
export const RPC_GLOBAL = "__t3hostRpc";

/** Private-world global set by the app bundle (dist/renderer-app.js). */
export const APP_GLOBAL = "__t3hostApp";

/** Private-world global set by the boot script (dist/renderer-boot.js). */
export const BOOT_GLOBAL = "__t3hostBoot";
