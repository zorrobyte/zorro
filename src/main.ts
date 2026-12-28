import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

const app = await openZorro({
  config,
  home,
  models: buildModels(config),
  plugins: await findPlugins(config),
  persona: readFileSync(personaFile, "utf8"),
});
const server = await serve(config.port, app.fetch);
console.log(`Zorro is at http://localhost:${config.port}`);

// A storage error ends the harness for good: exit, so whatever runs Zorro can start it again and it resumes.
app.closed.then((end) => {
  if (end.kind !== "failed") return;
  console.error("Harness failed:", end.error);
  process.exit(1);
});

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, async () => {
    server.close();
    server.closeAllConnections();
    await app.close();
    process.exit(0);
  });
