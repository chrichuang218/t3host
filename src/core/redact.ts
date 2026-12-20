import os from "node:os";
import path from "node:path";

/**
 * Removes personal data from diagnostics: home directory, user name, T3 thread routes and
 * bearer secrets. Applied to every string in a diagnostic report before it is shown or saved.
 */
export function redactText(
  input: string,
  { home = os.homedir(), user = safeUserName() }: { home?: string; user?: string | null } = {},
): string {
  let out = String(input);
  const homes = new Set([home, home.replaceAll("\\", "/"), home.replaceAll("\\", "\\\\")]);
  for (const h of [...homes].sort((a, b) => b.length - a.length)) {
    if (h && h.length > 2) out = out.split(h).join("~");
  }
  if (user && user.length > 2) {
    const re = new RegExp(`([\\\\/])${escapeRegExp(user)}(?=[\\\\/]|$)`, "gi");
    out = out.replace(re, "$1<user>");
  }
  out = out.replace(/(t3code(?:-dev)?:\/\/[^\s#"']*)#[^\s"']*/gi, "$1#<route>");
  out = out.replace(
    /("?(?:nonce|token|authorization)"?\s*[:=]\s*"?)[A-Za-z0-9_\-+/=.]{8,}/gi,
    "$1<redacted>",
  );
  out = out.replace(/Bearer\s+[A-Za-z0-9_\-+/=.]{8,}/g, "Bearer <redacted>");
  return out;
}

export function redactDeep<T>(value: T, opts?: Parameters<typeof redactText>[1]): T {
  if (typeof value === "string") return redactText(value, opts) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, opts)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = /nonce|token|secret/i.test(k) ? "<redacted>" : redactDeep(v, opts);
    }
    return out as T;
  }
  return value;
}

function safeUserName(): string | null {
  try {
    return os.userInfo().username || path.basename(os.homedir());
  } catch {
    return path.basename(os.homedir()) || null;
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
