/**
 * The assistant's name, persona, model and thinking level, as the owner sets them at /preferences, at /identity/pages or
 * by editing IDENTITY.md and SOUL.md.
 *
 * Everything that works for the owner follows the main agent. Chat threads copy its settings before each message.
 * Specialists, browser tasks and proactive reviews copy its model and thinking level when they start, and memory
 * reviews use its model. So a change is made there, and in the loaded configuration for the parts that read the model
 * from it. Nothing the owner enters is written to the log.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import type { Config } from "../../src/config.ts";
import { sendJson as json, readJson } from "../../src/http.ts";
import { buildModels } from "../../src/models.ts";
import type { Plugin } from "../../src/plugin.ts";
import { createAvatar } from "./avatar.ts";
import { checkPage, instructionsFor, nameOf, openProfile, originalSoul, withName } from "./identity.ts";
import { choicesOf, settle, thinkingProblem } from "./models.ts";
import { PAGE, PAGE_POLICY } from "./page.ts";
import {
  digestOf,
  PAGES,
  type PageFile,
  type Profile,
  readProfile,
  readText,
  removeLeftovers,
  replacePage,
} from "./profile.ts";
import {
  change,
  DEFAULT_NAME,
  PreferenceError,
  type Preferences,
  readPreferences,
  writePreferences,
} from "./store.ts";

// The longest persona still fits when every character is sent as a six-byte escape.
const MAX_BODY = 160 * 1024;
/** How often the pages are looked at for an edit by hand, in milliseconds. */
const LOOK = 2_000;

