/**
 * What a goal is and every way it can change. Goals saved before a field existed do not have it, so all newer fields
 * are optional and are filled in when read (`viewGoal`) or first changed.
 */
import { createHash } from "node:crypto";
import { defineDoc } from "@earendil-works/pi-durable";

/** "done" is a completed goal, "dropped" an archived one. */
export const STATUSES = ["active", "done", "dropped"] as const;
export type Status = (typeof STATUSES)[number];

export const LINK_KINDS = ["task", "doc", "space"] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

/** Who made a change. A change by Zorro also names the conversation it was made in. */
export type Origin = { by: "owner" | "zorro"; conversation?: number };

export type Summary = Origin & { text: string; at: number };
export type Link = Origin & {
  kind: LinkKind;
  ref: string;
  title: string;
  at: number;
  /** Only on a task: the owner said it belongs to this goal, so it goes when the goal is deleted. */
  owned?: true;
};
export type UpdateKind =
  | "created"
  | "note"
  | "renamed"
  | "summary"
  | "completed"
  | "archived"
  | "reopened"
  | "muted"
  | "unmuted"
  | "linked"
  | "unlinked";
/** Notes from before updates were recorded carry their date in the text, and nobody knows who wrote them. */
export type Update = {
  /** Never changes, also when the text does. */
  id: string;
  kind: UpdateKind;
  text: string;
  at: number | null;
  by: Origin["by"] | "unknown";
  conversation?: number;
  /** When the owner last changed the text of a note. */
  editedAt?: number;
};

export type Goal = {
  /** Never changes, also when the title does. */
  id?: string;
  title: string;
  status: Status;
  why?: string;
  next?: string;
  /**
   * The notes as dated lines, for prompts and the goal study. `updates` has the same notes in the same order, with
   * their origin.
   */
  notes: string[];
  /** The owner does not want Zorro to bring it up. Says nothing about its status. */
  muted?: true;
  summary?: Summary;
  /** Earlier summaries, oldest first. */
  summaries?: Summary[];
  updates?: Update[];
  links?: Link[];
  /** The owner's recurring task. Lifecycle suspension survives a restart with the scheduler disabled. */
  execution?: { id: string; suspended?: true };
  /** The id of the goal this is a part of. That goal is never a part of another one. */
  parent?: string;
  createdAt?: number;
  updatedAt?: number;
  completedAt?: number;
};

type GoalMap = Record<string, Goal>;

export const Goals = defineDoc<{ goals: GoalMap }>({
  kind: "zorro.goals",
  version: 1,
  scope: "session",
  // Newer goals are kept under their id, those from before ids under their first title.
  initial: () => ({ goals: {} }),
  checkpointWhen: () => true,
});

export type Failure = { error: string; status: number };
export const fail = (error: string, status = 400): Failure => ({ error, status });
export const missing = fail("That goal does not exist.", 404);

const MAX_TITLE = 240;
const MAX_TEXT = 4000;
const MAX_REF = 200;
const MAX_LINKS = 100;
const RESERVED = ["__proto__", "prototype", "constructor"];

const shortId = (hex: string) => hex.replaceAll("-", "").slice(0, 12);
/** A goal from before ids gets the same one every time, so links to it work before anything is written. */
const idOf = (key: string, goal: Goal) =>
  goal.id ?? shortId(createHash("sha256").update(`zorro.goal:${key}`).digest("hex"));

const importedUpdates = (goal: Goal): Update[] =>
  goal.notes.map((text, index) => ({ id: `note-${index}`, kind: "note", text, at: null, by: "unknown" }));

/** A goal with everything filled in, as the desk gets it. */
export function viewGoal(key: string, goal: Goal) {
  return {
    ...goal,
    id: idOf(key, goal),
    summaries: goal.summaries ?? [],
    updates: goal.updates ?? importedUpdates(goal),
    links: goal.links ?? [],
  };
}
export type GoalView = ReturnType<typeof viewGoal>;

