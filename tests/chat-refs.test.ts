/**
 * Replies that cite a message in another chat: [Chat title](/#thread/<thread>/message/<message>). The first tests run
 * the renderer of the chat page. The last ones use the real app in the installed Chrome, with a temporary home and a
 * scripted model, and are skipped where browser-fixture.ts says so.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { bubble, composer, fixture, heading, options, send, status } from "./browser-fixture.ts";
import { DESKTOP, PHONE, save } from "./fixtures/ui-smoke.ts";

const page = readFileSync(new URL("../app/public/page.html", import.meta.url), "utf8");

/** The page's own renderer, from its script in a bare context. */
function renderer() {
  const elements: Record<string, object> = {
    form: {},
    text: { value: "" },
    log: {},
    live: {},
    state: {},
    go: {},
  };
  const context = {
    document: { getElementById: (id: string) => elements[id] },
    EventSource: class {},
    crypto,
    fetch: () => Promise.reject(new Error("offline")),
  };
  runInNewContext(page.split("<script>")[1]!.split("</script>")[0]!, context);
  return (context as unknown as { markdown(source: string): string }).markdown;
}
const markdown = renderer();

const CITED = "/#thread/7/message/42";

test("a cited message is a link that stays in this tab", () => {
  const longest = "9".repeat(15);
  for (const url of [CITED, "/#thread/main/message/42", `/#thread/${longest}/message/${longest}`])
    assert.equal(markdown(`[Island trip](${url})`), `<p><a href="${url}">Island trip</a></p>`);
});

test("a cited message works wherever a link does, and its title cannot be markup", () => {
  const link = (label: string) => `<a href="${CITED}">${label}</a>`;
  const noted = markdown(`At noon.[^1]\n\n[^1]: [Island trip](${CITED})`);
  assert.ok(noted.includes(`<sup>${link("1")}</sup>`), noted);
  assert.ok(noted.includes(`<li>${link("Island trip")}</li>`), noted);
  const card = markdown(`> [Island trip](${CITED})\n> At noon`);
  assert.ok(card.includes(`<div class="card">${link("Island trip")}`), card);
  assert.ok(markdown(`- [Island trip](${CITED})`).includes(`<li>${link("Island trip")}</li>`));
  assert.equal(
    markdown(`[<img src=x onerror=alert(1)>](${CITED})`),
    `<p>${link("&lt;img src=x onerror=alert(1)&gt;")}</p>`,
  );
  assert.doesNotMatch(markdown(`\`[Island trip](${CITED})\``), /<a/);
});

test("what only looks like a cited message is treated like any other link", () => {
  const otherTab = /^<p><a href="[^"]*" target="_blank" rel="noreferrer">x<\/a><\/p>$/;
  for (const url of [
    "/#thread/7",
    "/#thread/7/message/",
    "/#thread/07/message/42",
    "/#thread/7/message/042",
    "/#thread/0/message/42",
    "/#thread/7/message/0",
    "/#thread/MAIN/message/42",
    "/#thread/-7/message/42",
    "/#thread/%37/message/42",
    `/#thread/7/message/${"9".repeat(16)}`,
    `${CITED}/`,
    `${CITED}?x=1`,
    `${CITED}#x`,
    `${CITED}"onclick="alert(1)`,
    "/desk#thread/7/message/42",
    "/?x=1#thread/7/message/42",
    "/.//evil.example/#thread/7/message/42",
    `https://evil.example${CITED}`,
    `https://evil.example/?next=${CITED}`,
  ])
    assert.match(markdown(`[x](${url})`), otherTab, url);
});

test("a cited message in an address that is not allowed does not make it a link", () => {
  for (const url of [
    `/${CITED}`,
    `//evil.example${CITED}`,
    `/\\evil.example${CITED}`,
    `javascript:alert(1)//${CITED}`,
    `data:text/html,x${CITED}`,
    "#thread/7/message/42",
    ` ${CITED}`,
  ])
    assert.doesNotMatch(markdown(`[x](${url})`), /<a/, url);
});

