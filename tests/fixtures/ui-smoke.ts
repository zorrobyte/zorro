/**
 * Made-up content and checks for shared-ui.test.ts. Everything is stored in the temporary home of browser-fixture.ts,
 * and nothing in here is about a real person.
 */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { defineDoc } from "@earendil-works/pi-durable";
import type { Page } from "playwright-core";
import type { State } from "../../plugins/actions/state.ts";
import type { Action } from "../../plugins/actions/types.ts";
import { type Item, itemId, type Source } from "../../plugins/intelligence/evidence.ts";
import { Library } from "../../plugins/intelligence/index.ts";
import type { fixture } from "../browser-fixture.ts";

type Browser = Awaited<ReturnType<typeof fixture>>;
type App = Browser["app"];

export const DESKTOP = { width: 1280, height: 800 };
export const PHONE = { width: 390, height: 844 };

// ---- Content ----

/** Has what is most likely to be too wide for a phone. */
export const TRIP = `Take the ferry and stay **two nights**.

| Day | Morning | Afternoon | Evening | Where to sleep |
| --- | --- | --- | --- | --- |
| Saturday | Ferry at nine | Walk to the lighthouse | Harbour market | Campsite |
| Sunday | Swim | Bicycle tour | Soup by the fire | Campsite |

- [ ] Reserve the campsite
- [ ] Oil the bicycle chain

\`\`\`
ferry --from harbour --to island --day saturday --bicycles 2 --tents 1 --return sunday
\`\`\``;

export const FEED = "The ferry timetable changed";
export const IDEA = "A packing list that remembers";

/** Saves something as the owner, without going through its page. */
export async function save(app: App, path: string, body: object) {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

/** Puts entries in Feed and Ideas, as a background review would have. */
export async function seedInsights({ zorro }: App) {
  const at = Date.now() - 60_000;
  const entry = (item: Pick<Item, "kind" | "title" | "text" | "reason" | "idea">, quote: string): Item => {
    const source: Source = { kind: "chat", id: "1", speaker: "owner", at, quote };
    return { ...item, id: itemId(item), at, source, sources: [source] };
  };
  const items = [
    entry(
      {
        kind: "feed",
        title: FEED,
        text: "The first boat now leaves at nine. You planned to take the one at eight.",
        reason: "You asked about the ferry.",
      },
      "I want to take the ferry at eight.",
    ),
    entry(
      {
        kind: "idea",
        title: IDEA,
        text: "Keep one list for every trip, and tick off what is already packed.",
        reason: "You forgot the tent pegs last time.",
        idea: {
          category: "productivity",
          includes: ["A list to reuse", "A check on the evening before"],
          how: "Zorro would write the list with you and keep it in your files.",
        },
      },
      "I forgot the tent pegs again.",
    ),
  ];
  await zorro.harness.commit(async (tx) => {
    const library = await tx.doc(Library);
    for (const item of items) library.items[item.id] = item;
  }, zorro.ctx);
}

/** The document of the actions plugin, which keeps it to itself. */
const Queue = defineDoc<State>({
  kind: "zorro.actions",
  version: 1,
  scope: "session",
  initial: () => ({ actions: [], permissions: [] }),
  checkpointWhen: () => true,
});

export const APPROVALS = ["Open Notes", "Add “Pack the tent” to Home"] as const;

/** Two requests that wait for the owner. browser-fixture.ts has no connector, so they can only be declined. */
export async function seedApprovals({ zorro }: App) {
  const now = Date.now();
  const actions: Action[] = [
    { kind: "app_open", args: { app: "Notes" } },
    { kind: "reminder_create", args: { list: "Home", title: "Pack the tent" } },
  ];
  await zorro.harness.commit(async (tx) => {
    const queue = await tx.doc(Queue);
    for (const [index, action] of actions.entries())
      queue.actions.push({
        ...action,
        id: `smoke-${index}`,
        summary: APPROVALS[index]!,
        status: "pending",
        connector: "local",
        createdAt: now,
        updatedAt: now,
        why: "You asked for help with packing.",
        origin: { attended: true, task: "request:smoke", source: "owner", text: "Help me pack.", at: now },
      });
  }, zorro.ctx);
}

const scene = (sky: string, sea: string, shape: string) =>
  `<svg viewBox="0 0 600 400"><rect width="600" height="400" fill="${sky}"/><rect y="260" width="600" height="140" fill="${sea}"/>${shape}</svg>`;

export const PICTURES = {
  Harbour: scene("#f3b562", "#1f5673", '<path d="M180 250h240l-40 60H220z" fill="#7a2e1d"/>'),
  Lighthouse: scene("#8ab6d6", "#24506b", '<path d="M280 90h40l20 190h-80z" fill="#f6f1e7"/>'),
};

// ---- Checks ----

/** What the pages change on the server, and what the server fails at. browser-fixture.ts checks scripts and network. */
export function watch({ context }: Browser) {
  const writes: string[] = [];
  const failures: string[] = [];
  context.on("request", (request) => {
    if (!["GET", "HEAD"].includes(request.method())) writes.push(new URL(request.url()).pathname);
  });
  context.on("response", (response) => {
    if (response.status() >= 500) failures.push(`${response.status()} ${new URL(response.url()).pathname}`);
  });
  return { failures, writes };
}

/**
 * Every visible control in `scope` can be reached: it has a size and lies in the window, or in something that scrolls
 * to it. The page itself never scrolls sideways.
 */
export async function usable(page: Page, scope = "body") {
  const found = await page.locator(scope).evaluate((root) => {
    const slack = 1; // for fractions of a pixel
    const problems: string[] = [];
    const controls = [
      ...root.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea, summary"),
    ].filter((node) => node.checkVisibility({ visibilityProperty: true }));
    const { clientWidth, scrollHeight, scrollWidth } = document.documentElement;
    if (scrollWidth > clientWidth + slack) problems.push(`the page is ${scrollWidth} of ${clientWidth} wide`);

    for (const control of controls) {
      const words = control.getAttribute("aria-label") || control.textContent?.trim() || control.id;
      const label = `${control.tagName.toLowerCase()} “${words.slice(0, 40)}”`;
      const rect = control.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) {
        problems.push(`${label} has no size`);
        continue;
      }
      let { left, right, top, bottom } = rect;
      let fixed = getComputedStyle(control).position === "fixed";
      for (
        let parent = control.parentElement;
        parent && parent !== document.body && !fixed;
        parent = parent.parentElement
      ) {
        const style = getComputedStyle(parent);
        const edge = parent.getBoundingClientRect();
        if (style.overflowX !== "visible") {
          // Scrolling brings it to where the container is.
          if (style.overflowX !== "hidden" && parent.scrollWidth > parent.clientWidth)
            [left, right] = [edge.left, edge.right];
          else if (left < edge.left - slack || right > edge.right + slack)
            problems.push(`${label} is cut off at the side`);
        }
        if (style.overflowY !== "visible") {
          if (style.overflowY !== "hidden" && parent.scrollHeight > parent.clientHeight)
            [top, bottom] = [edge.top, edge.bottom];
          else if (top < edge.top - slack || bottom > edge.bottom + slack)
            problems.push(`${label} is cut off at the top or bottom`);
        }
        fixed = style.position === "fixed";
      }
      if (left < -slack || right > innerWidth + slack) problems.push(`${label} is beside the window`);
      // What is fixed does not move when the page scrolls.
      const highest = fixed ? 0 : -scrollY;
      const lowest = fixed ? innerHeight : Math.max(innerHeight, scrollHeight - scrollY);
      if (top < highest - slack || bottom > lowest + slack)
        problems.push(`${label} is above or below the page`);
    }
    return { count: controls.length, problems };
  });
  const where = `${new URL(page.url()).pathname} ${scope}`;
  assert.ok(found.count > 0, `${where} has controls`);
  assert.deepEqual(found.problems, [], where);
}

