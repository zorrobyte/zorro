/** Hands what changed in Gmail or Google Calendar to the proactive plugin, and takes back what no longer holds. */
import type { Zorro } from "../../src/plugin.ts";
import { clock, day, minute } from "../proactive/policy.ts";
import { readCalendar } from "./calendar.ts";
import { diff, type Reading } from "./compare.ts";
import { readGmail } from "./gmail.ts";
import type { Call } from "./results.ts";
import { apps, type Feed, type Job } from "./state.ts";

const readers: Record<Feed, (call: Call, now: number, timezone: string) => Promise<Reading>> = {
  gmail: readGmail,
  calendar: readCalendar,
};
/** Changes that one observation describes. */
const SHOWN = 6;
const KEPT_NOTICES = 50;

export async function observe(zorro: Zorro, name: Feed, job: Job) {
  const { now } = job;
  const { timezone } = zorro.config;
  const reading = await readers[name](job.call, now, timezone);
  await job.commit(async (state, tx) => {
    const initiative = zorro.services.initiative!;
    const channel = state.channels[name];
    // A cut-off list may have hidden a change, so the next one still looks back to the last whole list.
    const since = channel.syncedAt ?? channel.checkedAt ?? channel.enabledAt;
    const notices = (state.notices ?? []).filter(({ until }) => until > now);
    const told = new Set(name === "calendar" ? notices.flatMap(({ notes }) => notes) : []);
    const { seen, changes, outdated } = diff(state.seen[name], reading, since, now, told);
    state.seen[name] = seen;
    if (name === "calendar") {
      channel.syncedAt = reading.complete ? now : since;
      const wrong = notices.filter(({ about }) => about.every((key) => outdated.has(key)));
      for (const { id } of wrong) await initiative.withdraw(id, tx);
      state.notices = notices.filter((notice) => !wrong.includes(notice)).slice(-KEPT_NOTICES);
    }
    if (!changes.length) return;

    const id = `channel:${name}:${now}`;
    const { title } = apps[name];
    const lines = changes.slice(0, SHOWN).map(({ text }) => text.slice(0, 640).toWellFormed());
    if (changes.length > SHOWN) lines.push(`And ${changes.length - SHOWN} more.`);
    if (name === "calendar") {
      const { date, time } = clock(timezone)(now);
      const part = reading.complete ? "" : " Only part of it could be read.";
      lines.push(`Calendar as of ${date} ${time} (${timezone}).${part}`);
    }
    // Once everything it is about is over, nobody needs to hear of it.
    const over = Math.max(...changes.map(({ until }) => until));
    const expiresAt = Math.max(now + 15 * minute, Math.min(now + day, over));
    // One observation per check: many changes at once still cost at most one review.
    await initiative.enqueue(
      {
        id,
        source: title,
        title: `${title}: ${changes.length === 1 ? "1 change" : `${changes.length} changes`}`,
        detail: lines.join("\n"),
        observedAt: now,
        expiresAt,
      },
      tx,
    );
    if (name === "calendar")
      state.notices!.push({
        id,
        until: expiresAt,
        about: changes.flatMap(({ about }) => about),
        notes: changes.flatMap(({ notes }) => notes),
      });
  });
}
