/** The look of the app: appearance.js on a small stand-in for the browser, and the colours of appearance.css. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { clientRoutes } from "../app/assets.ts";
import { gateway } from "../app/gateway.ts";

const PUBLIC = join(import.meta.dirname, "../app/public");
const read = (file: string) => readFileSync(join(PUBLIC, file), "utf8");
const script = read("appearance.js");
const withoutComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const css = withoutComments(read("appearance.css"));

interface Appearance {
  choices: Record<string, Record<string, string>>;
  get(name: string): string;
  set(name: string, value: string): void;
  reset(): void;
}

interface Options {
  /** Shared by the tabs of one browser. */
  stored?: Map<string, string>;
  /** Storage throws, as in some private windows. */
  blocked?: boolean;
  /** What the device prefers. */
  light?: boolean;
}

function open({ stored = new Map(), blocked = false, light = false }: Options = {}) {
  const listeners = new Map<string, (() => void)[]>();
  const listen = (where: string) => (type: string, listener: () => void) =>
    void listeners.set(`${where} ${type}`, [...(listeners.get(`${where} ${type}`) ?? []), listener]);
  const device = { matches: light, addEventListener: listen("device") };
  const asked: string[] = [];
  const properties = new Map<string, string>();
  const root = {
    dataset: {} as Record<string, string>,
    style: { setProperty: (name: string, value: string) => void properties.set(name, value) },
  };
  const bar = { content: "" };
  const document = {
    hidden: false,
    documentElement: root,
    querySelector: (selector: string) => (selector === 'meta[name="theme-color"]' ? bar : null),
    addEventListener: listen("document"),
  };
  const allowed = () => {
    if (blocked) throw new Error("Storage is blocked");
    return stored;
  };
  // No fetch and no other way out: a request would fail the test.
  const context: Record<string, unknown> = {
    document,
    localStorage: {
      getItem: (key: string) => allowed().get(key) ?? null,
      setItem: (key: string, value: string) => void allowed().set(key, value),
    },
    matchMedia: (query: string) => {
      asked.push(query);
      return device;
    },
    addEventListener: listen("window"),
  };
  context.window = context;
  runInNewContext(script, context);
  return {
    root,
    properties,
    bar,
    asked,
    document,
    look: context.zorroAppearance as Appearance,
    tell: (event: string) => {
      const found = listeners.get(event);
      assert.ok(found, `Nothing listens to ${event}`);
      for (const listener of found) listener();
    },
    prefer(value: boolean) {
      device.matches = value;
      this.tell("device change");
    },
  };
}

test("the look is dark at first, whatever the device prefers", () => {
  for (const light of [false, true]) {
    const page = open({ light });
    assert.deepEqual(page.root.dataset, {
      zorroTheme: "dark",
      zorroAccent: "blue",
      zorroMotion: "full",
      zorroSize: "1",
    });
    assert.equal(page.look.get("theme"), "dark");
  }
});

test("matching the device follows it while the page is open, and a fixed theme does not", () => {
  const page = open();
  assert.deepEqual(page.asked, ["(prefers-color-scheme: light)"]);
  page.look.set("theme", "system");
  assert.equal(page.root.dataset.zorroTheme, "dark");
  page.prefer(true);
  assert.equal(page.root.dataset.zorroTheme, "light");
  assert.equal(page.look.get("theme"), "system");
  page.prefer(false);
  assert.equal(page.root.dataset.zorroTheme, "dark");

  page.look.set("theme", "light");
  page.prefer(true);
  page.prefer(false);
  assert.equal(page.root.dataset.zorroTheme, "light");
});

