/** The owner's settings. Anything missing or wrong leaves rendering off, with the reason. */
export type Settings = { url: URL; token: string; poll: number };

const LOOPBACK = ["127.0.0.1", "localhost", "[::1]"];

export function readSettings(options: Record<string, unknown>): Settings | { problem: string } {
  if (options.enabled !== true)
    return { problem: "Image rendering is switched off. Set plugins.render.enabled to true in config.yaml." };

  const { url: address = "http://127.0.0.1:7720", tokenEnv, pollSeconds = 3 } = options;
  const url = typeof address === "string" && URL.canParse(address) ? new URL(address) : undefined;
  // Both sides work on the same files, so an address on another machine could never be right.
  if (
    url?.protocol !== "http:" ||
    !LOOPBACK.includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    return { problem: "plugins.render.url must be a plain loopback address, such as http://127.0.0.1:7720." };

  if (typeof tokenEnv !== "string" || !/^[A-Za-z_]\w*$/.test(tokenEnv))
    return { problem: "plugins.render.tokenEnv must name the variable in secrets.env that holds the token." };
  const token = process.env[tokenEnv];
  // The name is not repeated: someone may have put the token itself there.
  if (!token || !/^[\x21-\x7e]+$/.test(token))
    return { problem: "The variable that plugins.render.tokenEnv names holds no usable token." };

  if (typeof pollSeconds !== "number" || !(pollSeconds >= 0.01 && pollSeconds <= 60))
    return { problem: "plugins.render.pollSeconds must be a number between 0.01 and 60." };
  return { url, token, poll: pollSeconds * 1000 };
}
