/**
 * What the inbox needs from the connections plugin to ask for an email to be sent. Only the contract is here: the
 * connections plugin implements it on the request records it already keeps, and sets `zorro.services.ownerRequests`.
 * Without it the inbox can still be read, and nothing can be submitted.
 *
 * The implementation must keep these promises, because the inbox cannot check them:
 *
 * 1. `submit` only records. Every request starts as "pending", whatever the permissions say, and runs only after the
 *    owner approves that exact request at /connections. The usual digest covers it: user id, app, tool, tool version,
 *    account and arguments, all checked again just before it runs. It runs at most once and is never retried.
 * 2. A key makes one request, ever. In the commit that records it: the same key with the same toolkit, slug, account
 *    and arguments returns the first request, in whatever state it is; the same key with anything else is refused as
 *    "conflict". A key outlives its request: when old records are dropped, the key and the last status stay.
 * 3. `account` in the request must be the account connected now, or it is refused as "stale".
 * 4. The arguments must fit the tool's input schema in Composio's catalogue at that moment: every required field is
 *    there, every given field is known, and types agree. Otherwise it is refused as "schema". The names used in
 *    compose.ts are thereby checked against the toolkit that will run them.
 * 5. Permissions that deny changes, or this tool, refuse it as "denied".
 * 6. None of these functions is reachable from a tool, a prompt or a GET route. `connection_status` must leave these
 *    requests and their results out, so that the model does not see them.
 * 7. A rejected promise from `submit` or `revise` means only that the caller does not know whether the request was
 *    recorded. It never means that something was sent.
 * 8. `revise` keeps all of the above for the request it makes. One commit turns the request it replaces from "pending"
 *    to "revoked" and records the new one, or changes neither. So the two are never both open, and an approval of the
 *    old one that comes at the same time either wins, and the edit is refused, or finds it revoked.
 * 9. `revise` replaces only the one request made with the key `replaces`. It is refused as "other" when there is no
 *    such request or more than one, or when its toolkit, slug, account, user id or an argument in `keep` differs; and
 *    as "settled" when it is no longer pending, which includes one that has expired or was edited before.
 * 10. What a key of `revise` stands for includes `replaces` and the user id. The same edit again returns the first
 *    request, in whatever state it is; the key with another of these, or used for both `submit` and `revise`, is
 *    refused as "conflict".
 */
export type RequestStatus =
  | "pending"
  | "approved"
  | "running"
  | "succeeded"
  | "failed"
  | "uncertain"
  | "denied"
  | "expired"
  | "revoked";

export interface OwnerRequest {
  /** Chosen by the owner's page, once for each draft. */
  key: string;
  toolkit: string;
  slug: string;
  args: Record<string, unknown>;
  /** The connected account the owner was shown. */
  account: string;
}

/** A request in place of one that still waits. It has a key of its own, since a request never changes. */
export interface OwnerRevision extends OwnerRequest {
  /** The key of the request it replaces. As a key stands for one exact request, it is also the version edited. */
  replaces: string;
  /** Arguments that must be as they were, such as the thread, so that an edit cannot become something else. */
  keep: string[];
}

/** `id` is that of the record at `/connections#request-<id>`. */
export type Recorded = { id: string; status: RequestStatus };
/** Only `revise` refuses as "settled" or "other". */
export type Refusal = { refused: "stale" | "conflict" | "schema" | "denied" | "settled" | "other" };

export interface OwnerRequests {
  /** The account an app is connected with now; undefined when it is not connected. */
  account(toolkit: string): Promise<string | undefined>;
  submit(request: OwnerRequest): Promise<Recorded | Refusal>;
  /** Optional: without it nothing can be edited. Withdrawing and submitting apart would not be the same. */
  revise?(revision: OwnerRevision): Promise<Recorded | Refusal>;
  /** What became of a key; undefined when no request was ever made with it. */
  find(key: string): Promise<Recorded | undefined>;
}

declare module "../../src/plugin.ts" {
  interface Services {
    /** Requests the owner makes on a page of their own. Never pass on what a model chose. */
    ownerRequests: OwnerRequests;
  }
}
