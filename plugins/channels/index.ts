/**
 * Opt-in channels through apps the owner already connected in Composio: a Telegram chat with the owner, and quiet
 * checks of Gmail and Google Calendar that hand changes to the proactive plugin. See README.md.
 */
import { createHash } from "node:crypto";
import {
  defineDoc,
  defineTask,
  type EntryId,
  type EntryRecord,
  type SubmissionId,
  type SubmissionRecord,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import { toMessage } from "../../src/history.ts";
import type { Plugin } from "../../src/plugin.ts";
import { readJson } from "../actions/json.ts";
import { clock, day, minute } from "../proactive/policy.ts";

const CALL_TIMEOUT = 45_000;
const STATUS_TIMEOUT = 10_000;
const SEND_ATTEMPTS = 3;
/** How often to see whether an awaited answer is finished. This reads local state only. */
const ANSWER_EVERY = 1_000;
/** Failed checks in a row before the owner hears about it, once. */
const DEGRADED_AFTER = 4;
/** After a quiet week Telegram may restart its numbering anywhere, so an older offset is dropped before that. */
const OFFSET_LIFETIME = 6 * day;
const SEND_FAILED = "I couldn't finish that reply. Please try again.";

const apps = {
  telegram: {
    title: "Telegram",
    toolkit: "telegram",
    about: "Chat with Zorro in a private Telegram chat. Only your account is answered.",
  },
  gmail: {
    title: "Gmail",
    toolkit: "gmail",
    about: "Look for new unread mail that Gmail marks as important.",
  },
  calendar: {
    title: "Google Calendar",
    toolkit: "googlecalendar",
    about: "Look for new, changed and cancelled events in the next seven days.",
  },
} as const;
type Name = keyof typeof apps;
type Feed = Exclude<Name, "telegram">;
const names = Object.keys(apps) as Name[];

type Channel = {
  enabled: boolean;
  enabledAt: number;
  nextAt: number;
  failures: number;
  checkedAt?: number;
  lastError?: string;
  /** The one task that may act for this channel. Any other one ends at its next wake. */
  taskId?: TaskId<null>;
};
type Reply = {
  id: SubmissionId;
  /** Parts of a long answer that were sent. */
  part: number;
  /** Tries of the current part. */
  attempts: number;
};
type Seen = { id: string; label: string; until: number };
type State = {
  channels: Record<Name, Channel>;
  telegram: { owner?: string; offset?: number; receivedAt?: number; answered?: EntryId; replies: Reply[] };
  seen: Partial<Record<Feed, Seen[]>>;
};

const off = (): Channel => ({ enabled: false, enabledAt: 0, nextAt: 0, failures: 0 });
const Channels = defineDoc<State>({
  kind: "zorro.channels",
  version: 1,
  scope: "session",
  initial: () => ({
    channels: { telegram: off(), gmail: off(), calendar: off() },
    telegram: { replies: [] },
    seen: {},
  }),
  checkpointWhen: () => true,
});

type Json = Record<string, unknown>;
type Call = (slug: string, args: Json) => Promise<unknown>;
type Item = {
  id: string;
  /** What the owner would recognize. A different label for the same id is a change. */
  label: string;
  note?: string;
  /** When it stops mattering. */
  until: number;
  /** Known only where the app says so: tells an edited item from one that merely came into view. */
  changedAt?: number;
};
/** `complete`: every current item is listed, so a missing one is gone. */
type Reading = { items: Item[]; complete: boolean };

/** One check by the task that owns a channel. */
type Job = {
  now: number;
  state: State;
  call: Call;
  entry(id: EntryId): Promise<EntryRecord | undefined>;
  /** False, with nothing written, once the owner switched the channel off or reset it. */
  commit(change: (state: State, tx: Tx) => unknown): Promise<boolean>;
};

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const words = (value: unknown, max: number) =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";

/** Throws when Composio or the app says that the call failed. */
function check(value: unknown) {
  for (let level = value; isObject(level); level = level.data ?? level.response_data)
    if (level.successful === false || level.ok === false)
      throw new Error(`The app reported an error. ${words(level.error ?? level.description, 200)}`.trim());
}

/** The object that holds the list `key`, which Composio may wrap in `data` or `response_data`. */
function listing(value: unknown, key: string) {
  check(value);
  for (let level = value; isObject(level); level = level.data ?? level.response_data) {
    const list = level[key];
    if (Array.isArray(list)) return { page: level, list: list.filter(isObject) };
  }
  throw new Error("The app returned an unexpected result.");
}

/** An unreadable list is a failure, never "nothing new". */
function parsed<T>(list: Json[], parse: (raw: Json) => T | undefined): T[] {
  const items = list.map(parse).filter((item): item is T => item !== undefined);
  if (list.length && !items.length) throw new Error("The app returned items in an unexpected form.");
  return items;
}

async function bounded<T>(work: Promise<T>, timeout: number, signal?: AbortSignal): Promise<T> {
  const limit = AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]);
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(new Error(signal?.aborted ? "Interrupted." : "The app took too long."));
  limit.addEventListener("abort", stop, { once: true });
  if (limit.aborted) stop();
  try {
    return await Promise.race([work, stopped.promise]);
  } finally {
    limit.removeEventListener("abort", stop);
  }
}

