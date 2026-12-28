/** People and groups on the /knowledge page, on a small stand-in for the browser and a fake API. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import type { Label, Memory } from "../plugins/memory/claims.ts";
import { PAGE } from "../plugins/memory/page.ts";
import { peopleIn } from "../plugins/memory/people.ts";
import type { ShownFact } from "../plugins/memory/types.ts";

const script = /<script>([\s\S]*)<\/script>/.exec(PAGE)![1]!;

/** Just enough of an element. Setting markup is an error: everything must arrive as text. */
class Element {
  [property: string]: unknown;
  readonly tag: string;
  nodes: (Element | string)[] = [];
  attributes = new Map<string, string>();
  id = "";
  value = "";
  hidden = false;
  disabled = false;
  constructor(tag: string) {
    this.tag = tag;
  }
  set innerHTML(_: string) {
    throw new Error("Pages must not set markup");
  }
  get textContent(): string {
    return this.nodes.map((node) => (typeof node === "string" ? node : node.textContent)).join(" ");
  }
  set textContent(text: string) {
    this.nodes = text ? [text] : [];
  }
  get childNodes() {
    return this.nodes;
  }
  append(...nodes: (Element | string)[]) {
    this.nodes.push(...nodes);
  }
  replaceChildren(...nodes: (Element | string)[]) {
    this.nodes = nodes;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  focus() {}
  all(): Element[] {
    return this.nodes.flatMap((node) => (typeof node === "string" ? [] : [node, ...node.all()]));
  }
}

const settle = () => setTimeout(5);

async function open(facts: ShownFact[]) {
  const state = { facts, broken: false, paths: [] as string[], saved: [] as unknown[] };
  const serve = (url: URL, body?: { id: string; about: Label[] }): Response => {
    switch (url.pathname) {
      case "/knowledge/facts": {
        const type = url.searchParams.has("person") ? "person" : "group";
        const name = url.searchParams.get(type);
        const matches = ({ about = [] }: ShownFact) =>
          name === null || about.some((label) => label.type === type && label.name === name);
        return Response.json({ facts: state.facts.filter(matches) });
      }
      case "/knowledge/people":
        if (state.broken) return Response.json({ error: "Broken" }, { status: 502 });
        return Response.json(peopleIn(state.facts as unknown as Memory[]));
      case "/knowledge/label": {
        state.saved.push(body);
        const { id, about } = body!;
        state.facts = state.facts.map((fact) => (fact.id === id ? { ...fact, about } : fact));
        return Response.json({ stored: state.facts.filter((fact) => fact.id === id) });
      }
      case "/memory/status":
        return Response.json({ ready: true, enabled: true, claims: facts.length, mode: "lexical" });
      case "/memory/capture":
        return Response.json({ enabled: false, threads: [] });
      case "/memory/pages":
        return Response.json({ pages: [] });
      default:
        return Response.json({ error: "Not found" }, { status: 404 });
    }
  };
  const elements = new Map<string, Element>();
  for (const [, tag, before, id, after] of PAGE.slice(0, PAGE.indexOf("<script>")).matchAll(
    /<(\w+)([^<>]*) id="(\w+)"([^<>]*)>/g,
  ))
    elements.set(
      id!,
      Object.assign(new Element(tag!), { id, hidden: /\bhidden\b/.test(`${before} ${after}`) }),
    );
  runInNewContext(script, {
    document: {
      getElementById: (id: string) => elements.get(id) ?? null,
      createElement: (tag: string) => new Element(tag),
    },
    window: { addEventListener() {} },
    location: { origin: "http://localhost:7800" },
    crypto: { randomUUID: () => "request-1" },
    HTMLButtonElement: {
      [Symbol.hasInstance]: (value: unknown) => value instanceof Element && value.tag === "button",
    },
    URL,
    fetch: async (path: string, init?: { body: string }) => {
      state.paths.push(path);
      return serve(new URL(path, "http://localhost:7800"), init && JSON.parse(init.body));
    },
  });
  await settle();
  const part = (id: string) => {
    const found = elements.get(id);
    assert.ok(found, `There is no #${id}`);
    return found;
  };
  const press = async (target: Element) => {
    (target.onclick as (event: object) => unknown)({ currentTarget: target });
    await settle();
  };
  const button = (within: Element, name: string) => {
    const found = within.all().find(({ tag, textContent }) => tag === "button" && textContent === name);
    assert.ok(found, `There is no button ${name} in: ${within.textContent}`);
    return found;
  };
  const field = (name: string) =>
    part("facts")
      .all()
      .find(({ attributes }) => attributes.get("aria-label") === name)!;
  return {
    state,
    part,
    press,
    button,
    field,
    names: () => part("people").nodes.map((node) => (node as Element).textContent),
    submit: async () => {
      const form = part("facts")
        .all()
        .find(({ tag }) => tag === "form")!;
      (form.onsubmit as (event: object) => unknown)({ preventDefault() {}, submitter: button(form, "Save") });
      await settle();
    },
  };
}

test("the owner labels a fact, and lists what is known about one person", async () => {
  const page = await open([
    { id: "f1", text: "Ada sings." },
    { id: "f2", text: "Ben rows." },
  ]);
  assert.deepEqual(page.names(), []);
  assert.equal(page.part("peopleNote").textContent, "Nobody yet.");

  const facts = page.part("facts");
  await page.press(page.button(facts, "Label"));
  page.field("People, one per line").value = " Ada \n\nSmith, John\n";
  page.field("Groups, one per line").value = "<b>Choir</b>";
  await page.submit();
  assert.deepEqual(page.state.saved, [
    {
      id: "f1",
      about: [
        { type: "person", name: "Ada" },
        { type: "person", name: "Smith, John" },
        { type: "group", name: "<b>Choir</b>" },
      ],
    },
  ]);
  assert.equal(page.part("note").textContent, "Labels saved.");
  assert.ok(facts.textContent.includes("About Ada, Smith, John, <b>Choir</b> (group)"));
  assert.deepEqual(page.names(), ["Ada · 1 fact", "Smith, John · 1 fact", "<b>Choir</b> (group) · 1 fact"]);
  assert.equal(page.part("everyone").hidden, true);

  await page.press(page.button(page.part("people"), "Ada · 1 fact"));
  assert.ok(page.state.paths.includes("/knowledge/facts?person=Ada"));
  assert.match(facts.textContent, /Ada sings/);
  assert.doesNotMatch(facts.textContent, /Ben rows/);
  assert.equal(
    page.button(page.part("people"), "Ada · 1 fact").attributes.get("aria-pressed"),
    "true",
    "the chosen one is marked",
  );
  assert.equal(page.part("everyone").hidden, false);
  await page.press(page.part("everyone"));
  assert.match(facts.textContent, /Ben rows/);
  assert.equal(page.part("everyone").hidden, true);
});

test("the form starts from the labels there are, and leaving it changes nothing", async () => {
  const about: Label[] = [
    { type: "person", name: "Ada" },
    { type: "person", name: "Ben" },
  ];
  const page = await open([{ id: "f1", text: "Ada and Ben sing.", about }]);
  const facts = page.part("facts");
  await page.press(page.button(facts, "Label"));
  assert.equal(page.field("People, one per line").value, "Ada\nBen");
  assert.equal(page.field("Groups, one per line").value, "");
  await page.press(page.button(facts, "Cancel"));
  assert.match(facts.textContent, /About Ada, Ben/);
  assert.deepEqual(page.state.saved, []);

  await page.press(page.button(facts, "Label"));
  page.field("People, one per line").value = "";
  await page.submit();
  assert.deepEqual(page.state.saved, [{ id: "f1", about: [] }]);
  assert.deepEqual(page.names(), []);
});

test("facts are shown when people cannot be read", async () => {
  const page = await open([{ id: "f1", text: "Ada sings." }]);
  page.state.broken = true;
  await page.press(page.part("everyone"));
  assert.match(page.part("facts").textContent, /Ada sings/);
  assert.equal(page.part("peopleNote").textContent, "People and groups could not be read.");
  assert.equal(page.part("note").textContent, "");
});
