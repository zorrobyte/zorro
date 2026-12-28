/** The language of the interface: language.js on a small stand-in for the browser. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(join(import.meta.dirname, "../app/public/language.js"), "utf8");

type When = number | string | Date;
type Format = (at: When, options?: Intl.DateTimeFormatOptions) => string;
interface Language {
  choices: Record<string, string>;
  locale: string;
  tag: string;
  get(): string;
  set(code: string): void;
  t(key: string, vars?: Record<string, string | number>): string;
  translate(root?: unknown): void;
  name(code: string): string;
  list(names: string[]): string;
  shortcut(keys: { key: string; shift?: boolean }, mac?: boolean): string;
  date: Format;
  time: Format;
  dateTime: Format;
  age(at: When, now?: number): string;
  ago(at: When, now?: number): string;
}

class Element {
  textContent: string;
  childElementCount: number;
  attributes: Map<string, string>;
  constructor(attributes: Record<string, string>, textContent = "", childElementCount = 0) {
    this.attributes = new Map(Object.entries(attributes));
    this.textContent = textContent;
    this.childElementCount = childElementCount;
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
}
/** Finds by attribute, which is all the script asks for. */
const within = (elements: Element[]) => ({
  querySelectorAll(selector: string) {
    const name = /^\[([\w-]+)\]$/.exec(selector)?.[1];
    assert.ok(name, selector);
    return elements.filter((element) => element.attributes.has(name));
  },
});

interface Options {
  /** What the browser asks for, the most wanted first. */
  languages?: string[];
  /** Shared by the tabs of one browser. */
  stored?: Map<string, string>;
  /** Storage throws, as in some private windows. */
  blocked?: boolean;
  elements?: Element[];
  /** The script runs in the head, before the rest of the page is there. */
  loading?: boolean;
  source?: string;
}

function open(options: Options = {}) {
  const { stored = new Map<string, string>(), blocked = false, elements = [], source = script } = options;
  const listeners = new Map<string, (() => void)[]>();
  const listen = (where: string) => (type: string, listener: () => void) =>
    void listeners.set(`${where} ${type}`, [...(listeners.get(`${where} ${type}`) ?? []), listener]);
  const root: Record<string, string> = { lang: "en" };
  const document = {
    hidden: false,
    readyState: options.loading ? "loading" : "interactive",
    documentElement: root,
    addEventListener: listen("document"),
    ...within(elements),
  };
  const navigator = { languages: options.languages ?? ["en-US"], language: "en-US" };
  const allowed = () => {
    if (blocked) throw new Error("Storage is blocked");
    return stored;
  };
  /** The languages that were announced to the other scripts. */
  const announced: string[] = [];
  // No fetch and no other way out: a request would fail the test.
  const context: Record<string, unknown> = {
    document,
    navigator,
    CustomEvent,
    localStorage: {
      getItem: (key: string) => allowed().get(key) ?? null,
      setItem: (key: string, value: string) => void allowed().set(key, value),
    },
    addEventListener: listen("window"),
    dispatchEvent: (event: CustomEvent<string>) => {
      assert.equal(event.type, "zorro-language");
      announced.push(event.detail);
    },
  };
  context.window = context;
  runInNewContext(source, context);
  return {
    root,
    document,
    navigator,
    announced,
    language: context.zorroLanguage as Language,
    tell: (event: string) => {
      const found = listeners.get(event);
      assert.ok(found, `Nothing listens to ${event}`);
      for (const listener of found) listener();
    },
  };
}
const speaking = (code: string, languages?: string[]) => {
  const { language } = open({ languages });
  language.set(code);
  return language;
};

// ---- Which language ----

test("the interface follows the browser until a language is chosen", () => {
  for (const [languages, locale, tag] of [
    [["fr-CA", "en"], "fr", "fr-CA"],
    [["de-DE", "es-MX", "en"], "es", "es-MX"],
    [["en-GB"], "en", "en-GB"],
    // None of these is there, so it is English.
    [["de", "ja"], "en", "en"],
    // Intl refuses the first one.
    [["en-US@posix", "fr"], "fr", "fr"],
  ] as const) {
    const page = open({ languages: [...languages] });
    assert.deepEqual([page.language.locale, page.language.tag], [locale, tag], languages.join());
    assert.equal(page.root.lang, locale);
    assert.equal(page.language.get(), "");
    assert.deepEqual(page.announced, [], "nothing changed since the page began");
  }

  const page = open({ languages: ["en-US"] });
  page.navigator.languages = ["es-ES"];
  page.tell("window languagechange");
  assert.equal(page.language.locale, "es");
  page.language.set("fr");
  page.navigator.languages = ["en-US"];
  page.tell("window languagechange");
  assert.equal(page.language.locale, "fr", "a choice does not follow the browser");
  page.language.set("");
  assert.equal(page.language.locale, "en");
  assert.deepEqual(page.announced, ["es", "fr", "en"]);
});

