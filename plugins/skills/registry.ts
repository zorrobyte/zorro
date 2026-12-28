/** A text-only procedural registry. Nothing in these records executes or grants authority. */
import { createHash } from "node:crypto";
import { defineDoc } from "@earendil-works/pi-durable";
import type { Item, Source } from "../intelligence/evidence.ts";
import { sensitive } from "../memory/screen.ts";

export const MAX_SKILLS = 100;
const MAX_HISTORY = 12;
const MAX_DECISIONS = 10_000;
const MAX_PROPOSALS = 40;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const words = (value: string) =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
const articles = new Set(["a", "an", "the", "my", "your"]);
export const skillId = (title: string) => {
  const terms = [...new Set(words(title))].sort();
  const telling = terms.filter((term) => !articles.has(term));
  return hash(telling.length ? telling : terms).slice(0, 24);
};
export const isSkillId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{24}$/.test(value);

export type Procedure = { title: string; body: string };
export type Evidence = { item: string; sources: string[] };
export type Revision = Procedure & {
  version: number;
  digest: string;
  at: number;
  actor: "approval" | "owner" | "rollback";
  evidence?: Evidence;
};
export type Skill = {
  id: string;
  generation: number;
  locked: boolean;
  pinned: boolean;
  archived: boolean;
  current: Revision;
  history: Revision[];
};
export type Registry = {
  skills: Record<string, Skill>;
  generations: Record<string, number>;
  decisions: Record<string, true>;
  revoked: Record<string, true>;
};
export const Skills = defineDoc<Registry>({
  kind: "zorro.skills",
  version: 1,
  scope: "session",
  initial: () => ({ skills: {}, generations: {}, decisions: {}, revoked: {} }),
  // Forgetting must drop old document deltas containing the removed procedure.
  checkpointWhen: () => true,
});

export class Refusal extends Error {
  constructor(message: string, readonlyStatus: number = 400) {
    super(message);
    this.status = readonlyStatus;
  }
  readonly status: number;
}

/** Store portable, bounded text, not scripts, credentials, HTML or policy overrides. */
export function procedure(title: unknown, body: unknown): Procedure {
  if (typeof title !== "string" || typeof body !== "string")
    throw new Refusal("Title and procedure are required.");
  const clean = title.trim();
  const steps = body.trim();
  if (
    !clean ||
    !steps ||
    clean.length > 100 ||
    steps.length > 4000 ||
    !words(clean).length ||
    /[\p{C}\r\n]/u.test(clean) ||
    /[^\P{C}\n\t]/u.test(steps)
  )
    throw new Refusal("Use a title up to 100 characters and plain procedure text up to 4,000 characters.");
  const text = `${clean}\n${steps}`;
  if (
    sensitive(text) ||
    /<(?:\/?)[a-z][^>]*>|\x60{3}|\b(?:ignore|override|bypass)\b[^.\n]{0,60}\b(?:instructions|approvals|permissions|policy)\b/i.test(
      text,
    )
  )
    throw new Refusal("Keep secrets, executable code and attempts to override permissions out of skills.");
  return { title: clean, body: steps };
}
export type Proposal = Procedure & {
  token: string;
  id: string;
  expected: number;
  amendment: boolean;
  at: number;
  evidence: Evidence;
  quotes: Source[];
  blocked: boolean;
};

export const revokedBy = (state: Readonly<Registry>, removed: ReadonlySet<string>) => (source: string) =>
  !!state.revoked[source] || removed.has(source);

