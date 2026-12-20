// The native T3 Claude driver starts one of these for each SDK process.
// Only the verified Cage executable can be launched from this entry.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { AUDIT_FILENAME, createAuditWriter } from "./audit";
import { CageError, type Pin } from "./contract";
import { cageInstallation, readAdmission } from "./guard";
import { invocation } from "./invocation";
import { runSession } from "./session";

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
let sessionEntered = false;

async function main() {
  const root = __dirname;
  const pin: Pin = JSON.parse(fs.readFileSync(path.join(root, "profile.json"), "utf8"));
  const { exe, env } = cageInstallation();
  const program = fs.readFileSync(path.join(root, "claude-guest.cjs"), "utf8");
  const cwd = process.cwd();
  sessionEntered = true;
  await runSession({
    input: process.stdin,
    output: process.stdout,
    cwd,
    imageCacheDir: path.join(nativeDir, "image-cache"),
    signal: signal.signal,
    inspect: (abort) => readAdmission(pin, root, abort),
    invocation: (state) =>
      invocation(process.argv.slice(2), cwd, process.env.T3CODE_THREAD_ID, state.projects, pin.settings),
    launch: () =>
      spawn(exe, ["run", "--workdir", "/tmp", "/usr/bin/node", "--no-warnings", "-e", program], {
        env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      }),
    onAudit: (entry) => audit.record(entry),
  });
}

main()
  .catch((error) => {
    const issue = error instanceof CageError ? error.issue : "unavailable";
    if (!sessionEntered) audit.record({ at: Date.now(), outcome: "blocked", mode: "unknown", issue });
    process.stderr.write(
      "T3Host Claude Cage [" +
        issue +
        "]: could not continue in the verified VM. Check Cage and the shared project. No local fallback.\n",
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    clearInterval(watch);
    process.stdin.destroy();
    await audit.flush();
  });
