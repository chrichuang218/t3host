// Folders on the computer that runs T3 Code, as opposed to paths in the Cage VM.
// An absolute path names its own platform: `C:\…` on Windows, `/…` on macOS.
import fs from "node:fs";
import path from "node:path";
import { CageError } from "./contract";

interface HostPlatform {
  lib: path.PlatformPath;
  launcher: string;
  local: (file: string) => boolean;
  fold: (file: string) => string;
}

const windows: HostPlatform = {
  lib: path.win32,
  launcher: "t3host-claude.exe",
  local: (file) =>
    /^[A-Za-z]:/.test(file) &&
    !/[\p{Cc}:]/u.test(file.slice(2)) &&
    !file
      .slice(3)
      .split(/[\\/]/)
      .some((part) => /[. ]$/.test(part)),
  fold: (file) => file.toLowerCase(),
};

const mac: HostPlatform = {
  lib: path.posix,
  launcher: "t3host-claude",
  // /System/Volumes/Data repeats every user folder under a second name.
  local: (file) =>
    file !== "/" &&
    !file.endsWith("/") &&
    path.posix.normalize(file) === file &&
    !/\p{Cc}/u.test(file) &&
    !/^\/system(?:\/|$)/i.test(file),
  fold: (file) => file.normalize("NFC").toLowerCase(),
};

function platformOf(file: string) {
  if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(file)) return windows;
  if (file.startsWith("/")) return mac;
}

/** Path functions of the platform `file` belongs to. */
export const hostPath = (file: string) => platformOf(file)?.lib ?? path;

/** A plain absolute folder name on this computer, without detours, streams or network hosts. */
export const localPath = (file: string) => platformOf(file)?.local(file) ?? false;

/** The part of `file` below `parent`, "" for the same folder, or null. */
export function below(parent: string, file: string) {
  const host = platformOf(parent);
  if (!host || host !== platformOf(file)) return null;
  const { relative, isAbsolute, sep } = host.lib;
  const rest = relative(parent, file);
  return rest === ".." || rest.startsWith(`..${sep}`) || isAbsolute(rest) ? null : rest;
}

/**
 * `below` for refusals. A Mac volume usually ignores case and Unicode form, but not always,
 * so a refusal has to hold for every spelling of a name. Never grant access based on it.
 */
export function belowAnyCase(parent: string, file: string) {
  const fold = platformOf(parent)?.fold;
  return fold ? below(fold(parent), fold(file)) : null;
}

/**
 * A folder's name on disk. T3 on macOS enters a project with `cd -P`, while the names it passes
 * can go through a link such as /tmp or a relocated ~/.t3, or differ in case. Windows keeps the
 * given name.
 */
export function physical(file: string) {
  if (process.platform === "win32" || !file.startsWith("/")) return file;
  try {
    return fs.realpathSync.native(file);
  } catch {
    return file;
  }
}

/** Real path of a folder. Throws for links and anything else. */
export function directoryPath(file: string) {
  const stat = fs.lstatSync(file);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new CageError("project");
  const real = fs.realpathSync.native(file);
  // On a case-sensitive volume an ancestor can itself be a link from
  // "code" to "Code". Folding the two names alone would hide that link.
  if (file.startsWith("/") && real !== file && belowAnyCase(real, file) === "") {
    for (let dir = path.posix.dirname(file); dir !== "/"; dir = path.posix.dirname(dir)) {
      if (fs.lstatSync(dir).isSymbolicLink()) throw new CageError("project");
    }
  }
  return real;
}

/**
 * The name to compare with trusted and shared folders. Refuses a path through a link, which
 * could lead an allowed name to a different folder. Windows keeps the spelling T3 uses. macOS
 * returns the name on disk, the only one that is exact on every volume.
 */
export function canonical(file: string, realPath: (file: string) => string = directoryPath) {
  try {
    const real = realPath(file);
    if (belowAnyCase(real, file) === "") return platformOf(file) === windows ? file : real;
  } catch {
    // A missing or unreadable path cannot establish a grant.
  }
  throw new CageError("project");
}

/** The file T3 runs instead of the Claude CLI, in a deployment folder. */
export const launcherFile = (root: string) => {
  const { lib, launcher } = platformOf(root) ?? mac;
  return lib.join(root, launcher);
};

/** `file` as one argument of a terminal command. */
export const quoted = (file: string) =>
  platformOf(file) === windows ? `"${file}"` : `'${file.replaceAll("'", "'\\''")}'`;
