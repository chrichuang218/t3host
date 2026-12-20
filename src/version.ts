declare const __T3HOST_VERSION__: string | undefined;

/** Package version, injected at build time. */
export const VERSION: string = typeof __T3HOST_VERSION__ === "string" ? __T3HOST_VERSION__ : "0.0.0-dev";