test("a choice is kept for the next page and reaches the other tabs, also one that a phone had frozen", () => {
  const stored = new Map<string, string>();
  const [first, second, frozen] = [open({ stored }), open({ stored }), open({ stored })];
  first.language.set("es");
  assert.deepEqual([...stored], [["zorro.language", "es"]]);
  assert.equal(first.root.lang, "es");

  second.tell("window storage");
  second.tell("window storage");
  assert.equal(second.root.lang, "es");
  assert.deepEqual(second.announced, ["es"], "announced once");

  frozen.document.hidden = true;
  frozen.tell("document visibilitychange");
  assert.equal(frozen.root.lang, "en", "a tab that is being hidden has nothing to do");
  frozen.document.hidden = false;
  frozen.tell("document visibilitychange");
  assert.equal(frozen.root.lang, "es");
  first.language.set("fr");
  frozen.tell("window pageshow");
  assert.equal(frozen.root.lang, "fr");

  const next = open({ stored });
  assert.deepEqual([next.language.get(), next.root.lang], ["fr", "fr"]);
});

test("with blocked storage a choice lasts as long as the page", () => {
  const page = open({ blocked: true });
  page.language.set("fr");
  page.tell("window pageshow");
  assert.deepEqual([page.language.get(), page.language.locale], ["fr", "fr"]);
  page.language.set("");
  assert.deepEqual([page.language.get(), page.language.locale], ["", "en"]);
});

test("an unknown language is refused, and one in the storage counts as no choice", () => {
  for (const value of ["de", "constructor", "es-MX", " "]) {
    const page = open({ stored: new Map([["zorro.language", value]]), languages: ["fr"] });
    assert.deepEqual([page.language.get(), page.language.locale], ["", "fr"], value);
    assert.throws(() => page.language.set(value), /no such language/, value);
    assert.equal(page.language.locale, "fr");
  }
});

test("languages are offered in their own words and named in the current one", () => {
  const { language } = open();
  assert.deepEqual({ ...language.choices }, { en: "English", es: "Español", fr: "Français" });
  assert.deepEqual(["en", "es", "fr"].map(language.name), ["English", "Spanish", "French"]);
  language.set("es");
  assert.deepEqual(["en", "es", "fr"].map(language.name), ["inglés", "español", "francés"]);
  language.set("fr");
  assert.deepEqual(["en", "es", "fr"].map(language.name), ["anglais", "espagnol", "français"]);
  assert.equal(language.name("not a language"), "not a language");
});

test("no language here is written from right to left, so the direction of the page is left alone", () => {
  const page = open();
  for (const code of Object.keys(page.language.choices)) {
    page.language.set(code);
    assert.deepEqual({ ...page.root }, { lang: code });
  }
});

// ---- Texts ----

type Text = string | { one: string; other: string };
/** The table as it is in the script. */
const texts: Record<string, Text[]> = runInNewContext(
  `({${/const TEXTS = \{\n([\s\S]*?)\n {2}\};/.exec(script)![1]!}})`,
);
const formsOf = (text: Text) => (typeof text === "string" ? [text] : [text.one, text.other]);

test("every text is there in every language, with the same blanks to fill in", () => {
  const languages = Object.keys(open().language.choices);
  assert.ok(Object.keys(texts).length > 150);
  const blanks = (text: string) => [...text.matchAll(/\{\w+\}/g)].map(([blank]) => blank).sort();
  for (const [key, row] of Object.entries(texts)) {
    assert.equal(row.length, languages.length, key);
    const expected = blanks(formsOf(row[0]!)[0]!);
    for (const text of row)
      for (const form of formsOf(text)) {
        assert.ok(form && form === form.trim(), key);
        assert.deepEqual(blanks(form), expected, `${key}: ${form}`);
      }
  }
});

