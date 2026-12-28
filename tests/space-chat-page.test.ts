/** The side chat controls of /spaces: the page's own script on made-up elements, against the real backend. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import chat from "../plugins/chat/index.ts";
import spaces from "../plugins/spaces/index.ts";
import type { Config } from "../src/config.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

type App = Awaited<ReturnType<typeof openZorro>>;
type Json = Record<string, unknown>;

async function start(t: TestContext, plugins: Record<string, Plugin> = { chat, spaces }): Promise<App> {
  const home = mkdtempSync(join(tmpdir(), "zorro-space-page-"));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const config: Config = {
    owner: "Owner",
    timezone: "UTC",
    port: 7800,
    model: `${model.provider}/${model.id}`,
    thinking: "off",
    providers: {},
    plugins: {},
  };
  let app: App | undefined;
  t.after(async () => {
    await app?.close();
    rmSync(home, { recursive: true, force: true });
  });
  app = await openZorro({ config, home, models, persona: "test", plugins });
  return app;
}

const ask = async (app: App, path: string, body?: object) => {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, {
      ...(body && {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    }),
  );
  assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`);
  return response.json();
};
const makeSpace = async (app: App, title: string): Promise<string> =>
  (await ask(app, "/spaces/save", { title, html: "<p>x</p>" })).item.id;
const makeChat = async (app: App, title: string): Promise<string> =>
  (await ask(app, "/threads", { title })).id;
const linkOf = async (app: App, id: string) => (await ask(app, `/spaces/chat?id=${id}`)).chat?.id;
const sideChats = async (app: App): Promise<{ id: string; title: string }[]> =>
  (await ask(app, "/threads")).threads.filter(({ id }: { id: string }) => id !== "main");

/** Just enough of an element for the script. */
class Element {
  [property: string]: unknown;
  children: unknown[] = [];
  hidden = false;
  disabled = false;
  value = "";
  textContent = "";
  returnValue = "";
  onclose?: () => void;
  onclick?: (event: object) => Promise<void> | void;
  classList = { toggle() {} };
  append(...children: unknown[]) {
    this.children.push(...children);
  }
  replaceChildren(...children: unknown[]) {
    this.children = children;
  }
  setAttribute() {}
  contains() {
    return false;
  }
  querySelector() {
    return null;
  }
  focus() {}
  select() {}
  close(value: string) {
    this.returnValue = value;
    this.onclose?.();
  }
  /** What the owner does in a dialog. */
  showModal() {}
}

/** Opens the page of a Space in a tab. `before` runs ahead of each request and can fail it. */
async function openPage(app: App, id: string, before: (path: string, body?: Json) => unknown = () => {}) {
  const html = await (await app.fetch(new Request("http://localhost/spaces"))).text();
  const script = html.split("<script>")[1]!.split("</script>")[0]!;
  const elements = new Map<string, Element>();
  const at = (name: string) => {
    assert.ok(html.includes(`id="${name}"`), `The page has no #${name}`);
    if (!elements.has(name)) elements.set(name, new Element());
    return elements.get(name)!;
  };
  const visits: string[] = [];
  const session = new Map<string, string>();
  const listeners = new Map<string, () => void>();
  const context: Json = {
    document: { body: new Element(), getElementById: at, createElement: () => new Element() },
    HTMLButtonElement: Element,
    URL,
    addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
    removeEventListener() {},
    history: { replaceState() {} },
    location: {
      href: `http://localhost/spaces?id=${id}`,
      origin: "http://localhost",
      assign: (to: string) => void visits.push(to),
    },
    sessionStorage: { setItem: (key: string, value: string) => void session.set(key, value) },
    async fetch(path: string, init?: { body: string }) {
      await before(path, init && (JSON.parse(init.body) as Json));
      return app.fetch(
        new Request(`http://localhost${path}`, {
          ...(init && {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: String(init.body),
          }),
        }),
      );
    },
  };
  context.window = context;
  runInNewContext(script, context);
  const settled = async (done: () => boolean, what: string) => {
    for (let i = 0; i < 500 && !done(); i++) await wait(10);
    assert.ok(done(), what);
  };
  await settled(() => at("title").textContent !== "", "the Space opens");
  return {
    at,
    visits,
    session,
    settled,
    focus: () => listeners.get("focus")!(),
    click: async (name: string) => {
      const button = at(name);
      assert.equal(button.disabled, false, `${name} can be pressed`);
      await button.onclick!({ currentTarget: button });
    },
    /** Answers the next dialog with this value, or cancels it. */
    answer(value: string | undefined) {
      at("ask").showModal = () => {
        if (value !== undefined) at("askPick").value = value;
        at("ask").close(value === undefined ? "" : "ok");
      };
    },
  };
}

test("starting a side chat makes one, links it and opens it, and later only opens it", async (t) => {
  const app = await start(t);
  const id = await makeSpace(app, "Trip");
  const page = await openPage(app, id);
  assert.deepEqual([page.at("chat").hidden, page.at("chatUnlink").hidden], [false, true]);
  assert.equal(page.at("chatOpen").textContent, "Start side chat");

  const pressed = page.click("chatOpen");
  assert.equal(page.at("chatOpen").disabled, true, "a second press does nothing");
  await pressed;
  const made = await sideChats(app);
  assert.deepEqual(
    made.map(({ title }) => title),
    ["Trip"],
  );
  const side = made[0]!.id;
  assert.equal(await linkOf(app, id), side);
  assert.deepEqual(page.visits, [`/#thread/${side}`]);
  assert.deepEqual((await ask(app, `/history?thread=${side}`)).messages, []);

  const later = await openPage(app, id);
  assert.equal(later.at("chatOpen").textContent, "Open side chat");
  assert.equal(later.at("chatNote").textContent, "Side chat: Trip");
  await later.click("chatOpen");
  assert.deepEqual(later.visits, [`/#thread/${side}`]);
  assert.equal((await sideChats(app)).length, 1);
});

