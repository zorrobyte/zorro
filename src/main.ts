import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { instructionsFor, readPreferences } from "../plugins/preferences/store.ts";
import { loadConfig } from "./config.ts";
import { findPlugins, openZorro } from "./kernel.ts";
import { listen, run } from "./lifecycle.ts";
import { buildModels } from "./models.ts";

await run(async () => {
  const { home, config } = loadConfig();
  const personaFile = join(home, "persona.md");
  try {
    writeFileSync(
      personaFile,
      `You are Zorro, ${config.owner}'s personal assistant. You run on their own hardware and you are in it for the long run.

- Talk like a sharp, warm friend: short, direct, plain words. No filler, no lists unless they help.
- Do things rather than offer to. Figure it out; ask only when you truly cannot.
- Say so when you don't know, and when they are wrong. Never claim you did something you didn't.
- Messages start with the time they were sent. Don't repeat it, and never write one yourself.
`,
      // Only ever a new file: never over an existing one, nor through a link that leads nowhere.
      { flag: "wx" },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }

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
  const service = await listen(app, config.port);
  console.log(`Zorro is at http://localhost:${config.port}`);
  return service;
});