export const viewGoals = (goals: Readonly<GoalMap> = {}) =>
  Object.entries(goals).map(([key, goal]) => viewGoal(key, goal));

const entryById = (goals: GoalMap, id: string) =>
  Object.entries(goals).find(([key, goal]) => idOf(key, goal) === id);
export const goalById = (goals: GoalMap, id: string) => entryById(goals, id)?.[1];
const entryByTitle = (goals: GoalMap, title: string) =>
  Object.entries(goals).find(([, goal]) => goal.title.trim() === title);

/** The id of the goal with this id or title. */
export function resolveGoal(goals: GoalMap, name: string): string | undefined {
  const found = entryById(goals, name) ?? entryByTitle(goals, name.trim());
  return found && idOf(...found);
}

/** When something happens: for sorting, and as Zorro writes dates in the owner's time zone. */
export type Moment = { at: number; label: string };

function record(goal: Goal, kind: UpdateKind, text: string, origin: Origin, now: Moment) {
  goal.updates ??= importedUpdates(goal);
  goal.updates.push({ id: shortId(crypto.randomUUID()), kind, text, at: now.at, ...origin });
  goal.updatedAt = now.at;
}

export type Change = {
  title?: string;
  why?: string;
  next?: string;
  summary?: string;
  note?: string;
  status?: Status;
  /** An id, or null to make it a goal of its own. */
  parent?: string | null;
};
/** Finds the goal by id, or else by title, which adds it when there is none. `create` refuses an existing one. */
export type Target = { id?: string; create?: boolean };

function checkParent(goals: GoalMap, id: string | undefined, parent: string): Failure | undefined {
  const found = entryById(goals, parent);
  if (!found) return fail("The main goal does not exist.", 404);
  if (parent === id) return fail("A goal cannot be a part of itself.");
  if (found[1].parent) return fail("A subgoal cannot have subgoals of its own.");
  if (id && Object.values(goals).some((goal) => goal.parent === id))
    return fail("A goal with subgoals cannot become a subgoal.");
}

/** Everything is checked before the first change, so a refusal leaves the goals as they were. */
export function saveGoal(
  goals: GoalMap,
  target: Target,
  change: Change,
  origin: Origin,
  now: Moment,
): { id: string } | Failure {
  const title = change.title?.trim();
  if (target.id === undefined && !title) return fail("A goal needs a title.");
  if (title === "" || (title && title.length > MAX_TITLE))
    return fail(`A title has 1 to ${MAX_TITLE} characters.`);
  if (title && RESERVED.includes(title)) return fail("Choose a more descriptive goal title.");
  for (const text of [change.why, change.next, change.summary, change.note])
    if (text && text.length > MAX_TEXT) return fail(`A text can have at most ${MAX_TEXT} characters.`);

  const named = title ? entryByTitle(goals, title) : undefined;
  const known = target.id === undefined ? named : entryById(goals, target.id);
  if (target.id !== undefined && !known) return missing;
  if (known && target.create) return fail("There already is a goal with this title.", 409);
  if (known && named && named[0] !== known[0]) return fail("Another goal has this title.", 409);
  const knownId = known && idOf(...known);
  if (change.parent) {
    const refused = checkParent(goals, knownId, change.parent);
    if (refused) return refused;
  }

  let id = knownId ?? shortId(crypto.randomUUID());
  while (!known && entryById(goals, id)) id = shortId(crypto.randomUUID());
  const key = known?.[0] ?? id;
  if (!known) goals[key] = { id, title: title!, status: "active", notes: [], createdAt: now.at };
  const goal = goals[key]!;
  goal.id = id;
  if (!known) record(goal, "created", "", origin, now);

  if (title && title !== goal.title) {
    record(goal, "renamed", goal.title, origin, now);
    goal.title = title;
  }
  for (const field of ["why", "next"] as const) {
    const text = change[field]?.trim();
    if (text === undefined || text === (goal[field] ?? "")) continue;
    if (text) goal[field] = text;
    else delete goal[field];
    goal.updatedAt = now.at;
  }
  if (change.parent !== undefined && change.parent !== (goal.parent ?? null)) {
    if (change.parent === null) delete goal.parent;
    else goal.parent = change.parent;
    goal.updatedAt = now.at;
  }
  const summary = change.summary?.trim();
  if (summary !== undefined && summary !== (goal.summary?.text ?? "")) {
    if (goal.summary) {
      goal.summaries ??= [];
      goal.summaries.push({ ...goal.summary });
    }
    if (summary) goal.summary = { text: summary, at: now.at, ...origin };
    else delete goal.summary;
    record(goal, "summary", "", origin, now);
  }
  const note = change.note?.trim();
  if (note) {
    // First the record, which takes over the notes from before it.
    record(goal, "note", note, origin, now);
    goal.notes.push(`${now.label}: ${note}`);
  }
  if (change.status && change.status !== goal.status) {
    const kinds = { active: "reopened", done: "completed", dropped: "archived" } as const;
    record(goal, kinds[change.status], "", origin, now);
    goal.status = change.status;
    if (change.status === "done") goal.completedAt = now.at;
    else delete goal.completedAt;
  }
  return { id };
}