/** Messages within Telegram's limit of 4096 UTF-16 units, split at spaces where possible. */
const split = (text: string) =>
  (text.match(/[\s\S]{1,2000}(?=\s|$)|[\s\S]{1,2000}/gu) ?? []).map((part) => part.trim()).filter(Boolean);

/** The text of an update the owner wrote in their private chat with the bot since `since`. */
function ownerText({ message }: Json, owner: string | undefined, since: number): string | undefined {
  if (!owner || !isObject(message) || !isObject(message.from) || !isObject(message.chat)) return;
  const { chat, from, date } = message;
  if (chat.type !== "private" || String(chat.id) !== owner || String(from.id) !== owner) return;
  if (typeof date !== "number" || date < Math.floor(since / 1000)) return;
  const written = message.text ?? message.caption;
  if (typeof written !== "string" || !written.trim() || written.trim() === "/start") return;
  const forwarded = message.forward_origin !== undefined || message.forward_date !== undefined;
  return `${forwarded ? "(Forwarded: someone else may have written this.)\n" : ""}${written.trim()}`;
}

async function readGmail(call: Call, now: number): Promise<Reading> {
  const result = await call("GMAIL_FETCH_EMAILS", {
    query: "in:inbox is:unread is:important newer_than:2d",
    max_results: 25,
    include_payload: false,
  });
  const items = parsed(listing(result, "messages").list, (mail): Item | undefined => {
    const id = words(mail.messageId ?? mail.id, 200);
    if (!id) return;
    const sender = words(mail.sender ?? mail.from, 120) || "Unknown sender";
    const note = words(isObject(mail.preview) ? mail.preview.body : (mail.snippet ?? mail.messageText), 160);
    return {
      id,
      label: `${sender}: ${words(mail.subject, 160) || "(no subject)"}`,
      until: now + 7 * day,
      ...(note ? { note } : {}),
    };
  });
  return { items, complete: false };
}

