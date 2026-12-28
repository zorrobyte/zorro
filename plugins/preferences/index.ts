/**
 * The assistant's name, persona, model and thinking level, as the owner sets them at /preferences.
 *
 * Everything that works for the owner follows the main agent. Chat threads copy its settings before each message.
 * Specialists, browser tasks and proactive reviews copy its model and thinking level when they start, and memory
 * reviews use its model. So a change is made there, and in the loaded configuration for the parts that read the model
 * from it. Nothing the owner enters is written to the log.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import type { Config } from "../../src/config.ts";
import { buildModels } from "../../src/models.ts";
import type { Plugin } from "../../src/plugin.ts";
import { readJson } from "../actions/json.ts";
import { choicesOf, settle, thinkingProblem } from "./models.ts";
import { PAGE, PAGE_POLICY } from "./page.ts";
import {
  change,
  DEFAULT_NAME,
  instructionsFor,
  PreferenceError,
  readPreferences,
  writePreferences,
} from "./store.ts";

// The longest persona still fits when every character is sent as a six-byte escape.
const MAX_BODY = 160 * 1024;

/** Every page with something to set. A plugin that is off or not installed has no page to link to. */
const LINKS: { plugin?: string; label: string; about: string; href: string }[] = [
  { label: "Messages and alerts", about: "When Zorro may interrupt you", href: "/desk#settings" },
  {
    plugin: "proactive",
    label: "Feedback",
    about: "Messages Zorro sent by itself, and why",
    href: "/feedback",
  },
  { plugin: "actions", label: "Permissions", about: "What needs your approval", href: "/desk#permissions" },
  { plugin: "connections", label: "Connections", about: "Your connected apps", href: "/connections" },
  { plugin: "channels", label: "Channels", about: "Messaging apps", href: "/channels" },
  { plugin: "schedule", label: "Tasks", about: "Reminders and scheduled work", href: "/tasks" },
  { plugin: "watches", label: "Watches", about: "Web pages being checked", href: "/desk#watches" },
  {
    plugin: "intelligence",
    label: "Reflections and skills",
    about: "What Zorro concluded from your conversations",
    href: "/desk#reflections",
  },
  { plugin: "memory", label: "Knowledge", about: "Facts Zorro remembers about you", href: "/knowledge" },
  { plugin: "computer", label: "Computer", about: "The browser and its logins", href: "/computer" },
  { plugin: "workspace", label: "Workspace", about: "Working files and commands", href: "/workspace" },
  { plugin: "library", label: "Files", about: "Finished documents", href: "/files" },
];

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "cache-control": "no-store" } });

/** What kind of error it was. Messages can hold paths and content, so they stay out of the log. */
const kindOf = (error: unknown) =>
  (error as NodeJS.ErrnoException | undefined)?.code ?? (error instanceof Error ? error.name : "unknown");

/** The plugin, with the models it offers; tests bring their own. */
export const createPreferences =
  (modelsFor: (config: Config) => Models = buildModels): Plugin =>
  (zorro) => {
    const { config, home, ctx } = zorro;
    const choices = choicesOf(modelsFor(config), config);
    const defaults = { model: config.model, thinking: config.thinking };
    let { saved, unreadable } = readPreferences(home);
    let current = settle(saved, defaults, choices);
    /** The persona without preferences. */
    let persona = "";

    const installed = (plugin: string) =>
      config.plugins[plugin] !== false && existsSync(join(import.meta.dirname, "..", plugin, "index.ts"));

    const configure = () => {
      config.model = current.model;
      config.thinking = current.thinking;
    };
    // Here and not in start(), because the main agent and other plugins read the configuration before that.
    configure();

    const apply = async () => {
      configure();
      const slash = current.model.indexOf("/");
      await zorro.main.configure(
        {
          model: { provider: current.model.slice(0, slash), modelId: current.model.slice(slash + 1) },
          thinkingLevel: current.thinking,
          instructions: instructionsFor(saved, persona),
        },
        ctx,
      );
    };

    const update = async (changes: Record<string, unknown>) => {
      const next = change(saved, changes);
      if (next.model !== undefined && "model" in changes) {
        const choice = choices.find((candidate) => candidate.id === next.model);
        if (!choice) throw new PreferenceError("That model is not configured. Choose one from the list.");
        if (choice.problem) throw new PreferenceError(choice.problem);
      }
      const settled = settle(next, defaults, choices);
      // Going back to the defaults always works, whatever they are.
      const chosen = next.model !== undefined || next.thinking !== undefined;
      if (chosen && ("model" in changes || "thinking" in changes)) {
        const choice = choices.find((candidate) => candidate.id === settled.model);
        const problem = thinkingProblem(choice, next.thinking ?? defaults.thinking);
        if (problem) throw new PreferenceError(problem);
      }

      try {
        await writePreferences(home, next);
      } catch (error) {
        zorro.log("preferences", `could not save (${kindOf(error)})`);
        throw new PreferenceError("Your changes could not be saved. Check the disk and try again.", 500);
      }
      saved = next;
      current = settled;
      unreadable = false;
      try {
        await apply();
      } catch (error) {
        zorro.log("preferences", `saved, but could not apply (${kindOf(error)})`);
        throw new PreferenceError("Your changes are saved, but only take effect after a restart.", 500);
      }
    };
    // One at a time, so two devices saving at once cannot undo each other.
    let line: Promise<unknown> = Promise.resolve();
    const save = (changes: Record<string, unknown>) => {
      const result = line.then(() => update(changes));
      line = result.catch(() => {});
      return result;
    };

    const state = () => ({
      name: saved.name ?? DEFAULT_NAME,
      // With the line breaks a text field uses, so the page does not take the difference for an edit.
      persona: saved.persona ?? persona.replace(/\r\n?/g, "\n").trim(),
      model: current.model,
      thinking: current.thinking,
      customized: Object.keys(saved).length > 0,
      warnings: [
        ...(unreadable
          ? ["Your saved preferences could not be read, so the defaults are in use. Saving replaces them."]
          : []),
        ...current.warnings,
      ],
      models: choices,
      /** The memory server gets its model when it starts. */
      memory: installed("memory"),
      links: LINKS.filter(({ plugin }) => !plugin || installed(plugin)).map(({ label, about, href }) => ({
        label,
        about,
        href,
      })),
    });

    return {
      routes: {
        "GET /preferences": () =>
          new Response(PAGE, {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "content-security-policy": PAGE_POLICY,
              "cache-control": "no-store",
            },
          }),
        "GET /preferences/state": () => json(state()),
        "POST /preferences": async (request) => {
          const changes = await readJson(request, MAX_BODY);
          if (!changes) return json({ error: "Expected the changed preferences as JSON." }, 400);
          try {
            await save(changes);
            return json(state());
          } catch (error) {
            if (error instanceof PreferenceError) return json({ error: error.message }, error.status);
            throw error;
          }
        },
      },

      async start() {
        // main.ts may have applied the preferences to the instructions already, so the file comes first.
        const file = join(home, "persona.md");
        persona = existsSync(file)
          ? readFileSync(file, "utf8")
          : ((await zorro.main.agent(ctx)).instructions ?? "");
        if (unreadable) zorro.log("preferences", "preferences.json could not be read; using the defaults");
        if (Object.keys(saved).length) await apply();
      },
    };
  };

export default createPreferences();