type Browser = Awaited<ReturnType<typeof fixture>>;
type Message = { id: string; role: string; text: string };

/** The owner's message in a chat, once Zorro has answered it. */
async function answered({ app }: Browser, thread: string, text: string): Promise<string> {
  for (let i = 0; i < 500; i++) {
    const response = await app.fetch(new Request(`http://localhost/history?thread=${thread}`));
    assert.equal(response.status, 200);
    const { messages } = (await response.json()) as { messages: Message[] };
    const message = messages.find((item) => item.role === "owner" && item.text === text);
    if (message && messages.some((item) => item.role === "zorro")) return message.id;
    await wait(20);
  }
  return assert.fail(`No answer to “${text}”`);
}

for (const [device, size] of [
  ["desktop", DESKTOP],
  ["phone", PHONE],
] as const)
  test(`on a ${device} a citation opens the message, and Back and the drafts work`, options, async (t) => {
    const cites = { side: "", main: "" };
    const browser = await fixture(t, {
      "ferry leaves": "At noon.",
      "Where was that": async () => `You said so in [Island trip](${cites.side}).`,
      "And before": async () => `You asked in [Main chat](${cites.main}).`,
    });
    const { app, clean, context, openChat, origin, page } = browser;
    const { id } = await save(app, "/threads", { title: "Island trip" });
    await save(app, "/send", { thread: id, text: "When the ferry leaves" });
    cites.side = `/#thread/${id}/message/${await answered(browser, id, "When the ferry leaves")}`;

    /** What the page read of the cited chat. */
    const reads: string[] = [];
    page.on("request", (request) => {
      const { pathname, searchParams } = new URL(request.url());
      if (searchParams.get("thread") === id) reads.push(pathname);
    });
    const found = (text: string) => page.locator("#log .found", { hasText: text }).waitFor();
    const draft = () => composer(page).inputValue();

    // The chat list, which openChat waits for, is in the closed drawer on a phone.
    await openChat();
    await page.setViewportSize(size);
    await page.evaluate("window.stayed = true");
    await send(page, "Where was that?");
    const toSide = bubble(page, "zorro", "You said so").getByRole("link", { name: "Island trip" });
    await toSide.waitFor();
    await status(page, "Idle");
    // By length: comparing with [] would narrow the type of `reads` to never[] from here on.
    assert.equal(reads.length, 0, `a chat that is only cited is not read, but was: ${reads.join(", ")}`);
    assert.ok(
      (await page.locator("#log").evaluate((log) => log.scrollWidth - log.clientWidth)) <= 1,
      "the chat does not scroll sideways",
    );

    await composer(page).fill("Half a thought");
    await toSide.click();
    await page.waitForURL(origin + cites.side);
    await heading(page, "Island trip");
    await found("When the ferry leaves");
    assert.ok(reads.includes("/history"), "it is read once the owner opens it");
    assert.equal(await draft(), "");
    await composer(page).fill("Side thought");

    await page.goBack();
    await heading(page, "Main chat");
    await toSide.waitFor();
    assert.equal(await draft(), "Half a thought");
    await page.goForward();
    await heading(page, "Island trip");
    await found("When the ferry leaves");
    assert.equal(await draft(), "Side thought");

    // The other way round, to the chat that has a name instead of a number.
    cites.main = `/#thread/main/message/${await answered(browser, "main", "Where was that?")}`;
    await send(page, "And before that?");
    await bubble(page, "zorro", "You asked in").getByRole("link", { name: "Main chat" }).click();
    await page.waitForURL(origin + cites.main);
    await heading(page, "Main chat");
    await found("Where was that?");
    assert.equal(await draft(), "Half a thought");

    assert.equal(await page.evaluate("window.stayed"), true, "the page was not loaded again");
    assert.equal(context.pages().length, 1, "no other tab was opened");
    clean();
  });
