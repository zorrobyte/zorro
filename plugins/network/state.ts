/**
 * Who the owner is connected to and what they share, with every change that can happen to it. Each change runs inside
 * one commit, so a refusal leaves everything as it was.
 *
 * A connection takes three codes. The inviter reads out the first, the other side answers with the second, and the
 * inviter ends with the third. A side only sees its next code after entering the one before it, so hearing a code
 * proves that the other side has checked. Only then can anything be shared.
 */
import { defineDoc } from "@earendil-works/pi-durable";
import {
  codesFor,
  fingerprint,
  introduction,
  isId,
  type Keys,
  MAX_NAME,
  newId,
  newKeys,
  open,
  type Package,
  type Peer,
  pack,
  sameCode,
  seal,
  unpack,
} from "./package.ts";
import { block, choice, line, Refusal } from "./text.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const INVITE_HOURS = [1, 24, 72, 168] as const;
export const SHARE_DAYS = [1, 7, 30, 90] as const;
/** What the receiver may do with an item. */
export const USES = ["read", "assist", "pass-on"] as const;
export const MAX_ATTEMPTS = 5;
export const MAX_CONTENT = 10_000;
const MAX_TITLE = 120;
const MAX_NOTE = 200;
const MAX_LINKS = 500;
const MAX_OPEN_ITEMS = 100;
const MAX_ITEMS = 1000;
const MAX_LOG = 200;
/** Closed records stay this long. It is longer than any package lives, so none can be used twice. */
const KEEP = 91 * DAY;
/** How far the other side's clock may be ahead. */
const SKEW = DAY;

export type Link = {
  id: string;
  role: "inviter" | "responder";
  /** `invited`: waiting for a reply. `received`: waiting for the owner. `checking`: exchanging codes. */
  status: "invited" | "received" | "checking" | "connected" | "closed";
  /** The name the other side gives itself. Empty until it is known. */
  name: string;
  /** Only for the owner. Never part of a package. */
  note: string;
  /** The name the owner chose to show. */
  shownAs: string;
  createdAt: number;
  updatedAt: number;
  /** Until when the invitation can be used and the codes exchanged. */
  expiresAt: number;
  attempts: number;
  /** Codes of the other side entered correctly. */
  heard: number;
  keys?: Keys;
  peer?: Peer;
  codes?: string[];
  /** What the owner has to hand over: the invitation, the reply, or in the end the notice that it is over. */
  package?: string;
  reason?: string;
};

export type Item = {
  id: string;
  link: string;
  direction: "out" | "in";
  /** Outgoing: `draft`, then `approved`. Incoming: `offered`, then `accepted`. */
  status: "draft" | "approved" | "offered" | "accepted" | "closed";
  title: string;
  content: string;
  use: (typeof USES)[number];
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  package?: string;
  reason?: string;
};

export type State = {
  links: Record<string, Link>;
  items: Record<string, Item>;
  log: { at: number; text: string }[];
};

export const Network = defineDoc<State>({
  kind: "zorro.network",
  version: 1,
  scope: "session",
  initial: () => ({ links: {}, items: {}, log: [] }),
  checkpointWhen: () => true,
});

export type Input = Record<string, unknown>;
export type Done = { message: string; id?: string };
/** A refusal that is returned instead of thrown is kept, as a wrong code must be. */
export type Change = (state: State, input: Input, now: number) => Done | Refusal;

// ---- Helpers ----

const nameOf = (link: Link) => link.name || link.note || "someone";

function record(state: State, now: number, text: string) {
  state.log.push({ at: now, text });
  if (state.log.length > MAX_LOG) state.log.splice(0, state.log.length - MAX_LOG);
}

function find<T extends { status: string }>(
  records: Record<string, T>,
  id: unknown,
  statuses: readonly T["status"][],
): T {
  const found = isId(id) && Object.hasOwn(records, id) ? records[id] : undefined;
  if (!found || !statuses.includes(found.status))
    throw new Refusal("That is no longer open. The page shows what is left.", 409);
  return found;
}

/** Both sides' keys, which every connected link has. */
function secrets(link: Link): { keys: Keys; peer: Peer } {
  if (!link.keys || !link.peer) throw new Refusal("This connection is no longer active.", 409);
  return { keys: link.keys, peer: link.peer };
}

function closeItem(item: Item, reason: string, now: number) {
  item.status = "closed";
  item.reason = reason;
  item.updatedAt = now;
  item.content = "";
  delete item.package;
}