async function readCalendar(call: Call, now: number, timezone: string): Promise<Reading> {
  const local = clock(timezone);
  const result = await call("GOOGLECALENDAR_EVENTS_LIST", {
    calendarId: "primary",
    timeMin: new Date(now).toISOString(),
    timeMax: new Date(now + 7 * day).toISOString(),
    singleEvents: true,
    showDeleted: false,
    orderBy: "startTime",
    maxResults: 250,
  });
  const { page, list } = listing(result, "items");
  const point = (value: unknown) => {
    if (!isObject(value)) return;
    const allDay = typeof value.date === "string";
    // A date starts up to 14 hours before UTC does; ending early only means that a late cancellation stays quiet.
    const at = Date.parse(String(value.dateTime ?? value.date)) - (allDay ? 14 * 60 * minute : 0);
    if (Number.isNaN(at)) return;
    const { date, time } = local(at);
    return { at, allDay, text: allDay ? String(value.date) : `${date} ${time}` };
  };
  const events = parsed(list, (event) => {
    const id = words(event.id, 1024);
    const start = point(event.start);
    const end = point(event.end);
    if (!id || !start || !end) return;
    const title = words(event.summary, 120) || "(untitled)";
    const where = words(event.location, 60);
    const changedAt = Date.parse(String(event.updated));
    return {
      id,
      title,
      start: start.at,
      until: end.at,
      timed: !start.allDay,
      label: `${title} · ${start.allDay ? "all day " : ""}${start.text} until ${end.text}${where ? ` · ${where}` : ""}`,
      ...(Number.isNaN(changedAt) ? {} : { changedAt }),
    };
  });
  const items = events.map(({ title: _title, start, timed, ...item }): Item => {
    const overlaps = events.filter(
      (other) =>
        timed && other.timed && other.id !== item.id && other.start < item.until && start < other.until,
    );
    if (!overlaps.length) return item;
    const titles = overlaps.slice(0, 2).map((other) => other.title.slice(0, 60));
    return { ...item, note: `Overlaps ${titles.join(" and ")}` };
  });
  return { items, complete: !page.nextPageToken };
}

/** What to remember now, and what changed. The first reading is remembered without reporting anything. */
export function compare(previous: readonly Seen[] | undefined, reading: Reading, since: number, now: number) {
  const current = new Map(reading.items.map((item) => [item.id, item]));
  const known = new Set(previous?.map((item) => item.id));
  const seen: Seen[] = [...current.values()].map(({ id, label, until }) => ({ id, label, until }));
  const changes: string[] = [];
  const describe = (item: Item) => `${item.label}${item.note ? `\n  ${item.note}` : ""}`;
  for (const old of previous ?? []) {
    const item = current.get(old.id);
    if (item) {
      if (item.label !== old.label) changes.push(`Changed: ${describe(item)}\n  Before: ${old.label}`);
    } else if (old.until <= now) continue;
    else if (reading.complete) changes.push(`Cancelled or moved out of the next seven days: ${old.label}`);
    else seen.push({ ...old });
  }
  if (previous)
    // The margin covers clock differences and changes the app listed late.
    for (const item of current.values())
      if (!known.has(item.id) && (item.changedAt ?? now) >= since - 10 * minute)
        changes.push(`New: ${describe(item)}`);
  return { seen, changes };
}

