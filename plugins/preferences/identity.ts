/**
 * Who the assistant is. IDENTITY.md holds its name, on a line "Name: …", and how it describes itself. SOUL.md holds its
 * persona. They are the only source: the owner edits them by hand or in the settings, and nothing else writes to them.
 * No tool reaches them, so neither a reply nor anything from outside can change them.
 */
import { type PageFile, type Profile, readText, replacePage } from "./profile.ts";
import { checkName, DEFAULT_NAME, MAX_PERSONA, PreferenceError, readPreferences } from "./store.ts";

/** Where the persona was before SOUL.md. It is only ever read. */
const LEGACY = "persona.md";
const MAX_IDENTITY = 4_000;
const NAME = /^Name:(.*)$/im;

const DEFAULT_SOUL = `- Talk like a sharp, warm friend: short, direct, plain words. No filler, no lists unless they help.
- Do things rather than offer to. Figure it out; ask only when you truly cannot.
- Say so when you don't know, and when they are wrong. Never claim you did something you didn't.
- Messages start with the time they were sent. Don't repeat it, and never write one yourself.
`;
const describe = (owner: string) =>
  `You are ${owner}'s personal assistant. You run on their own hardware and you are in it for the long run.\n`;

/** The name in IDENTITY.md. One that cannot be used gives way to the default, and `problem` says why. */
export function nameOf(identity: string): { name: string; problem?: string } {
  const written = NAME.exec(identity)?.[1]?.trim();
  if (!written) return { name: DEFAULT_NAME };
  try {
    return { name: checkName(written) };
  } catch (error) {
    return {
      name: DEFAULT_NAME,
      problem: `The name in IDENTITY.md is not used. ${(error as Error).message}`,
    };
  }
}

/** IDENTITY.md under another name, with the rest as it was. */
export const withName = (identity: string, name: string) =>
  NAME.test(identity) ? identity.replace(NAME, () => `Name: ${name}`) : `Name: ${name}\n\n${identity}`;

/** The main agent's instructions. Side chats copy them from there. */
export function instructionsFor(profile: Profile): string {
  const { name } = nameOf(profile["IDENTITY.md"]);
  const about = profile["IDENTITY.md"].replace(NAME, "").trim();
  const soul = profile["SOUL.md"].trim();
  // An adopted persona under the default name speaks for itself.
  if (name === DEFAULT_NAME && !about) return soul;
  const intro = `Your name is ${name}. Use it for yourself, whatever other name you are given below or in your tools.`;
  return [intro, about, soul].filter(Boolean).join("\n\n");
}

/** Refuses a page the owner cannot save. */
export function checkPage(file: PageFile, text: string): void {
  const max = file === "SOUL.md" ? MAX_PERSONA : MAX_IDENTITY;
  if (text.trim().length > max)
    throw new PreferenceError(`Keep ${file} under ${max.toLocaleString("en-US")} characters.`, 413);
  const problem = file === "IDENTITY.md" ? nameOf(text).problem : undefined;
  if (problem) throw new PreferenceError(problem);
}

/**
 * Reads both pages and creates one that is missing: from the preferences and persona of an earlier version, else from
 * `given`, else with the default. The earlier files stay as they are, so an interrupted start is made up for by the next.
 */
export async function openProfile(home: string, owner: string, given?: string): Promise<Profile> {
  const identity = await readText(home, "IDENTITY.md");
  const soul = await readText(home, "SOUL.md");
  if (identity !== undefined && soul !== undefined) return { "IDENTITY.md": identity, "SOUL.md": soul };

  const { saved } = readPreferences(home);
  const persona = saved.persona ?? (await readText(home, LEGACY)) ?? given;
  const created: Profile = {
    // An earlier persona already says what the assistant is.
    "IDENTITY.md":
      identity ?? withName(persona === undefined ? describe(owner) : "", saved.name ?? DEFAULT_NAME),
    "SOUL.md": soul ?? persona ?? DEFAULT_SOUL,
  };
  if (identity === undefined) await replacePage(home, "IDENTITY.md", undefined, created["IDENTITY.md"]);
  if (soul === undefined) await replacePage(home, "SOUL.md", undefined, created["SOUL.md"]);
  return created;
}

/** The persona that "Use defaults" returns to: the one from before SOUL.md if there was one, else the default. */
export const originalSoul = async (home: string, given?: string): Promise<string> =>
  (await readText(home, LEGACY).catch(() => undefined)) ?? given ?? DEFAULT_SOUL;