/** Changes the text of a note, or removes the note when there is no text. Other updates are a record and stay. */
export function changeNote(
  goals: GoalMap,
  id: string,
  noteId: string,
  text: string | null,
  now: Moment,
): { id: string } | Failure {
  const goal = entryById(goals, id)?.[1];
  if (!goal) return missing;
  const updates = goal.updates ?? importedUpdates(goal);
  const index = updates.findIndex((update) => update.id === noteId);
  const update = updates[index];
  if (!update) return fail("That note does not exist.", 404);
  if (update.kind !== "note") return fail("Only notes can be changed.");
  const wanted = text?.trim();
  if (wanted === "") return fail("A note needs a text.");
  if (wanted && wanted.length > MAX_TEXT) return fail(`A text can have at most ${MAX_TEXT} characters.`);
  if (wanted === update.text) return { id };

  const line = updates.slice(0, index).filter(({ kind }) => kind === "note").length;
  if (wanted === undefined) {
    updates.splice(index, 1);
    goal.notes.splice(line, 1);
  } else {
    // The line starts with its date, except for old notes, whose text is the whole line.
    const date = goal.notes[line]!.slice(0, -update.text.length);
    goal.notes[line] = date + wanted;
    update.text = wanted;
    update.editedAt = now.at;
  }
  goal.id = id;
  goal.updates ??= updates;
  goal.updatedAt = now.at;
  return { id };
}

/** Apart from `saveGoal`, which Zorro uses too: only the owner mutes. */
export function muteGoal(
  goals: GoalMap,
  id: string,
  muted: boolean,
  origin: Origin,
  now: Moment,
): { id: string } | Failure {
  const goal = entryById(goals, id)?.[1];
  if (!goal) return missing;
  if (muted === (goal.muted ?? false)) return { id };
  goal.id = id;
  if (muted) goal.muted = true;
  else delete goal.muted;
  record(goal, muted ? "muted" : "unmuted", "", origin, now);
  return { id };
}

/** The ids of the muted goals and of their subgoals. */
export function mutedIds(goals: readonly GoalView[]): Set<string> {
  const muted = new Set(goals.filter((goal) => goal.muted).map((goal) => goal.id));
  const parts = goals.filter((goal) => goal.parent && muted.has(goal.parent));
  return new Set([...muted, ...parts.map((goal) => goal.id)]);
}

export function removeGoals(goals: GoalMap, ids: ReadonlySet<string>) {
  for (const [key, goal] of Object.entries(goals)) if (ids.has(idOf(key, goal))) delete goals[key];
}

const isControl = (character: string) => character < " " || character === "\u007f";

