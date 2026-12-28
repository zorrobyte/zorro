/** What the owner is working towards, always in view of the assistant. */
import { defineDoc, defineTool, section } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { type Plugin, say } from "../../src/plugin.ts";

export type Goal = {
  title: string;
  status: "active" | "done" | "dropped";
  why?: string;
  next?: string;
  notes: string[];
};

const Goals = defineDoc<{ goals: Record<string, Goal> }>({
  kind: "zorro.goals",
  version: 1,
  scope: "session",
  initial: () => ({ goals: {} }),
  checkpointWhen: () => true,
});

const plugin: Plugin = (zorro) => {
  const all = async () => (await zorro.harness.snapshot(Goals, zorro.ctx))?.goals ?? {};
  return {
    extension: {
      sections: [
        section("goals", async ({ read }, ctx) => {
          const goals = (await read.snapshot(Goals, ctx))?.goals ?? {};
          const active = Object.values(goals).filter((goal) => goal.status === "active");
          const list = active.map((g) =>
            [
              `- ${g.title}`,
              g.why && `  why: ${g.why}`,
              g.next && `  next step: ${g.next}`,
              ...g.notes.slice(-3).map((note) => `  note: ${note}`),
            ]
              .filter(Boolean)
              .join("\n"),
          );
          return `${zorro.config.owner}'s goals. Keep them current with goal_save: when they mention something they want to achieve, make progress, or change their mind.\n${list.join("\n") || "(none yet)"}`;
        }),
      ],
      tools: [
        defineTool({
          name: "goal_save",
          description: "Add a goal, or update the one with this title. Only the fields you give change.",
          parameters: obj({
            title: str({ description: "Short title; reuse the exact title to update" }),
            why: opt(str()),
            next: opt(str({ description: "The next concrete step" })),
            note: opt(str({ description: "Progress or something learned, added to the goal's history" })),
            status: opt(oneOf(["active", "done", "dropped"])),
          }),
          execute: async ({ title, note, ...change }) => {
            await zorro.harness.commit(async (tx) => {
              const { goals } = await tx.doc(Goals);
              goals[title] ??= { title, status: "active", notes: [] };
              Object.assign(goals[title], change);
              if (note) goals[title].notes.push(`${zorro.now()}: ${note}`);
            }, zorro.ctx);
            return say("Saved.");
          },
        }),
      ],
    },
    routes: { "GET /goals": async () => Response.json(Object.values(await all())) },
  };
};
export default plugin;
