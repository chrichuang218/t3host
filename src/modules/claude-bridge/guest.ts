// Fixed guest bundle. Nothing from a caller is interpolated into the command
// line used to cross the VM boundary. Control frames are separate from SDK data.
import fs from "node:fs";
import { CageError, type Issue, leaseLimit, type Start } from "./contract";
import { launchClaude, stopGroup } from "./guest-process";
import { lines, write } from "./io";

if (process.platform !== "linux" || process.getuid?.() === 0 || !fs.existsSync("/etc/workbench/environment"))
  process.exit(1);
process.umask(0o077);

const abort = new AbortController();
let wall = Date.now() + leaseLimit,
  deadline = performance.now() + leaseLimit;
const authorized = () => !abort.signal.aborted && Date.now() < wall && performance.now() < deadline;
let running: ReturnType<typeof launchClaude> | undefined;
const timer = setInterval(() => {
  if (!authorized()) stop(1, "offline");
}, 200);

function stop(code = 1, issue?: Issue) {
  if (abort.signal.aborted) return;
  abort.abort();
  clearInterval(timer);
  if (issue) process.stderr.write("T3HOST_CAGE:" + issue + "\n");
  process.exitCode = code;
  process.stdin.destroy();
  void running?.then(
    (child) => {
      if (child) {
        child.stdin.destroy();
        child.stdout.destroy();
        stopGroup(child);
      }
    },
    () => {},
  );
}
function fail(error: unknown) {
  stop(1, error instanceof CageError ? error.issue : "guest");
}

async function run() {
  process.stdout.write("T3HOST_CAGE/1\n");
  for await (const line of lines(process.stdin, 1024 * 1024)) {
    if (!authorized()) throw new CageError("offline");
    const msg = JSON.parse(line);
    if (msg.type === "start" || msg.type === "pulse") {
      const ttl = Math.min(leaseLimit, Number(msg.until) - Date.now());
      if (!Number.isFinite(ttl) || ttl <= 0) throw new CageError("unsafe");
      wall = Date.now() + ttl;
      deadline = performance.now() + ttl;
      if (msg.type === "pulse") continue;
      if (running) throw new CageError("protocol");
      running = launchClaude(msg.launch as Start, abort.signal, authorized);
      void running.then((child) => {
        if (!child) {
          stop(0);
          return;
        }
        if (!authorized()) {
          stop(1, "offline");
          return;
        }
        process.stdout.write("T3HOST_CAGE/READY\n");
        child.on("error", fail);
        child.stdin.on("error", fail);
        child.stdout.on("error", fail);
        child.stdout.pipe(process.stdout, { end: false });
        child.once("close", (code) => stop(code ?? 1));
      }, fail);
      continue;
    }
    if (!running) throw new CageError("protocol");
    const child = await running;
    if (!child || !authorized()) throw new CageError("offline");
    if (msg.type === "end") child.stdin.end();
    else if (msg.type === "data" && typeof msg.data === "string")
      await write(child.stdin, Buffer.from(msg.data, "base64"));
    else throw new CageError("protocol");
  }
  stop(1, "disconnected");
}
process.stdin.once("close", () => stop());
process.once("SIGTERM", () => stop());
process.once("SIGINT", () => stop());
process.once("SIGHUP", () => stop());
process.stdout.on("error", () => stop());
void run().catch(fail);