test("a choice reaches the other tabs, also one that a phone had frozen, and the next page", () => {
  const stored = new Map<string, string>();
  const [first, second, frozen] = [open({ stored }), open({ stored }), open({ stored })];
  first.look.set("theme", "light");
  first.look.set("accent", "purple");
  first.look.set("size", "1.3");
  second.tell("window storage");
  assert.deepEqual(second.root.dataset, {
    zorroTheme: "light",
    zorroAccent: "purple",
    zorroMotion: "full",
    zorroSize: "1.3",
  });
  assert.equal(second.properties.get("--zorro-size"), "1.3");

  assert.equal(frozen.root.dataset.zorroTheme, "dark");
  frozen.document.hidden = true;
  frozen.tell("document visibilitychange");
  assert.equal(frozen.root.dataset.zorroTheme, "dark", "a tab that is being hidden has nothing to do");
  frozen.document.hidden = false;
  frozen.tell("document visibilitychange");
  assert.deepEqual(frozen.root.dataset, first.root.dataset);
  first.look.set("theme", "dark");
  frozen.tell("window pageshow");
  assert.equal(frozen.root.dataset.zorroTheme, "dark");

  assert.deepEqual(open({ stored }).root.dataset, first.root.dataset);
  assert.deepEqual([...stored.keys()].sort(), ["zorro.look.accent", "zorro.look.size", "zorro.look.theme"]);
  first.look.reset();
  assert.deepEqual(open({ stored }).root.dataset, open().root.dataset);
});

test("with blocked storage a choice lasts as long as the page", () => {
  const page = open({ blocked: true });
  page.look.set("theme", "light");
  page.tell("window pageshow");
  assert.equal(page.root.dataset.zorroTheme, "light");
  assert.equal(page.look.get("theme"), "light");
  page.look.reset();
  assert.equal(page.root.dataset.zorroTheme, "dark");
});

test("choices of earlier versions still work, and odd values count as no choice", () => {
  const earlier = { "zorro.look.theme": "light", "zorro.look.size": "0.9", "zorro.look.motion": "less" };
  assert.deepEqual(open({ stored: new Map(Object.entries(earlier)) }).root.dataset, {
    zorroTheme: "light",
    zorroAccent: "blue",
    zorroMotion: "less",
    zorroSize: "0.9",
  });
  // "Page default" was stored as nothing.
  assert.equal(open({ stored: new Map([["zorro.look.theme", ""]]) }).look.get("theme"), "dark");

  const names = ["theme", "accent", "size", "motion"];
  for (const value of ["odd", "constructor", "9; } body { display: none"]) {
    const page = open({ stored: new Map(names.map((name) => [`zorro.look.${name}`, value])) });
    assert.deepEqual(page.root.dataset, open().root.dataset, value);
    for (const name of names) assert.throws(() => page.look.set(name, value), /no such choice/, name);
  }
});

test("the pages have the look before anything is drawn", async () => {
  const routes = clientRoutes();
  for (const path of ["/", "/desk"]) {
    const html = await routes[`GET ${path}`]!().text();
    // Everything before the first element that is drawn is the head, which has no tag of its own here.
    const head = html.slice(0, html.search(/<body>|<div/));
    const at = (part: string) => {
      const index = head.indexOf(part);
      assert.ok(index > 0, `${path}: ${part}`);
      return index;
    };
    // Not deferred, and after the tag it changes.
    assert.ok(at('<meta name="theme-color"') < at('<script src="/appearance.js"></script>'));
    assert.ok(at('href="/shell.css"') < at('<link rel="stylesheet" href="/appearance.css">'));
    assert.equal(html.split("/appearance.js").length, 2);
  }
  for (const [path, type] of [
    ["/appearance.js", "text/javascript"],
    ["/appearance.css", "text/css"],
  ] as const) {
    const response = routes[`GET ${path}`]!();
    assert.equal(response.headers.get("content-type"), `${type}; charset=utf-8`);
    assert.equal(await response.text(), read(path));
  }
});

test("with a sign-in, the script and the colours are only for those who are signed in", async () => {
  const origin = "https://zorro.example.com";
  const key = "appearance-test-key-".repeat(3);
  const app = gateway(1, origin, key);
  const signIn = await app(
    new Request(`${origin}/session`, {
      method: "POST",
      headers: { origin },
      body: new URLSearchParams({ key }),
    }),
  );
  const cookie = signIn.headers.get("set-cookie")!.split(";")[0]!;
  for (const path of ["/appearance.js", "/appearance.css"]) {
    const stranger = await app(new Request(origin + path));
    assert.equal(stranger.status, 401, path);
    assert.equal(await stranger.text(), "Sign in again");
    const owner = await app(new Request(origin + path, { headers: { cookie } }));
    assert.equal(owner.status, 200, path);
    assert.equal(await owner.text(), read(path));
  }
  assert.doesNotMatch(await (await app(new Request(origin))).text(), /appearance/);
});

// ---- Colours ----

