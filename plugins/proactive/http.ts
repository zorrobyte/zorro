/** The routes of the page at /feedback, and those for settings and connector events. */
import { readJson } from "../../src/http.ts";
import type { PluginParts, Zorro } from "../../src/plugin.ts";
import { type Controls, Refusal } from "./controls.ts";
import type { Pace } from "./pace.ts";
import { PAGE, PAGE_POLICY } from "./page.ts";
import { eventFrom, type InitiativeEvent, paces } from "./policy.ts";
import { feedbackData } from "./view.ts";

const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

const respond = async (work: () => Promise<unknown>) => {
  try {
    return Response.json(await work());
  } catch (error) {
    return Response.json({ error: String(error) }, { status: 400 });
  }
};
const answer = async (work: () => unknown) => {
  try {
    return Response.json((await work()) ?? { ok: true }, { headers: HEADERS });
  } catch (error) {
    const status = error instanceof Refusal ? error.status : 400;
    const message = error instanceof Error ? error.message : String(error);
    return Response.json({ error: message }, { status, headers: HEADERS });
  }
};
const post = (work: (body: Record<string, unknown>) => unknown) => (request: Request) =>
  answer(async () => {
    const body = await readJson(request, 16_384);
    if (!body) throw new Error("Expected a JSON object.");
    return work(body);
  });

export function createRoutes(
  zorro: Zorro,
  pace: Pace,
  controls: Controls,
  enqueue: (event: InitiativeEvent) => Promise<boolean>,
): NonNullable<PluginParts["routes"]> {
  return {
    "GET /api/initiative": () => answer(async () => ({ ...(await controls.getSettings()), paces })),
    "POST /api/initiative/settings": (request) =>
      respond(async () => controls.updateSettings(await request.json())),
    // Only Zorro's own plugins may say that the owner asked for a notice: it skips every limit and is sent as it is.
    "POST /api/initiative/events": (request) =>
      respond(async () => {
        const event = eventFrom(await request.json(), Date.now());
        return { queued: await enqueue({ ...event, requested: false }) };
      }),
    "GET /feedback": () =>
      new Response(PAGE, {
        headers: {
          ...HEADERS,
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": PAGE_POLICY,
        },
      }),
    "GET /feedback/data": () => answer(() => feedbackData(zorro, pace)),
    "POST /feedback/rate": post(({ id, rating }) => controls.rate(id, rating)),
    "POST /feedback/dismiss": post(({ id, dismissed }) => controls.dismiss(id, dismissed)),
    "POST /feedback/pending/dismiss": post(({ id }) => controls.dismissPending(id)),
    "POST /feedback/mute": post(({ category, muted, days }) => controls.mute(category, muted, days)),
    "POST /feedback/settings": post(async (body) => ({
      settings: (await controls.updateSettings(body)).settings,
    })),
    "POST /feedback/commitments": post(controls.addCommitment),
    "POST /feedback/commitments/update": post(controls.updateCommitment),
  };
}