/** Ends a connection at any stage and forgets its keys, so nothing can be made or read with it again. */
function closeLink(state: State, link: Link, reason: string, now: number, byThem = false) {
  link.status = "closed";
  link.reason = reason;
  link.updatedAt = now;
  delete link.keys;
  delete link.peer;
  delete link.codes;
  delete link.package;
  // What the owner accepted earlier stays, unless the other side ended it.
  for (const item of Object.values(state.items))
    if (item.link === link.id && item.status !== "closed" && (byThem || item.status !== "accepted"))
      closeItem(item, "connection ended", now);
}

// ---- Time ----

const lapsed = (each: Link | Item, now: number) =>
  each.status !== "closed" && each.status !== "connected" && each.expiresAt <= now;
const stale = (each: Link | Item, now: number) =>
  each.status === "closed" && Math.max(each.updatedAt, each.expiresAt) + KEEP <= now;
const codesOver = (link: Link, now: number) =>
  link.status === "connected" && link.codes !== undefined && link.expiresAt <= now;
const noticeOver = (item: Item, now: number) =>
  item.status === "closed" && item.package !== undefined && item.expiresAt <= now;

/** Whether `sweep` has something to do, so that looking at the page does not write. */
export const isDue = (state: State, now: number) =>
  Object.values(state.links).some((link) => lapsed(link, now) || stale(link, now) || codesOver(link, now)) ||
  Object.values(state.items).some((item) => lapsed(item, now) || stale(item, now) || noticeOver(item, now));

export function sweep(state: State, now: number) {
  for (const link of Object.values(state.links)) {
    if (lapsed(link, now)) {
      record(state, now, `The invitation with ${nameOf(link)} expired.`);
      closeLink(state, link, "expired", now);
    } else if (stale(link, now)) delete state.links[link.id];
    else if (codesOver(link, now)) delete link.codes;
  }
  for (const item of Object.values(state.items)) {
    if (lapsed(item, now)) {
      record(state, now, `“${item.title}” expired.`);
      closeItem(item, "expired", now);
    } else if (stale(item, now)) delete state.items[item.id];
    else if (noticeOver(item, now)) delete item.package;
  }
}

// ---- Connecting ----

function addLink(state: State, link: Link) {
  if (Object.keys(state.links).length >= MAX_LINKS)
    throw new Refusal("There are too many connections. Old ones are removed after three months.", 409);
  state.links[link.id] = link;
}

export const invite: Change = (state, input, now) => {
  const shownAs = line(input.name, "the name to show", MAX_NAME);
  const note = line(input.note, "the private note", MAX_NOTE, true);
  const expiresAt = now + choice(input.hours, INVITE_HOURS, "how long the invitation lasts") * HOUR;
  const id = newId();
  const keys = newKeys();
  addLink(state, {
    id,
    role: "inviter",
    status: "invited",
    name: "",
    note,
    shownAs,
    createdAt: now,
    updatedAt: now,
    expiresAt,
    attempts: 0,
    heard: 0,
    keys,
    package: pack("invite", { id, name: shownAs, sign: keys.sign, box: keys.box, expiresAt }, keys),
  });
  record(state, now, `You made an invitation${note ? ` for ${note}` : ""}.`);
  return { message: "Invitation ready. Send it to one person yourself.", id };
};

/** An end in the future, though not further than a package can last. */
function endOf(value: unknown, now: number, longest: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value > now + longest + SKEW)
    throw new Refusal("The dates in this package are not possible. Check the clocks on both sides.");
  if (value <= now) throw new Refusal("This package has expired. Ask for a new one.");
  return value;
}

function receiveInvite(state: State, found: Package, now: number): Done {
  if (Object.hasOwn(state.links, found.id))
    throw new Refusal(
      state.links[found.id]!.role === "inviter"
        ? "This is your own invitation. Send it to the person you want to connect with."
        : "This invitation was already used here.",
      409,
    );
  const { name, peer } = introduction(found);
  const expiresAt = endOf(found.payload.expiresAt, now, Math.max(...INVITE_HOURS) * HOUR);
  addLink(state, {
    id: found.id,
    role: "responder",
    status: "received",
    name,
    note: "",
    shownAs: "",
    createdAt: now,
    updatedAt: now,
    expiresAt,
    attempts: 0,
    heard: 0,
    peer,
    package: found.text,
  });
  record(state, now, `You imported an invitation from someone calling themselves ${name}.`);
  return { message: "Invitation imported. Nothing is accepted yet.", id: found.id };
}

