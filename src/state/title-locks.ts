import { canonicalMetadataId, type MetadataId } from "../adapters/library/model.js";

/**
 * The titles a call is writing to, one call at a time per title.
 *
 * Two removals of one title that overlap would both read it in the library
 * before either deletes it, and an instance that answers a repeated delete
 * with success would let both report it removed. So a removal runs only once
 * every earlier removal of the same title has settled, and then reads the
 * library again: a title the earlier call removed is gone by then, and the
 * later call reports it `not_in_library` without sending a delete. The `arr`
 * toolset's writes to a Lidarr artist claim it here too, by the key a `media`
 * removal of that artist takes, so the two are one claim.
 *
 * It is process memory, held by the workflow state and shared by the stdio
 * session and every HTTP request alike, as the download claims are. It holds
 * an entry only while a write to that title is running or waiting, so it is
 * bounded by the calls in flight rather than by the library.
 */
export interface TitleLocks {
  /** Runs `action` once every earlier action under `key` has settled, however it settled. */
  run<TResult>(key: string, action: () => Promise<TResult>): Promise<TResult>;
  /**
   * Runs `action` holding every key at once. The keys are taken in one order
   * whoever names them, so two holders of overlapping keys never wait on each
   * other in a cycle.
   */
  runAll<TResult>(keys: readonly string[], action: () => Promise<TResult>): Promise<TResult>;
  /** How many titles have an action running or waiting. */
  readonly size: number;
}

/**
 * The key one title is claimed under, by every caller that takes a claim on
 * it — the `media` toolset's removal and the `arr` toolset's writes alike —
 * so a title is one claim whichever toolset, client, or spelling of its id
 * names it.
 */
export function titleLockKey(kind: string, id: MetadataId): string {
  return `${kind}:${canonicalMetadataId(id)}`;
}

/**
 * A child being added may have no library record yet. Allow a concurrent
 * removal to discover its parent's claim even if the metadata service goes
 * down. A hint exists only inside the claim, in this workflow's lock scope.
 */
export interface AddingChild {
  readonly key: string;
  parentId: string | undefined;
}

const addingChildren = new WeakMap<TitleLocks, Set<AddingChild>>();

export function addingParents(locks: TitleLocks, kind: string, id: MetadataId): string[] {
  const key = titleLockKey(kind, id);
  return Array.from(addingChildren.get(locks) ?? []).flatMap((child) =>
    child.key === key && child.parentId !== undefined ? [child.parentId] : [],
  );
}

/** Publish the parent only while its claim is held, through the last write. */
export async function withAddingChild<T>(
  locks: TitleLocks,
  child: AddingChild,
  action: () => Promise<T>,
): Promise<T> {
  const adding = addingChildren.get(locks) ?? new Set<AddingChild>();
  if (child.parentId !== undefined) {
    addingChildren.set(locks, adding);
    adding.add(child);
  }
  try {
    return await action();
  } finally {
    if (adding.delete(child) && adding.size === 0) {
      addingChildren.delete(locks);
    }
  }
}

export function createTitleLocks(): TitleLocks {
  const tails = new Map<string, Promise<unknown>>();

  const locks: TitleLocks = {
    run(key, action) {
      const previous = tails.get(key) ?? Promise.resolve();
      // Waits for the previous action whether it succeeded or failed: a
      // failed removal still has to settle before the next one reads.
      const result = previous.then(action, action);
      const tail = result.catch(() => undefined);
      tails.set(key, tail);
      void tail.then(() => {
        // Only the last action queued under a key clears it.
        if (tails.get(key) === tail) {
          tails.delete(key);
        }
      });
      return result;
    },
    runAll(keys, action) {
      // Nested so the first key in sorted order is the one taken first.
      let held = action;
      for (const key of [...new Set(keys)].sort().reverse()) {
        const inner = held;
        held = () => locks.run(key, inner);
      }
      return held();
    },
    get size() {
      return tails.size;
    },
  };
  return locks;
}

/**
 * What an attempt under claims answers when what it read under them names a
 * title it does not hold: every key it held and every one it found it needs.
 */
export interface Unheld {
  readonly unheld: readonly string[];
}

/** The keys to take again when `needed` names one `held` lacks, or `undefined`. */
export function unheld(held: readonly string[], needed: readonly string[]): Unheld | undefined {
  return needed.every((key) => held.includes(key))
    ? undefined
    : { unheld: [...new Set([...held, ...needed])] };
}

export function isUnheld(value: object): value is Unheld {
  return "unheld" in value;
}

/**
 * How many times a write takes its claims: once for the titles it expected,
 * and once more for the ones its read under them found instead. A title that
 * moves again in between is refused rather than chased.
 */
const maxClaimAttempts = 2;

/**
 * Runs `attempt` holding the claims `keys` names, and holds nothing once it
 * returns.
 *
 * The keys are a guess made before anything was held, so the attempt re-reads
 * what it writes to under them, and answers {@link Unheld} without writing
 * when that read names a title it does not hold. The claims are then released
 * and taken again with that title added, and the attempt runs once more. An
 * attempt that still answers {@link Unheld} is returned as it is, for the
 * caller to refuse: nothing was sent.
 */
export async function runWithClaims<TResult extends object>(
  locks: TitleLocks,
  keys: readonly string[],
  attempt: (held: readonly string[]) => Promise<TResult | Unheld>,
): Promise<TResult | Unheld> {
  let wanted = keys;
  let result: TResult | Unheld = { unheld: wanted };
  for (let tries = 0; tries < maxClaimAttempts; tries += 1) {
    const held = wanted;
    result = await locks.runAll(held, () => attempt(held));
    if (!isUnheld(result)) {
      return result;
    }
    wanted = result.unheld;
  }
  return result;
}
