// Cover tests that inherit process.env. Native desktop fixtures also pass
// the isolated environment and user-data-dir explicitly to the child.
import fs from "node:fs";
import { afterAll } from "vitest";
import { prepareDesktopTest } from "./helpers/t3-test-profile";

const profile = prepareDesktopTest();
const keys = [
  "T3CODE_HOME",
  "T3HOST_DIR",
  "T3CODE_LAN",
  "T3CODE_TELEMETRY_ENABLED",
  "T3CODE_DISABLE_AUTO_UPDATE",
];
const previous = keys.map((key) => process.env[key]);
for (const key of keys) process.env[key] = profile.env[key];
afterAll(() => {
  keys.forEach((key, index) => {
    if (previous[index] === undefined) delete process.env[key];
    else process.env[key] = previous[index];
  });
  fs.rmSync(profile.root, { recursive: true, force: true, maxRetries: 3 });
});
