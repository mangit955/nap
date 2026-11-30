/**
 * Server answers this tab has already read, so a screen visited before draws at once with what it
 * last showed and reads again behind it.
 *
 * Every read the app makes crosses an ocean for some of its users — the API is in one region and
 * a read through the web host's rewrite costs about half a second, often a second when it touches
 * the database — and the screens that read on mount threw their answer away on every move between
 * pages. So the sidebar was drawn empty under "loading" on every navigation, and the dashboard,
 * the workspace's sidebar and Settings → Archived each asked for the same list on arrival.
 *
 * **Stale while revalidate, never instead of it.** A remembered answer is only what is drawn while
 * the screen's own read is on its way; every mount still reads. The screens keep their own refresh
 * rules (notices, focus, timers) and their own writes: this only decides what shows meanwhile, and
 * lets a mount join a read another screen already has on its way instead of sending a second.
 *
 * **Per person.** Every key starts with the signed-in user's id (`rememberedKey`), and a screen
 * that does not know who is signed in remembers nothing. Sign-out drops the lot
 * (`auth/forget-signed-out.ts`), and an answer to a read sent before a sign-out is not kept after
 * it (`rememberedEpoch`).
 *
 * **Ordered.** Each read and each write a screen reports is numbered when it starts, and an answer
 * only replaces a newer one's place if it is newer: a slow read sent before a pin was saved must
 * not put the row back unpinned for the next visit.
 *
 * In memory and in this tab only, like `projects/known-projects.ts` and
 * `hooks/remembered-logs.ts`: a reload starts empty, and nothing outlives the tab.
 */

export type Answer<T> = { ok: true; value: T } | { ok: false; error: string };

export type RememberedRead<T> = {
  /** The newest answer this tab holds for `key`, if any. */
  peek: (key: string) => T | undefined;
  /**
   * Reads through `load` and keeps a successful answer. With `join`, a read for `key` already on
   * its way is shared instead of sending another — unless a write has been kept since it started,
   * since its answer may predate that write. Without it, the read is always sent: for reads
   * prompted by a change, which a read already on its way may not include.
   */
  read: (
    key: string,
    load: () => Promise<Answer<T>>,
    options?: { join?: boolean },
  ) => Promise<Answer<T>>;
  /**
   * Keeps what a write left on the server, as its reply said, in place of anything read before it.
   * `since` is the epoch the writer started at; after a sign-out nothing is kept.
   */
  put: (key: string, value: T, since?: number) => void;
  /** Changes every answer held, under any key — to take out something the server says is gone. */
  update: (change: (value: T) => T) => void;
};

type Slot<T> = {
  value: T | undefined;
  /** When the held answer's read or write started; an older answer never replaces it. */
  at: number;
  pending: { promise: Promise<Answer<T>>; at: number } | undefined;
};

/** Every store, so a sign-out can empty them all. */
const stores = new Set<Map<string, Slot<unknown>>>();
let clock = 0;
let epoch = 0;

/** Which sign-in the tab is on, moved by every sign-out. */
export function rememberedEpoch(): number {
  return epoch;
}

/**
 * A key for one person's answer. A separator no id or URL contains, so one person's key can never
 * read as another's.
 */
export function rememberedKey(ownerId: string, ...parts: string[]): string {
  return [ownerId, ...parts].join("\u0000");
}

export function rememberedRead<T>(): RememberedRead<T> {
  const slots = new Map<string, Slot<T>>();
  stores.add(slots as Map<string, Slot<unknown>>);
  const slotOf = (key: string): Slot<T> => {
    const found = slots.get(key);
    if (found !== undefined) return found;
    const slot: Slot<T> = { value: undefined, at: 0, pending: undefined };
    slots.set(key, slot);
    return slot;
  };

  return {
    peek: (key) => slots.get(key)?.value,
    read(key, load, options = {}) {
      const slot = slotOf(key);
      if (options.join && slot.pending !== undefined && slot.pending.at > slot.at)
        return slot.pending.promise;
      const at = ++clock;
      const promise = load().then(
        (answer) => {
          if (slot.pending?.promise === promise) slot.pending = undefined;
          // After a sign-out this slot is no longer in the map, so what lands here is never seen.
          if (answer.ok && at > slot.at) {
            slot.value = answer.value;
            slot.at = at;
          }
          return answer;
        },
        (error: unknown) => {
          if (slot.pending?.promise === promise) slot.pending = undefined;
          throw error;
        },
      );
      slot.pending = { promise, at };
      return promise;
    },
    put(key, value, since = epoch) {
      if (since !== epoch) return;
      const slot = slotOf(key);
      slot.value = value;
      slot.at = ++clock;
    },
    update(change) {
      for (const slot of slots.values()) {
        if (slot.value !== undefined) slot.value = change(slot.value);
        // A read already on its way may still carry what was just taken out — even for a slot
        // that holds nothing yet, whose first answer is still coming.
        slot.at = ++clock;
      }
    },
  };
}

/** Drops every answer held and orphans every read on its way — on sign-out, and between tests. */
export function forgetRememberedReads(): void {
  epoch += 1;
  for (const slots of stores) slots.clear();
}
