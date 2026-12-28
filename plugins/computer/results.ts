/** How trouble is told to the model. */
import { say } from "../../src/plugin.ts";

export const failure = (text: string) => ({ ...say(text), isError: true });
export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
