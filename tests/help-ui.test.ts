/** Help & support in the installed Chrome, with the real plugins behind the gateway. Skipped where there is no Chrome. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { type TestContext, test } from "node:test";
import { fixture, heading, options } from "./browser-fixture.ts";

async function openHelp(t: TestContext) {
  const f = await fixture(t);
  await f.openChat();
  await f.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: f.origin });
  /** Everything the page asked for that is not plain reading. */
  const sent: string[] = [];
  f.page.on("request", (request) => {
    if (!["GET", "HEAD"].includes(request.method())) sent.push(`${request.method()} ${request.url()}`);
  });
  const open = async () => {
    await f.page.goto(`${f.origin}/help`);
    await heading(f.page, "Help & support");
  };
  const { page } = f;
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const preview = async () => (await page.locator("#preview").textContent()) ?? "";
  const confirm = page.getByLabel("I have read the preview");
  const attach = (name: string, content: string | Buffer) =>
    page
      .getByLabel("Attachment (optional")
      .setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(content) });
  const save = async () => {
    const [download] = await Promise.all([page.waitForEvent("download"), button("Save as file").click()]);
    return { name: download.suggestedFilename(), text: await readFile(await download.path(), "utf8") };
  };
  return { ...f, attach, button, confirm, open, preview, save, sent };
}

test("the guide opens and its links lead to pages that are there", options, async (t) => {
  const { clean, open, origin, page } = await openHelp(t);
  // Stands in for a plugin that is switched off.
  await page.route(`${origin}/channels`, (route) => route.fulfill({ status: 404 }));
  await open();
  await page.getByText("Channels (off here)").first().waitFor({ state: "attached" });
  assert.equal(await page.locator('a[href="/channels"]').count(), 0);

  const memory = page.locator("details", { has: page.getByText("Memory", { exact: true }) }).first();
  assert.equal(await memory.getAttribute("open"), null);
  await memory.locator("summary").click();
  await memory.getByRole("link", { name: "Knowledge" }).click();
  await page.waitForURL(`${origin}/knowledge`);
  await page.goBack();
  // The app serves this one itself, so it is only there through the gateway.
  await page.locator("summary", { hasText: "Chats and sign-ins" }).click();
  await page.getByRole("link", { name: "Devices", exact: true }).click();
  await page.waitForURL(`${origin}/devices`);
  clean();
});

test("the copy and the file are exactly the preview, and only hold what was chosen", options, async (t) => {
  const { button, clean, confirm, open, page, preview, save, sent } = await openHelp(t);
  await open();
  const node = page.getByLabel("Node version");
  await node.waitFor();
  assert.equal(await page.locator("#fields input:checked").count(), 0, "nothing is ticked at first");
  assert.equal(await preview(), "# Zorro report\n\nKind: Problem\n");
  assert.equal(await button("Copy").isDisabled(), true);
  assert.equal(await button("Save as file").isDisabled(), true);

  await page.getByLabel("What is it about?").selectOption("idea");
  await page.getByLabel("Description (optional)").fill("Show the <b>date</b>.\n\n`Always`.");
  await node.check();
  const markdown = await preview();
  assert.equal(
    markdown,
    `# Zorro report\n\nKind: Idea\n\n## Description\n\nShow the <b>date</b>.\n\n\`Always\`.\n\n## Diagnostics\n\n- Node version: ${process.version}\n`,
  );

  await confirm.check();
  await button("Copy").click();
  await page.getByText("Copied. Nothing was sent.").waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), markdown);
  assert.deepEqual(await save(), { name: "zorro-report.md", text: markdown });

  await page.getByLabel("JSON, for programs").check();
  assert.equal(await confirm.isChecked(), false, "another text has to be read again");
  assert.equal(await button("Save as file").isDisabled(), true);
  const json = await preview();
  assert.deepEqual(JSON.parse(json), {
    format: "zorro-report",
    version: 1,
    kind: "idea",
    description: "Show the <b>date</b>.\n\n`Always`.",
    diagnostics: [{ id: "node", label: "Node version", value: process.version }],
  });
  await confirm.check();
  assert.deepEqual(await save(), { name: "zorro-report.json", text: json });

  assert.deepEqual(sent, [], "nothing is sent, not even to Zorro");
  clean();
});

test("a file is only in the report while it is attached", options, async (t) => {
  const { attach, button, clean, confirm, open, page, preview, save, sent } = await openHelp(t);
  await open();
  await page.getByLabel("Node version").waitFor();
  await confirm.check();
  await attach("steps.txt", "first\nsecond\n");
  await button("Remove attachment").waitFor();
  assert.equal(await confirm.isChecked(), false);
  const text = await preview();
  assert.ok(
    text.endsWith("## Attachment\n\nsteps.txt (text/plain, 13 bytes)\n\n```\nfirst\nsecond\n```\n"),
    text,
  );
  await confirm.check();
  assert.equal((await save()).text, text);

  // One that is too large takes the earlier one out instead of leaving it in unnoticed.
  await attach("big.txt", Buffer.alloc(256 * 1024 + 1, "a"));
  await page.getByText("This file is larger than 256 KB.").waitFor();
  assert.equal(await preview(), "# Zorro report\n\nKind: Problem\n");
  assert.equal(await button("Save as file").isDisabled(), true);

  await attach("steps.txt", "again");
  await button("Remove attachment").click();
  await button("Remove attachment").waitFor({ state: "hidden" });
  assert.equal(await preview(), "# Zorro report\n\nKind: Problem\n");
  assert.deepEqual(sent, []);
  clean();
});

test("a report can be made when the state cannot be read", options, async (t) => {
  const { button, clean, confirm, open, origin, page, preview, save } = await openHelp(t);
  const data = `${origin}/help/data`;
  await page.route(data, (route) => route.fulfill({ status: 503, body: "away" }));
  await open();
  await page.getByText("Couldn’t read the state of Zorro.").waitFor();
  await page.getByLabel("Description (optional)").fill("It is slow.");
  await confirm.check();
  assert.equal((await save()).text, "# Zorro report\n\nKind: Problem\n\n## Description\n\nIt is slow.\n");

  await page.unroute(data);
  await button("Read again").click();
  await page.getByLabel("Chat database").check();
  assert.match(await preview(), /- Chat database: Works\. It can be read\.\n$/);

  // What was ticked stays ticked when the state is read again, and has to be confirmed again.
  await confirm.check();
  const again = page.waitForResponse(data);
  await button("Read again").click();
  await again;
  await page.locator("#confirm:not(:checked)").waitFor();
  assert.equal(await page.getByLabel("Chat database").isChecked(), true);
  clean();
});
