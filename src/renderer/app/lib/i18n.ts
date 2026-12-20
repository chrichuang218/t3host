// Follows T3 Code's UI language: <html lang>, then T3's own (localized) sidebar labels, then the OS.

let forced: "zh" | "en" | null = null;

function detect(): "zh" | "en" {
  if (forced) return forced;
  const lang = (document.documentElement.lang || "").toLowerCase();
  if (lang.startsWith("zh")) return "zh";
  if (lang && !lang.startsWith("en")) return "en";
  if (
    document.querySelector(
      'button[aria-label="设置"], button[aria-label="用量"], button[aria-label="使用量"]',
    )
  ) {
    return "zh";
  }
  if (
    lang.startsWith("en") &&
    document.querySelector('[data-slot="sidebar-footer"] button[aria-label="Settings"]')
  )
    return "en";
  return (navigator.language || "").toLowerCase().startsWith("zh") ? "zh" : "en";
}

let cached: "zh" | "en" | null = null;

export function uiLanguage(): "zh" | "en" {
  if (!cached) cached = detect();
  return cached;
}

export function setUiLanguage(lang: "zh" | "en" | null): void {
  forced = lang;
  cached = null;
}

/** Inline bilingual string: `t("中文", "English")`. */
export function t(zh: string, en: string): string {
  return uiLanguage() === "zh" ? zh : en;
}

export function locale(): string {
  return uiLanguage() === "zh" ? "zh-CN" : "en-US";
}