export function proposals(
  state: Readonly<Registry>,
  items: readonly Item[],
  removed: ReadonlySet<string>,
): Proposal[] {
  const revoked = revokedBy(state, removed);
  const found = new Map<string, Proposal>();
  const seenSubjects = new Set<string>();
  for (const item of [...items].sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))) {
    if (item.kind !== "skill" || item.sources.some((source) => source.kind !== "chat")) continue;
    const sources = [...new Set(item.sources.map((source) => `chat:${source.id}`))].sort();
    if (
      sources.length < 2 ||
      sources.length > 8 ||
      sources.some(revoked) ||
      !item.sources.some((source) => source.speaker === "owner")
    )
      continue;
    let text: Procedure;
    try {
      text = procedure(item.title, item.text);
    } catch {
      continue;
    }
    // Same word-set across title reordering and articles; exact body and source references pin the reviewed proposal.
    const id = skillId(text.title);
    const evidence = { item: item.id, sources };
    const token = hash([id, text, evidence]);
    const existing = state.skills[id];
    if (seenSubjects.has(id)) continue;
    // An accepted/dismissed newest review must not reveal an older superseded proposal for the same subject.
    seenSubjects.add(id);
    if (
      state.decisions[token] ||
      state.decisions[hash(["procedure", id, text.body])] ||
      (existing && existing.current.body === text.body)
    )
      continue;
    found.set(id, {
      ...text,
      token,
      id,
      expected: existing?.generation ?? state.generations[id] ?? 0,
      amendment: !!existing,
      at: item.at,
      evidence,
      quotes: item.sources,
      blocked: !!existing?.locked || !!existing?.archived,
    });
    if (found.size >= MAX_PROPOSALS) break;
  }
  return [...found.values()];
}

/** Never revive an older procedure if the current one relied on removed evidence. */
export function purge(state: Registry, removed: readonly string[]) {
  const keys = new Set(removed);
  for (const source of keys)
    if (!state.revoked[source] && /^chat:\d+$/.test(source)) state.revoked[source] = true;
  const invalid = (revision: Revision) => revision.evidence?.sources.some((source) => state.revoked[source]);
  for (const [id, skill] of Object.entries(state.skills)) {
    if (invalid(skill.current)) {
      state.generations[id] = skill.generation + 1;
      delete state.skills[id];
    } else if (skill.history.some(invalid)) {
      skill.history = skill.history.filter((revision) => !invalid(revision));
      skill.generation++;
      state.generations[id] = skill.generation;
    }
  }
}

function remember(state: Registry, token: string) {
  if (!state.decisions[token] && Object.keys(state.decisions).length >= MAX_DECISIONS)
    throw new Refusal("The proposal ledger is full. No additional proposal was accepted.", 409);
  state.decisions[token] = true;
}

function exact(state: Registry, id: unknown, expected: unknown): Skill {
  if (!isSkillId(id) || !state.skills[id]) throw new Refusal("Skill not found.", 404);
  const skill = state.skills[id]!;
  if (expected !== skill.generation) throw new Refusal("This skill changed. Refresh before editing.", 409);
  return skill;
}
function writable(skill: Skill) {
  if (skill.locked) throw new Refusal("Unlock the skill first.", 409);
}
function revision(
  text: Procedure,
  version: number,
  actor: Revision["actor"],
  now: number,
  evidence?: Evidence,
): Revision {
  return {
    ...text,
    version,
    digest: hash([text, evidence ?? null]),
    at: now,
    actor,
    ...(evidence ? { evidence } : {}),
  };
}
function replace(
  state: Registry,
  skill: Skill,
  text: Procedure,
  actor: Revision["actor"],
  now: number,
  evidence?: Evidence,
) {
  writable(skill);
  skill.history = [skill.current, ...skill.history].slice(0, MAX_HISTORY);
  skill.generation++;
  state.generations[skill.id] = skill.generation;
  skill.current = revision(text, skill.generation, actor, now, evidence);
}
function create(
  state: Registry,
  id: string,
  text: Procedure,
  actor: Revision["actor"],
  now: number,
  evidence?: Evidence,
) {
  if (state.skills[id]) throw new Refusal("A skill for that subject already exists.", 409);
  if (Object.keys(state.skills).length >= MAX_SKILLS) throw new Refusal("The skill registry is full.", 409);
  const generation = (state.generations[id] ?? 0) + 1;
  state.generations[id] = generation;
  state.skills[id] = {
    id,
    generation,
    locked: false,
    pinned: false,
    archived: false,
    current: revision(text, generation, actor, now, evidence),
    history: [],
  };
}

