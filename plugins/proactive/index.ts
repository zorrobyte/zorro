/** Zorro thinks on its own every so often, and writes to the owner when it has something worth saying. */
import { defineDoc, defineExtension, defineTool, LiveDoc } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { type Plugin, say } from "../../src/plugin.ts";
import { history } from "../chat/history.ts";

const Proactive = defineDoc<{ nextAt: number }>({
  kind: "zorro.proactive",
  version: 1,
  scope: "session",
  initial: () => ({ nextAt: 0 }),
  checkpointWhen: () => true,
});

const plugin: Plugin = (zorro, options) => {
  const owner = zorro.config.owner;
  const every = Number(options.everyMinutes ?? 60) * 60_000;
  let timer: ReturnType<typeof setInterval> | undefined;

  // Only the background conversation has this tool; its message lands in the chat, where Zorro sees it as its own.
  const voice = defineExtension({
    name: "proactive-voice",
    tools: [
      defineTool({
        name: "message_owner",
        description: `Send ${owner} one message in the chat.`,
        parameters: obj({ text: str() }),
        execute: async ({ text }) => {
          await zorro.main.submit(
            {
              type: "write",
              entry: {
                kind: "zorro.nudge",
                data: { text, at: Date.now() },
                model: [
                  {
                    role: "user",
                    content: `[${zorro.now()}] (You wrote to ${owner} on your own: "${text}")`,
                    timestamp: Date.now(),
                  },
                ],
              },
            },
            zorro.ctx,
          );
          return { ...say("Sent."), control: { terminate: true } };
        },
      }),
    ],
  });

  const think = async () => {
    const { harness, main, ctx } = zorro;
    const mind = await zorro.conversation("proactive", {
      ...(await base()),
      extensions: { add: [voice] },
    });
    const chat = (await history(main, ctx, 30)).map(
      (m) => `${m.role === "owner" ? owner : "You"}: ${m.text}`,
    );
    const known = await zorro.services
      .recall?.(`${owner}'s plans, upcoming events, deadlines, commitments, worries and interests`)
      .catch(() => "");
    await mind.reset(undefined, ctx);
    const submission = await mind.submit(
      zorro.message(
        `This is your own time to think; ${owner} does not see this conversation.

What you remember about ${owner}:
${known || "(nothing yet)"}

The chat so far:
${chat.join("\n") || "(empty)"}

Is there something ${owner} would be glad to hear right now? For example: something coming up they should prepare for, a goal with an obvious next step you can take or research yourself, news about something they care about, a loose end from the chat. Do the work first (search, read), then send one short, specific message with message_owner.
Do not send greetings, general check-ins, anything you already told them, or anything they showed they don't want. Think of the time: don't write at night unless it can't wait. Most of the time the right answer is to send nothing: then just reply "nothing".`,
        "proactive",
      ),
      ctx,
    );
    await submission.wait(ctx);
    const live = await harness.snapshot(LiveDoc, mind.id, ctx);
    zorro.log("proactive", live?.runFailure ? `failed: ${live.runFailure.reason}` : "done thinking");
  };
  const base = async () => {
    const agent = await zorro.main.agent(zorro.ctx);
    return {
      model: agent.model,
      thinkingLevel: agent.thinkingLevel,
      instructions: agent.instructions,
      maxTurns: 20,
    };
  };

  let busy = false;
  const tick = async () => {
    if (busy) return;
    const state = await zorro.harness.snapshot(Proactive, zorro.ctx);
    if (state && state.nextAt > Date.now()) return;
    await zorro.harness.commit(async (tx) => {
      (await tx.doc(Proactive)).nextAt = Date.now() + every;
    }, zorro.ctx);
    if (!state) return; // first start: nothing to think about yet
    busy = true;
    await think().finally(() => {
      busy = false;
    });
  };

  return {
    privateExtension: voice,
    routes: {
      "POST /think": async () => {
        await think();
        return Response.json({ ok: true });
      },
    },
    start() {
      timer = setInterval(() => tick().catch((error) => zorro.log("proactive", String(error))), 30_000);
    },
    stop: () => clearInterval(timer),
  };
};
export default plugin;
