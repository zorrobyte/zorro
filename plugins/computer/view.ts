/** What the page at /computer shows, apart from the picture. */
import { VIEWPORT } from "./browser.ts";
import type { Desk } from "./desk.ts";
import type { Session } from "./session.ts";
import type { Store } from "./state.ts";

export type View = Awaited<ReturnType<typeof viewOf>>;

export async function viewOf(owner: string, store: Store, session: Session, desk: Desk) {
  const saved = await store.read();
  const { browser, trouble, blocked, title } = session;
  const { settle: _, ...waiting } = desk.pending ?? { settle: undefined };
  const { settle: __, ...asked } = session.dialog ?? { settle: undefined };
  return {
    enabled: true,
    owner,
    viewport: VIEWPORT,
    open: browser !== undefined,
    opening: session.opening,
    control: desk.control,
    acting: session.acting,
    ...(trouble ? { trouble } : {}),
    ...(browser ? { url: browser.url(), title } : {}),
    ...(blocked ? { blocked } : {}),
    ...(desk.pending ? { pending: waiting } : {}),
    ...(session.dialog ? { dialog: asked } : {}),
    tasks: (saved?.tasks ?? [])
      .slice(-10)
      .reverse()
      .map(({ id, text, status, at, endedAt, result }) => ({ id, text, status, at, endedAt, result })),
    log: (saved?.log ?? []).slice(-100).reverse(),
    permissions: (saved?.permissions ?? []).slice().reverse(),
    files: (saved?.files ?? []).slice().reverse(),
  };
}
