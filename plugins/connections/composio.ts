/** The only code that talks to Composio. Everything above it works with the plain types below. */
import type { Composio } from "@composio/core";

export interface Settings {
  apiKey: string;
  userId: string;
  toolkits: readonly string[];
}

export interface AppConnection {
  toolkit: string;
  name: string;
  /** Usable now: signed in, or an app that needs no sign-in. */
  connected: boolean;
  /** Composio's account status, such as ACTIVE or EXPIRED; absent when there is no account. */
  status?: string;
  account?: string;
}

export interface AppTool {
  slug: string;
  toolkit: string;
  name: string;
  description: string;
  tags: readonly string[];
  version: string;
  input: unknown;
}

/** `failed` means the app refused or reported failure. `uncertain` means the action may have happened. */
export type Outcome =
  { status: "succeeded"; data: Record<string, unknown> } | { status: "failed" | "uncertain"; error: string };

export interface ConnectionsAdapter {
  connections(toolkits: readonly string[]): Promise<AppConnection[]>;
  /** Starts Composio's hosted sign-in and returns the address the owner opens. */
  authorize(toolkit: string): Promise<string>;
  disconnect(toolkit: string): Promise<void>;
  search(query: string, toolkits: readonly string[], signal?: AbortSignal): Promise<AppTool[]>;
  tool(slug: string, signal?: AbortSignal): Promise<AppTool>;
  /** Runs one tool once, on the given account. Never retried. */
  execute(
    slug: string,
    args: Record<string, unknown>,
    account: string | undefined,
    signal?: AbortSignal,
  ): Promise<Outcome>;
}

const READ_MS = 30_000;
const EXECUTE_MS = 90_000;

/** Session calls take no signal, so stop waiting for them here. The work can check the signal between steps. */
async function within<T>(
  milliseconds: number,
  signal: AbortSignal | undefined,
  work: (stop: AbortSignal) => Promise<T>,
) {
  const timeout = AbortSignal.timeout(milliseconds);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  stop.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const onAbort = () => stopped.reject(stop.reason);
  stop.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([work(stop), stopped.promise]);
  } finally {
    stop.removeEventListener("abort", onAbort);
  }
}

/** The request was turned away before the app was asked to do anything. */
function refused(error: unknown): boolean {
  const { code, statusCode } = (error ?? {}) as { code?: unknown; statusCode?: unknown };
  return (
    (typeof code === "string" && code.endsWith("TOOL_INPUT_REQUIRED")) ||
    (typeof statusCode === "number" && [400, 401, 402, 403, 404, 422, 429].includes(statusCode))
  );
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function composioAdapter({ apiKey, userId, toolkits }: Settings): ConnectionsAdapter {
  const load = async (): Promise<Composio> => {
    const sdk = await import("@composio/core");
    return new sdk.Composio({
      apiKey,
      userApiKey: null,
      orgApiKey: null,
      allowTracking: false,
      disableVersionCheck: true,
      logLevel: "silent",
      dangerouslyAllowAutoUploadDownloadFiles: false,
    });
  };
  let client: Promise<Composio> | undefined;
  const composio = () => (client ??= load());

  // Only the owner's apps: no meta tools, sandbox, proxy calls or Composio-owned accounts.
  const create = async () =>
    (await composio()).sessions.create(userId, {
      sessionPreset: "direct_tools",
      toolkits: { enable: [...toolkits] },
      preload: { tools: [] },
      manageConnections: false,
      sandbox: { enable: false },
      proxyExecute: false,
      instant: false,
      multiAccount: { enable: false },
    });
  let current: ReturnType<typeof create> | undefined;
  /** A failed call drops the session, so the next one starts fresh if it had expired. */
  const inSession = async <T>(work: (session: Awaited<ReturnType<typeof create>>) => Promise<T>) => {
    current ??= create();
    const used = current;
    try {
      return await work(await used);
    } catch (error) {
      if (current === used) current = undefined;
      throw error;
    }
  };

  const describe = (tool: {
    slug: string;
    name: string;
    description?: string;
    tags?: string[];
    version?: string;
    inputParameters?: unknown;
    toolkit?: { slug: string };
  }): AppTool => ({
    slug: tool.slug,
    toolkit: tool.toolkit?.slug.toLowerCase() ?? "",
    name: tool.name,
    description: tool.description ?? "",
    tags: tool.tags ?? [],
    version: tool.version ?? "",
    input: tool.inputParameters ?? { type: "object", properties: {} },
  });

  return {
    connections: (wanted) =>
      within(READ_MS, undefined, () =>
        inSession(async (session) => {
          const found: AppConnection[] = [];
          let cursor: string | undefined;
          do {
            const page = await session.toolkits({
              toolkits: [...wanted],
              limit: 50,
              ...(cursor ? { cursor } : {}),
            });
            for (const { slug, name, isNoAuth, connection } of page.items) {
              const account = connection?.connectedAccount;
              found.push({
                toolkit: slug.toLowerCase(),
                name,
                connected: isNoAuth || connection?.isActive === true,
                ...(account ? { account: account.id, status: account.status } : {}),
              });
            }
            cursor = page.cursor;
          } while (cursor);
          return found;
        }),
      ),

    authorize: (toolkit) =>
      within(READ_MS, undefined, () =>
        inSession(async (session) => {
          const { redirectUrl } = await session.authorize(toolkit);
          if (!redirectUrl || new URL(redirectUrl).protocol !== "https:")
            throw new Error("Composio did not return a sign-in address.");
          return redirectUrl;
        }),
      ),

    // Every account goes: an older one left behind would silently take over.
    disconnect: (toolkit) =>
      within(READ_MS, undefined, async () => {
        const { connectedAccounts } = await composio();
        const ids: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await connectedAccounts.list({
            userIds: [userId],
            toolkitSlugs: [toolkit],
            ...(cursor ? { cursor } : {}),
          });
          for (const account of page.items)
            if (account.toolkit.slug.toLowerCase() === toolkit) ids.push(account.id);
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        for (const id of ids) await connectedAccounts.delete(id);
      }),

    search: (query, wanted, signal) =>
      within(READ_MS, signal, async () => {
        const { tools } = await composio();
        const found = await tools.getRawComposioTools({ toolkits: [...wanted], search: query, limit: 15 });
        return found.map(describe);
      }),

    tool: (slug, signal) =>
      within(READ_MS, signal, async () =>
        describe(await (await composio()).tools.getRawComposioToolBySlug(slug)),
      ),

    async execute(slug, args, account, signal) {
      let sent = false;
      try {
        const result = await within(EXECUTE_MS, signal, (stop) =>
          inSession(async (session) => {
            // Once waiting has stopped the caller has its answer, so nothing may be sent any more.
            stop.throwIfAborted();
            sent = true;
            return session.execute(slug, args, account ? { account } : undefined);
          }),
        );
        if (result.resultType === "completed") return { status: "succeeded", data: result.data };
        const ran = result.resultType === "blocked" && result.blockReason?.type !== "request_blocked";
        return {
          status: ran ? "uncertain" : "failed",
          error: result.error || "The app reported a failure without details.",
        };
      } catch (error) {
        return { status: sent && !refused(error) ? "uncertain" : "failed", error: messageOf(error) };
      }
    },
  };
}
