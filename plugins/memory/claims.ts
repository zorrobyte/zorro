export type Evidence = { id: string; text: string; at: number; speaker: "owner" | "assistant" };

export type Claim = {
  text: string;
  kind: "fact" | "preference" | "boundary" | "event" | "correction";
  salience: "high" | "normal" | "low";
  confidence: number;
  quote: string;
  evidence: string[];
  validUntil?: string;
  supersedes?: string;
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
