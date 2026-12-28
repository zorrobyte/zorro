/** Which server the app may show. Pure, so Node can test it: no React Native imports in this folder. */

const MAX_ADDRESS = 2048;
/** Letters, digits, dots and hyphens, or a bracketed IPv6 address. Other scripts must be typed as punycode. */
const HOST = /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.?|\[[0-9a-f:.]+\])$/;

export type ParsedOrigin = { ok: true; origin: string } | { ok: false; error: string };

export function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/**
 * The exact HTTPS origin in what someone typed or pasted. A path, query or fragment is dropped, so the address
 * of any Zorro page works. Credentials are refused rather than dropped, because they must not be typed here.
 */
export function parseOrigin(input: string): ParsedOrigin {
  // Only the host is kept, and it has no case. The phone's URL parser may not lower it the way Node's does.
  const text = input.trim().toLowerCase();
  const refuse = (error: string): ParsedOrigin => ({ ok: false, error });
  if (!text) return refuse("Enter the address of your Zorro server.");
  if (text.length > MAX_ADDRESS || /[\s\\]/.test(text)) return refuse("That is not a valid address.");
  const scheme = /^([a-z][a-z0-9+.-]*):\//.exec(text)?.[1];
  if (scheme && scheme !== "https") return refuse("The address must start with https://.");
  const url = parseUrl(scheme ? text : `https://${text}`);
  if (!url || url.protocol !== "https:" || !HOST.test(url.hostname))
    return refuse("That is not a valid address.");
  if (url.username || url.password)
    return refuse("Leave the name and password out of the address. You sign in on the next screen.");
  return { ok: true, origin: url.origin };
}

/** A saved value is used only if it is still exactly an origin this version accepts. */
export function savedOrigin(value: string | null): string | undefined {
  if (!value) return undefined;
  const parsed = parseOrigin(value);
  return parsed.ok && parsed.origin === value ? value : undefined;
}
