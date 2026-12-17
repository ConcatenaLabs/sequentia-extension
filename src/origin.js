// Allowed website origins for the injected provider.
//
// Only HTTPS origins and loopback HTTP development origins (localhost,
// 127.0.0.1, [::1]) may reach the wallet provider. Dapp origins come solely
// from the browser-reported `sender.origin`, never rebuilt from `sender.url`,
// so a sandboxed document with an opaque `"null"` origin can never impersonate
// the origin of its URL.

const LOCAL_HTTP_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether `origin` is a canonical, allowed dapp origin:
 *  - `https://` with a non-empty hostname, or
 *  - `http://` whose hostname is strictly `localhost`, `127.0.0.1`, or `[::1]` (any port).
 */
export function isAllowedDappOrigin(origin) {
  if (typeof origin !== 'string' || !origin || origin === 'null') return false;
  let u;
  try { u = new URL(origin); } catch { return false; }
  if (u.origin !== origin) return false;
  if (u.protocol === 'https:') return u.hostname.length > 0;
  if (u.protocol === 'http:') return LOCAL_HTTP_HOSTS.has(u.hostname);
  return false;
}

/**
 * Extract and validate the dapp origin from a Chrome `MessageSender`.
 * Uses `sender.origin` only (never `sender.url`). Returns the canonical origin
 * string when allowed, or `null` when missing, `"null"`, or disallowed.
 */
export function dappOriginFromSender(sender) {
  if (!sender || typeof sender !== 'object') return null;
  const origin = sender.origin;
  return isAllowedDappOrigin(origin) ? origin : null;
}
