/** What the /knowledge and /memory APIs send to pages. */
import type { Memory, Page } from "./claims.ts";

/** The messages a fact was learned from. A fact can be traced to the group sent together, not to one of them. */
export interface ChatOrigin {
  label: string;
  /** Opens the first of those messages, or only its chat when that message was deleted. */
  href?: string;
}

/** `path` and `line` are where the fact stands in the dated log, when that is known. `about` is the owner's labels. */
export interface ShownFact extends Partial<Pick<Memory, "path" | "line" | "about">> {
  id: string;
  text: string;
  /** When the owner said it. */
  at?: string;
  source?: "chat" | "owner" | "import";
  /** Only for facts from a chat, and only when it is known which. */
  origin?: ChatOrigin;
  /** It looks like a secret. Zorro does not use it. */
  secret?: true;
}

/** A name the owner labelled facts with, and how many of the facts in use have it. */
export interface Labelled {
  name: string;
  facts: number;
}

/** GET /knowledge/people. The facts behind a name are at GET /knowledge/facts?person= or ?group=. */
export interface People {
  people: Labelled[];
  groups: Labelled[];
}

/** Whether memory has a statement already, with the fact that says the same or nearly the same. */
export interface ImportCheck {
  status: "new" | "similar" | "known";
  facts: ShownFact[];
}

/** What became of a confirmed statement. There can be nothing in it to record. */
export interface ImportResult {
  status: "stored" | "known" | "unrecorded";
  facts: ShownFact[];
}

/** GET /memory/status */
export interface MemoryStatus {
  ready: boolean;
  enabled: boolean;
  claims: number;
  mode: string;
  lastCaptureAt?: number;
  lastError?: string;
}

/** GET /memory/pages. A change is sent back as a Page with the digest of the version it was made from. */
export interface StandingPages {
  pages: Page[];
}

/** GET /memory/capture */
export interface Capture {
  /** Off pauses every chat, whatever is set for each. */
  enabled: boolean;
  threads: { id: string; title: string; enabled: boolean; dueAt?: number; reason?: string }[];
}

/** POST /memory/capture. Without an id it is for all chats. */
export interface CaptureChange {
  enabled: boolean;
  id?: string;
}