test("the main parts of the interface are in Spanish and French", () => {
  for (const [key, english, spanish, french] of [
    ["nav.settings", "Settings", "Ajustes", "Réglages"],
    ["chats.new", "New chat", "Nuevo chat", "Nouvelle discussion"],
    ["chat.send", "Send", "Enviar", "Envoyer"],
    ["search.none", "Nothing found.", "No se ha encontrado nada.", "Aucun résultat."],
    ["settings.language", "Language", "Idioma", "Langue"],
  ] as const) {
    assert.equal(speaking("en").t(key), english);
    assert.equal(speaking("es").t(key), spanish);
    assert.equal(speaking("fr").t(key), french);
  }
});

test("a number picks the singular or the plural of its language and is written its way", () => {
  const results = (code: string, count: number) => speaking(code).t("search.count", { count });
  assert.deepEqual(
    [0, 1, 2].map((count) => results("en", count)),
    ["0 results", "1 result", "2 results"],
  );
  assert.deepEqual(
    [0, 1, 2].map((count) => results("es", count)),
    ["0 resultados", "1 resultado", "2 resultados"],
  );
  // Nothing is singular in French.
  assert.deepEqual(
    [0, 1, 2].map((count) => results("fr", count)),
    ["0 résultat", "1 résultat", "2 résultats"],
  );
  assert.equal(results("en", 12345), "12,345 results");
  assert.equal(results("es", 12345), "12.345 resultados");
  assert.match(results("fr", 12345), /^12\s345 résultats$/);
  // Spanish and French have a form of their own for millions, which the table leaves to the plural.
  assert.match(results("fr", 1_000_000), /résultats$/);
});

test("what the owner wrote goes into a text as it is", () => {
  const { t } = speaking("fr");
  const title = "$& $1 {title} {count} <b>Trip</b>";
  assert.equal(t("chats.delete.title", { title }), `Supprimer «\u00a0${title}\u00a0»\u00a0?`);
  assert.equal(t("chats.options", { title: "" }), "Options de ");
  // A blank that was forgotten can be seen, and nothing comes from the prototype.
  assert.equal(t("chats.options"), "Options de {title}");
  assert.equal(t("chats.options", { Title: "Trip" }), "Options de {title}");
});

test("a text without a translation is shown in English, and an unknown key as itself", () => {
  const row = '["Search settings", "Buscar en los ajustes", ';
  const plural = '{ one: "{count} résultat", other: "{count} résultats" }';
  assert.ok(script.includes(row) && script.includes(plural));
  const source = script
    .replace(row, () => '["Search settings", undefined, ')
    .replace(plural, () => "undefined");
  const { language } = open({ source });
  language.set("es");
  assert.equal(language.t("settings.search"), "Search settings");
  language.set("fr");
  assert.equal(language.t("settings.search"), "Rechercher dans les réglages");
  // The English words with the English plural: French would have said "0 result".
  assert.equal(language.t("search.count", { count: 0 }), "0 results");
  for (const key of ["no.such.key", "constructor", ""]) assert.equal(language.t(key), key);
});

test("the keys have the names that are on the keyboard", () => {
  const search = { key: "k" };
  const chat = { key: "o", shift: true };
  for (const [code, ...expected] of [
    ["en", "Ctrl+K", "Ctrl+Shift+O", "Enter", "Esc"],
    ["es", "Ctrl+K", "Ctrl+Mayús+O", "Intro", "Esc"],
    ["fr", "Ctrl+K", "Ctrl+Maj+O", "Entrée", "Échap"],
  ] as const) {
    const { shortcut, t } = speaking(code);
    assert.deepEqual([shortcut(search), shortcut(chat), t("key.enter"), t("key.escape")], expected);
    // The signs on a Mac are the same everywhere.
    assert.deepEqual([shortcut(search, true), shortcut(chat, true)], ["⌘K", "⇧⌘O"]);
  }
  assert.match(speaking("es").t("search.help"), /Intro/);
  assert.match(speaking("fr").t("search.help"), /Entrée/);
});

// ---- The page ----

