/**
 * Giving the page a file the owner picked. Only to a file field that can be seen in the page itself: never a hidden
 * one, one in a frame, or another one than was shown. The file goes from memory to the page and is not written to disk.
 */
import type { ElementHandle, Page } from "playwright-core";
import { within } from "./within.ts";

/** What the owner is shown about the field. */
export interface FileField {
  /** Valid for one use, and until the next search. */
  ref: string;
  /** The exact address of the page. */
  url: string;
  label: string;
  /** The kinds of file the page asks for, as it writes them. */
  accept: string;
}

export interface OwnerFile {
  name: string;
  type: string;
  /** Base64. */
  data: string;
}

export interface PageFiles {
  /** The one file field in view. Throws when there is none, or more than one. */
  find(): Promise<FileField>;
  /**
   * Checks that the field is still what was shown, asks `current` last, and gives it the file. Throws when nothing was
   * given. "uncertain" means that the page did not say, so it may have the file.
   */
  give(ref: string, file: OwnerFile, current: () => boolean): Promise<"given" | "uncertain">;
}

const MAX_FIELDS = 50;
const PAGE_TIMEOUT = 10_000;
/** A page may answer a file with a dialog, which ends only when the owner answers it. */
const GIVE_TIMEOUT = 3_000;
const SLOW = "The page did not respond in time.";
const CHANGED = "The page changed, so it did not get the file. Start again.";

type Seen = Omit<FileField, "ref">;
type Order = { expected: string; file: OwnerFile | null };

// The next two functions run inside the page, so they can use nothing from this file.

function findFileFields(limit: number) {
  const found: Element[] = [];
  const visit = (root: Document | ShadowRoot) => {
    for (const node of root.querySelectorAll("*")) {
      if (found.length >= limit) return;
      if (node.matches("input[type=file]")) found.push(node);
      if (node.shadowRoot) visit(node.shadowRoot);
    }
  };
  visit(document);
  return found;
}

/**
 * Describes the field, or says in a word why it cannot be used. With a file it also hands that over, if the field still
 * is as expected. All in one go, so the page cannot change between the check and the file.
 */
function useFileField(node: Element, { expected, file }: Order): Seen | string {
  const field = node as HTMLInputElement;
  if (!field.isConnected || field.ownerDocument !== document) return "gone";
  if (field.localName !== "input" || field.type !== "file") return "unusable";
  if (field.matches(":disabled") || field.webkitdirectory) return "unusable";
  let opacity = 1;
  for (let at: Element | null = field; at; ) {
    opacity *= Number(getComputedStyle(at).opacity);
    at = at.parentElement ?? (at.getRootNode() as Partial<ShadowRoot>).host ?? null;
  }
  if (opacity < 0.5 || !field.checkVisibility({ visibilityProperty: true })) return "hidden";
  field.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const box = field.getBoundingClientRect();
  const root = field.getRootNode() as Document | ShadowRoot;
  const top = root.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
  // Too small to notice, outside the view, cut off or covered.
  if (box.width < 8 || box.height < 8 || top !== field) return "hidden";
  const names = [
    field.getAttribute("aria-label"),
    // biome-ignore lint: useDomNodeTextContent would add the hidden text of a label
    ...Array.from(field.labels ?? [], (label) => label.innerText),
    field.title,
    field.name,
  ].map((text) => (text ?? "").replace(/\s+/g, " ").trim().slice(0, 160));
  const seen = {
    url: location.href,
    label: names.find(Boolean) ?? "",
    accept: field.accept.slice(0, 500),
  };
  if (!file) return seen;
  if (JSON.stringify(seen) !== expected) return "changed";
  const bytes = Uint8Array.from(atob(file.data), (letter) => letter.charCodeAt(0));
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], file.name, { type: file.type }));
  field.files = transfer.files;
  field.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  field.dispatchEvent(new Event("change", { bubbles: true }));
  return "given";
}

/** `shown` is the page the owner sees now, which another tab can replace. */
export function createPageFiles(shown: () => Page): PageFiles {
  let counter = 0;
  let offered: { ref: string; page: Page; handle: ElementHandle<Element>; seen: Seen } | undefined;
  const look: Order = { expected: "", file: null };
  const drop = (handle: ElementHandle<Element> | undefined) => void handle?.dispose().catch(() => {});

  const usable = async (page: Page) => {
    const found: { handle: ElementHandle<Element>; seen: Seen }[] = [];
    const list = await page.evaluateHandle(findFileFields, MAX_FIELDS + 1);
    const items = [...(await list.getProperties()).values()];
    if (items.length > MAX_FIELDS) throw new Error("This page has too many file fields to choose from.");
    for (const item of items) {
      const handle = item.asElement() as ElementHandle<Element> | null;
      if (!handle) continue;
      const seen = await handle.evaluate(useFileField, look);
      if (typeof seen === "string") drop(handle);
      else found.push({ handle, seen });
    }
    await list.dispose();
    return found;
  };

  return {
    async find() {
      drop(offered?.handle);
      offered = undefined;
      const page = shown();
      const [field, other] = await within(usable(page), PAGE_TIMEOUT, SLOW);
      if (!field)
        throw new Error(
          "There is no file field to be seen on this page. Hidden ones and those in frames are not used.",
        );
      if (other)
        throw new Error(
          "There is more than one file field on this page, so it is not clear which one you mean.",
        );
      if (page !== shown() || page.url() !== field.seen.url) throw new Error("The page changed. Try again.");
      const ref = `f${++counter}`;
      offered = { ref, page, ...field };
      return { ref, ...field.seen };
    },
    async give(ref, file, current) {
      const offer = offered;
      if (offer?.ref !== ref) throw new Error(CHANGED);
      offered = undefined;
      const { page, handle, seen } = offer;
      const expected = JSON.stringify(seen);
      try {
        // First without the file, so that a page that is gone is told from one that may have taken it.
        const now = await within(handle.evaluate(useFileField, look), PAGE_TIMEOUT, SLOW).catch(() => "gone");
        if (JSON.stringify(now) !== expected || page !== shown() || page.url() !== seen.url || !current())
          throw new Error(CHANGED);
        const order: Order = { expected, file };
        const outcome = await within(handle.evaluate(useFileField, order), GIVE_TIMEOUT, SLOW).catch(
          () => "uncertain",
        );
        if (outcome === "given" || outcome === "uncertain") return outcome;
        throw new Error(CHANGED);
      } finally {
        drop(handle);
      }
    },
  };
}
