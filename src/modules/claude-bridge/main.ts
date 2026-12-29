// The native T3 Claude driver starts one of these for each SDK process.
// Only the verified Cage executable can be launched from this entry.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { AUDIT_FILENAME, createAuditWriter } from "./audit";
import { answerBlocked, blockedText, isChatLaunch } from "./blocked";
import { CageError, type Pin } from "./contract";
import { cageInstallation, openCageProject, readAccounts, readAdmission, refreshCageAccount } from "./guard";
import { physical } from "./host-path";
import { invocation } from "./invocation";
import { createProbeRefreshController, recordVersionProbe } from "./probe-refresh";
import { runSession } from "./session";
import { openFailure, prepareProject, sharePolicy } from "./share";

const signal = new AbortController();
const owner = process.ppid;
const watch = setInterval(() => {
  try {
    process.kill(owner, 0);
  } catch {
    signal.abort();
  }
}, 900);
watch.unref();
process.once("SIGINT", () => signal.abort());
process.once("SIGTERM", () => signal.abort());
process.stdout.on("error", () => signal.abort());
process.stdin.on("error", () => signal.abort());

const nativeDir = path.dirname(__dirname);
const audit = createAuditWriter(path.join(nativeDir, AUDIT_FILENAME));
const args = process.argv.slice(2);
const cwd = physical(process.cwd());
const threadId = process.env.T3CODE_THREAD_ID;
let sessionEntered = false;
let prepared = false;

async function main() {
  const startedAt = Date.now();
  const root = __dirname;
  const pin: Pin = JSON.parse(fs.readFileSync(path.join(root, "profile.json"), "utf8"));
  const settings = path.join(physical(path.dirname(pin.settings)), path.basename(pin.settings));
  const { exe, env } = cageInstallation();
  const program = fs.readFileSync(path.join(root, "claude-guest.cjs"), "utf8");
  const isVersion = args.length === 1 && args[0] === "--version";
  if (isVersion) recordVersionProbe(nativeDir, startedAt);
  sessionEntered = true;
  try {
    await runSession({
      input: process.stdin,
      output: process.stdout,
      cwd,
      imageCacheDir: path.join(nativeDir, "image-cache"),
      signal: signal.signal,
      inspect: async (abort) => {
        const inspect = () => readAdmission(pin, root, abort);
        const state = await inspect();
        // Renewals only verify. A share the user removes mid-session stays removed.
        if (prepared) return state;
        prepared = true;
        return prepareProject(state, {
          args,
          cwd,
          threadId,
          settings,
          policy: () => sharePolicy(nativeDir, pin.settings),
          inspect,
          open: (repository) =>
            openCageProject(repository, abort).catch((error) => {
              throw openFailure(repository, error);
            }),
          signal: abort,
        });
      },
      invocation: (state) => invocation(args, cwd, threadId, state.projects, settings),
      launch: () =>
        spawn(exe, ["run", "--workdir", "/tmp", "/usr/bin/node", "--no-warnings", "-e", program], {
          env,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        }),
      onAudit: (entry) => audit.record(entry),
      probeRefresh: isVersion
        ? undefined
        : createProbeRefreshController({
            nativeDir,
            cwd,
            settings,
            startedAt,
            inspect: (abort) => readAdmission(pin, root, abort),
            readAccounts,
            refreshQuota: refreshCageAccount,
            onAudit: (entry) => audit.record(entry),
          }),
    });
  } finally {
    // Re-stamp on completion so a slow --version still protects the follow-up health probe.
    if (isVersion) recordVersionProbe(nativeDir, Date.now());
  }
}

main()
  .catch(async (error) => {
    const failure = error instanceof CageError ? error : new CageError("unavailable");
    const { issue } = failure;
    if (!sessionEntered) audit.record({ at: Date.now(), outcome: "blocked", mode: "unknown", issue });
    process.stderr.write(
      "T3Host Claude Cage [" +
        issue +
        "]: could not continue in the verified VM. Check Cage and the shared project. No local fallback.\n",
    );
    process.exitCode = 1;
    // Once the guest has read the prompt, only its own messages may answer it.
    if (signal.signal.aborted || process.stdin.readableDidRead || !isChatLaunch(args, threadId)) return;
    AbortSignal.any([signal.signal, AbortSignal.timeout(60_000)]).addEventListener("abort", () =>
      process.stdin.destroy(),
    );
    await answerBlocked(process.stdin, process.stdout, args, cwd, blockedText(failure)).catch(() => {});
  })
  .finally(async () => {
    clearInterval(watch);
    process.stdin.destroy();
    await audit.flush();
  });
