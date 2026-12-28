export type Evidence = { id: string; text: string; at: number; speaker: "owner" | "assistant" };

/** A person or group the owner says a fact is about. Never worked out from its words. */
export type Label = { type: "person" | "group"; name: string };

export type Claim = {
  text: string;
  kind: "fact" | "preference" | "boundary" | "event" | "correction";
  salience: "high" | "normal" | "low";
  confidence: number;
  quote: string;
  evidence: string[];
  validUntil?: string;
  supersedes?: string;
  about?: Label[];
};

export type Memory = Claim & {
  id: string;
  type: string;
  document_id: string;
  mentioned_at: string;
  uri: string;
  path: string;
  line: number;
  status: "active" | "superseded" | "expired" | "forgotten";
  reinforcedAt?: string;
};

export type Standing = "MEMORY.md" | "USER.md";

export type Page = { file: Standing; text: string; digest: string };

/** Returns parsed JSON and throws on failure. */
export type Ask = (purpose: string, input: unknown, signal?: AbortSignal) => Promise<unknown>;