/** With the line breaks a text field uses, so the page does not take the difference for an edit. */
const shown = (text: string) => text.replace(/\r\n?/g, "\n").trim();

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
    const stored = readPreferences(home);
    const avatar = createAvatar(home);
    let { unreadable } = stored;
    const { name: oldName, persona: oldPersona, ...settings } = stored.saved;
    /** The model and thinking level alone. */
    let saved: Preferences = settings;
    /** Whether the file still has what now lives in the pages. The next save leaves that out. */
    let outdated = oldName !== undefined || oldPersona !== undefined;
    let current = settle(saved, defaults, choices);

    /** What is in use. It is read in start(). */
    let profile: Profile = { "IDENTITY.md": "", "SOUL.md": "" };
    /** The persona of "Use defaults". */
    let original = "";
    /** Why the pages on disk are not the ones in use, in words for the owner. */
    let trouble: string | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let stopped = false;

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
          instructions: instructionsFor(profile),
        },
        ctx,
      );
    };

    /** Takes over what the owner changed in an editor. Pages that cannot be used leave those before them in use. */
    const refresh = async () => {
      if (stopped) return;
      const before = profile;
      let problem: string | undefined;
      try {
        const found = await readProfile(home);
        if (PAGES.some((file) => found[file] !== before[file])) {
          profile = found;
          await apply();
        }
      } catch (error) {
        profile = before;
        problem =
          error instanceof PreferenceError
            ? `${error.message} The earlier version stays in use.`
            : "Your edit of IDENTITY.md or SOUL.md could not be applied. Restart Zorro to use it.";
        if (problem !== trouble) zorro.log("preferences", `kept the earlier pages (${kindOf(error)})`);
      }
      trouble = problem;
    };

    /** The only way anything here is saved. When one file fails, those before it get their content back. */
    const store = async (target: Profile, choice?: Preferences) => {
      const written: PageFile[] = [];
      try {
        for (const file of PAGES)
          if (target[file] !== profile[file]) {
            await replacePage(home, file, profile[file], target[file]);
            written.push(file);
          }
        if (choice) await writePreferences(home, choice);
      } catch (error) {
        for (const file of written)
          await replacePage(home, file, target[file], profile[file]).catch((failure) =>
            zorro.log("preferences", `could not undo a partial save (${kindOf(failure)})`),
          );
        if (error instanceof PreferenceError) throw error;
        zorro.log("preferences", `could not save (${kindOf(error)})`);
        throw new PreferenceError("Your changes could not be saved. Check the disk and try again.", 500);
      }
      profile = target;
      if (choice) {
        saved = choice;
        current = settle(saved, defaults, choices);
        unreadable = false;
        outdated = false;
      }
      try {
        await apply();
      } catch (error) {
        zorro.log("preferences", `saved, but could not apply (${kindOf(error)})`);
        throw new PreferenceError("Your changes are saved, but only take effect after a restart.", 500);
      }
    };

    /** Saving starts from the files as they are now, so an edit by hand is never written over unseen. */
    const latest = async () => {
      await refresh();
      if (trouble) throw new PreferenceError(trouble, 409);
    };

    const update = async (changes: Record<string, unknown>) => {
      const { name = DEFAULT_NAME, persona, ...next } = change(saved, changes);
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

      // A page that cannot be used is no reason to refuse another model.
      if ("name" in changes || "persona" in changes) await latest();
      const target = { ...profile };
      if ("name" in changes) target["IDENTITY.md"] = withName(profile["IDENTITY.md"], name);
      if ("persona" in changes) target["SOUL.md"] = persona === undefined ? original : `${persona}\n`;
      const rewrite = "model" in changes || "thinking" in changes || unreadable || outdated;
      await store(target, rewrite ? next : undefined);
    };

    /** Replaces one page, unless it changed since the owner read it. */
    const edit = async ({ file, digest, text }: Record<string, unknown>) => {
      const page = PAGES.find((known) => known === file);
      if (!page) throw new PreferenceError("Choose IDENTITY.md or SOUL.md.");
      if (typeof digest !== "string" || typeof text !== "string")
        throw new PreferenceError("Send the page's text and the digest it was read with.");
      checkPage(page, text);
      await latest();
      if (digestOf(profile[page]) !== digest)
        throw new PreferenceError(
          "The page has changed since you opened it. Load it again, then edit it.",
          409,
        );
      await store({ ...profile, [page]: text.toWellFormed() });
    };

    // One at a time, so two devices saving at once cannot undo each other.
    let line: Promise<unknown> = Promise.resolve();
    const queue = (work: () => Promise<void>): Promise<void> => {
      const result = line.then(work);
      line = result.catch(() => {});
      return result;
    };

    const state = () => {
      const { name, problem } = nameOf(profile["IDENTITY.md"]);
      const persona = shown(profile["SOUL.md"]);
      return {
        name,
        persona,
        avatar: avatar.info(),
        model: current.model,
        thinking: current.thinking,
        customized: Object.keys(saved).length > 0 || name !== DEFAULT_NAME || persona !== shown(original),
        warnings: [
          ...(unreadable
            ? [
                "Your saved model and thinking level could not be read, so the defaults are in use. Saving replaces them.",
              ]
            : []),
          ...[trouble, problem].filter((warning) => warning !== undefined),
          ...current.warnings,
        ],
        models: choices,
        memory: installed("memory"),
        links: LINKS.filter(({ plugin }) => !plugin || installed(plugin)).map(({ label, about, href }) => ({
          label,
          about,
          href,
        })),
      };
    };
    const pages = () => ({
      pages: PAGES.map((file) => ({ file, text: profile[file], digest: digestOf(profile[file]) })),
    });

    /** Saves what a request asks for, and answers with how things are then. */
    const saving =
      (save: (body: Record<string, unknown>) => Promise<void>, expected: string, view: () => unknown) =>
      async (request: Request) => {
        const body = await readJson(request, MAX_BODY);
        if (!body) return json({ error: expected }, 400);
        try {
          await queue(() => save(body));
          return json(view());
        } catch (error) {
          if (error instanceof PreferenceError) return json({ error: error.message }, error.status);
          throw error;
        }
      };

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
        "GET /preferences/state": async () => {
          await queue(refresh);
          return json(state());
        },
        "POST /preferences": saving(update, "Expected the changed preferences as JSON.", state),
        "GET /identity/pages": async () => {
          await queue(refresh);
          // Never what is in use in place of what is on disk: the owner would edit the wrong text.
          return trouble ? json({ error: trouble }, 409) : json(pages());
        },
        "POST /identity/pages": saving(edit, "Expected the page as JSON.", pages),
        "GET /identity/avatar": avatar.image,
        "POST /identity/avatar": saving(avatar.save, "Expected a square picture as JSON.", avatar.info),
      },

      async start() {
        await removeLeftovers(home);
        await avatar.load();
        // main.ts has created the pages already. Without it, the persona Zorro was opened with becomes the first one.
        const given =
          (await readText(home, "SOUL.md")) === undefined
            ? (await zorro.main.agent(ctx)).instructions || undefined
            : undefined;
        profile = await openProfile(home, config.owner, given);
        original = await originalSoul(home, given);
        if (unreadable) zorro.log("preferences", "preferences.json could not be read; using the defaults");
        await apply();
        // By looking and not by events, which get lost when an editor puts a new file in place of the old one.
        timer = setInterval(() => void queue(refresh), LOOK).unref();
      },

      async stop() {
        stopped = true;
        clearInterval(timer);
        await line;
      },
    };
  };

export default createPreferences();