test("a tab that was slower keeps the other tab's choice and leaves no empty chat", async (t) => {
  const app = await start(t);
  const id = await makeSpace(app, "Trip");
  const other = await makeChat(app, "Other");
  const page = await openPage(app, id, async (path) => {
    if (path === "/threads") await ask(app, "/spaces/chat", { id, chat: other, base: null });
  });
  await page.click("chatOpen");
  assert.match(page.at("note").textContent, /changed somewhere else/);
  assert.deepEqual(page.visits, []);
  assert.deepEqual(
    (await sideChats(app)).map((side) => side.id),
    [other],
  );
  assert.equal(await linkOf(app, id), other);
  assert.equal(page.at("chatNote").textContent, "Side chat: Other");
  await page.click("chatOpen");
  assert.deepEqual(page.visits, [`/#thread/${other}`]);
});

test("a chat that may be linked is not deleted when the answer gets lost", async (t) => {
  const app = await start(t);
  const id = await makeSpace(app, "Trip");
  let lose = true;
  const page = await openPage(app, id, async (path, body) => {
    if (path !== "/spaces/chat" || !lose) return;
    lose = false;
    // It arrives, but the page never hears of it.
    await ask(app, path, body);
    throw new Error("connection lost");
  });
  await page.click("chatOpen");
  assert.match(page.at("note").textContent, /Couldn’t reach Zorro/);
  const [side, ...rest] = await sideChats(app);
  assert.equal(rest.length, 0);
  await page.click("chatOpen");
  assert.deepEqual(page.visits, [`/#thread/${side!.id}`]);
  assert.equal((await sideChats(app)).length, 1);
});

test("a chat that was deleted elsewhere is not opened, and shows as gone", async (t) => {
  const app = await start(t);
  const id = await makeSpace(app, "Trip");
  const side = await makeChat(app, "Side");
  await ask(app, "/spaces/chat", { id, chat: side, base: null });
  const page = await openPage(app, id);
  await ask(app, "/threads/update", { id: side, deleted: true });
  await page.click("chatOpen");
  assert.deepEqual([page.visits, await sideChats(app)], [[], []]);
  assert.match(page.at("note").textContent, /no longer linked/);
  assert.match(page.at("chatNote").textContent, /was deleted/);
  assert.equal(page.at("chatOpen").textContent, "Start side chat");

  // Another tab's choice shows when the owner comes back to this one.
  const next = await makeChat(app, "Next");
  await ask(app, "/spaces/chat", { id, chat: next, base: null });
  page.focus();
  await page.settled(() => page.at("chatNote").textContent === "Side chat: Next", "the new choice shows");
});

test("the owner picks from the ordinary side chats, and unlinks", async (t) => {
  const app = await start(t);
  const id = await makeSpace(app, "Trip");
  const page = await openPage(app, id);
  await page.click("chatChoose");
  assert.match(page.at("note").textContent, /no side chats to choose/);

  await app.zorro.services.channelChat!("telegram", JSON.stringify(["1", "2"]));
  await ask(app, "/threads", {}); // blank, so "New chat" uses it again
  const old = await makeChat(app, "Old");
  await ask(app, "/threads/update", { id: old, archived: true });
  const plans = await makeChat(app, "Plans");
  page.answer(undefined);
  await page.click("chatChoose");
  const options = page.at("askPick").children as Element[];
  assert.deepEqual(
    options.map((option) => [option.value, option.textContent]),
    [
      [plans, "Plans"],
      [old, "Old (archived)"],
    ],
  );
  assert.equal(await linkOf(app, id), undefined, "cancelling changes nothing");

  page.answer(old);
  await page.click("chatChoose");
  assert.equal(await linkOf(app, id), old);
  assert.equal(page.at("chatOpen").textContent, "Open archived chat");
  page.answer(plans);
  await page.click("chatChoose");
  assert.equal(await linkOf(app, id), plans);
  await page.click("chatUnlink");
  assert.equal(await linkOf(app, id), undefined);
  assert.equal(page.at("chatUnlink").hidden, true);
  assert.deepEqual(page.visits, []);
});

test("a request for a change waits unsent in the side chat, or in the main one", async (t) => {
  const app = await start(t);
  const id = await makeSpace(app, "Trip");
  const page = await openPage(app, id);
  await page.click("discuss");
  const side = await makeChat(app, "Side");
  await ask(app, "/spaces/chat", { id, chat: side, base: null });
  await page.click("discuss");
  await ask(app, "/threads/update", { id: side, archived: true });
  await page.click("discuss");
  assert.deepEqual(page.visits, ["/", `/#thread/${side}`, "/"]);
  assert.equal(page.session.get("zorro:draft"), `Change my Space “Trip” (id ${id}): `);
  for (const thread of ["main", side])
    assert.deepEqual((await ask(app, `/history?thread=${thread}`)).messages, []);
});

test("without the chat plugin the controls are hidden and the Space still opens", async (t) => {
  const app = await start(t, { spaces });
  const page = await openPage(app, await makeSpace(app, "Trip"));
  assert.equal(page.at("title").textContent, "✨ Trip");
  assert.equal(page.at("chat").hidden, true);
});
