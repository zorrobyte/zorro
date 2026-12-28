/** What Zorro gets in its chats: the open commitments, and tools to act on what the owner says about all this. */
import { defineTool, GenerationTask, hook } from "@earendil-works/pi-durable";
import { num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { type PluginParts, say, type Zorro } from "../../src/plugin.ts";
import { withSection } from "../../src/request-context.ts";
import { ownerChat } from "../chat/owner.ts";
import { ownerQuote, syncCommitments } from "./chat.ts";
import { Commitments, openCommitment } from "./commitments.ts";
import type { Controls } from "./controls.ts";
import type { Pace } from "./pace.ts";
import { feedbackData } from "./view.ts";

const LIST = "commitments";

export function createTools(
  zorro: Zorro,
  pace: Pace,
  controls: Controls,
): NonNullable<PluginParts["extension"]> {
  const { owner } = zorro.config;
  const { show } = pace;

  /** The open commitments, after what the owner deleted or hid up to now. */
  const openList = async (): Promise<string | undefined> => {
    await syncCommitments(zorro, Date.now());
    const open = Object.values((await zorro.harness.snapshot(Commitments, zorro.ctx))?.items ?? {})
      .filter((item) => item.status === "open")
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(
        (item) =>
          `- ${item.id}: ${item.title}${item.party ? ` (with ${item.party})` : ""}, since ${show(item.createdAt)}`,
      );
    if (!open.length) return undefined;
    return `<${LIST}>\nOpen commitments you track for ${owner}. When their message shows that one is settled or moved, use commitment_update. They manage them at /feedback.\n${open.join("\n")}\n</${LIST}>`;
  };

  return {
    hooks: [
      // Not a section: Pi stores those, and sends each earlier text again even after a change or removal. Earlier
      // versions had one, so what is stored of it is taken out as well.
      hook(GenerationTask, {
        beforeRequest: async ({ messages }) => {
          const list = await openList().catch((error) => {
            // An answer without the list beats no answer, and one that is out of date.
            zorro.log("proactive", `could not list the commitments: ${error}`);
            return undefined;
          });
          return { messages: withSection(messages, LIST, list) };
        },
      }),
    ],
    tools: [
      defineTool({
        name: "commitment_track",
        description: `Track something ${owner} said they wait for or promised, such as a refund or a reply, and check back on it. For a reminder at a fixed time use schedule_add. Needs their own words as evidence.`,
        parameters: obj({
          title: str({ description: "What is open, in a few words" }),
          quote: str({ description: "Their exact words that show it, from a message in this chat" }),
          party: opt(str({ description: "Who it is with" })),
          followUpAt: opt(
            str({ description: "First check, local time YYYY-MM-DDTHH:MM. Default: in three days" }),
          ),
        }),
        replay: "safe",
        execute: async ({ quote, ...fields }, api, ctx) => {
          const evidence = await ownerQuote(zorro, api.conversationId, quote);
          const now = api.now();
          const input = controls.newCommitment(`c${api.taskId}`, fields, evidence, now);
          await api.commit(async (tx) => {
            openCommitment((await tx.doc(Commitments)).items, input, now);
          }, ctx);
          return say(`Tracked (${input.id}). First follow-up: ${show(input.nextAt)}.`);
        },
      }),
      defineTool({
        name: "commitment_update",
        description: `Close, reopen or postpone a tracked commitment when ${owner} says so. Needs their own words as evidence.`,
        parameters: obj({
          id: str(),
          quote: str({ description: "Their exact words that show it, from a message in this chat" }),
          status: opt(oneOf(["open", "done", "dropped"])),
          followUpAt: opt(str({ description: "Next check, local time YYYY-MM-DDTHH:MM" })),
        }),
        replay: "safe",
        execute: async ({ id, quote, status, followUpAt }, api) => {
          const evidence = await ownerQuote(zorro, api.conversationId, quote);
          await controls.editCommitment(id, {
            evidence,
            ...(status === undefined ? {} : { status }),
            ...(followUpAt === undefined ? {} : { nextAt: controls.nextLook(followUpAt, api.now()) }),
          });
          return say("Updated.");
        },
      }),
      defineTool({
        name: "initiative_feedback",
        description: `Messages you sent ${owner} on your own: "list" them with the reason for each, to answer why they got one, or record what ${owner} says about them. useful, not_useful and dismiss take a message id. mute and unmute take a category from the list, or a new one for a topic they do not want to hear about. Only on ${owner}'s own words. They can see and change all of it at /feedback.`,
        parameters: obj({
          action: oneOf(["list", "useful", "not_useful", "dismiss", "mute", "unmute"]),
          id: opt(str()),
          category: opt(str({ description: "Lowercase words joined by dashes" })),
          days: opt(num({ description: "Mute for this many days. Default: until unmuted" })),
        }),
        replay: "safe",
        execute: async ({ action, id, category, days }, api) => {
          // Feedback is the owner's. Work without them, such as a specialist's, may not give any.
          if (!(await ownerChat(zorro, api.conversationId)))
            return { ...say(`Only for chats with ${owner}.`), isError: true };
          if (action === "list") {
            const { nudges, categories } = await feedbackData(zorro, pace);
            return say(
              JSON.stringify({
                messages: nudges.slice(0, 10).map((nudge) => ({
                  id: nudge.id,
                  text: nudge.text,
                  category: nudge.category,
                  rating: nudge.rating,
                  dismissed: nudge.dismissed,
                  why: nudge.why,
                  original: nudge.original?.href,
                })),
                categories: categories.map(({ name, muted }) => ({ name, muted })),
              }),
            );
          }
          if (action === "mute" || action === "unmute")
            await controls.mute(category, action === "mute", days);
          else if (action === "dismiss") await controls.dismiss(id);
          else await controls.rate(id, action);
          return say("Saved.");
        },
      }),
      defineTool({
        name: "initiative_settings",
        description:
          "Read or update the owner's initiative settings when the owner asks. To change them pass a JSON object as patch; fields are enabled, pausedUntil (epoch milliseconds or null), afterChat, quietAfterMinutes, reviewTimes (local HH:MM list), quietStart, quietEnd, dailyLimit, modelDailyLimit, spacingMinutes, sourceCooldownMinutes, sourceDailyLimit and preferences.",
        parameters: obj({ patch: opt(str()) }),
        execute: async ({ patch }) =>
          say(
            JSON.stringify(
              patch === undefined
                ? await controls.getSettings()
                : await controls.updateSettings(JSON.parse(patch)),
            ),
          ),
      }),
    ],
  };
}
