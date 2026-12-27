import fs from "node:fs";

/**
 * The Node.js to record in launchers. Homebrew removes a version's own folder on upgrade, while
 * its `opt` link follows the installed version.
 */
export function stableNodePath(
  execPath = process.execPath,
  realPath: (file: string) => string = fs.realpathSync.native,
): string {
  const keg = /^(.+)\/Cellar\/(node(?:@\d+)?)\/[^/]+\/bin\/node$/.exec(execPath);
  if (!keg) return execPath;
  const linked = `${keg[1]}/opt/${keg[2]}/bin/node`;
  try {
    return realPath(linked) === realPath(execPath) ? linked : execPath;
  } catch {
    return execPath;
  }
}