const plugin: Plugin = (zorro, options) => {
  const { ctx } = zorro;
  const duration = (key: string, fallback: number, unit: number) => {
    const value = Number(options[key] ?? fallback) * unit;
    if (!Number.isFinite(value) || value < 1 || value > day)
      throw new Error(`channels.${key} must be a positive duration of at most a day.`);
    return Math.ceil(value);
  };
  const telegramEvery = duration("telegramSeconds", 15, 1000);
  const feedEvery = duration("minutes", 5, minute);
  const every = (name: Name) => (name === "telegram" ? telegramEvery : feedEvery);

  /** Sends finished answers. An attempt is recorded first, so an answer is never sent without end. */
  const deliver = async (job: Job) => {
    const owner = job.state.telegram.owner!;
    let { answered } = job.state.telegram;
    const textOf = async (record: SubmissionRecord | undefined) => {
      if (record?.status === "unanswered") return record.reason === "aborted" ? "" : SEND_FAILED;
      // Messages that arrive during a run share its answer.
      if (record?.answer === undefined || record.answer === answered) return "";
      const entry = await job.entry(record.answer);
      return (entry && toMessage(entry)?.text) ?? "";
    };
    for (const reply of job.state.telegram.replies) {
      const edit = (change: (item: Reply) => void) =>
        job.commit((state) => {
          const item = state.telegram.replies.find((entry) => entry.id === reply.id);
          if (item) change(item);
        });
      const submission = await zorro.harness.submission(reply.id, ctx);
      const record = await submission?.status(ctx);
      if (record?.status === "queued" || record?.status === "placed") continue;
      const gaveUp = reply.attempts >= SEND_ATTEMPTS;
      if (gaveUp) zorro.log("channels", "gave up on sending a Telegram reply");
      const parts = gaveUp ? [] : split(await textOf(record));
      for (const [index, text] of parts.entries()) {
        if (index < reply.part) continue;
        const claimed = await edit((item) => {
          item.attempts++;
        });
        if (!claimed) return;
        check(await job.call("TELEGRAM_SEND_MESSAGE", { chat_id: owner, text }));
        await edit((item) => {
          item.part = index + 1;
          item.attempts = 0;
        });
      }
      answered = record?.answer ?? answered;
      await job.commit(({ telegram }) => {
        telegram.replies = telegram.replies.filter((item) => item.id !== reply.id);
        if (answered !== undefined) telegram.answered = answered;
      });
    }
  };

  const receive = async (job: Job) => {
    const { offset, receivedAt = 0 } = job.state.telegram;
    const from = job.now - receivedAt < OFFSET_LIFETIME ? offset : undefined;
    const result = await job.call("TELEGRAM_GET_UPDATES", {
      ...(from === undefined ? {} : { offset: from }),
      limit: 100,
      timeout: 0,
    });
    const updates = parsed(listing(result, "result").list, (update) =>
      Number.isSafeInteger(update.update_id) ? { id: update.update_id as number, update } : undefined,
    ).sort((a, b) => a.id - b.id);
    let next = from;
    for (const { id, update } of updates) {
      if (next !== undefined && id < next) continue;
      next = id + 1;
      // The message, its pending reply and the offset are stored together, so an update counts exactly once.
      const current = await job.commit(async ({ channels, telegram }, tx) => {
        const text = ownerText(update, telegram.owner, channels.telegram.enabledAt);
        if (text) {
          const submission = await zorro.main.admit(tx, {
            ...zorro.message(text, "owner"),
            whenBusy: "steer",
            requestId: `telegram:${id}`,
          });
          if (!telegram.replies.some((item) => item.id === submission))
            telegram.replies.push({ id: submission, part: 0, attempts: 0 });
        }
        telegram.offset = id + 1;
        telegram.receivedAt = job.now;
      });
      if (!current) return;
    }
  };

  const observe = async (name: Feed, job: Job) => {
    const reading = await (name === "gmail"
      ? readGmail(job.call, job.now)
      : readCalendar(job.call, job.now, zorro.config.timezone));
    await job.commit(async (state, tx) => {
      const since = state.channels[name].checkedAt ?? job.now;
      const { seen, changes } = compare(state.seen[name], reading, since, job.now);
      state.seen[name] = seen;
      if (!changes.length) return;
      const shown = changes.slice(0, 6);
      const more = changes.length - shown.length;
      // One observation per check: many changes at once still cost at most one review.
      await zorro.services.initiative!.enqueue(
        {
          id: `channel:${name}:${job.now}`,
          source: apps[name].title,
          title: `${apps[name].title}: ${changes.length === 1 ? "1 change" : `${changes.length} changes`}`,
          detail: `${shown.map((change) => change.slice(0, 640)).join("\n")}${more ? `\nAnd ${more} more.` : ""}`,
          observedAt: job.now,
          expiresAt: job.now + day,
        },
        tx,
      );
    });
  };

  /** Whether the app was checked. */
  const run = async (name: Name, job: Job): Promise<boolean> => {
    if (name === "telegram") {
      await deliver(job);
      // Awake early only to look for a finished answer.
      if (job.state.channels.telegram.nextAt > job.now) return false;
      await receive(job);
      return true;
    }
    if (!(await zorro.services.initiative?.enabled())) return false;
    await observe(name, job);
    return true;
  };

  const checkpoint = { phase: "check" } as const;
  const terminal = { status: "terminal", outcome: { status: "completed", result: null } } as const;
  const poll = defineTask<{ name: Name }, typeof checkpoint, null>({
    name: "zorro.channels.poll",
    version: 1,
    initial: () => checkpoint,
    phases: {
      check: async (task, runtime, ctx) => {
        const { name } = task.input;
        const { taskId, signal } = runtime;
        const state = await runtime.snapshot(Channels, ctx);
        if (state?.channels[name].taskId !== taskId) {
          await runtime.commit(() => terminal, ctx);
          return;
        }
        const job: Job = {
          now: runtime.now(),
          state: state as State,
          call: async (slug, args) => {
            const { composio } = zorro.services;
            if (!composio) throw new Error("The Composio plugin is off.");
            return bounded(composio.execute(slug, args), CALL_TIMEOUT, signal);
          },
          entry: (id) => runtime.entry(id, ctx),
          commit: async (change) => {
            let current = false;
            await runtime.commit(async (tx) => {
              const doc = await tx.doc(Channels);
              current = doc.channels[name].taskId === taskId;
              if (current) await change(doc, tx);
              return undefined;
            }, ctx);
            return current;
          },
        };

        let checked = false;
        let failure: string | undefined;
        try {
          checked = await run(name, job);
        } catch (error) {
          if (signal.aborted) throw error;
          failure = (error instanceof Error ? error.message : String(error)).slice(0, 300);
        }
        await runtime.commit(async (tx) => {
          const { channels, telegram } = await tx.doc(Channels);
          const channel = channels[name];
          if (channel.taskId !== taskId) return terminal;
          const now = runtime.now();
          if (failure !== undefined) {
            channel.failures++;
            channel.lastError = failure;
            channel.nextAt = now + every(name) * 2 ** Math.min(channel.failures - 1, 4);
            if (channel.failures === DEGRADED_AFTER)
              await zorro.services.initiative
                ?.enqueue(
                  {
                    id: `channel:${name}:degraded:${now}`,
                    source: "Channels",
                    title: `${apps[name].title} checks are failing`,
                    detail: `The last ${DEGRADED_AFTER} checks failed, so new activity there may be missed. Zorro keeps trying. Open /channels for the error.`,
                    requested: true,
                    observedAt: now,
                    expiresAt: now + day,
                  },
                  tx,
                )
                .catch((error) => runtime.report(error));
          } else if (checked) {
            channel.failures = 0;
            delete channel.lastError;
            // The time the reading began: what changes during a check counts for the next one.
            channel.checkedAt = job.now;
            channel.nextAt = now + every(name);
          } else if (name !== "telegram") channel.nextAt = now + every(name);
          // After a failure everything waits for the next check, so a reply does not use up its attempts at once.
          const awaiting = name === "telegram" && telegram.replies.length > 0 && !channel.failures;
          const until = awaiting ? Math.min(channel.nextAt, now + ANSWER_EVERY) : channel.nextAt;
          return { status: "sleeping", checkpoint, until };
        }, ctx);
      },
    },
    abort: (_task, runtime, ctx) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });
  const createPoll = (tx: Tx, name: Name) =>
    tx.createTask(
      poll,
      { name },
      { conversationId: zorro.main.id, ownership: { kind: "conversation" }, background: true },
    );

  const connected = async (name: Name) => {
    const { composio } = zorro.services;
    return composio ? bounded(composio.connected(apps[name].toolkit), STATUS_TIMEOUT) : false;
  };

  const status = async () => {
    const state = await zorro.harness.snapshot(Channels, ctx);
    const { initiative } = zorro.services;
    const reviewing = (await initiative?.enabled()) ?? false;
    return {
      channels: await Promise.all(
        names.map(async (name) => {
          const { enabled, checkedAt, lastError } = state?.channels[name] ?? off();
          return {
            name,
            title: apps[name].title,
            about: apps[name].about,
            enabled,
            connected: await connected(name).catch(() => false),
            paused: enabled && name !== "telegram" && !reviewing,
            ...(checkedAt === undefined ? {} : { checkedAt }),
            ...(lastError === undefined ? {} : { lastError }),
            ...(name === "telegram" ? { owner: state?.telegram.owner ?? "" } : {}),
          };
        }),
      ),
    };
  };

  const update = async (body: Json | undefined) => {
    const name = names.find((entry) => entry === body?.channel);
    if (!body || !name || typeof body.enabled !== "boolean")
      throw new Error("Expected a channel and whether it is enabled.");
    const { enabled, owner } = body as { enabled: boolean; owner?: unknown };
    if (owner !== undefined && (typeof owner !== "string" || !/^[1-9]\d{0,19}$/.test(owner)))
      throw new Error("Enter your numeric Telegram user ID.");
    const { title } = apps[name];
    if (enabled) {
      if (!zorro.services.composio) throw new Error("Turn on the Composio plugin first.");
      if (!(await connected(name))) throw new Error(`Connect ${title} in Composio first.`);
      if (name !== "telegram" && !zorro.services.initiative)
        throw new Error(`Turn on the proactive plugin to use ${title}.`);
    }
    await zorro.harness.commit(async (tx) => {
      const state = await tx.doc(Channels);
      const { telegram } = state;
      const peer = (owner as string | undefined) ?? telegram.owner;
      if (name === "telegram" && enabled && !peer) throw new Error("Enter your numeric Telegram user ID.");
      const samePeer = name !== "telegram" || peer === telegram.owner;
      if (state.channels[name].enabled === enabled && samePeer) return;
      // Switching starts afresh: earlier messages, unsent replies and known items no longer count.
      const now = Date.now();
      if (name === "telegram") {
        telegram.replies = [];
        if (peer) telegram.owner = peer;
      } else {
        delete state.seen[name];
        await zorro.services.initiative?.withdraw(`channel:${name}:`, tx);
      }
      state.channels[name] = {
        ...off(),
        enabled,
        enabledAt: now,
        nextAt: now,
        ...(enabled ? { taskId: await createPoll(tx, name) } : {}),
      };
    }, ctx);
    return status();
  };

  const respond = async (work: () => Promise<unknown>) => {
    try {
      return Response.json(await work());
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause);
      return Response.json({ error }, { status: 400 });
    }
  };

  return {
    extension: { tasks: [poll] },
    routes: {
      "GET /channels": () =>
        new Response(PAGE, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": PAGE_POLICY,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
        }),
      "GET /api/channels": () => respond(status),
      "POST /api/channels": (request) => respond(async () => update(await readJson(request, 4_096))),
    },
    // Recover a poll that ended without the owner switching its channel off.
    start: () =>
      zorro.harness.commit(async (tx) => {
        const { channels } = await tx.doc(Channels);
        const active = names.filter((name) => channels[name].enabled);
        const tasks = await Promise.all(
          active.map((name) => {
            const id = channels[name].taskId;
            return id === undefined ? undefined : tx.task(id);
          }),
        );
        for (const [index, name] of active.entries()) {
          const task = tasks[index];
          if (!task || task.state.status === "terminal") channels[name].taskId = await createPoll(tx, name);
        }
      }, ctx),
  };
};
export default plugin;

