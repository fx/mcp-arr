import { canonicalMetadataId } from "../adapters/library/model.js";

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
 * The key one title is claimed under, by every caller that takes a claim on
 * it — the `media` toolset's removal and the `arr` toolset's writes alike —
 * so a title is one claim whichever toolset, client, or spelling of its id
 * names it: the id is keyed in its canonical form, so two spellings of one
 * MusicBrainz id never take two claims.
 */
export function titleLockKey(kind: string, id: number | string): string {
  return `${kind}:${canonicalMetadataId(id)}`;
}

/** What a read of upstream established about a write whose answer was lost. */
export interface WriteVerification {
  /**
   * `applied` where the write's effect is there to see, `absent` where it is
   * provably not, and `unknown` where the read cannot tell.
   */
  readonly status: "applied" | "absent" | "unknown";
  /** What was read, in a sentence this project wrote, for the receipt to keep. */
  readonly evidence: string;
}

/**
 * How a later call settles an unsettled write by reading upstream, and from
 * when an `absent` reading proves the write did not land: a write abandoned at
 * its deadline may still be running upstream until then.
 */
export interface UnsettledCheck {
  readonly verify: () => Promise<WriteVerification>;
  /** The time from which a write still absent cannot land any more. */
  readonly landsBy: number;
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
  /**
   * Marks titles as written to by an apply whose outcome nothing established,
   * under that apply's receipt.
   *
   * Releasing a claim says the write returned, not that it took effect or did
   * not: a create whose answer was lost may still be running upstream, and a
   * different write to the same title, reading the title before it lands,
   * would act as if it never happened. So the mark outlives the claim, and a
   * later write holding any of these titles is refused while it stands.
   */
  markUnsettled(keys: readonly string[], receipt: string, check?: UnsettledCheck): void;
  /** The receipts marked on any of these titles, until each is cleared. */
  unsettledReceipts(keys: readonly string[]): readonly string[];
  /** How one marked receipt can be settled by reading upstream, where it can be. */
  unsettledCheck(receipt: string): UnsettledCheck | undefined;
  /** Clears one receipt's marks, once its outcome is established or it is gone. */
  clearUnsettled(receipt: string): void;
  /** How many titles have an action running or waiting. */
  readonly size: number;
}

export function createTitleLocks(): TitleLocks {
  const tails = new Map<string, Promise<unknown>>();
  // Title key to the receipts of unsettled writes to it. Bounded by the
  // writes whose outcome is unknown, each cleared once it settles or expires.
  const unsettled = new Map<string, Set<string>>();
  const checks = new Map<string, UnsettledCheck>();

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
    markUnsettled(keys, receipt, check) {
      if (check !== undefined) {
        checks.set(receipt, check);
      }
      for (const key of keys) {
        const receipts = unsettled.get(key) ?? new Set<string>();
        receipts.add(receipt);
        unsettled.set(key, receipts);
      }
    },
    unsettledReceipts(keys) {
      return [...new Set(keys.flatMap((key) => [...(unsettled.get(key) ?? [])]))];
    },
    unsettledCheck(receipt) {
      return checks.get(receipt);
    },
    clearUnsettled(receipt) {
      checks.delete(receipt);
      for (const [key, receipts] of unsettled) {
        receipts.delete(receipt);
        if (receipts.size === 0) {
          unsettled.delete(key);
        }
      }
    },
    get size() {
      return tails.size;
    },
  };
}
