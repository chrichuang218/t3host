const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Parses `rawUrl` and throws unless it points at a loopback host with an allowed protocol. */
export function assertLoopbackUrl(
  rawUrl: string,
  allowedProtocols = ["http:", "https:", "ws:", "wss:"],
): URL {
  const url = new URL(rawUrl);
  if (!allowedProtocols.includes(url.protocol)) throw new Error(`Unsupported CDP protocol: ${url.protocol}`);
  if (!LOOPBACK_HOSTS.has(url.hostname)) throw new Error(`Refusing non-loopback CDP host: ${url.hostname}`);
  return url;
}