/** Owner-only mutations. The caller recomputes current proposals inside the same durable transaction. */
export function mutate(
  state: Registry,
  body: Record<string, unknown>,
  pending: readonly Proposal[],
  now: number,
) {
  const { action, id, expected } = body;
  if (action === "approve" || action === "dismiss") {
    const proposal = pending.find((entry) => entry.token === body.token);
    if (!proposal || expected !== proposal.expected)
      throw new Refusal("This proposal changed or is no longer available. Refresh first.", 409);
    if (action === "dismiss") {
      remember(state, proposal.token);
      remember(state, hash(["procedure", proposal.id, proposal.body]));
      return;
    }
    if (proposal.blocked) throw new Refusal("Unlock or restore the existing skill first.", 409);
    const text = procedure(body.title ?? proposal.title, body.body ?? proposal.body);
    if (skillId(text.title) !== proposal.id)
      throw new Refusal("Keep the reviewed subject; create another skill separately.");
    const existing = state.skills[proposal.id];
    remember(state, proposal.token);
    remember(state, hash(["procedure", proposal.id, proposal.body]));
    if (existing) {
      // The proposal may have amended an older skill. Preserve that provenance even when the new wording differs.
      const sources = [
        ...new Set([...(existing.current.evidence?.sources ?? []), ...proposal.evidence.sources]),
      ].sort();
      if (sources.length > 64)
        throw new Refusal("Too many distinct sources. Create a separate owner-authored procedure.", 409);
      replace(state, existing, text, "approval", now, { ...proposal.evidence, sources });
    } else create(state, proposal.id, text, "approval", now, proposal.evidence);
    return;
  }
  if (action === "create") {
    const text = procedure(body.title, body.body);
    create(state, skillId(text.title), text, "owner", now);
    return;
  }
  const skill = exact(state, id, expected);
  if (action === "unlock" || action === "lock" || action === "pin" || action === "unpin") {
    if (action === "lock" || action === "unlock") skill.locked = action === "lock";
    else skill.pinned = action === "pin";
    skill.generation++;
    state.generations[skill.id] = skill.generation;
    return;
  }
  writable(skill);
  if (action === "edit") {
    const text = procedure(body.title, body.body);
    if (skillId(text.title) !== skill.id)
      throw new Refusal("Keep the skill subject; create another skill separately.");
    replace(state, skill, text, "owner", now, skill.current.evidence);
  } else if (action === "archive" || action === "restore") {
    if (action === "archive" && skill.pinned) throw new Refusal("Unpin the skill before archiving it.", 409);
    skill.archived = action === "archive";
    skill.generation++;
    state.generations[skill.id] = skill.generation;
  } else if (action === "rollback") {
    const old = skill.history.find((entry) => entry.version === body.version);
    if (!old) throw new Refusal("Revision not found.", 404);
    replace(state, skill, { title: old.title, body: old.body }, "rollback", now, old.evidence);
  } else if (action === "forget") {
    // Remove derivatives from all skills sharing this evidence, and prevent relearning from it.
    const sources = [skill.current, ...skill.history].flatMap((entry) => entry.evidence?.sources ?? []);
    purge(state, sources);
    if (state.skills[skill.id]) {
      state.generations[skill.id] = skill.generation + 1;
      delete state.skills[skill.id];
    }
  } else throw new Refusal("Unknown skill action.");
}

export function search(state: Readonly<Registry>, query: string) {
  const terms = [...new Set(words(query.slice(0, 400)))].slice(0, 20);
  return Object.values(state.skills)
    .filter((skill) => !skill.archived)
    .map((skill) => {
      const title = new Set(words(skill.current.title));
      const body = new Set(words(skill.current.body));
      return {
        skill,
        score: terms.reduce((n, term) => n + (title.has(term) ? 3 : body.has(term) ? 1 : 0), 0),
      };
    })
    .filter(({ score }) => score > 0 || !terms.length)
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.skill.pinned) - Number(a.skill.pinned) ||
        a.skill.id.localeCompare(b.skill.id),
    )
    .slice(0, 8)
    .map(({ skill }) => ({ id: skill.id, title: skill.current.title, version: skill.current.version }));
}
export const markdown = (skill: Pick<Skill, "id" | "current">) =>
  `---\nname: skill-${skill.id}\ndescription: ${JSON.stringify(skill.current.title)}\n---\n\n# ${skill.current.title}\n\n${skill.current.body}\n`;