test("only what is marked changes, once the page is there and at every change", () => {
  const settings = new Element({ "data-t": "nav.settings" }, "Settings");
  const chat = new Element({
    "data-t-aria-label": "chats.new",
    "data-t-title": "chats.new",
    "aria-label": "New chat",
    title: "New chat",
  });
  const box = new Element({ "data-t-placeholder": "chat.message", placeholder: "Message Zorro" });
  const message = new Element({ title: "Settings" }, "Settings");
  const parent = new Element({ "data-t": "chats.side" }, "Side chats 3", 1);
  const page = open({
    languages: ["es"],
    loading: true,
    elements: [settings, chat, box, message, parent],
  });
  assert.equal(page.root.lang, "es", "known before anything is drawn");
  assert.equal(settings.textContent, "Settings", "the rest of the page is not there yet");

  page.document.readyState = "interactive";
  page.tell("document DOMContentLoaded");
  assert.equal(settings.textContent, "Ajustes");
  assert.equal(chat.getAttribute("aria-label"), "Nuevo chat");
  assert.equal(chat.getAttribute("title"), "Nuevo chat");
  assert.equal(chat.textContent, "");
  assert.equal(box.getAttribute("placeholder"), "Escribe a Zorro");

  page.language.set("fr");
  assert.equal(settings.textContent, "Réglages");
  assert.equal(box.getAttribute("placeholder"), "Écrire à Zorro");
  page.language.set("en");
  assert.equal(settings.textContent, "Settings");

  assert.deepEqual([message.textContent, message.getAttribute("title")], ["Settings", "Settings"]);
  assert.equal(parent.textContent, "Side chats 3", "the elements inside would be lost");
});

test("a part that was added later is translated by itself", () => {
  const { language } = open({ languages: ["fr"] });
  const [inside, outside] = [new Element({ "data-t": "chat.send" }), new Element({ "data-t": "chat.send" })];
  language.translate(within([inside]));
  assert.deepEqual([inside.textContent, outside.textContent], ["Envoyer", ""]);
});

// ---- Dates and times ----

test("dates are written as in the language, with the region of the browser when it has one", () => {
  const at = Date.UTC(2026, 2, 5, 15, 30);
  const day = { month: "long", day: "numeric", timeZone: "UTC" } as const;
  assert.equal(speaking("en").date(at, day), "March 5");
  assert.equal(speaking("en", ["en-GB"]).date(at, day), "5 March");
  assert.equal(speaking("es", ["en-GB"]).date(at, day), "5 de marzo");
  assert.equal(speaking("fr").date(at, day), "5 mars");

  const clock = { timeStyle: "short", timeZone: "UTC" } as const;
  assert.match(speaking("en").time(at, clock), /^3:30\sPM$/);
  assert.equal(speaking("fr").time(at, clock), "15:30");
  const both = { dateStyle: "long", ...clock } as const;
  assert.match(speaking("fr").dateTime(new Date(at), both), /^5 mars 2026.*15:30$/);

  const { date, time, dateTime } = speaking("es");
  assert.match(date(at), /2026/);
  assert.match(time(at), /^\d{1,2}:\d{2}$/);
  assert.match(dateTime("2026-03-05T15:30:00Z"), /2026.*\d:\d{2}/);
  for (const format of [date, time, dateTime]) assert.equal(format("no date"), "");
});

test("how long ago something was is short, and gives way to the date", () => {
  const now = Date.UTC(2026, 2, 20, 12);
  const MINUTE = 60e3;
  const DAY = 24 * 60 * MINUTE;
  const english = speaking("en");
  for (const [past, age, ago] of [
    [0, "now", "now"],
    // The clock of the server can be ahead.
    [-MINUTE, "now", "now"],
    [5 * MINUTE, "5m", "5m ago"],
    [59.9 * MINUTE, "59m", "59m ago"],
    [3 * 60 * MINUTE, "3h", "3h ago"],
    [6.9 * DAY, "6d", "6d ago"],
  ] as const)
    assert.deepEqual([english.age(now - past, now), english.ago(now - past, now)], [age, ago]);

  const spring = now - 10 * DAY;
  assert.equal(english.age(spring, now), english.date(spring, { month: "short", day: "numeric" }));
  assert.equal(english.ago(spring, now), "1w ago");
  const winter = now - 40 * DAY;
  assert.equal(english.ago(winter, now), english.date(winter));
  for (const words of [english.age("no date", now), english.ago("no date", now)]) assert.equal(words, "");

  const [spanish, french] = [speaking("es"), speaking("fr")];
  assert.equal(spanish.age(now, now), "ahora");
  assert.match(spanish.ago(now - 5 * MINUTE, now), /^hace 5\s?min$/);
  assert.match(french.ago(now - 5 * MINUTE, now), /^il y a 5\s?min$/);
  assert.match(french.age(now - 2 * DAY, now), /^2\s?j$/);
});

test("names are listed as in the language", () => {
  const names = (code: string) => {
    const { list, t } = speaking(code);
    return list(["search.source.chats", "search.source.goals", "search.source.files"].map((key) => t(key)));
  };
  assert.equal(names("en"), "chats, goals, and files");
  assert.equal(names("es"), "chats, objetivos y archivos");
  assert.equal(names("fr"), "discussions, objectifs et fichiers");
});
