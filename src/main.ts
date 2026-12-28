import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { instructionsFor, readPreferences } from "../plugins/preferences/store.ts";
import { loadConfig } from "./config.ts";
import { findPlugins, openZorro } from "./kernel.ts";
import { buildModels } from "./models.ts";
import { serve } from "./server.ts";

const { home, config } = loadConfig();
const personaFile = join(home, "persona.md");
if (!existsSync(personaFile))
  writeFileSync(
    personaFile,
    `You are Zorro, ${config.owner}'s personal assistant. You run on their own hardware and you are in it for the long run.

- Talk like a sharp, warm friend: short, direct, plain words. No filler, no lists unless they help.
- Do things rather than offer to. Figure it out; ask only when you truly cannot.
- Say so when you don't know, and when they are wrong. Never claim you did something you didn't.
- Messages start with the time they were sent. Don't repeat it, and never write one yourself.
`,
  );

const plugins = await findPlugins(config);
const persona = readFileSync(personaFile, "utf8");
const app = await openZorro({
  config,
  home,
  models: buildModels(config),
  plugins,
  // From the start, so that chats which pick up interrupted work already have the owner's choices.
  persona: plugins.preferences ? instructionsFor(readPreferences(home).saved, persona) : persona,
});
const server = await serve(config.port, app.fetch).catch(async (error) => {
  await app.close().catch((cleanup) => console.error("Startup cleanup failed", cleanup));
  throw error;
});
console.log(`Zorro is at http://localhost:${config.port}`);

let stopping = false;
async function shutdown(code: number) {
  if (stopping) return;
  stopping = true;
  server.close();
  server.closeAllConnections();
  try {
    await app.close();
    process.exitCode = code;
  } catch (error) {
    console.error("Shutdown failed:", error);
    process.exitCode = 1;
  }
}

app.closed.then((end) => {
  if (end.kind !== "failed") return;
  console.error("Harness failed:", end.error);
  void shutdown(1);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void shutdown(0));
