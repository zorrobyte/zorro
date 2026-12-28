/**
 * What the list of threads had to read from each conversation, kept in memory until a commit changes it. Whatever the
 * `Threads` document says (names, flags, what is deleted) is not kept here: the list reads that every time.
 */

type Kept<T> = {
  /** The conversation it was read from. */
  from: number;
  /** What else it was made with. Another value asks for another read. */
  stamp: unknown;
  value: Promise<T>;
};

/** One value for each thread. Threads that ask at the same time share a read, unless a change came in between. */
function memo<T>() {
  const kept = new Map<number, Kept<T>>();
  return {
    get(thread: number, from: number, stamp: unknown, read: () => Promise<T>): Promise<T> {
      const found = kept.get(thread);
      if (found && found.from === from && found.stamp === stamp) return found.value;
      const value = read();
      // Kept before it is done, so that a change meanwhile drops it: the read may have missed that change.
      kept.set(thread, { from, stamp, value });
      value.catch(() => {
        if (kept.get(thread)?.value === value) kept.delete(thread);
      });
      return value;
    },
    changed(conversation: number) {
      for (const [thread, { from }] of kept) if (from === conversation) kept.delete(thread);
    },
    retain(threads: ReadonlySet<number>) {
      for (const thread of kept.keys()) if (!threads.has(thread)) kept.delete(thread);
    },
    clear: () => kept.clear(),
  };
}

/** Keeps nothing until `follow`, and again after `close`: without news of the commits, only a new read is right. */
export function createListCache<Summary>() {
  const summaries = memo<Summary>();
  const sources = memo<boolean>();
  let following = false;
  return {
    /** From here on every commit is reported through `changed`. */
    follow() {
      following = true;
    },
    close() {
      following = false;
      summaries.clear();
      sources.clear();
    },
    /** The messages of a conversation changed, or whether Zorro works in it. With `marks`, what may be seen of it did. */
    changed(conversation: number, marks = false) {
      summaries.changed(conversation);
      if (marks) sources.changed(conversation);
    },
    /** Forgets every thread but these. */
    retain(threads: ReadonlySet<number>) {
      summaries.retain(threads);
      sources.retain(threads);
    },
    /** What the messages of a thread come to, for an owner who has seen those up to `seen`. */
    summary: (thread: number, seen: number, read: () => Promise<Summary>) =>
      following ? summaries.get(thread, thread, seen, read) : read(),
    /** Whether the message a thread continues from can be seen. `origin` is the conversation that message is in. */
    source: (thread: number, origin: number, read: () => Promise<boolean>) =>
      following ? sources.get(thread, origin, undefined, read) : read(),
  };
}
