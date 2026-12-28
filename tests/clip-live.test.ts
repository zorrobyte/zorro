/**
 * Makes real clips from drawn shapes and a tone. Only with a real ffmpeg:
 *
 *   ZORRO_CLIPS_FFMPEG=/usr/bin/ffmpeg node --test tests/clip-live.test.ts
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import clips from "../plugins/clips/index.ts";
import { readMp4 } from "../plugins/clips/mp4.ts";
import library from "../plugins/library/index.ts";
import { HEARD_RATE, toWav } from "../plugins/speech/wav.ts";
import { openZorro } from "../src/kernel.ts";
import type { Plugin } from "../src/plugin.ts";

const FFMPEG = process.env.ZORRO_CLIPS_FFMPEG ?? "";
const NARRATION = "0123456789ab";

/** A circle on a plain background. */
function shape(width: number, height: number, background: string, circle: string): Buffer {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  context.fillStyle = background;
  context.fillRect(0, 0, width, height);
  context.fillStyle = circle;
  context.arc(width / 2, height / 2, Math.min(width, height) / 3, 0, 2 * Math.PI);
  context.fill();
  return canvas.toBuffer("image/png");
}

function tone(seconds: number): Buffer {
  const samples = new Int16Array(seconds * HEARD_RATE);
  for (const index of samples.keys())
    samples[index] = 8_000 * Math.sin((2 * Math.PI * 440 * index) / HEARD_RATE);
  return Buffer.from(toWav(new Uint8Array(samples.buffer)));
}

async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "zorro-clip-live-"));
  const saved: Buffer[] = [];
  /** Keeps the clips here, so that this does not depend on the library's part. */
  const shelf: Plugin = (zorro) => {
    zorro.services.clips = {
      readAudio: async (id) => (id === NARRATION ? { bytes: tone(1), ext: "wav", version: 1 } : undefined),
      saveVideo: async ({ title, bytes }) => {
        saved.push(bytes);
        return { id: "ba9876543210", version: 1, title };
      },
    };
    return {};
  };
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const app = await openZorro({
    config: {
      owner: "Owner",
      timezone: "UTC",
      port: 7800,
      model: `${model.provider}/${model.id}`,
      thinking: "off",
      providers: {},
      plugins: { clips: { enabled: true, ffmpeg: FFMPEG, timeoutSeconds: 120 } },
    },
    home,
    models,
    persona: "test",
    plugins: { library, shelf, clips },
  });
  t.after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  });
  const get = async (path: string) => (await app.fetch(new Request(`http://localhost${path}`))).json();
  return {
    home,
    async upload(name: string, bytes: Buffer): Promise<string> {
      const init = { method: "POST", body: new Uint8Array(bytes) };
      const response = await app.fetch(new Request(`http://localhost/library/upload?name=${name}`, init));
      return (await response.json()).item.id;
    },
    /** Asks for a clip and waits for it. */
    async make(body: Record<string, unknown>): Promise<Buffer> {
      const response = await app.fetch(
        new Request("http://localhost/clips", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      const answer = await response.json();
      assert.equal(response.status, 200, JSON.stringify(answer));
      while (true) {
        const found = (await get("/clips/jobs")).clips.find(
          ({ id }: { id: string }) => id === answer.clip.id,
        );
        if (found.status === "done") return saved.at(-1)!;
        assert.ok(["waiting", "making"].includes(found.status), JSON.stringify(found));
        await delay(50);
      }
    },
  };
}

/** The color at a place in a frame of a clip, each given as a part of the whole. */
async function pixel(t: TestContext, clip: Buffer, seconds: number, x: number, y: number) {
  const folder = mkdtempSync(join(tmpdir(), "zorro-clip-frame-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const [input, output] = [join(folder, "clip.mp4"), join(folder, "frame.png")];
  writeFileSync(input, clip);
  const args = ["-v", "error", "-nostdin", "-ss", String(seconds), "-i", input, "-frames:v", "1", output];
  await promisify(execFile)(FFMPEG, args);
  const image = await loadImage(output);
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  const at = [Math.floor(x * image.width), Math.floor(y * image.height)] as const;
  const [red = 0, green = 0, blue = 0] = context.getImageData(...at, 1, 1).data;
  return [red, green, blue];
}
const near = (actual: number[], expected: number[], what: string) =>
  assert.ok(
    actual.every((value, index) => Math.abs(value - expected[index]!) <= 24),
    `${what}: ${actual} instead of ${expected}`,
  );

const RED = [204, 51, 51];
const WHITE = [255, 255, 255];
const BLUE = [51, 51, 204];
const BLACK = [0, 0, 0];

test("a real ffmpeg makes clips that play", {
  skip: FFMPEG ? false : "Set ZORRO_CLIPS_FFMPEG to the path of an ffmpeg program.",
  timeout: 300_000,
}, async (t) => {
  const f = await fixture(t);
  const wide = await f.upload("wide.png", shape(1600, 900, "#cc3333", "#ffffff"));
  const square = await f.upload("square.png", shape(600, 600, "#3333cc", "#ffffff"));

  await t.test("still images with bars and a narration", async (t) => {
    const clip = await f.make({ images: [wide, square], seconds: [1, 1.5], narration: NARRATION });
    const facts = readMp4(clip)!;
    assert.deepEqual([facts.width, facts.height, facts.audio], [1280, 720, true]);
    assert.ok(Math.abs(facts.durationMs - 2500) <= 100, String(facts.durationMs));
    near(await pixel(t, clip, 0.5, 0.02, 0.5), RED, "the first background");
    near(await pixel(t, clip, 0.5, 0.5, 0.5), WHITE, "the first circle");
    near(await pixel(t, clip, 1.7, 0.02, 0.5), BLACK, "the bar beside the second");
    near(await pixel(t, clip, 1.7, 0.25, 0.1), BLUE, "the second background");
  });

  await t.test("a slow zoom, cut to fill a portrait", async (t) => {
    const clip = await f.make({
      images: [square, wide],
      seconds: 1,
      style: "motion",
      shape: "portrait",
      fit: "crop",
    });
    const facts = readMp4(clip)!;
    assert.deepEqual([facts.width, facts.height, facts.audio], [720, 1280, false]);
    assert.ok(Math.abs(facts.durationMs - 2000) <= 100, String(facts.durationMs));
    near(await pixel(t, clip, 0.5, 0.05, 0.02), BLUE, "the first background");
    near(await pixel(t, clip, 1.5, 0.05, 0.02), RED, "the second background");
    // The circle reaches a third of the height from the middle, and 12% further once it is zoomed in.
    near(await pixel(t, clip, 0, 0.5, 0.15), BLUE, "above the circle, before the zoom");
    near(await pixel(t, clip, 0.95, 0.5, 0.15), WHITE, "the same place, after the zoom");
  });

  await t.test("one image as a short square clip", async (t) => {
    const clip = await f.make({ images: [square], seconds: 0.2, shape: "square" });
    const facts = readMp4(clip)!;
    assert.deepEqual([facts.width, facts.height, facts.audio], [1080, 1080, false]);
    assert.ok(Math.abs(facts.durationMs - 200) <= 50, String(facts.durationMs));
    near(await pixel(t, clip, 0, 0.5, 0.5), WHITE, "the circle");
  });

  assert.deepEqual(readdirSync(join(f.home, "clips")), []);
});
