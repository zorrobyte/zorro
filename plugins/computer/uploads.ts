/**
 * The owner gives a page a file while in control. Two requests: the first says exactly where a file would go, the
 * second, after the owner agreed, brings the file. Each offer works once. No tool leads here, and none of it is in the
 * state that the model can ask for.
 */
import type { Desk } from "./desk.ts";
import type { OwnerFile } from "./files.ts";
import type { History } from "./history.ts";
import { safeName, siteOf } from "./policy.ts";
import { messageOf } from "./results.ts";
import type { Session } from "./session.ts";

export const MAX_UPLOAD = 2 * 1024 * 1024;
const PATIENCE = 5 * 60_000;

/** What the owner agrees to. */
export interface Offer {
  id: string;
  site: string;
  url: string;
  label: string;
  accept: string;
  maxBytes: number;
}

export interface Uploads {
  start(): Promise<Offer>;
  /** Throws when the page did not get the file. */
  send(body: Record<string, unknown>): Promise<"given" | "uncertain">;
  /** Ends the open offer, or only the one with this id. False when that is not open. */
  cancel(id?: string): boolean;
}

function readFile({ name, type, data }: Record<string, unknown>): OwnerFile {
  if (typeof name !== "string" || !name || name.length > 1_000 || typeof data !== "string")
    throw new Error("Choose a file.");
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > MAX_UPLOAD) throw new Error("The file is larger than 2 MB.");
  if (!bytes.length) throw new Error("The file is empty.");
  if (bytes.toString("base64") !== data) throw new Error("The file did not arrive intact.");
  return {
    name: safeName(name),
    type: typeof type === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : "application/octet-stream",
    data,
  };
}

export function createUploads(options: {
  session: Session;
  desk: Desk;
  history: History;
  log(message: string): void;
}): Uploads {
  const { session, desk, history, log } = options;
  let open: { id: string; give(file: OwnerFile): Promise<"given" | "uncertain"> } | undefined;
  /** Counts up whenever an offer, or the search for one, is over. */
  let round = 0;

  const cancel = (id?: string) => {
    if (id !== undefined && open?.id !== id) return false;
    open = undefined;
    round++;
    return true;
  };

  return {
    cancel,
    async start() {
      cancel();
      if (desk.control !== "owner") throw new Error("Take control first.");
      const { browser, task } = session;
      if (!browser) throw new Error("No page is open.");
      const { files } = browser;
      if (!files) throw new Error("This browser cannot upload files.");
      const mine = round;
      const until = Date.now() + PATIENCE;
      /** Whether everything around the page is as it was when the owner asked. */
      const current = () =>
        round === mine &&
        Date.now() < until &&
        desk.control === "owner" &&
        !session.acting &&
        !session.dialog &&
        session.browser === browser &&
        session.task === task;
      if (!current()) throw new Error("The browser is busy. Answer the page or wait, then try again.");
      const { ref, url, label, accept } = await files.find();
      if (!current()) throw new Error("The browser changed. Try again.");
      if (!/^https?:\/\//.test(url)) throw new Error("Files can only be uploaded to a website.");

      const id = crypto.randomUUID();
      const site = siteOf(url);
      const give = async (file: OwnerFile) => {
        if (!current()) throw new Error("The browser changed, so nothing was uploaded. Start again.");
        // Like everything the owner does, without details: no file name.
        const entry = await history.record({
          kind: "owner",
          site,
          summary: "You gave the page a file",
          status: "running",
          ...(task ? { taskId: task } : {}),
        });
        // Trouble with the record must not look like an upload that failed.
        const amend = (change: Parameters<History["amend"]>[1]) =>
          history.amend(entry, change).catch((error) => log(messageOf(error)));
        try {
          const outcome = await files.give(ref, file, current);
          await amend({ status: outcome === "given" ? "done" : "uncertain" });
          return outcome;
        } catch (error) {
          await amend({ status: "failed", outcome: messageOf(error) });
          throw error;
        }
      };
      open = { id, give };
      return { id, site, url, label, accept, maxBytes: MAX_UPLOAD };
    },
    async send(body) {
      const offer = open;
      if (!offer || offer.id !== body.id) throw new Error("This upload is no longer open. Start again.");
      const file = readFile(body);
      // Closed before anything is awaited, so the same request twice gives one file.
      open = undefined;
      return offer.give(file);
    },
  };
}
