import { isSkillSource, normalizeSources, type SkillSource } from "../modules/skill-stats/shared/sources";

export interface CliOptions {
  desktop: boolean;
  account: string | null;
  /** `claude-trust` folders. */
  addRoot: string | null;
  removeRoot: string | null;
  testPath: string | null;
  range: string;
  provider: string;
  trigger: string;
  query: string;
  /** Skill sources to report (`--source`, `--no-builtin`). */
  sources: SkillSource[];
  top: number;
  format: "table" | "json" | "csv";
  port: number | null;
  appPath: string | null;
  dataDir: string | null;
  dbPath: string | null;
  outPath: string | null;
  open: boolean;
  embed: boolean;
  resetArchive: boolean;
  help: boolean;
  version: boolean;
  yes: boolean;
  replace: boolean;
  check: boolean;
  noShortcut: boolean;
  noLaunch: boolean;
  installMode: "auto" | "copy" | "link";
  report: boolean;
  extraArgs: string[];
  allowUrlPrefixes: string[];
}

export function defaultCliOptions(): CliOptions {
  return {
    desktop: false,
    account: null,
    addRoot: null,
    removeRoot: null,
    testPath: null,
    range: "all",
    provider: "all",
    trigger: "all",
    query: "",
    sources: normalizeSources(undefined),
    top: 25,
    format: "table",
    port: null,
    appPath: null,
    dataDir: null,
    dbPath: null,
    outPath: null,
    open: true,
    embed: false,
    resetArchive: false,
    help: false,
    version: false,
    yes: false,
    replace: false,
    check: false,
    noShortcut: false,
    noLaunch: false,
    installMode: "auto",
    report: false,
    extraArgs: [],
    allowUrlPrefixes: [],
  };
}

/** Parses `argv` (without node + script). The first non-flag word is the command (default `launch`). */
export function parseArgs(argv: string[]): { cmd: string; opts: CliOptions; unknown: string[] } {
  const args = [...argv];
  const opts = defaultCliOptions();
  const unknown: string[] = [];

  const ddIdx = args.indexOf("--");
  if (ddIdx !== -1) {
    opts.extraArgs = args.slice(ddIdx + 1);
    args.length = ddIdx;
  }
  const cmd = args[0] && !args[0].startsWith("-") ? (args.shift() as string) : "launch";

  const takeValue = (i: number): string | null => (i + 1 < args.length ? args[i + 1] : null);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const v = takeValue(i);
    switch (a) {
      case "--desktop":
        opts.desktop = true;
        break;
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "-v":
      case "--version":
        opts.version = true;
        break;
      case "-y":
      case "--yes":
        opts.yes = true;
        break;
      case "--json":
        opts.format = "json";
        break;
      case "--csv":
        opts.format = "csv";
        break;
      case "--no-builtin":
        // Built-in now means system skills only; plugin skills are user-installed and stay.
        opts.sources = opts.sources.filter((s) => s !== "system");
        break;
      case "--no-open":
        opts.open = false;
        break;
      case "--no-shortcut":
        opts.noShortcut = true;
        break;
      case "--no-launch":
        opts.noLaunch = true;
        break;
      case "--copy":
        opts.installMode = "copy";
        break;
      case "--link":
        opts.installMode = "link";
        break;
      case "--report":
        opts.report = true;
        break;
      case "--embed":
        opts.embed = true;
        break;
      case "--rebuild":
        opts.resetArchive = true;
        break;
      case "--replace":
        opts.replace = true;
        break;
      case "--check":
        opts.check = true;
        break;
      default: {
        const valueFlags: Record<string, (val: string) => void> = {
          "--account": (val) => {
            opts.account = val;
          },
          "--add": (val) => {
            opts.addRoot = val;
          },
          "--remove": (val) => {
            opts.removeRoot = val;
          },
          "--test": (val) => {
            opts.testPath = val;
          },
          "--range": (val) => {
            opts.range = val;
          },
          "--provider": (val) => {
            opts.provider = val;
          },
          "--trigger": (val) => {
            opts.trigger = val;
          },
          "--query": (val) => {
            opts.query = val;
          },
          "--source": (val) => {
            const parts = val
              .split(",")
              .map((p) => p.trim().toLowerCase())
              .filter(Boolean);
            const bad = parts.filter((p) => !isSkillSource(p));
            if (bad.length || !parts.length) unknown.push(`--source ${val}`);
            else opts.sources = normalizeSources(parts);
          },
          "--top": (val) => {
            opts.top = Number(val) || 25;
          },
          "--port": (val) => {
            const n = Number(val);
            opts.port = Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
          },
          "--app": (val) => {
            opts.appPath = val;
          },
          "--data-dir": (val) => {
            opts.dataDir = val;
          },
          "--db": (val) => {
            opts.dbPath = val;
          },
          "--out": (val) => {
            opts.outPath = val;
          },
          "-o": (val) => {
            opts.outPath = val;
          },
          "--allow-target": (val) => {
            opts.allowUrlPrefixes.push(val);
          },
        };
        const setter = valueFlags[a];
        if (setter && v !== null) {
          setter(v);
          i++;
        } else {
          unknown.push(a);
        }
      }
    }
  }
  return { cmd, opts, unknown };
}