/** The rules, each as its selectors and its declarations. */
const rules = Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g), ([, selectors, declarations]) => ({
  // Commas inside :is() do not separate rules.
  selectors: selectors!
    .replace(/\([^)]*\)/g, (part) => part.replaceAll(",", "\0"))
    .split(",")
    .map((selector) => selector.replaceAll("\0", ",").trim()),
  declarations: declarations!,
}));

test("every rule needs a choice on the root, and none reaches for the whole page or into frames", () => {
  assert.ok(rules.length > 20);
  for (const { selectors } of rules)
    for (const selector of selectors) {
      assert.match(selector, /^:root\[data-zorro-(?:theme|accent|size|motion)/);
      assert.doesNotMatch(selector, /\b(?:html|body|iframe)\b/);
    }
  assert.doesNotMatch(css, /@import|url\(/);
  // Only less motion applies to every element, and it has no colour.
  for (const { selectors, declarations } of rules)
    if (selectors.some((selector) => selector.includes("*"))) {
      assert.ok(selectors.every((selector) => selector.startsWith(":root[data-zorro-motion=less]")));
      assert.match(declarations, /animation: none !important; transition: none !important/);
      assert.doesNotMatch(declarations, /color|background|filter/);
    }
});

const variables = (declarations: string): Record<string, string> =>
  Object.fromEntries(
    Array.from(declarations.matchAll(/(--[\w-]+):\s*([^;]+);/g), ([, name, value]) => [name!, value!.trim()]),
  );
function rule(selector: string) {
  const found = rules.filter(({ selectors }) => selectors.includes(selector));
  assert.equal(found.length, 1, selector);
  return variables(found[0]!.declarations);
}
/** The variables on the root, in the order in which the more specific rules win. */
function palette(theme: string, accent: string) {
  const shell = variables(/:root\s*\{([^}]*)\}/.exec(withoutComments(read("shell.css")))![1]!);
  const all: Record<string, string> = { ...shell, ...rule(`:root[data-zorro-accent=${accent}]`) };
  if (theme === "light") {
    const light = ":root[data-zorro-theme=light]";
    Object.assign(all, rule(light), rule(`${light}[data-zorro-accent]`));
    Object.assign(all, rule(`${light}[data-zorro-accent=${accent}]`));
  }
  return (name: string) => {
    if (name === "white") return "#ffffff";
    // A colour, or the name of the variable that has it.
    const value = all[name] ?? "";
    const colour = all[/^var\((--[\w-]+)\)$/.exec(value)?.[1] ?? ""] ?? value;
    assert.match(colour, /^#[0-9a-f]{6}$/, `${theme} ${accent} ${name}`);
    return colour;
  };
}
/** Relative luminance and contrast as WCAG 2 defines them. */
function luminance(colour: string) {
  const [red, green, blue] = [1, 3, 5].map((at) => {
    const part = Number.parseInt(colour.slice(at, at + 2), 16) / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
}
function contrast(one: string, other: string) {
  const [dark, light] = [luminance(one), luminance(other)].sort((a, b) => a - b);
  return (light! + 0.05) / (dark! + 0.05);
}

test("text can be read in every theme with every accent", () => {
  const { choices } = open().look;
  for (const theme of ["dark", "light"])
    for (const accent of Object.keys(choices.accent!)) {
      const colour = palette(theme, accent);
      const enough = (text: string, ground: string, needed: number) => {
        const found = contrast(colour(text), colour(ground));
        assert.ok(found >= needed, `${theme} ${accent}: ${text} on ${ground} is ${found.toFixed(2)}`);
      };
      for (const ground of ["--bg", "--side", "--paper", "--mine"])
        for (const text of ["--fg", "--dim", "--go", "--bad"]) enough(text, ground, 4.5);
      enough("--go", "--tint", 4.5);
      enough("--bg", "--go", 4.5); // the main buttons of the chat
      enough("white", "--zorro-fill", 4.5);
      enough("white", "--warm", 4.5); // what the owner wrote
      enough("--zorro-fill", "--paper", 3); // a switch that is on
    }
});

test("the browser's bar has the background of the theme", () => {
  const page = open();
  for (const theme of ["light", "dark"]) {
    page.look.set("theme", theme);
    assert.equal(page.bar.content, palette(theme, "blue")("--bg"));
  }
});