export const accept: Change = (state, input, now) => {
  const link = find(state.links, input.id, ["received"]);
  const shownAs = line(input.name, "the name to show", MAX_NAME);
  const note = line(input.note, "the private note", MAX_NOTE, true);
  const keys = newKeys();
  const received = link.package!;
  const reply = pack(
    "reply",
    { id: link.id, name: shownAs, sign: keys.sign, box: keys.box, invite: fingerprint(received) },
    keys,
  );
  link.codes = codesFor(keys, link.peer!, received, reply);
  link.keys = keys;
  link.package = reply;
  link.shownAs = shownAs;
  link.note = note;
  link.status = "checking";
  link.updatedAt = now;
  record(state, now, `You accepted the invitation from ${link.name}.`);
  return { message: "Reply ready. Send it back, then compare codes.", id: link.id };
};

function receiveReply(state: State, found: Package, now: number): Done {
  const link = Object.hasOwn(state.links, found.id) ? state.links[found.id]! : undefined;
  if (link?.role !== "inviter") throw new Refusal("This reply does not belong to an invitation from here.");
  if (link.status !== "invited")
    throw new Refusal("That invitation was already used, cancelled or has expired. It works only once.", 409);
  const { name, peer } = introduction(found);
  if (found.payload.invite !== fingerprint(link.package!))
    throw new Refusal("This reply answers a different copy of the invitation. Do not use it.");
  link.codes = codesFor(link.keys!, peer, link.package!, found.text);
  link.peer = { ...peer };
  link.name = name;
  link.status = "checking";
  link.updatedAt = now;
  delete link.package;
  record(state, now, `Someone calling themselves ${name} replied to your invitation.`);
  return { message: "Reply imported. Now compare codes.", id: link.id };
}

/** Which code the owner has to enter next, and which one to read out. */
function step(link: Link): { say?: string; expect?: string } {
  const [first, second, last] = link.codes ?? [];
  if (link.role === "inviter")
    return link.status === "checking"
      ? { say: first, expect: second }
      : { say: link.status === "connected" ? last : undefined };
  if (link.status !== "checking") return {};
  return link.heard ? { say: second, expect: last } : { expect: first };
}

export const confirm: Change = (state, input, now) => {
  const link = find(state.links, input.id, ["checking"]);
  const { expect } = step(link);
  if (!expect || !sameCode(input.code, expect)) {
    link.attempts += 1;
    link.updatedAt = now;
    if (link.attempts < MAX_ATTEMPTS)
      return new Refusal(
        `That code does not match. Check it once more, and stop if they read out something else. Attempts left: ${MAX_ATTEMPTS - link.attempts}.`,
      );
    record(state, now, `The connection with ${nameOf(link)} was stopped after too many wrong codes.`);
    closeLink(state, link, "too many wrong codes", now);
    return new Refusal("Too many wrong codes, so this connection was stopped. Start with a new invitation.");
  }
  link.heard += 1;
  link.updatedAt = now;
  if (link.role === "responder" && link.heard === 1)
    return { message: "That matches. Now read them your code.", id: link.id };
  link.status = "connected";
  delete link.package;
  // The inviter still has to read out the last code.
  if (link.role === "responder") delete link.codes;
  record(state, now, `You are connected with ${nameOf(link)}.`);
  return { message: `Connected with ${nameOf(link)}.`, id: link.id };
};

const ENDINGS = {
  invited: ["cancelled", "You cancelled the invitation for"],
  received: ["rejected", "You rejected the invitation from"],
  checking: ["cancelled", "You cancelled connecting with"],
  connected: ["revoked", "You revoked the connection with"],
} as const;

/** Cancels, rejects or revokes, depending on how far the connection got. */
export const endLink: Change = (state, input, now) => {
  const link = find(state.links, input.id, ["invited", "received", "checking", "connected"]);
  const [reason, words] = ENDINGS[link.status as keyof typeof ENDINGS];
  let notice: string | undefined;
  if (link.status === "connected") {
    const { keys, peer } = secrets(link);
    notice = seal("notice", link.id, keys, peer, { action: "disconnect" });
  }
  closeLink(state, link, reason, now);
  if (notice) link.package = notice;
  record(state, now, `${words} ${nameOf(link)}.`);
  return {
    message: notice
      ? "Revoked here. They only find out if you send them the notice."
      : `The invitation is ${reason}.`,
    id: link.id,
  };
};