/** Presses Tab until the focus is back where it began, and describes every stop. */
export async function tabStops(page: Page, most = 100) {
  type Stop = { key: string; id: string; name: string; outlined: boolean; shown: boolean };
  const stops: Stop[] = [];
  for (let presses = 0; presses < most; presses++) {
    await page.keyboard.press("Tab");
    const stop = await page.evaluate((): Stop | undefined => {
      const node = document.activeElement;
      // Between the last control and the first one, the focus is on the browser itself.
      if (!node || node === document.body) return undefined;
      const { outlineStyle, outlineWidth } = getComputedStyle(node);
      const { left, right, top, bottom, width, height } = node.getBoundingClientRect();
      const words = node.getAttribute("aria-label") || node.textContent?.trim();
      const name = words || node.getAttribute("title") || "";
      return {
        key: [node.tagName, node.id, name, node.getAttribute("href")].join("|"),
        id: node.id,
        name,
        outlined: outlineStyle !== "none" && Number.parseFloat(outlineWidth) > 0,
        shown: width > 0 && height > 0 && right > 0 && bottom > 0 && left < innerWidth && top < innerHeight,
      };
    });
    if (!stop) continue;
    if (stop.key === stops[0]?.key) return stops;
    stops.push(stop);
  }
  return assert.fail(`Tab does not come back round: ${stops.map(({ name }) => name).join(", ")}`);
}

/** Keeps a picture of the page, only when ZORRO_UI_SNAPSHOTS names a folder for them. */
export async function snapshot(page: Page, name: string) {
  const folder = process.env.ZORRO_UI_SNAPSHOTS;
  if (!folder) return;
  assert.ok(isAbsolute(folder), "ZORRO_UI_SNAPSHOTS must be an absolute path");
  mkdirSync(folder, { recursive: true });
  await page.screenshot({ path: join(folder, `${name}.png`), fullPage: true, animations: "disabled" });
}
