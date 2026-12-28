/**
 * The chat and the desk in the language of the interface. The first tests compare what the pages say with the texts of
 * language.js. The last ones use the real app in the installed Chrome, with a temporary home and a scripted model, and
 * are skipped where browser-fixture.ts says so. They look only at what the two pages and the chat's own script say: the
 * chat list, the rail and the settings window have scripts and tests of their own.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import type { Page } from "playwright-core";
import { clientRoutes } from "../app/assets.ts";
import { bubble, composer, fixture, options, send, status } from "./browser-fixture.ts";
import { DESKTOP, PHONE, save, usable } from "./fixtures/ui-smoke.ts";

const PUBLIC = join(import.meta.dirname, "../app/public");
const read = (file: string) => readFileSync(join(PUBLIC, file), "utf8");
const TAG = '<script src="/language.js"></script>';

/** The English text for a key, or the key itself when there is none. Blanks stay as they are. */
const english = (() => {
  const window: { zorroLanguage?: { t(key: string): string } } = {};
  runInNewContext(read("language.js"), {
    window: Object.assign(window, { addEventListener() {}, dispatchEvent() {} }),
    document: { readyState: "loading", documentElement: {}, addEventListener() {} },
    navigator: { languages: ["en-US"] },
    localStorage: { getItem: () => null },
  });
  return window.zorroLanguage!.t;
})();

/** The tags of a page without its script, each with its attributes and the text right after it. */
const tagsOf = (html: string) =>
  Array.from(html.split("<script>")[0]!.matchAll(/<[a-z][^>]*>([^<]*)/g), ([tag, text]) => ({
    text: text!,
    attributes: new Map(
      Array.from(tag.matchAll(/\s([\w-]+)="([^"]*)"/g), ([, name, value]) => [name!, value!] as const),
    ),
  }));

