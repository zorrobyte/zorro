/** Prompt sections for one request only: the newest text is the only one, and all else stays as it was. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { withSection } from "../src/request-context.ts";

const KEY = "notes";
const tagged = (text: string, key = KEY) => `<${key}>\n${text}\n</${key}>`;
const tool = (name: string) => ({
  name,
  description: `The ${name} tool`,
  parameters: { type: "object" as const, properties: {} },
});

/** Pi freezes what it hands to a hook, so a change in place would throw. */
function frozen<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) frozen(child);
    Object.freeze(value);
  }
  return value;
}

/** A chat in which the section was added, changed, removed and added again, next to other changes. */
const transcript = (): Message[] =>
  frozen<Message[]>([
    {
      role: "system",
      content: "Base",
      sections: { persona: tagged("Kind", "persona"), [KEY]: tagged("first") },
      toolsAdded: [tool("search"), tool("fetch")],
      timestamp: 1,
    },
    { role: "user", content: `I quote ${tagged("first")}`, timestamp: 2 },
    fauxAssistantMessage(`You wrote ${tagged("first")}`),
    { role: "system", content: "", sections: { [KEY]: tagged("second") }, timestamp: 4 },
    {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "search",
      content: [{ type: "text", text: tagged("second") }],
      isError: false,
      timestamp: 5,
    },
    { role: "system", content: "", sections: { [KEY]: null }, timestamp: 6 },
    {
      role: "system",
      content: "",
      sections: { [KEY]: tagged("third") },
      toolsRemoved: [{ name: "fetch" }],
      timestamp: 7,
    },
    { role: "system", content: "Be brief", sections: { [KEY]: tagged("fourth") }, timestamp: 8 },
    { role: "system", content: "", sections: { [KEY]: null, persona: null }, timestamp: 9 },
    { role: "system", content: "", toolsAdded: [tool("write")], timestamp: 10 },
    { role: "user", content: "And now?", timestamp: 11 },
  ]);

const texts = (messages: readonly Message[], key = KEY) =>
  messages.flatMap((message) =>
    message.role === "system" && message.sections?.[key] !== undefined ? [message.sections[key]] : [],
  );
const others = (messages: readonly Message[]) => messages.filter(({ role }) => role !== "system");

test("a new text takes the place of every earlier one", () => {
  const before = transcript();
  assert.equal(texts(before).length, 6);
  const after = withSection(before, KEY, tagged("now"));
  assert.deepEqual(texts(after), [tagged("now")]);
  assert.deepEqual(after[0], {
    ...before[0],
    sections: { persona: tagged("Kind", "persona"), [KEY]: tagged("now") },
  });
  assert.deepEqual(withSection(after, KEY, tagged("now")), after, "a second time changes nothing");
});

test("without a text every earlier one is taken out, also the note that it was removed", () => {
  const before = transcript();
  const after = withSection(before, KEY, undefined);
  assert.deepEqual(texts(after), []);
  assert.deepEqual(
    after.map(({ timestamp }) => timestamp),
    before.map(({ timestamp }) => timestamp).filter((at) => at !== 4 && at !== 6),
    "only messages that said nothing else are gone",
  );
  assert.deepEqual(withSection(after, KEY, undefined), after);
});

test("other sections, instructions and tool changes stay", () => {
  const before = transcript();
  for (const text of [undefined, tagged("now")]) {
    const after = withSection(before, KEY, text);
    const at = (timestamp: number) => after.find((message) => message.timestamp === timestamp);
    assert.deepEqual(texts(after, "persona"), [tagged("Kind", "persona"), null]);
    assert.deepEqual(at(7), {
      role: "system",
      content: "",
      sections: {},
      toolsRemoved: [{ name: "fetch" }],
      timestamp: 7,
    });
    assert.deepEqual(at(8), { role: "system", content: "Be brief", sections: {}, timestamp: 8 });
    assert.equal(at(10), before[9]);
    assert.deepEqual(getCurrentTools(after), getCurrentTools(before));
    assert.deepEqual(
      getCurrentTools(after).map(({ name }) => name),
      ["search", "write"],
    );
  }
});

test("what the owner, the assistant and tools wrote is not touched, even when it looks the same", () => {
  const before = transcript();
  for (const text of [undefined, tagged("now")]) {
    const kept = others(withSection(before, KEY, text));
    assert.equal(kept.length, 4);
    for (const [index, message] of others(before).entries()) assert.equal(kept[index], message);
  }
});

test("a transcript without a system message gets one at the front", () => {
  const user: Message = frozen({ role: "user", content: "Hello", timestamp: 5 });
  const [first, second, ...rest] = withSection([user], KEY, tagged("now"));
  assert.deepEqual(first, {
    role: "system",
    content: "",
    sections: { [KEY]: tagged("now") },
    timestamp: 5,
  });
  assert.equal(second, user);
  assert.deepEqual(rest, []);
  assert.deepEqual(withSection([user], KEY, undefined), [user]);
  assert.deepEqual(withSection([], KEY, undefined), []);
});

test("two hooks with a section each do not get in each other's way, in any order", () => {
  const before = transcript();
  const list = tagged("- c1", "list");
  const one = withSection(withSection(before, KEY, tagged("now")), "list", list);
  const other = withSection(withSection(before, "list", list), KEY, tagged("now"));
  assert.deepEqual(one, other);
  assert.deepEqual([texts(one), texts(one, "list")], [[tagged("now")], [list]]);
  assert.deepEqual(texts(withSection(one, KEY, undefined), "list"), [list]);
});