// ---- Sharing ----

function addItem(state: State, item: Item) {
  const items = Object.values(state.items);
  if (
    items.length >= MAX_ITEMS ||
    (item.status !== "closed" && items.filter(({ status }) => status !== "closed").length >= MAX_OPEN_ITEMS)
  )
    throw new Refusal("There are too many shared items. Remove some first.", 409);
  state.items[item.id] = item;
}

/** Writes down what would be shared, with whom and for what. No package exists until the owner approves it. */
export const draft: Change = (state, input, now) => {
  const link = find(state.links, input.id, ["connected"]);
  const item: Item = {
    id: newId(),
    link: link.id,
    direction: "out",
    status: "draft",
    title: line(input.title, "a title", MAX_TITLE),
    content: block(input.content, "the text to share", MAX_CONTENT),
    use: choice(input.use, USES, "what they may do with it"),
    createdAt: now,
    updatedAt: now,
    expiresAt: now + choice(input.days, SHARE_DAYS, "how long it lasts") * DAY,
  };
  addItem(state, item);
  record(state, now, `You drafted “${item.title}” for ${nameOf(link)}.`);
  return { message: "Drafted. Check it, then approve it.", id: item.id };
};

/** Approves one draft. A draft cannot be edited, so this is exactly what the owner saw. */
export const approve: Change = (state, input, now) => {
  const item = find(state.items, input.id, ["draft"]);
  const link = find(state.links, item.link, ["connected"]);
  const { keys, peer } = secrets(link);
  const { id, title, content, use, expiresAt } = item;
  item.package = seal("share", link.id, keys, peer, { id, title, content, use, expiresAt });
  item.status = "approved";
  item.updatedAt = now;
  record(state, now, `You approved “${title}” for ${nameOf(link)}.`);
  return { message: "Approved. Send them the package yourself.", id };
};

export const acceptItem: Change = (state, input, now) => {
  const item = find(state.items, input.id, ["offered"]);
  item.status = "accepted";
  item.updatedAt = now;
  record(state, now, `You accepted “${item.title}”.`);
  return { message: "Accepted.", id: item.id };
};

const ITEM_ENDINGS = {
  draft: "cancelled",
  approved: "revoked",
  offered: "rejected",
  accepted: "removed",
} as const;

export const endItem: Change = (state, input, now) => {
  const item = find(state.items, input.id, ["draft", "approved", "offered", "accepted"]);
  const reason = ITEM_ENDINGS[item.status as keyof typeof ITEM_ENDINGS];
  let notice: string | undefined;
  if (item.status === "approved") {
    const { keys, peer } = secrets(find(state.links, item.link, ["connected"]));
    notice = seal("notice", item.link, keys, peer, {
      action: "revoke",
      item: item.id,
      expiresAt: item.expiresAt,
    });
  }
  closeItem(item, reason, now);
  if (notice) item.package = notice;
  record(state, now, `“${item.title}” was ${reason}.`);
  return {
    message: notice
      ? "Revoked here. Send them the notice too. Copies they made cannot be recalled."
      : `The item is ${reason}.`,
    id: item.id,
  };
};

