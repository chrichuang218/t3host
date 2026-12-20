// Backend side of the built-in module contract (v0.x: modules are bundled at build time).

export interface ModuleContext {
  /** Root T3Host data directory (`~/.t3host`). */
  dataDir: string;
  /** Optional statev2.sqlite override (CLI `--db`). */
  dbPath?: string | null;
  log: (...parts: unknown[]) => void;
}

export interface ModuleMethod {
  handler: (params: Record<string, unknown>, ctx: ModuleContext) => Promise<unknown>;
  /** Destructive: the host requires an explicit user confirmation flag in params. */
  dangerous?: boolean;
}

export interface BackendModule {
  id: string;
  methods: Record<string, ModuleMethod>;
}

/** Param the renderer sets after the user confirmed a dangerous action in the host dialog. */
export const CONFIRMED_PARAM = "__confirmed";
