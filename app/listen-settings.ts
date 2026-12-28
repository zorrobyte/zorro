/** Native installs stay on loopback. A container gateway needs an explicit, authenticated remote origin. */
export function appBind(env: NodeJS.ProcessEnv): "127.0.0.1" | "0.0.0.0" {
  const bind = env.ZORRO_APP_BIND ?? "127.0.0.1";
  if (bind === "127.0.0.1") return bind;
  if (bind !== "0.0.0.0") throw Error("ZORRO_APP_BIND must be 127.0.0.1 or 0.0.0.0.");
  const origin = env.ZORRO_ORIGIN;
  const key = env.ZORRO_ACCESS_KEY;
  if (
    !origin?.startsWith("https://") ||
    !URL.canParse(origin) ||
    new URL(origin).origin !== origin ||
    !key ||
    key.length < 32
  )
    throw Error("A non-loopback app listener requires authenticated HTTPS remote mode.");
  return bind;
}
