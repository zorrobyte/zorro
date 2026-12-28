/** How memory is doing, and the two standing pages, which the owner can edit. */
import type { PluginParts } from "../../src/plugin.ts";
import type { Standing } from "./claims.ts";
import { json, readBody, refuse, whileOpen } from "./manage.ts";
import type { NativeMemory } from "./native.ts";
import { STANDING } from "./runtime-upkeep.ts";

export const MAX_PAGE = 16_000;
/** JSON can take several bytes for one character. */
const MAX_BODY = 6 * MAX_PAGE + 1_024;

export function memoryRoutes(
  memory: NativeMemory,
  log: (message: string) => void,
): NonNullable<PluginParts["routes"]> {
  return {
    "GET /memory/status": async () => json(await memory.status()),

    "GET /memory/pages": whileOpen(memory, log, async () => json({ pages: await memory.pages() })),

    "POST /memory/pages": whileOpen(memory, log, async (request) => {
      const { file, digest, text } = (await readBody(request, MAX_BODY)) ?? {};
      if (!STANDING.includes(file as Standing)) return refuse("Choose MEMORY.md or USER.md.");
      if (typeof digest !== "string" || typeof text !== "string")
        return refuse("Send the page's text and the digest it was read with.");
      if (text.length > MAX_PAGE) return refuse(`Keep the page under ${MAX_PAGE} characters.`, 413);
      const outcome = await memory.edit({ file: file as Standing, digest, text });
      if (outcome === "secret")
        return refuse("This seems to hold a password, code or account number, so it was not saved.", 422);
      if (outcome === "changed")
        return refuse("The page has changed since you opened it. Load it again, then edit it.", 409);
      return json({ pages: await memory.pages() });
    }),
  };
}
