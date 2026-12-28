import { instructionsFor, openProfile } from "../plugins/preferences/identity.ts";
import { loadConfig } from "./config.ts";
import { findPlugins, openZorro } from "./kernel.ts";
import { listen, run } from "./lifecycle.ts";
import { buildModels } from "./models.ts";

await run(async () => {
  const { home, config } = loadConfig();
  // From the start, so that chats which pick up interrupted work already have the owner's choices.
  const persona = instructionsFor(await openProfile(home, config.owner));
  const plugins = await findPlugins(config);
  const app = await openZorro({ config, home, models: buildModels(config), plugins, persona });
  const service = await listen(app, config.port);
  console.log(`Zorro is at http://localhost:${config.port}`);
  return service;
});
