/**
 * The titles a call is writing to, one call at a time per title.
 *
 * Two removals of one title that overlap would both read it in the library
 * before either deletes it, and an instance that answers a repeated delete
 * with success would let both report it removed. So a removal runs only once
 * every earlier removal of the same title has settled, and then reads the
 * library again: a title the earlier call removed is gone by then, and the
 * later call reports it `not_in_library` without sending a delete.
 *
 * The `arr` toolset's writes to a Lidarr artist take the same claim, under the
 * same key, for the same reason: two overlapping adds of albums of one new
 * artist would otherwise both find the artist absent and both create it. A
 * write holds its claims from the read that decides whether the artist exists
 * until its request has returned, so the later one reads what the earlier one
 * left.
 *
 * It is process memory, held by the workflow state and shared by the stdio
 * session and every HTTP request alike, as the download claims are. It holds
 * an entry only while a write to that title is running or waiting, so it is
 * bounded by the calls in flight rather than by the library.
 */
/**
 * A title's identifier in the one form every claim on it is keyed by: trimmed
 * and lower-cased. A MusicBrainz id is a UUID, which the metadata source may
 * write in either case, and two spellings of one artist must never take two
 * different claims; an integer id is unchanged.
 */
export function canonicalTitleId(id: number | string): string {
  return String(id).trim().toLowerCase();
}

/**
 * The key one title is claimed under, by every caller that takes a claim on
 * it — the `media` toolset's removal and the `arr` toolset's writes alike —
 * so a title is one claim whichever toolset, client, or spelling names it.
 */
export function titleLockKey(kind: string, id: number | string): string {
  return `${kind}:${canonicalTitleId(id)}`;
}

export interface TitleLocks {
  /** Runs `action` once every earlier action under `key` has settled, however it settled. */
  run<TResult>(key: string, action: () => Promise<TResult>): Promise<TResult>;
  /**
   * Runs `action` holding every key at once.
   *
   * The keys are taken one at a time in one fixed order, whatever order they
   * were named in, so two calls that share several titles can never each hold
   * one the other is waiting for.
   */
  runAll<TResult>(keys: readonly string[], action: () => Promise<TResult>): Promise<TResult>;
  /** How many titles have an action running or waiting. */
  readonly size: number;
}

export function createTitleLocks(): TitleLocks {
  const tails = new Map<string, Promise<unknown>>();

  const run = <TResult>(key: string, action: () => Promise<TResult>): Promise<TResult> => {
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
  };

  return {
    run,
    runAll<TResult>(keys: readonly string[], action: () => Promise<TResult>): Promise<TResult> {
      // The outermost claim is the first key in order, so every call waits on
      // its keys in the same sequence.
      let held = action;
      for (const key of [...new Set(keys)].sort().reverse()) {
        const inner = held;
        held = () => run(key, inner);
      }
      return held();
    },
    get size() {
      return tails.size;
    },
  };
}
