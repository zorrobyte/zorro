/** What the /knowledge API sends to pages. */

export interface ShownFact {
  id: string;
  text: string;
  /** When the owner said it. */
  at?: string;
  source?: "chat" | "owner" | "import";
  /** It looks like a secret. Zorro does not use it. */
  secret?: true;
}

/** Whether memory has a statement already, with the fact that says the same or nearly the same. */
export interface ImportCheck {
  status: "new" | "similar" | "known";
  facts: ShownFact[];
}

/** What became of a confirmed statement. Hindsight can decide that there is nothing in it to record. */
export interface ImportResult {
  status: "stored" | "known" | "unrecorded";
  facts: ShownFact[];
}
