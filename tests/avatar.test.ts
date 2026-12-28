import assert from "node:assert/strict";
import { test } from "node:test";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { fixture, options } from "./browser-fixture.ts";

test(
  "avatar preview is local until Save, appears across the private shell and can be removed",
  options,
  async (t) => {
    const { clean, openChat, page, context, origin } = await fixture(t);
    const writes: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/identity/avatar" && request.method() === "POST")
        writes.push(request.postData()!);
    });
    const url = `${origin}/identity/avatar`;
    await openChat();
    await page.evaluate("window.zorroSpeech.choose('browser')");
    const settings = page.locator("#zorro-settings");
    await page.locator("#agent").click();
    await page.locator("#agent-me").click();
    await page.locator("#agent-voice").click();
    const input = settings.getByLabel("Choose avatar file");
    await input.waitFor({ state: "attached" });
    await input.setInputFiles({ name: "bad.jpg", mimeType: "image/jpeg", buffer: Buffer.from("<svg/>") });
    await settings.getByText("Couldn’t read that picture.", { exact: false }).waitFor();
    const source = createCanvas(400, 200);
    const ctx = source.getContext("2d");
    ctx.fillStyle = "red";
    ctx.fillRect(0, 0, 400, 200);
    ctx.fillStyle = "#123456";
    ctx.fillRect(100, 0, 200, 200);
    const file = { name: "private-original.png", mimeType: "image/png", buffer: await source.encode("png") };
    await input.setInputFiles(file);
    await settings.locator("canvas").waitFor();
    const engine = settings.getByRole("combobox", { name: "Speech", exact: true });
    const prompts: string[] = [];
    page.once("dialog", async (dialog) => {
      prompts.push(dialog.message());
      await dialog.dismiss();
    });
    await engine.selectOption("");
    assert.deepEqual(prompts, ["Leave without saving your changes?"]);
    assert.equal(await engine.inputValue(), "browser");
    assert.equal(await settings.locator("canvas").isVisible(), true);
    assert.equal(await page.evaluate("window.zorroSpeech.choice()"), "browser");
    await settings.getByText("Cancel", { exact: true }).click();
    await settings.locator("canvas").waitFor({ state: "hidden" });
    assert.equal(writes.length, 0);
    await input.setInputFiles(file);
    await settings.getByText("Save picture", { exact: true }).click();
    await settings.getByText("Use default", { exact: true }).waitFor();
    assert.equal(writes.length, 1);
    assert.ok(!writes[0]!.includes(file.name));
    const marks = ["#agent > img", "#agent-me img", "#rail .avatar img"];
    for (const selector of marks)
      await page.locator(`${selector}[src^="/identity/avatar?"]`).waitFor({ state: "attached" });
    const guest = await context.browser()!.newContext({ ignoreHTTPSErrors: true });
    try {
      assert.equal((await guest.request.get(url)).status(), 401);
      const data = JSON.parse(writes[0]!);
      assert.equal((await guest.request.post(url, { data })).status(), 403);
      assert.equal((await guest.request.post(url, { data, headers: { origin } })).status(), 401);
    } finally {
      await guest.close();
    }
    const received = await context.request.get(url);
    assert.equal(received.headers()["content-type"], "image/png");
    const result = await loadImage(await received.body());
    assert.deepEqual([result.width, result.height], [160, 160]);
    ctx.drawImage(result, 0, 0);
    assert.deepEqual([...ctx.getImageData(2, 2, 1, 1).data], [18, 52, 86, 255]);
    await settings.getByRole("switch", { name: "Animate during calls" }).click();
    await page.reload();
    await page.locator('#agent > img[src^="/identity/avatar?"]').waitFor();
    await page.evaluate("window.zorroCall()");
    await page.locator('#call-avatar img[src^="/identity/avatar?"]').waitFor({ state: "attached" });
    assert.equal(await page.locator("#zorro-call").getAttribute("data-motion"), "off");
    await page.keyboard.press("Escape");
    await page.evaluate("window.zorroSettings('voice')");
    await settings.getByText("Use default", { exact: true }).click();
    await page.locator('#agent > img[src="/mark.svg"]').waitFor();
    for (const selector of marks) assert.equal(await page.locator(selector).getAttribute("src"), "/mark.svg");
    assert.equal((await context.request.get(url)).status(), 404);
    assert.equal(writes.length, 2);
    clean();
  },
);
