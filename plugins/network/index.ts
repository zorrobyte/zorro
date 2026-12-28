/**
 * Connections with other people's assistants, at /network.
 *
 * Everything happens offline. The owner copies packages out and pastes packages in, and carries them between people in
 * whatever way they like. This plugin makes no network requests and adds no tools or prompt sections, so neither the
 * model nor anyone outside can invite, approve, share or read here.
 */
import type { Plugin } from "../../src/plugin.ts";
import { readJson, sendJson } from "../actions/json.ts";
import { MAX_PACKAGE } from "./package.ts";
import { PAGE, PAGE_POLICY } from "./page.ts";
import {
  accept,
  acceptItem,
  approve,
  type Change,
  confirm,
  dismiss,
  draft,
  endItem,
  endLink,
  invite,
  isDue,
  Network,
  receive,
  sweep,
  view,
} from "./state.ts";
import { Refusal } from "./text.ts";

const MAX_BODY = MAX_PACKAGE + 20_000;

const CHANGES: Record<string, Change> = {
  "/network/invite": invite,
  "/network/import": receive,
  "/network/accept": accept,
  "/network/confirm": confirm,
  "/network/end": endLink,
  "/network/share": draft,
  "/network/share/approve": approve,
  "/network/share/accept": acceptItem,
  "/network/share/end": endItem,
  "/network/dismiss": dismiss,
};

/** The plugin with a clock; tests bring their own. */
export const createNetwork =
  (clock: () => number = Date.now): Plugin =>
  (zorro) => {
    const { ctx } = zorro;

    /** What is stored, after anything that expired was closed and its keys and content erased. */
    const current = async () => {
      const state = await zorro.harness.snapshot(Network, ctx);
      if (!state || !isDue(state, clock())) return state;
      await zorro.harness.commit(async (tx) => sweep(await tx.doc(Network), clock()), ctx);
      return zorro.harness.snapshot(Network, ctx);
    };

    const post = (change: Change) => async (request: Request) => {
      const input = await readJson(request, MAX_BODY);
      if (!input) return sendJson({ error: "Expected a JSON object of a reasonable size." }, 400);
      try {
        const result = await zorro.harness.commit(async (tx) => {
          const state = await tx.doc(Network);
          const now = clock();
          sweep(state, now);
          return change(state, input, now);
        }, ctx);
        if (result instanceof Refusal) throw result;
        return sendJson(result);
      } catch (error) {
        if (error instanceof Refusal) return sendJson({ error: error.message }, error.status);
        throw error;
      }
    };

    return {
      routes: {
        "GET /network": () =>
          new Response(PAGE, {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "content-security-policy": PAGE_POLICY,
              "cache-control": "no-store",
            },
          }),
        "GET /network/state": async (request) => {
          const query = new URL(request.url).searchParams.get("q") ?? "";
          return sendJson(view((await current()) ?? { links: {}, items: {}, log: [] }, query.slice(0, 200)));
        },
        ...Object.fromEntries(
          Object.entries(CHANGES).map(([path, change]) => [`POST ${path}`, post(change)]),
        ),
      },
      async start() {
        await current();
      },
    };
  };

export default createNetwork();