/** Adds a link, or gives the one that is there its current title. `owned` is for the owner alone to set. */
export function linkGoal(
  goals: GoalMap,
  id: string,
  link: { kind: LinkKind; ref: string; title?: string; owned?: boolean },
  origin: Origin,
  now: Moment,
): { id: string } | Failure {
  const found = entryById(goals, id);
  if (!found) return missing;
  const ref = link.ref.trim();
  if (!ref || ref.length > MAX_REF || [...ref].some(isControl)) return fail("That is not a valid id.");
  if (link.kind === "task" && Object.values(goals).some((goal) => goal.execution?.id === ref))
    return fail("Manage goal execution from the goal it belongs to.", 409);
  if (link.owned) {
    if (link.kind !== "task") return fail("Only a task can belong to a goal.");
    const taken = Object.entries(goals).some(
      ([key, other]) =>
        idOf(key, other) !== id && other.links?.some((task) => task.owned && task.ref === ref),
    );
    if (taken) return fail("This task belongs to another goal.", 409);
  }
  const title = (link.title?.trim() || ref).slice(0, MAX_TITLE);
  const goal = found[1];
  const same = goal.links?.find((other) => other.kind === link.kind && other.ref === ref);
  if (same) {
    if (link.title?.trim()) same.title = title;
    if (link.owned) same.owned = true;
    else if (link.owned === false) delete same.owned;
    return { id };
  }
  if ((goal.links?.length ?? 0) >= MAX_LINKS) return fail(`A goal can have at most ${MAX_LINKS} links.`, 409);
  goal.id = id;
  goal.links ??= [];
  const owned = link.owned ? { owned: true as const } : {};
  goal.links.push({ kind: link.kind, ref, title, at: now.at, ...origin, ...owned });
  record(goal, "linked", title, origin, now);
  return { id };
}

/** Removes only the link. What it leads to stays as it is. */
export function unlinkGoal(
  goals: GoalMap,
  id: string,
  link: { kind: LinkKind; ref: string },
  origin: Origin,
  now: Moment,
): { id: string } | Failure {
  const found = entryById(goals, id);
  if (!found) return missing;
  const goal = found[1];
  if (link.kind === "task" && link.ref === goal.execution?.id)
    return fail("Manage goal execution from the goal it belongs to.", 409);
  const index = goal.links?.findIndex((other) => other.kind === link.kind && other.ref === link.ref) ?? -1;
  if (index < 0) return { id };
  goal.id = id;
  const { title } = goal.links![index]!;
  goal.links!.splice(index, 1);
  record(goal, "unlinked", title, origin, now);
  return { id };
}

/** The active goals for the prompt, each followed by its active subgoals. Muted ones have only their name. */
export function describeGoals(goals: readonly GoalView[]): string {
  const active = goals.filter((goal) => goal.status === "active");
  const ids = new Set(active.map((goal) => goal.id));
  const muted = mutedIds(goals);
  const details = (goal: GoalView) => [
    goal.why && `why: ${goal.why}`,
    goal.summary && `summary: ${goal.summary.text}`,
    goal.next && `next step: ${goal.next}`,
    ...goal.links.map((link) => `linked ${link.kind} ${link.ref}: ${link.title}`),
    ...goal.notes.slice(-3).map((note) => `note: ${note}`),
  ];
  const describe = (goal: GoalView, indent: string): string[] => [
    `${indent}- ${goal.title} (id ${goal.id}${muted.has(goal.id) ? ", muted" : ""})`,
    ...(muted.has(goal.id) ? [] : details(goal)).flatMap((line) => (line ? [`${indent}  ${line}`] : [])),
    ...active.filter((part) => part.parent === goal.id).flatMap((part) => describe(part, `${indent}  `)),
  ];
  return active
    .filter((goal) => !goal.parent || !ids.has(goal.parent))
    .flatMap((goal) => describe(goal, ""))
    .join("\n");
}
