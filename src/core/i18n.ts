// Tiny host-side i18n: Chinese for zh-* locales, English otherwise (dialogs + key CLI lines).

let cached: "zh" | "en" | null = null;

export function hostLanguage(): "zh" | "en" {
  if (cached) return cached;
  const env = process.env.T3HOST_LANG || process.env.LC_ALL || process.env.LANG || "";
  let locale = env;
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

/** Picks the Chinese or English variant for the current host language. */
export const tr = (zh: string, en: string) => (hostLanguage() === "zh" ? zh : en);

export function setHostLanguageForTests(lang: "zh" | "en" | null): void {
  cached = lang;
}