function receiveSealed(state: State, found: Package, now: number): Done {
  const link = Object.hasOwn(state.links, found.id) ? state.links[found.id]! : undefined;
  if (link?.status !== "connected")
    throw new Refusal("This package is not from anyone you are connected with.");
  const { keys, peer } = secrets(link);
  const content = open(found, keys, peer);
  const from = nameOf(link);
  let done: Done;

  if (found.type === "notice" && content.action === "disconnect") {
    closeLink(state, link, "ended by them", now, true);
    record(state, now, `${from} ended the connection.`);
    return { message: `${from} ended the connection. What they shared was removed.`, id: link.id };
  }

  const id = found.type === "notice" ? content.item : content.id;
  if (!isId(id)) throw new Refusal("This package is not complete.");
  const expiresAt = endOf(content.expiresAt, now, Math.max(...SHARE_DAYS) * DAY);
  const known = Object.hasOwn(state.items, id) ? state.items[id]! : undefined;
  const incoming = { id, link: link.id, direction: "in", createdAt: now, updatedAt: now, expiresAt } as const;

  if (found.type === "share") {
    if (known) throw new Refusal("This item was already imported or withdrawn.", 409);
    const title = line(content.title, "a title", MAX_TITLE);
    addItem(state, {
      ...incoming,
      status: "offered",
      title,
      content: block(content.content, "the shared text", MAX_CONTENT),
      use: choice(content.use, USES, "a use this version knows"),
    });
    record(state, now, `${from} offered “${title}”.`);
    done = { message: `${from} offers “${title}”. Accept or reject it.`, id };
  } else if (content.action === "revoke") {
    if (known && (known.link !== link.id || known.direction !== "in"))
      throw new Refusal("This notice is about something else.");
    // A notice can arrive before the item. Remembering it keeps the item out.
    if (!known)
      addItem(state, {
        ...incoming,
        status: "closed",
        reason: "withdrawn",
        title: "An item",
        content: "",
        use: "read",
      });
    else if (known.status !== "closed") closeItem(known, "withdrawn", now);
    record(state, now, `${from} withdrew ${known ? `“${known.title}”` : "an item"}.`);
    done = { message: `${from} withdrew this item, so it was removed here.`, id };
  } else throw new Refusal("This notice needs a newer version.");
  // A package from them proves that they are connected as well, so the last code is no longer needed.
  delete link.codes;
  return done;
}

/** Takes in any package the owner pastes. */
export const receive: Change = (state, input, now) => {
  const found = unpack(input.package);
  if (found.type === "invite") return receiveInvite(state, found, now);
  if (found.type === "reply") return receiveReply(state, found, now);
  return receiveSealed(state, found, now);
};

/** Puts away a notice the owner has handed over, or does not want to. */
export const dismiss: Change = (state, input) => {
  const records: Record<string, Link | Item> =
    isId(input.id) && Object.hasOwn(state.links, input.id) ? state.links : state.items;
  delete find(records, input.id, ["closed"]).package;
  return { message: "Done." };
};

// ---- What the page shows ----

/** Never contains keys, or a code before it may be read out. */
export function view(state: State, query: string) {
  const showLink = (link: Link) => {
    const { say, expect } = step(link);
    return {
      id: link.id,
      status: link.status,
      role: link.role,
      name: link.name,
      note: link.note,
      shownAs: link.shownAs,
      expiresAt: link.expiresAt,
      updatedAt: link.updatedAt,
      heard: link.heard,
      say,
      enter: expect !== undefined,
      // An imported invitation is not something to hand on.
      package: link.status === "received" ? undefined : link.package,
    };
  };
  const showItem = (item: Item) => {
    const link = state.links[item.link];
    const { id, status, direction, title, content, use, expiresAt } = item;
    return {
      id,
      status,
      direction,
      title,
      content,
      use,
      expiresAt,
      package: item.package,
      with: link ? nameOf(link) : "someone",
    };
  };
  const words = query.normalize("NFC").toLowerCase().split(/\s+/).filter(Boolean);
  const links = Object.values(state.links).sort((a, b) => a.createdAt - b.createdAt);
  const items = Object.values(state.items).sort((a, b) => a.createdAt - b.createdAt);
  const connected = links.filter(({ status }) => status === "connected");
  const connecting = links.filter(({ status }) => status !== "connected" && status !== "closed");
  const over = links.filter((link) => link.status === "closed" && link.package);
  const itemsIn = (...statuses: Item["status"][]) =>
    items.filter(({ status }) => statuses.includes(status)).map(showItem);
  const revoked = itemsIn("closed").filter((item) => item.package);
  return {
    total: connected.length,
    contacts: connected
      .filter(({ name, note }) => {
        const text = `${name}\n${note}`.toLowerCase();
        return words.every((word) => text.includes(word));
      })
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(showLink),
    connecting: connecting.map(showLink),
    waiting: itemsIn("draft", "offered"),
    shared: itemsIn("approved"),
    received: itemsIn("accepted"),
    notices: [
      ...over.map((link) => ({
        id: link.id,
        about: "The connection is over",
        with: nameOf(link),
        package: link.package,
      })),
      ...revoked.map((item) => ({
        id: item.id,
        about: `“${item.title}” is revoked`,
        with: item.with,
        package: item.package,
      })),
    ],
    history: state.log.toReversed(),
  };
}
export type View = ReturnType<typeof view>;
