import assert from "node:assert/strict";
import { test } from "node:test";
import { type Item, itemId } from "../plugins/intelligence/evidence.ts";
import { Library } from "../plugins/intelligence/index.ts";
import { fixture, options } from "./browser-fixture.ts";

test("owner can review and amend a learned skill through the authenticated app", options, async (t) => {
  const { app, openChat, origin, page, clean } = await fixture(t);
  const source = { kind: "chat", id: "10000", speaker: "owner", quote: "Sorting worked." } as const;
  const title = "Ticket review";
  const item: Item = {
    kind: "skill",
    title,
    id: itemId({ kind: "skill", title }),
    text: "Summarize the tickets in priority order.",
    at: 1,
    source,
    sources: [source, { ...source, id: "10001", quote: "Review worked again." }],
  };
  await app.zorro.main.commit(async (tx) => {
    (await tx.doc(Library)).items[item.id] = item;
  }, app.zorro.ctx);
  await openChat();
  await page.goto(`${origin}/skills`);
  await page.getByRole("heading", { name: "Skills", exact: true }).waitFor();
  const proposal = page.locator("#proposals article");
  await proposal.getByRole("heading", { name: title }).waitFor();
  await proposal.getByText("Review source quotes").click();
  await proposal.getByText("owner: Sorting worked.").waitFor();
  await proposal.getByRole("button", { name: "Approve procedure" }).click();
  const approved = page.locator("#registry article");
  await approved.getByRole("heading", { name: title }).waitFor();
  await approved.getByRole("textbox", { name: "Procedure" }).fill("Check deadlines before summarizing.");
  await approved.getByRole("button", { name: "Save edit" }).click();
  await approved.getByText(/Version 2/).waitFor();
  await approved.getByText("Earlier revisions (1)").click();
  await approved.getByText(/Summarize the tickets in priority order/).waitFor();
  await approved.getByRole("button", { name: "Restore this revision" }).click();
  await approved.getByText(/Version 3/).waitFor();
  assert.equal(await approved.getByRole("textbox", { name: "Procedure" }).inputValue(), item.text);
  await approved.getByRole("button", { name: "Lock", exact: true }).click();
  await approved.getByText(/Locked/).waitFor();
  assert.equal(await approved.getByRole("button", { name: "Save edit" }).isDisabled(), true);
  clean();
});
