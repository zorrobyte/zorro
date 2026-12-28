/**
 * Brings what another assistant knows about the owner into Zorro's memory, at /import-memory: from an answer they paste,
 * or from an export of their chats.
 *
 * This plugin reads and suggests. It stores nothing. The page checks and imports each chosen statement through the
 * memory plugin's /knowledge routes, which screen it again.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readJson, sendJson } from "../../src/http.ts";
import type { Plugin, Zorro } from "../../src/plugin.ts";
import type { Ask } from "../memory/claims.ts";
import { createAsker } from "../memory/model.ts";
import { readBytes } from "../speech/friday.ts";
import { FileError, MAX_FILE, openExport } from "./file.ts";
import { MAX_PASTE, PAGE, PAGE_POLICY } from "./page.ts";
import { preview, review } from "./parse.ts";
import { select } from "./select.ts";
import { readPart, summarize } from "./summary.ts";

// The longest paste still fits when every character is sent as a six-byte escape.
const MAX_BODY = MAX_PASTE * 6 + 1024;
/** Enough for one part of a selection, with its titles, when all of it is escaped. */
const MAX_PART = 512 * 1024;

const HEADERS = { "cache-control": "no-cache", "x-content-type-options": "nosniff" };

const asset = (name: string, type: string) => {
  const text = readFileSync(join(import.meta.dirname, name), "utf8");
  return () => new Response(text, { headers: { ...HEADERS, "content-type": `${type}; charset=utf-8` } });
};

const refuse = (error: string, status = 400) => sendJson({ error }, status);

/** One at a time: a large file takes a lot of memory, and a summary costs the owner money. */
function single(action: (request: Request) => Promise<Response>, occupied: string) {
  let running = false;
  return async (request: Request) => {
    if (running) return refuse(occupied, 409);
    running = true;
    try {
      return await action(request);
    } finally {
      running = false;
    }
  };
}

export const importerWith =
  (askerFor: (zorro: Zorro) => Ask): Plugin =>
  (zorro) => {
    const { owner } = zorro.config;
    const ask = askerFor(zorro);
    const shutdown = new AbortController();

    /** The model the owner chose for the main chat, which is the one that gets asked. */
    const modelName = async () => {
      const model = (await zorro.main.agent(zorro.ctx).catch(() => undefined))?.model;
      return model && `${model.provider}/${model.modelId}`;
    };

    const statements = (text: string) => {
      if (text.length > MAX_PASTE) return refuse("This is too long. Paste it in smaller parts.", 413);
      const result = preview(text, owner);
      return result.items.length
        ? sendJson({ kind: "facts", ...result })
        : refuse("No facts found in this text. Paste the whole list.", 422);
    };

    return {
      routes: {
        "GET /import-memory": () =>
          new Response(PAGE, {
            headers: {
              ...HEADERS,
              "content-type": "text/html; charset=utf-8",
              "content-security-policy": PAGE_POLICY,
            },
          }),
        "GET /import-memory/app.js": asset("app.js", "text/javascript"),
        "GET /import-memory/style.css": asset("style.css", "text/css"),

        "POST /import-memory/preview": async (request) => {
          const text = (await readJson(request, MAX_BODY))?.text;
          if (typeof text !== "string" || !text.trim())
            return refuse("Paste the answer of your other assistant first.");
          return statements(text);
        },

        // The file is the whole body. No model sees it before the owner asks for that.
        "POST /import-memory/upload": single(async (request) => {
          let bytes: Buffer | undefined;
          try {
            bytes = await readBytes(request, MAX_FILE);
          } catch {
            return refuse("The file did not arrive completely. Try again.");
          }
          if (!bytes) return refuse("This file is larger than 100 MB.", 413);
          if (!bytes.length) return refuse("This file is empty.");
          try {
            const read = openExport(bytes);
            if (typeof read === "string") return statements(read);
            const formats = [...new Set(read.chats.map(({ format }) => format))];
            return sendJson({
              kind: "chats",
              source: { formats, chats: read.chats.length, unread: read.unread },
              ...select(read.chats),
              model: (await modelName()) ?? null,
            });
          } catch (error) {
            if (error instanceof FileError) return refuse(error.message, error.status);
            throw error;
          }
        }, "Another file is being read. Try again when it is done."),

        "POST /import-memory/summarize": single(async (request) => {
          const body = await readJson(request, MAX_PART);
          const part = readPart(body?.messages);
          if (!part) return refuse("Choose the export file again, then ask for its facts.");
          const model = await modelName();
          if (!model) return refuse("No model is configured, so no facts can be found.", 503);
          // The owner agreed to the model the page named, and to no other.
          if (body?.model !== model)
            return sendJson({ error: `Zorro now uses ${model}. Ask again to send it there.`, model }, 409);
          const sameModel: Ask = async (purpose, input, signal) => {
            if ((await modelName()) !== model) throw new Error("The model was changed");
            return ask(purpose, input, signal);
          };
          try {
            const signal = AbortSignal.any([request.signal, shutdown.signal]);
            const { found, dropped } = await summarize(part, sameModel, signal, zorro.config.timezone);
            return sendJson({ model, ...review(found, owner), dropped });
          } catch (error) {
            // Without the message, which could quote the chats.
            zorro.log(
              "importer",
              `no facts from the model: ${error instanceof Error ? error.name : "Error"}`,
            );
            return refuse(
              `${model} did not give an answer that can be used. Nothing was saved. Try again.`,
              502,
            );
          }
        }, "Zorro is already looking for facts. Try again when that is done."),
      },
      stop: () => shutdown.abort(),
    };
  };

export default importerWith((zorro) => createAsker(zorro));