const SCRIPT = `
const $ = (selector) => document.querySelector(selector);
const node = (parent, tag, text) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  parent.append(element);
  return element;
};
async function api(path, body) {
  const response = await fetch(path, body === undefined ? { cache: "no-store" } : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch {}
  if (!response.ok) throw new Error((data && data.error) || text.slice(0, 250) || "Request failed.");
  return data;
}
function card(root, title, about, on, usable, save) {
  const block = node(root, "article");
  const head = node(block, "header");
  node(head, "h2", title);
  const button = node(head, "button", on ? "On" : "Off");
  button.type = "button";
  button.setAttribute("role", "switch");
  button.setAttribute("aria-checked", String(on));
  button.setAttribute("aria-label", title);
  button.disabled = !usable;
  button.onclick = async () => {
    button.disabled = true;
    $("#status").textContent = "Saving…";
    try { await save(!on); await load(); }
    catch (error) { $("#status").textContent = error.message; button.disabled = false; }
  };
  node(block, "p", about);
  return block;
}
async function load() {
  const [{ channels }, notify] = await Promise.all([api("/api/channels"), api("/notify").catch(() => null)]);
  const root = document.createDocumentFragment();
  for (const channel of channels) {
    let input;
    const block = card(root, channel.title, channel.about, channel.enabled, channel.enabled || channel.connected,
      (enabled) => api("/api/channels", {
        channel: channel.name, enabled, ...(enabled && input ? { owner: input.value.trim() } : {}),
      }));
    if (channel.name === "telegram") {
      const label = node(block, "label", "Your numeric Telegram user ID");
      input = node(label, "input");
      input.inputMode = "numeric";
      input.autocomplete = "off";
      input.value = channel.owner;
      input.disabled = channel.enabled;
    }
    const facts = [channel.connected ? "Connected in Composio" : "Not connected in Composio"];
    if (channel.paused) facts.push("Paused with proactive reviews");
    if (channel.checkedAt) facts.push("Last check " + new Date(channel.checkedAt).toLocaleString());
    node(block, "small", facts.join(" · "));
    if (channel.lastError) node(block, "p", channel.lastError).className = "error";
  }
  if (notify && notify.configured) {
    const block = card(root, "Approval alerts", "Send a phone alert through ntfy when an action waits for your approval.",
      Boolean(notify.approvals), true, (approvals) => api("/notify", { approvals }));
    if (notify.lastError) node(block, "p", notify.lastError).className = "error";
  }
  $("section").replaceChildren(root);
  $("#status").textContent = "";
}
load().catch((error) => { $("#status").textContent = error.message; });
`;