test("the chat and the desk load the language before anything is drawn, and no other page does", async () => {
  const routes = clientRoutes();
  for (const path of ["/", "/desk"]) {
    const html = await routes[`GET ${path}`]!().text();
    const at = html.indexOf(TAG);
    assert.ok(at > 0 && at < html.search(/<body>|<div/), path);
    assert.equal(html.split("/language.js").length, 2, path);
    assert.ok(at < html.search(/<script src="[^"]+" defer>/), `${path}: before every script that uses it`);
  }
  const response = routes["GET /language.js"]!();
  assert.equal(response.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal(await response.text(), read("language.js"));

  const pages = readdirSync(PUBLIC).filter((file) => file.endsWith(".html"));
  assert.deepEqual(pages.filter((file) => read(file).includes("/language.js")).toSorted(), [
    "desk.html",
    "page.html",
  ]);
});

test("every mark has a text, and in English it is what the page says without language.js", () => {
  for (const [file, least] of [
    ["page.html", 45],
    ["desk.html", 13],
  ] as const) {
    let marks = 0;
    for (const { attributes, text } of tagsOf(read(file)))
      for (const [name, key] of attributes) {
        const what = /^data-t(?:-(aria-label|title|placeholder))?$/.exec(name);
        if (!what) continue;
        marks++;
        assert.notEqual(english(key), key, `${file}: there is no ${key}`);
        assert.equal(what[1] ? attributes.get(what[1]) : text, english(key), `${file}: ${key}`);
      }
    assert.ok(marks >= least, `${file} has ${marks} marks`);
  }
  // The same for what the chat's script says.
  const words = Array.from(read("page.html").matchAll(/\bword\("([\w.]+)", "([^"]*)"/g));
  assert.ok(words.length >= 12);
  for (const [, key, fallback] of words) assert.equal(fallback, english(key!), key);
});

test("what a script fills in has no mark, so a title or a count is never replaced", () => {
  const filled = ["title", "agent-name", "status", "go", "waiting", "approvals", "approvals-page"];
  const tags = tagsOf(read("page.html"));
  for (const id of filled) {
    const tag = tags.find(({ attributes }) => attributes.get("id") === id);
    assert.ok(tag, id);
    assert.equal(tag.attributes.has("data-t"), false, id);
  }
});

const choose = (page: Page, code: string) => page.evaluate(`zorroLanguage.set(${JSON.stringify(code)})`);
const language = (page: Page) => page.evaluate("document.documentElement.lang");
/** Waits until a part of the page says this, whether it shows or not. */
const says = (page: Page, selector: string, words: string) =>
  page.locator(selector, { hasText: words }).first().waitFor({ state: "attached" });
/** The message box, found by its name in this language. */
const box = (page: Page, name: string) => page.getByRole("textbox", { name, exact: true });

test("Spanish changes the words of the chat and nothing that someone wrote", options, async (t) => {
  // Words that the interface has too.
  const answer = "Settings\n\n- [ ] Cancel\n- [ ] Send\n\n[[Stop]] [[Reply]]";
  const { app, clean, openChat, page } = await fixture(t, { "Search, please": answer });
  await save(app, "/threads", { title: "Settings" });
  await page.setViewportSize(DESKTOP);
  await openChat();
  await send(page, "Search, please");
  const reply = bubble(page, "zorro", "Settings");
  await reply.waitFor();
  await status(page, "Idle");
  const first = page.locator("#log input[type=checkbox]").first();
  const saved = page.waitForResponse("**/messages/check");
  await first.check();
  assert.equal((await saved).status(), 200);
  // The chat draws the message again when the server announces it. After that, only the language changes.
  await page.waitForFunction("Object.keys(marks.checks).length > 0");
  await reply.locator("[data-act=reply]").click();
  await says(page, "#replying .quote", "Replying to Zorro: Settings");
  await composer(page).fill("Search");

  const messages = page.locator("#log :is(.bubble, .body)");
  const written = () => messages.evaluateAll((all) => all.map((one) => one.innerHTML));
  const time = () => page.locator("#log time").first().textContent();
  const [before, englishTime] = [await written(), await time()];
  await page.evaluate("document.querySelector('#log .zorro .body').kept = true");

  await choose(page, "es");
  assert.equal(await language(page), "es");
  assert.equal(await box(page, "Escribe a Zorro").getAttribute("placeholder"), "Escribe a Zorro");
  await page.getByRole("button", { name: "Enviar", exact: true }).waitFor();
  await page.getByRole("button", { name: "Opciones del chat", exact: true }).waitFor();
  await says(page, "#status", "Inactivo");
  await says(page, "#call span", "Llamar");
  await says(page, "#side-chats", "Chats secundarios");
  await says(page, '#pages a[href="/tasks"]', "Tareas");
  await says(page, "#replying .quote", "Respondes a Zorro: Settings");
  assert.equal(await reply.locator("[data-act=reply]").textContent(), "Responder");
  assert.equal(await reply.locator("[data-act=menu]").getAttribute("aria-label"), "Opciones del mensaje");
  assert.notEqual(await time(), englishTime);

  assert.deepEqual(await written(), before);
  const kept = await page.evaluate("document.querySelector('#log .zorro .body').kept");
  assert.equal(kept, true, "the message was not drawn again");
  assert.equal(await first.isChecked(), true);
  assert.equal(await box(page, "Escribe a Zorro").inputValue(), "Search");
  const named = page.locator("#side-list b", { hasText: /^Settings$/ });
  assert.equal(await named.count(), 1, "a chat keeps its name");

  // The choice and the draft are still there after a reload, and the chat works.
  await page.reload();
  await bubble(page, "zorro", "Settings").waitFor();
  assert.equal(await language(page), "es");
  assert.equal(await box(page, "Escribe a Zorro").inputValue(), "Search");
  assert.deepEqual(await written(), before);
  await page.getByRole("button", { name: "Enviar", exact: true }).click();
  await bubble(page, "zorro", "Nothing to add.").waitFor();
  await usable(page);

  await choose(page, "");
  await composer(page).waitFor();
  await says(page, "#status", "Idle");
  assert.equal(await reply.locator("[data-act=reply]").textContent(), "Reply");
  assert.equal(await time(), englishTime);
  clean();
});

test("what is going on and what went wrong follow the language while they show", options, async (t) => {
  const done = Promise.withResolvers<string>();
  t.after(() => done.resolve("Late."));
  const { clean, openChat, page } = await fixture(t, {
    "Make a list": "- [ ] Milk",
    "Take your time": () => done.promise,
  });
  await openChat();
  await choose(page, "es");
  const write = async (name: string, words: string) => {
    await box(page, name).fill(words);
    await box(page, name).press("Enter");
  };
  await write("Escribe a Zorro", "Make a list");
  await bubble(page, "zorro", "Milk").waitFor();
  await says(page, "#status", "Inactivo");

  await page.route("**/messages/check", (route) => route.abort(), { times: 1 });
  const milk = page.locator("#log input[type=checkbox]");
  await milk.click();
  await says(page, "#state.bad", "No se ha podido completar. Inténtalo de nuevo.");
  assert.equal(await milk.isChecked(), false);
  await choose(page, "fr");
  await says(page, "#state.bad", "L’opération n’a pas abouti. Réessayez.");
  await choose(page, "en");
  await says(page, "#state.bad", "Couldn’t save that. Try again.");

  await choose(page, "es");
  await write("Escribe a Zorro", "Take your time");
  await says(page, "#state.thinking", "Pensando…");
  await says(page, "#status[data-state=working]", "Trabajando");
  await page.getByRole("button", { name: "Detener", exact: true }).waitFor();
  await choose(page, "fr");
  await says(page, "#state.thinking", "Réflexion…");
  await says(page, "#status[data-state=working]", "Au travail");
  await page.getByRole("button", { name: "Arrêter", exact: true }).waitFor();
  done.resolve("Here it is.");
  await bubble(page, "zorro", "Here it is.").waitFor();
  await says(page, "#status[data-state=idle]", "Inactif");
  clean();
});

test("on a phone French fits the chat, its drawer and the desk", options, async (t) => {
  const { clean, openChat, origin, page } = await fixture(t);
  // The chat list, which openChat waits for, is in the closed drawer on a phone.
  await openChat();
  await page.setViewportSize(PHONE);
  await choose(page, "fr");
  await page.reload();
  await box(page, "Écrire à Zorro").waitFor();
  await page.locator("#welcome h2").waitFor();
  assert.equal(await page.locator("#welcome h2").textContent(), "À quoi pensez-vous\u00a0?");
  await page.getByRole("button", { name: "Planifier ma journée", exact: true }).waitFor();
  await usable(page);

  await page.getByRole("button", { name: "Discussions et pages", exact: true }).click();
  await page.locator("#side-chats", { hasText: "Discussions secondaires" }).waitFor();
  assert.equal(await page.locator("#words").getAttribute("placeholder"), "Rechercher");
  await usable(page, "#side");
  await page.locator("#list-options").click();
  await page.locator("#pages").getByRole("link", { name: "Tâches", exact: true }).waitFor();
  await usable(page, "#list-menu");

  await page.goto(`${origin}/desk`);
  assert.equal(await language(page), "fr");
  await page.locator('#more summary[aria-label="Plus de pages"]').click();
  const files = page.locator("#links").getByRole("link", { name: "Fichiers", exact: true });
  await files.waitFor();
  await usable(page, "#pages");
  clean();
});

test("a chosen language shows before the other scripts have arrived", options, async (t) => {
  const { clean, openChat, page } = await fixture(t);
  await openChat();
  // Written directly, so that only the page that loads next is in Spanish.
  await page.evaluate("localStorage.setItem('zorro.language', 'es')");
  const arrive = Promise.withResolvers<void>();
  await page.route("**/voice.js", async (route) => {
    await arrive.promise;
    await route.continue();
  });
  const loaded = page.reload();
  try {
    await page.locator('#text[placeholder="Escribe a Zorro"]').waitFor();
    // The scripts that wait run in order, so none of them has touched the page.
    assert.equal(await page.evaluate("document.querySelector('#rail').childElementCount"), 0);
    assert.equal(await language(page), "es");
    await says(page, "#side-chats", "Chats secundarios");
    await says(page, "#status", "Inactivo");
  } finally {
    arrive.resolve();
  }
  await loaded;
  await box(page, "Escribe a Zorro").waitFor();
  clean();
});

test("without language.js the chat is in English and works", options, async (t) => {
  const { clean, openChat, page } = await fixture(t);
  await page.route("**/language.js", (route) => route.abort());
  await openChat();
  assert.equal(await page.evaluate("typeof zorroLanguage"), "undefined");
  assert.equal(await language(page), "en");
  await status(page, "Idle");
  await send(page, "Hello");
  const answer = bubble(page, "zorro", "Nothing to add.");
  await answer.waitFor();
  await answer.locator("[data-act=reply]").click();
  await says(page, "#replying .quote", "Replying to Zorro: Nothing to add.");
  assert.match((await page.locator("#log time").first().textContent())!, /\d:\d{2}/);
  clean();
});
