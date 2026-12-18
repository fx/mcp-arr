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
  /**
   * The command a write that starts one was found to have started, so the
   * settled receipt can name the job an answered start would have.
   */
  readonly command?:
    | { readonly name: string; readonly upstreamId: string; readonly state?: string | undefined }
    | undefined;
}

/**
 * One request of a write whose answer was lost: the titles it touched, the
 * items whose outcome rests on it, and how a later call reads what it did.
 */
export interface UnsettledRequest {
  readonly claims: readonly string[];
  /**
   * The items resting on the request, each with the warnings a directly
   * answered success would have reported for it — what a request settled
   * applied by reading reports, so a reconciled item says everything an
   * answered one would have.
   */
  readonly items: readonly { readonly reference: string; readonly warnings: readonly string[] }[];
  readonly verify: () => Promise<WriteVerification>;
}

/** One request of an unsettled write, with what reading it has established so far. */
export interface UnsettledRequestState {
  readonly request: UnsettledRequest;
  /** `pending` until a read settles it; only a pending request holds its titles back. */
  status: "pending" | "applied" | "failed";
  evidence?: string | undefined;
  /** The command a read found the request to have started. */
  command?: WriteVerification["command"];
}

/**
 * A write whose answer was lost, request by request, under its receipt.
 *
 * `landsBy` is the time from which a request still absent cannot land any
 * more — a request abandoned at its deadline may still be running upstream
 * until then — or `undefined` where nothing can be read to settle it.
 */
export interface UnsettledEntry {
  readonly receipt: string;
  /**
   * Whether any other request of the same call was answered and took effect:
   * then the call did something, whatever its lost requests turn out to have
   * done, and its receipt cannot settle as having had no effect.
   */
  readonly acknowledged: boolean;
  readonly landsBy: number | undefined;
  readonly requests: readonly UnsettledRequestState[];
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
   * Records an apply whose outcome nothing established, request by request,
   * under that apply's receipt.
   *
   * Releasing a claim says the write returned, not that it took effect or did
   * not: a create whose answer was lost may still be running upstream, and a
   * different write to the same title, reading the title before it lands,
   * would act as if it never happened. So each request's titles stay held
   * back after the claim is released, until a read settles that request.
   */
  markUnsettled(
    receipt: string,
    landsBy: number | undefined,
    requests: readonly UnsettledRequest[],
    acknowledged: boolean,
  ): void;
  /** The unsettled writes with a pending request touching any of these titles. */
  unsettledFor(keys: readonly string[]): readonly UnsettledEntry[];
  /** One receipt's unsettled write, where it is held. */
  unsettledEntry(receipt: string): UnsettledEntry | undefined;
  /** Forgets one receipt's unsettled write, once it is settled or gone. */
  clearUnsettled(receipt: string): void;
  /** How many titles have an action running or waiting. */
  readonly size: number;
}

export function createTitleLocks(): TitleLocks {
  const tails = new Map<string, Promise<unknown>>();
  // Receipt to its unsettled write. Bounded by the writes whose outcome is
  // unknown, each cleared once it settles or its receipt is gone.
  const unsettled = new Map<string, UnsettledEntry>();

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
    markUnsettled(receipt, landsBy, requests, acknowledged) {
      unsettled.set(receipt, {
        receipt,
        acknowledged,
        landsBy,
        requests: requests.map((request) => ({ request, status: "pending" })),
      });
    },
    unsettledFor(keys) {
      const wanted = new Set(keys);
      return [...unsettled.values()].filter((entry) =>
        entry.requests.some(
          (state) =>
            state.status === "pending" && state.request.claims.some((claim) => wanted.has(claim)),
        ),
      );
    },
    unsettledEntry(receipt) {
      return unsettled.get(receipt);
    },
    clearUnsettled(receipt) {
      unsettled.delete(receipt);
    },
    get size() {
      return tails.size;
    },
  };
}
