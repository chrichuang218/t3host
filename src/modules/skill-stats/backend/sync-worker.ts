// Keep synchronous filesystem discovery and SQLite scans off the bridge's event loop.
// A single sync job owns its database handles. The worker exits after posting the snapshot.
import { parentPort, workerData } from "node:worker_threads";
import { syncArchive } from "./service";

if (!parentPort) throw new Error("Skill sync requires a worker");
parentPort.postMessage(await syncArchive(workerData));
