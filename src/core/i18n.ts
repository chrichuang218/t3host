// Tiny host-side i18n: Chinese for zh-* locales, English otherwise (dialogs + key CLI lines).

import { execFileSync } from "node:child_process";

let cached: "zh" | "en" | null = null;

export function hostLanguage(): "zh" | "en" {
  if (cached) return cached;
  const env = process.env.T3HOST_LANG || process.env.LC_ALL || process.env.LANG || "";
  let locale = env || macLanguage();
  if (!locale) {
    try {
      locale = Intl.DateTimeFormat().resolvedOptions().locale;
    } catch {
      locale = "en";
    }
  }
  cached = /^zh/i.test(locale) ? "zh" : "en";
  return cached;
}

/** Finder and T3 Code start programs without LANG on macOS, where Intl then reports English. */
function macLanguage(): string {
  if (process.platform !== "darwin") return "";
  try {
    const list = execFileSync("/usr/bin/defaults", ["read", "-g", "AppleLanguages"], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return firstMacLanguage(list);
  } catch {
    return "";
  }
}

/** `zh-Hans-CN` from a property list such as `(\n    "zh-Hans-CN",\n    en\n)`. */
export const firstMacLanguage = (list: string) => list.match(/[A-Za-z][\w-]*/)?.[0] ?? "";

/** Picks the Chinese or English variant for the current host language. */
export const tr = (zh: string, en: string) => (hostLanguage() === "zh" ? zh : en);

export function setHostLanguageForTests(lang: "zh" | "en" | null): void {
  cached = lang;
}
