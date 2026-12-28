import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { QUICK_CHAT_SCRIPT } from "../src/commands.ts";
import { parseKeys, QUICK_CHAT_KEYS, SHOW_HIDE_KEYS } from "../src/shortcuts.ts";

test("keys are written in one way", () => {
  for (const keys of QUICK_CHAT_KEYS) assert.equal(parseKeys(keys), keys);
  assert.equal(parseKeys("alt+ctrl+q"), "Ctrl+Alt+Q");
  assert.equal(parseKeys(" Shift + Ctrl + SPACE "), "Ctrl+Shift+Space");
});

test("keys that are taken by Zorro, ordinary commands or nonsense are refused", () => {
  const refused = [
    ...[undefined, null, 7, ["Ctrl+Alt+J"], "", "J", "Space", "Alt+Space", "Ctrl+J", "Ctrl+Alt", "Ctrl+Alt+"],
    ...["Ctrl+Shift+A", "Ctrl+Ctrl+J", "Ctrl+Alt+Alt+J", "Cmd+Alt+J", "Ctrl+Alt+F4", "Ctrl+Alt+Delete", "Ctrl+Alt+é"],
    ...[SHOW_HIDE_KEYS, "alt+ctrl+z"],
  ];
  for (const raw of refused) assert.equal(parseKeys(raw), undefined, String(raw));
});

interface Page {
  chat?: boolean;
  keys?: boolean;
  covered?: boolean;
  active?: object;
  areas?: object[];
}
/** Runs the script on a page of stand-ins, and tells its answer and what it did. */
function ask({ chat = false, keys = false, covered = false, active, areas = [] }: Page) {
  const did: string[] = [];
  const rows = ["compose", "chat"].map((id) => ({ id, run: () => did.push(`run ${id}`) }));
  const elements: Record<string, object> = chat ? { form: {}, text: { focus: () => did.push("focus") } } : {};
  const answer: unknown = runInNewContext(QUICK_CHAT_SCRIPT, {
    window: keys ? { zorroKeys: { rows: () => rows } } : {},
    document: {
      getElementById: (id: string) => elements[id] ?? null,
      querySelector: () => (covered ? {} : null),
      querySelectorAll: () => areas,
      activeElement: active ?? null,
    },
  });
  return { answer, did };
}
const field = (value: string, props = {}) => ({ tagName: "INPUT", value, matches: () => true, ...props });
const area = (value: string, shown = true) => ({ value, defaultValue: "", getClientRects: () => (shown ? [{}] : []) });

test("in a chat the client's own shortcut runs, or the message box gets the focus without it", () => {
  assert.deepEqual(ask({ chat: true, keys: true }), { answer: "here", did: ["run chat"] });
  assert.deepEqual(ask({ chat: true }), { answer: "here", did: ["focus"] });
});

test("a page is left only when nothing on it could be lost", () => {
  const busy: Page[] = [
    { covered: true },
    { active: { tagName: "IFRAME" } },
    { active: { tagName: "DIV", isContentEditable: true, textContent: "words" } },
    { active: field("words") },
    { areas: [area(""), area("words")] },
  ];
  for (const page of busy) assert.deepEqual(ask({ keys: true, ...page }), { answer: "busy", did: [] });
  const free: Page[] = [
    {},
    { active: { tagName: "BODY", matches: () => false } },
    { active: field(" ") },
    { active: field("on", { matches: () => false }) },
    { areas: [area(""), area("words", false)] },
  ];
  for (const page of free) assert.deepEqual(ask({ keys: true, ...page }), { answer: "leave", did: [] });
});

test("the web client still has what the script relies on", () => {
  const read = (name: string) => readFileSync(new URL(`../../app/public/${name}`, import.meta.url), "utf8");
  assert.match(read("keys.js"), /id: "chat",[^\n]*run: openChat/);
  assert.match(read("keys.js"), /rows: \(\) => usable\(\)/);
  assert.match(read("page.html"), /<form id="form">\s*<textarea id="text"[^>]* autofocus/);
  assert.match(read("call.js"), /id: "zorro-call", hidden: true/);
});
