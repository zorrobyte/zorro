/**
 * Which file fields the owner's files can go to, in the installed Chrome. The pages are made here, and nothing leaves
 * this computer. Skipped where the other browser tests are.
 */
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { Page } from "playwright-core";
import { createPageFiles } from "../plugins/computer/files.ts";
import { options } from "./browser-fixture.ts";

const HOME = "https://forms.example.com/apply";
const FIELD = '<label>Your CV <input id="cv" type="file" accept=".pdf"></label>';
const file = { name: "cv.txt", type: "text/plain", data: Buffer.from("Grüße").toString("base64") };
const yes = () => true;

async function fixture(t: TestContext) {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
  });
  t.after(() => browser.close());
  const context = await browser.newContext();
  let html = "";
  await context.route("**/*", (route) =>
    route.fulfill({ contentType: "text/html; charset=utf-8", body: html }),
  );
  let page: Page = await context.newPage();
  const show = async (body: string, url = HOME) => {
    html = `<!doctype html><title>Form</title><body>${body}`;
    await page.goto(url);
  };
  return {
    files: createPageFiles(() => page),
    show,
    page,
    openTab: async () => {
      page = await context.newPage();
    },
  };
}

const count = (page: Page) =>
  page.evaluate(() => document.querySelector<HTMLInputElement>("#cv")?.files?.length ?? 0);

test("the page gets the file in the field that was shown, once", options, async (t) => {
  const { files, show, page } = await fixture(t);
  await show(
    `<div style="height:3000px"></div>${FIELD}<input type="file" style="display:none">
    <script>
      document.querySelector("#cv").addEventListener("change", async ({ target }) => {
        const [file] = target.files;
        document.title = [file.name, file.type, await file.text()].join("|");
      });
    </script>`,
  );
  const { ref, ...seen } = await files.find();
  assert.deepEqual(seen, { url: HOME, label: "Your CV", accept: ".pdf" });
  assert.equal(await count(page), 0);
  assert.equal(await files.give(ref, file, yes), "given");
  await page.waitForFunction(() => document.title === "cv.txt|text/plain|Grüße");
  await assert.rejects(files.give(ref, file, yes), /changed/);
});

test("fields that cannot be seen, are in a frame or are not the only one are refused", options, async (t) => {
  const { files, show } = await fixture(t);
  const input = '<input type="file">';
  for (const [name, html] of Object.entries({
    none: "<p>Hello</p>",
    "not shown": '<input type="file" style="display:none">',
    invisible: '<input type="file" style="visibility:hidden">',
    transparent: `<div style="opacity:.6"><div style="opacity:.6">${input}</div></div>`,
    tiny: '<input type="file" style="width:2px;height:2px">',
    clipped: '<input type="file" style="clip-path:inset(50%)">',
    "outside the page": '<input type="file" style="position:absolute;left:-9999px">',
    covered: `<div style="position:relative">${input}<div style="position:absolute;inset:0;background:red"></div></div>`,
    disabled: `<fieldset disabled>${input}</fieldset>`,
    "for folders": '<input type="file" webkitdirectory>',
    "in a frame": `<iframe width="500" height="300" srcdoc='${input}'></iframe>`,
  })) {
    await show(html);
    await assert.rejects(files.find(), /no file field/, name);
  }
  await show(input + input);
  await assert.rejects(files.find(), /more than one/);
});

test("a page or field that changed after it was shown gets nothing", options, async (t) => {
  const { files, show, page, openTab } = await fixture(t);
  const changes: Record<string, () => Promise<unknown>> = {
    hidden: () => page.evaluate(() => document.querySelector("#cv")!.setAttribute("style", "opacity:0")),
    renamed: () =>
      page.evaluate(() => document.querySelector("#cv")!.setAttribute("aria-label", "Your passport")),
    replaced: () =>
      page.evaluate(() => {
        const field = document.querySelector("#cv")!;
        field.replaceWith(field.cloneNode());
      }),
    "another address": () => page.evaluate(() => history.pushState({}, "", "/other")),
    "loaded again": () => page.reload(),
    "another site": () => show(FIELD, "https://elsewhere.example.net/"),
    "another tab": openTab,
  };
  for (const [name, change] of Object.entries(changes)) {
    await show(FIELD);
    const { ref } = await files.find();
    await change();
    await assert.rejects(files.give(ref, file, yes), /changed/, name);
    assert.equal(await count(page), 0, name);
  }
});

test("the owner's side can still say no, and only the latest search counts", options, async (t) => {
  const { files, show, page } = await fixture(t);
  await show(FIELD);
  const first = await files.find();
  const second = await files.find();
  await assert.rejects(files.give(first.ref, file, yes), /changed/);
  await assert.rejects(
    files.give(second.ref, file, () => false),
    /changed/,
  );
  await assert.rejects(files.give(second.ref, file, yes), /changed/);
  assert.equal(await count(page), 0);
});

test("a page that answers with a dialog may have the file", options, async (t) => {
  const { files, show, page } = await fixture(t);
  await show(FIELD.replace("<input", `<input onchange="alert('Thanks')"`));
  const asked = page.waitForEvent("dialog");
  const { ref } = await files.find();
  assert.equal(await files.give(ref, file, yes), "uncertain");
  await (await asked).accept();
  assert.equal(await count(page), 1);
});
