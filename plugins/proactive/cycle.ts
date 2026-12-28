/**
 * The durable task that sends what waits and starts private reviews. Every step that others can see is one commit
 * together with the note that it was done, so after a restart nothing is sent twice.
 */
import {
  type AgentChange,
  defineExtension,
  defineTask,
  defineTool,
  type EntryId,
  LiveDoc,
  ResetEntry,
  type SubmissionId,
  SubmissionSettled,
} from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { history } from "../../src/history.ts";
import { say, type Zorro } from "../../src/plugin.ts";
import { Goals, viewGoals } from "../goals/model.ts";
import { syncChat } from "./chat.ts";
import { Commitments } from "./commitments.ts";
import { cooldownMinutes, Feedback, nudgeFrom, preference, remember } from "./feedback.ts";
import { copiesSource, goalProblem } from "./guards.ts";
import type { Pace } from "./pace.ts";
import { categoryOf, type InitiativeEvent, minute } from "./policy.ts";
import { REVIEWER, reviewMessage } from "./review.ts";
import { decide, Proactive, reconsider } from "./state.ts";
import {
  choose,
  gather,
  mayReview,
  openTurn,
  sentToday,
  signatureOf,
  stillChosen,
  takeProposal,
  tidy,
} from "./turn.ts";

type Checkpoint = { phase: "wait" } | { phase: "think" } | { phase: "finish"; id: SubmissionId };

/** Ways a review can end that say nothing about its opportunities. "lost" is a review that is no longer stored. */
const BROKEN_OFF = ["model_error", "interrupted", "restart_limit", "lost"];
const RETRY_AFTER = 15 * minute;

