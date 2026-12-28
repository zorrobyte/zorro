/** Reads the answer of another assistant as separate statements. Pure: nothing is stored or sent anywhere. */
import { MAX_TEXT, statementKey } from "../memory/manage.ts";
import { hasSecret, optsOut } from "../memory/screen.ts";

/** More than anyone wants to look through at once. The rest can follow in a second round. */
export const MAX_ITEMS = 300;

export interface Found {
  text: string;
  /** The heading it stood under. Only shown, never imported. */
  category?: string;
  /** What the owner wrote in an exported chat, and where. Only shown too. */
  source?: { quote: string; chat: string; at?: number };
}

export interface Item extends Found {
  /** `repeat` says the same as an earlier item. The last three cannot be imported as they are. */
  status: "new" | "repeat" | "secret" | "private" | "long";
}

export interface Reviewed {
  items: Item[];
  /** Statements past the limit. */
  left: number;
}

export interface Preview extends Reviewed {
  /** Lines around the list, such as an introduction, that were not taken as statements. */
  skipped: number;
}

const BULLET = /^(\s*)(?:[-*•–+]|\d{1,3}[.)])\s+(.*)$/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const HEADING = /^(?:#{1,6}\s+(.+)|\*\*([^*]+)\*\*:?|([^.!?:]{1,60}):)$/;
const DATED = /^\[(\d{4}(?:-\d{2}){0,2}|unknown|no date)\]\s*[-–—:.]*\s*(.+)$/i;

const plain = (text: string) =>
  text
    .replace(/\*\*|`/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** Without Markdown, and with its date behind it, because memory dates the statement itself by the import. */
function tidy(raw: string): string {
  const text = plain(raw);
  const [, date, rest] = DATED.exec(text) ?? [];
  if (!date || !rest) return text;
  return /^\d/.test(date) ? `${rest} (noted ${date})` : rest;
}

function fromLines(text: string): { found: Found[]; skipped: number } {
  const lines = text.split(/\r?\n/);
  const listed = lines.some((line) => BULLET.test(line) || DATED.test(line.trim()));
  const found: (Found & { parent?: string })[] = [];
  let category: string | undefined;
  /** "- Ada:" with its own list below it. */
  let parent: { indent: number; label: string } | undefined;
  let last: Found | undefined;
  let skipped = 0;

  const add = (line: string) => {
    const item = {
      text: line,
      ...(category ? { category } : {}),
      ...(parent ? { parent: parent.label } : {}),
    };
    found.push(item);
    return item;
  };

  for (const line of lines) {
    if (!line.trim() || RULE.test(line)) {
      last = undefined;
      continue;
    }
    const bullet = BULLET.exec(line);
    if (bullet) {
      const [, space = "", content = ""] = bullet;
      if (parent && space.length <= parent.indent) parent = undefined;
      const label = plain(content);
      if (label.endsWith(":")) {
        parent = { indent: space.length, label };
        last = undefined;
      } else last = add(content);
      continue;
    }
    const heading = HEADING.exec(line.trim());
    if (heading) {
      category = plain(heading[1] ?? heading[2] ?? heading[3] ?? "").replace(/:$/, "");
      parent = undefined;
      last = undefined;
    } else if (listed && last && /^\s/.test(line)) last.text += ` ${line.trim()}`;
    else if (listed && !DATED.test(line.trim())) {
      last = undefined;
      skipped++;
    } else {
      parent = undefined;
      last = add(line);
    }
  }
  return {
    found: found.map(({ parent: label, text: raw, ...rest }) => ({
      ...rest,
      text: label ? `${label} ${tidy(raw)}` : tidy(raw),
    })),
    skipped,
  };
}

function fromJson(value: unknown, category?: string): Found[] {
  const under = category ? { category } : {};
  if (typeof value === "string") return [{ text: tidy(value), ...under }];
  if (Array.isArray(value)) return value.flatMap((entry) => fromJson(entry, category));
  if (value === null || typeof value !== "object") return [];
  const entry = value as Record<string, unknown>;
  const text = [entry.text, entry.fact, entry.memory, entry.content].find((part) => typeof part === "string");
  if (typeof text === "string")
    return [
      { text: tidy(text), ...(typeof entry.category === "string" ? { category: entry.category } : under) },
    ];
  return Object.entries(entry).flatMap(([name, part]) =>
    ["string", "number", "boolean"].includes(typeof part)
      ? [{ text: plain(`${name}: ${part}`), ...under }]
      : fromJson(part, name),
  );
}

/** What is inside the code blocks when there are any: assistants write around them. A cut-off block still counts. */
function unfenced(pasted: string): string {
  const blocks = Array.from(
    pasted.matchAll(/```[^\n]*\n([\s\S]*?)(?:\n[ \t]*```|$)/g),
    ([, block]) => block!,
  );
  return blocks.some((block) => block.trim()) ? blocks.join("\n") : pasted;
}

function read(pasted: string): { found: Found[]; skipped: number } {
  const text = unfenced(pasted).trim();
  if (/^[[{]/.test(text))
    try {
      const found = fromJson(JSON.parse(text));
      if (found.length) return { found, skipped: 0 };
    } catch {
      // A line can start with a bracket too, as dates do.
    }
  return fromLines(text);
}

/** Marks what can be imported as it is. */
export function review(found: readonly Found[], owner: string): Reviewed {
  const stated = found
    .map((item) => ({ item, key: statementKey(item.text, owner) }))
    .filter(({ key }) => key !== "");
  const seen = new Set<string>();
  const items = stated.slice(0, MAX_ITEMS).map(({ item, key }): Item => {
    const repeated = seen.has(key);
    seen.add(key);
    const status = hasSecret(item.text)
      ? "secret"
      : optsOut(item.text)
        ? "private"
        : item.text.length > MAX_TEXT
          ? "long"
          : repeated
            ? "repeat"
            : "new";
    return { ...item, status };
  });
  return { items, left: stated.length - items.length };
}

export function preview(pasted: string, owner: string): Preview {
  const { found, skipped } = read(pasted);
  return { ...review(found, owner), skipped };
}
