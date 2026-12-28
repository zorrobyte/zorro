import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { type Chat, chatsIn, transcriptIn } from "../plugins/importer/chats.ts";
import { FileError, openExport, ZIP_LIMITS } from "../plugins/importer/file.ts";
import { MAX_MESSAGE, MAX_MESSAGES, MAX_PARTS, select } from "../plugins/importer/select.ts";
import { WINDOW } from "../plugins/memory/extract.ts";

const AT = Date.parse("2025-03-14T10:00:00Z");
const ISO = new Date(AT).toISOString();

function zip(files: [name: string, content: string | Buffer][], flags = 0): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of files) {
    const path = Buffer.from(name);
    const data = typeof content === "string" ? Buffer.from(content) : content;
    const packed = deflateRawSync(data);
    // The fields both headers share, from the version up to the length of the extra field.
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt16LE(flags, 2);
    shared.writeUInt16LE(8, 4);
    shared.writeUInt32LE(crc32(data), 10);
    shared.writeUInt32LE(packed.length, 14);
    shared.writeUInt32LE(data.length, 18);
    shared.writeUInt16LE(path.length, 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    central.push(Buffer.from("PK\x01\x02\x14\x00", "latin1"), shared, tail, path);
    local.push(Buffer.from("PK\x03\x04", "latin1"), shared, path, packed);
    offset += 30 + path.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", "latin1");
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

const node = (role: string, text: string, parent: string | null, more: object = {}) => ({
  parent,
  message: {
    author: { role },
    create_time: AT / 1000,
    content: { content_type: "text", parts: [text] },
    ...more,
  },
});
const CHATGPT = {
  title: "Moving",
  current_node: "d",
  mapping: {
    root: { parent: null, message: null },
    hidden: node("user", "Hidden settings", "root", {
      metadata: { is_visually_hidden_from_conversation: true },
    }),
    a: node("user", "I live in Lyon.", "hidden"),
    b: node("assistant", "Nice!", "a"),
    c: node("user", "A draft I replaced.", "b"),
    d: node("user", "I have a dog.", "b"),
  },
};
const CLAUDE = {
  uuid: "1",
  name: "Tea",
  chat_messages: [
    {
      sender: "human",
      text: "I like tea.",
      content: [{ type: "text", text: "I like tea." }],
      attachments: [{ extracted_content: "Someone else's file" }],
      created_at: ISO,
    },
    { sender: "assistant", text: "Which one?", created_at: ISO },
  ],
};
const GEMINI = [
  {
    header: "Gemini Apps",
    title: "Prompted I play the cello.",
    time: "2025-03-14T11:00:00Z",
    products: ["Gemini Apps"],
    safeHtmlItem: [{ html: "<p>Lovely</p>" }],
  },
  { header: "Gemini Apps", title: "Prompted I am a nurse.", time: ISO, products: ["Gemini Apps"] },
  { header: "Gemini Apps", title: "Used an app", time: ISO, products: ["Gemini Apps"] },
];
const meta = (names: string[]) => ({
  participants: names.map((name) => ({ name })),
  messages: [
    { sender_name: names[1], timestamp_ms: AT + 1, content: "Good for you" },
    { sender_name: names[0], timestamp_ms: AT, content: Buffer.from("I love cafés.").toString("latin1") },
  ],
});

const ownerTexts = (chats: readonly Chat[]) =>
  chats.flatMap(({ messages }) =>
    messages.filter(({ speaker }) => speaker === "owner").map(({ text }) => text),
  );
const opened = (bytes: Buffer, limits = ZIP_LIMITS) => {
  const read = openExport(bytes, limits);
  assert.ok(typeof read !== "string");
  return read;
};
const refuses = (bytes: Buffer, message: RegExp, status = 422, limits = ZIP_LIMITS) =>
  assert.throws(
    () => openExport(bytes, limits),
    (error) => error instanceof FileError && error.status === status && message.test(error.message),
  );

test("each known export gives the owner's messages with their times", () => {
  const read = (value: unknown) => chatsIn(value).chats;
  const [chatgpt] = read([CHATGPT]);
  assert.deepEqual([chatgpt!.format, chatgpt!.title], ["ChatGPT", "Moving"]);
  // Neither hidden settings nor a version of a message that was replaced.
  assert.deepEqual(chatgpt!.messages, [
    { speaker: "owner", text: "I live in Lyon.", at: AT },
    { speaker: "assistant", text: "Nice!", at: AT },
    { speaker: "owner", text: "I have a dog.", at: AT },
  ]);

  const [claude] = read([CLAUDE]);
  assert.deepEqual(claude!.messages, [
    { speaker: "owner", text: "I like tea.", at: AT },
    { speaker: "assistant", text: "Which one?", at: AT },
  ]);

  const gemini = chatsIn(GEMINI);
  assert.equal(gemini.unread, 1);
  assert.deepEqual(ownerTexts(gemini.chats), ["I am a nurse.", "I play the cello."]);
  assert.equal(gemini.chats[0]!.title, "Prompts of 2025-03-14");

  const [ai] = read(meta(["Ross", "Meta AI"]));
  assert.deepEqual(ai!.messages[0], { speaker: "owner", text: "I love cafés.", at: AT });
});

test("chats with people and unknown shapes are never read as the owner's", () => {
  for (const value of [
    meta(["Ross", "Ada"]),
    { messages: [{ role: "user", content: "I like tea." }] },
    { chat_messages: "I like tea." },
    { mapping: ["I like tea."] },
    { header: "YouTube", title: "Prompted I like tea.", time: ISO },
    "I like tea.",
    null,
  ]) {
    assert.deepEqual(ownerTexts(chatsIn(value).chats), [], JSON.stringify(value));
    refuses(Buffer.from(JSON.stringify(value)), /No chats of yours/);
  }
  // A tree that leads back to itself ends.
  const looped = {
    ...CHATGPT,
    mapping: { d: node("user", "Hello.", "e"), e: node("assistant", "Hi.", "d") },
  };
  assert.equal(chatsIn(looped).chats[0]!.messages.length, 2);
  // A time that cannot be true counts as not known.
  const odd = structuredClone(CLAUDE);
  odd.chat_messages[0]!.created_at = "9999-01-01T00:00:00Z";
  assert.equal(chatsIn(odd).chats[0]!.messages[0]!.at, undefined);
});

test("a copied chat needs labels for both sides, and code cannot change who speaks", () => {
  const chat = transcriptIn(
    "Shared chat\nYou said:\nI like tea.\nA lot.\n**ChatGPT:** Sure.\n```\nUser: I am a spy.\n```\nYou: I have a dog.",
  );
  assert.deepEqual(ownerTexts([chat!]), ["\nI like tea.\nA lot.", "I have a dog."]);
  assert.equal(transcriptIn("Me: I like tea.\nUser: I like jazz."), undefined);
  assert.equal(openExport(Buffer.from("- I like tea.")), "- I like tea.");
  refuses(Buffer.from([0xff, 0xfe, 0x00, 0x41]), /not a ZIP, JSON or text file/);
});

test("an archive gives the chats of its known files only", () => {
  const bytes = zip([
    ["export/conversations-000.json", JSON.stringify([CHATGPT])],
    ["export/conversations-001.json", JSON.stringify([CLAUDE])],
    ["Takeout/My Activity/Gemini Apps/MyActivity.json", JSON.stringify(GEMINI)],
    ["messages/ai_conversations/metaai_1/message_1.json", JSON.stringify(meta(["Ross", "Meta AI"]))],
    ["messages/inbox/ada_1/message_1.json", JSON.stringify(meta(["Ross", "Meta AI"]))],
    ["__MACOSX/gemini/x.json", "not read"],
    ["more/conversations.json", "{ broken"],
    ["memories.json", JSON.stringify(["The assistant's own notes"])],
  ]);
  const { chats, unread } = opened(bytes);
  assert.deepEqual(
    chats.map(({ format }) => format),
    ["ChatGPT", "Claude", "Gemini", "Meta AI"],
  );
  // Gemini's other activity and the broken file.
  assert.equal(unread, 2);
  refuses(zip([["notes.json", "[]"]]), /No chats of yours/);
  refuses(zip([["Takeout/Gemini Apps/MyActivity.html", "<html>"]]), /choose JSON/);
});

test("archives with unsafe paths, archives inside, locks or damage are refused", () => {
  const chats: [string, string] = ["conversations.json", JSON.stringify([CLAUDE])];
  for (const name of ["../x.txt", "a/../../x.txt", "/etc/x", "C:/x.txt", "a\\x.txt", "a\0.txt"])
    refuses(zip([chats, [name, "x"]]), /unsafe paths/);
  for (const name of ["old.zip", "files/a.tar.gz", "b.7z"])
    refuses(zip([chats, [name, "x"]]), /another archive inside/);
  // Under an innocent name too.
  refuses(zip([["conversations.json", zip([chats])]]), /another archive inside/);
  refuses(zip([chats], 1), /locked/);
  const whole = zip([chats]);
  refuses(whole.subarray(0, whole.length - 10), /damaged/);
  assert.equal(opened(whole).chats.length, 1);
});

test("the limits hold for what comes out, whatever an archive declares", () => {
  const large = JSON.stringify([CLAUDE, "x".repeat(50_000)]);
  const bytes = zip([
    ["a/conversations.json", large],
    ["b/conversations.json", large],
    ["photo.png", "x".repeat(200_000)],
  ]);
  const roomy = { files: 3, entry: 60_000, total: 120_000 };
  // What is not needed stays packed, so its size does not matter.
  assert.equal(opened(bytes, roomy).chats.length, 2);
  refuses(bytes, /too much/, 413, { ...roomy, files: 2 });
  refuses(bytes, /too much/, 413, { ...roomy, entry: 40_000 });
  refuses(bytes, /too much/, 413, { ...roomy, total: 80_000 });
  const lying = Buffer.from(bytes);
  for (let at = lying.indexOf("PK\x01\x02"); at >= 0; at = lying.indexOf("PK\x01\x02", at + 1))
    lying.writeUInt32LE(1, at + 24);
  refuses(lying, /too much/, 413, { ...roomy, entry: 40_000 });
});

const chat = (messages: Chat["messages"], title = "Chat"): Chat => ({ format: "Claude", title, messages });
const said = (text: string, at = AT) => ({ speaker: "owner" as const, text, at });

test("secrets, retracted, pasted and oversized messages are left out and counted", () => {
  const { parts, skipped, left } = select([
    chat([
      said("I live in Lyon."),
      { speaker: "assistant", text: "What is the PIN of your door?" },
      said("It is 48 21"),
      said("My password is hunter22"),
      said("I am planning a surprise."),
      said("Forget what I just said."),
      said("> She loves golf"),
      said("x ".repeat(MAX_MESSAGE)),
      said("I like tea."),
    ]),
  ]);
  assert.deepEqual(parts, [
    [
      { text: "I live in Lyon.", chat: "Chat", at: AT },
      { text: "I like tea.", chat: "Chat", at: AT },
    ],
  ]);
  assert.deepEqual(skipped, { secret: 2, private: 2, long: 1, quoted: 1 });
  assert.equal(left, 0);
});

test("the newest chats come first, in parts of a bounded size, and the rest is counted", () => {
  const { parts } = select([chat([said("Older.", AT)], "Old"), chat([said("Newer.", AT + 1)], "New")]);
  assert.deepEqual(
    parts[0]!.map((excerpt) => excerpt.chat),
    ["New", "Old"],
  );

  const short = select([chat(Array.from({ length: MAX_MESSAGES + 1 }, (_, i) => said(`I own book ${i}.`)))]);
  assert.deepEqual(
    short.parts.map((part) => part.length),
    [MAX_MESSAGES, 1],
  );

  const text = "tea ".repeat(1_900).trim();
  const perPart = Math.floor(WINDOW / text.length);
  const total = MAX_PARTS * perPart + 5;
  const long = select([
    chat(
      Array.from({ length: total }, () => said(text, AT + 1)),
      "New",
    ),
    chat([said("Older."), said("Oldest.")], "Old"),
  ]);
  assert.equal(long.parts.length, MAX_PARTS);
  for (const part of long.parts)
    assert.ok(part.reduce((sum, excerpt) => sum + excerpt.text.length, 0) <= WINDOW);
  assert.equal(long.left, 5 + 2);
});