export function createCycle(zorro: Zorro, pace: Pace, { poll, every }: { poll: number; every?: number }) {
  const { owner } = zorro.config;

  /** The message as an entry of the owner chat. The request id makes a second one with the same id impossible. */
  const entryFor = (id: string, text: string, event: InitiativeEvent, at: number) => ({
    type: "write" as const,
    requestId: `initiative:${id}`,
    entry: {
      kind: "zorro.nudge",
      data: {
        text,
        at,
        source: event.source,
        category: categoryOf(event),
        observedAt: event.observedAt ?? at,
        initiativeId: event.id,
      },
      model: [
        {
          role: "user" as const,
          content: `[${zorro.now()}] (You wrote to ${owner} on your own: "${text}")`,
          timestamp: at,
        },
      ],
    },
  });

  const cycle = defineTask<null, Checkpoint, null>({
    name: "zorro.proactive.cycle",
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      wait: (_task, runtime, ctx) =>
        runtime.commit(() => ({ status: "running", checkpoint: { phase: "think" } }), ctx),

      think: async (_task, runtime, ctx) => {
        const { main } = zorro;
        const snapshot = await runtime.snapshot(Proactive, ctx);
        if (snapshot?.submissionId !== undefined) {
          const id = snapshot.submissionId;
          await runtime.commit(() => ({ status: "running", checkpoint: { phase: "finish", id } }), ctx);
          return;
        }
        const now = runtime.now();
        const next = { status: "sleeping", until: now + poll, checkpoint: { phase: "think" } } as const;
        const mainHandle = await runtime.conversation(main.id, ctx);
        if (!mainHandle) throw new Error("Missing owner conversation.");
        try {
          // What the owner thinks of earlier messages can wait. Notices they asked for cannot.
          await syncChat(zorro, now).catch((error) => {
            if (runtime.signal.aborted) throw error;
            runtime.report(error);
          });
          const capturedHead = (await main.entries({}, 1, undefined, ctx)).items[0]?.id ?? null;
          const chat = await history(main, ctx, 30);
          const lastOwner = chat.findLast((message) => message.role === "owner");
          let selected: InitiativeEvent[] = [];
          let selectedHead: EntryId | null = null;
          let selectedSettings = pace.settingsOf(undefined);

          await runtime.commit(async (tx) => {
            selected = [];
            const state = await tx.doc(Proactive);
            const feedback = await tx.doc(Feedback);
            const turn = openTurn(state, feedback, pace, now);
            const { settings } = turn;
            tidy(turn);

            const live = await tx.doc(LiveDoc, main.id);
            const head = (await tx.latestEntryId(main.id)) ?? null;
            if (live.run) return next;

            const asked = state.queue?.find((event) => event.requested);
            if (asked) {
              const event = { ...asked };
              const text = `${event.title}\n\n${event.detail}\n\nSource: ${event.source}`;
              const submissionId = await mainHandle.admit(tx, entryFor(event.id, text, event, now));
              remember(feedback, nudgeFrom(event, { text, sentAt: now, submissionId }));
              state.queue = state.queue!.filter(({ id }) => id !== event.id);
              decide(state, event, now, "sent");
              return next;
            }

            if (state.proposal) {
              const goals = viewGoals((await tx.doc(Goals)).goals);
              const proposal = takeProposal(turn, head, goals);
              if (proposal) {
                const { text } = proposal;
                const [event, ...others] = proposal.events;
                const liking = preference(feedback.nudges, categoryOf(event!), now);
                const pacing = {
                  number: sentToday(turn) + 1,
                  dailyLimit: settings.dailyLimit,
                  considered: proposal.events.length,
                  cooldownMinutes: cooldownMinutes(liking, settings),
                  preference: liking,
                };
                const submissionId = await mainHandle.admit(tx, entryFor(proposal.id, text, event!, now));
                remember(feedback, nudgeFrom(event!, { text, sentAt: now, submissionId, pacing }));
                state.sent!.push({ at: now, text: signatureOf(text) });
                decide(state, event!, now, "sent");
                for (const other of others) decide(state, other, now, "not selected");
                return next;
              }
            }
            if (!mayReview(turn)) return next;

            const commitments = Object.values((await tx.doc(Commitments)).items);
            gather(turn, { lastOwner, every, commitments });
            // The chat went on since it was read above.
            if (capturedHead !== head) return next;
            selected = choose(turn);
            if (!selected.length) {
              const until = state.nextAt > now ? Math.min(next.until, state.nextAt) : next.until;
              return { ...next, until };
            }
            selectedHead = head;
            selectedSettings = settings;
            return undefined;
          }, ctx);
          if (!selected.length) return;

          const agent = await runtime.agent(ctx);
          const web = runtime.registry.extension("web");
          const mindAgent: AgentChange = {
            model: agent.model,
            thinkingLevel: agent.thinkingLevel,
            instructions: REVIEWER,
            extensions: web ? [voice, web] : [voice],
            tools: [
              ...(voice.tools ?? []),
              ...(web?.tools ?? []).filter((tool) => tool.name === "web_read" || tool.name === "web_search"),
            ],
            maxTurns: 6,
          };
          const mind = await zorro.conversation("proactive", mindAgent);
          const conversation = await runtime.conversation(mind.id, ctx);
          if (!conversation) throw new Error("Missing proactive conversation.");
          const message = await reviewMessage(zorro, pace, {
            events: selected,
            settings: selectedSettings,
            chat,
            now,
          });
          // Reset writes are safe to retry; the review submission and its wait are committed together.
          const key = crypto.randomUUID();
          await (
            await conversation.submit(
              {
                type: "write",
                entry: { kind: ResetEntry.kind, head: "self" },
                requestId: `initiative:reset:${key}`,
              },
              ctx,
            )
          ).wait(ctx);

          await runtime.commit(async (tx) => {
            const state = await tx.doc(Proactive);
            const turn = openTurn(state, await tx.doc(Feedback), pace, runtime.now());
            const live = await tx.doc(LiveDoc, main.id);
            const head = (await tx.latestEntryId(main.id)) ?? null;
            if (live.run || head !== selectedHead || !stillChosen(turn, selected)) return next;
            const id = await conversation.admit(tx, {
              ...message,
              requestId: `initiative:think:${key}`,
              notify: { taskId: runtime.taskId, key },
            });
            state.submissionId = id;
            state.active = { events: selected, head: selectedHead, mindId: mind.id, at: now };
            state.queue = state.queue!.filter((item) => !selected.some((event) => event.id === item.id));
            state.runs = [...(state.runs ?? []), turn.now];
            return {
              status: "sleeping",
              signals: [SubmissionSettled.key(key)],
              checkpoint: { phase: "finish", id },
            };
          }, ctx);
        } catch (error) {
          if (runtime.signal.aborted) throw error;
          runtime.report(error);
          await runtime.sleepUntil(now + minute, { phase: "think" }, ctx);
        }
      },

      finish: async (task, runtime, ctx) => {
        const { id } = task.state.checkpoint;
        // Failing here would end every later cycle as well, so a review that is gone counts as broken off.
        const settled = await (await zorro.harness.submission(id, ctx))?.wait(ctx);
        const failure = !settled ? "lost" : settled.status === "unanswered" ? settled.reason : undefined;
        await runtime.commit(async (tx) => {
          const state = await tx.doc(Proactive);
          const now = runtime.now();
          if (state.active) {
            const { text, selected, head, at } = state.active;
            const events = state.active.events.map((event) => ({ ...event }));
            const event = events.find((item) => item.id === selected) ?? events[0];
            if (text !== undefined && event)
              state.proposal = {
                id: String(id),
                text,
                events: [event, ...events.filter((item) => item !== event)],
                head,
                ...(at === undefined ? {} : { at }),
              };
            else if (failure !== undefined && BROKEN_OFF.includes(failure))
              reconsider(state, events, now, `failed: ${failure}`, RETRY_AFTER);
            else
              for (const item of events)
                decide(state, item, now, failure === undefined ? "nothing worthwhile" : `failed: ${failure}`);
          }
          delete state.submissionId;
          delete state.active;
          return { status: "running", checkpoint: { phase: "think" } };
        }, ctx);
      },
    },
    abort: (_task, runtime, ctx) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });

  /** All a review can do: propose one message. */
  const voice = defineExtension({
    name: "proactive-voice",
    tasks: [cycle],
    tools: [
      defineTool({
        name: "message_owner",
        description: `Propose one message to ${owner} for the strongest opportunity. The runtime checks when and whether to deliver it.`,
        parameters: obj({
          text: str(),
          opportunity: opt(
            str({ description: "The opportunity id from the private review. Needed if there are several." }),
          ),
        }),
        replay: "safe",
        execute: async ({ text, opportunity }, api, ctx) => {
          const message = text.trim();
          const refuse = (reason: string) => ({ ...say(reason), isError: true });
          if (!message || message.length > 2400)
            return refuse("Use a short message between 1 and 2400 characters.");
          const problem = await api.commit(async (tx) => {
            const { active } = await tx.doc(Proactive);
            const unlisted = "Choose an opportunity listed in the current review, by its id.";
            if (active?.mindId !== api.conversationId) return unlisted;
            // Limits and mutes go by the event, so it has to be certain which one the message is about.
            const only = active.events.length === 1 && !active.narrowed ? active.events[0] : undefined;
            const event =
              opportunity === undefined ? only : active.events.find((item) => item.id === opportunity);
            if (!event) return unlisted;
            if (active.text !== undefined) return undefined;
            if (copiesSource(message, active.events))
              return "This repeats a long passage of a source. Say what matters in your own words.";
            if (goalProblem(message, viewGoals((await tx.doc(Goals)).goals)))
              return `This names a goal that ${owner} muted. Write about something else, or answer "nothing".`;
            active.text = message;
            active.selected = event.id;
            return undefined;
          }, ctx);
          return problem === undefined
            ? { ...say("Recorded for delivery review."), control: { terminate: true } }
            : refuse(problem);
        },
      }),
    ],
  });
  return { cycle, voice };
}