const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<link rel="icon" href="/mark.svg">
<title>Channels · Zorro</title>
<style>
:root{color-scheme:light dark;--bg:light-dark(#faf8f4,#191816);--paper:light-dark(#fffefa,#23211f);--fg:light-dark(#28241e,#eeeae4);--dim:light-dark(#716b62,#beb5a9);--line:light-dark(#ded9d0,#403d37);--accent:light-dark(#a3381c,#ff987a);--tint:light-dark(#f3e4dc,#462e26)}
*{box-sizing:border-box}
body{margin:0 auto;padding:clamp(20px,5vw,64px) 16px;max-width:720px;background:var(--bg);color:var(--fg);font:16px/1.55 system-ui,sans-serif}
nav a{color:var(--accent);text-decoration:none;margin-right:18px}
h1{font:normal clamp(34px,6vw,50px)/1.1 Georgia,serif;letter-spacing:-1.5px;margin:22px 0 10px}
h2{margin:0;font-size:19px}
p{margin:10px 0;overflow-wrap:anywhere}
small,label,.intro{color:var(--dim);font-size:14px}
article{background:var(--paper);border:1px solid var(--line);border-radius:17px;padding:20px;margin:16px 0}
header{display:flex;justify-content:space-between;align-items:center;gap:14px}
button,input{font:inherit;color:inherit;border:1px solid var(--line);border-radius:10px;background:var(--bg);padding:9px 14px}
button{cursor:pointer;min-width:68px;min-height:44px}
button[aria-checked=true]{background:var(--tint);color:var(--accent);font-weight:600}
button:disabled,input:disabled{opacity:.55;cursor:default}
label{display:block;margin:12px 0}
input{display:block;width:100%;margin-top:4px}
#status,.error{color:var(--accent)}
</style>
<nav><a href="/">← Zorro chat</a><a href="/desk#settings">Settings</a></nav>
<h1>Channels</h1>
<p class="intro">Everything here is off until you turn it on, and uses only the accounts you connected in Composio.</p>
<div id="status" role="status">Loading…</div>
<main><section></section></main>
<script>${SCRIPT}</script>
</html>
`;

const PAGE_POLICY = [
  "default-src 'none'",
  `script-src 'sha256-${createHash("sha256").update(SCRIPT).digest("base64")}'`,
  "style-src 'unsafe-inline'",
  "img-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");
