/**
 * Loaded before src/main.ts. Actions go to the test's own server at ZORRO_TEST_DESTINATION and never to an app on this
 * computer. Everything around the adapter is the real thing.
 */
import { type ActionAdapter, type ActionOutcome, localActions } from "../../plugins/actions/local.ts";

const destination = process.env.ZORRO_TEST_DESTINATION;
if (!destination) throw new Error("ZORRO_TEST_DESTINATION is missing");

const fake: ActionAdapter = {
  available: () => true,
  async execute(action, signal, id) {
    const response = await fetch(destination, {
      method: "POST",
      body: JSON.stringify({ id, ...action }),
      signal,
    });
    return (await response.json()) as ActionOutcome;
  },
};
Object.assign(localActions, fake);
