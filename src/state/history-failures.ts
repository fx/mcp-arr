import type { ApplicationId } from "../applications.js";

/** Why a grab may not be marked failed now. */
export type HistoryFailureHold = "lost" | "in_flight";

/** One grab to mark failed, by its record and what is known of its download. */
export interface HistoryFailure {
  readonly application: ApplicationId;
  readonly historyRecordId: number;
  /** The salted digest of the download-client identifier. */
  readonly downloadIdentity?: string | undefined;
}

/**
 * The grabs this server is marking failed, and those for which it lost the
 * answer and could not find out what the request did.
 *
 * Marking a grab failed twice can start a second replacement search, and an
 * apply receipt answers a repeat of the same selection only. This tells the
 * grab itself apart, by its record and by its download, since an application
 * can fail the whole download a grab belongs to, which makes another grab of it
 * possibly the same write. So neither another reference, another selection, nor
 * another grab of the same download sends it again while the first is
 * unfinished or unknown.
 *
 * Nothing expires, as no later reference shows that a lost one did nothing.
 */
export interface HistoryFailures {
  /** What keeps a grab from being marked failed. A loss counts before one in flight. */
  heldBy(failure: HistoryFailure): HistoryFailureHold | undefined;
  /** Marks a grab as being sent, right before it is. */
  claim(failure: HistoryFailure): void;
  /** Ends a claim, keeping the grab held where the outcome is unknown. */
  settle(failure: HistoryFailure, lost: boolean): void;
}

function keysOf({ application, historyRecordId, downloadIdentity }: HistoryFailure) {
  const keys = [JSON.stringify([application, "record", historyRecordId])];
  if (downloadIdentity !== undefined) {
    keys.push(JSON.stringify([application, "download", downloadIdentity]));
  }
  return keys;
}

export function createHistoryFailures(): HistoryFailures {
  const lostKeys = new Set<string>();
  const sending = new Set<string>();
  return {
    heldBy(failure) {
      const keys = keysOf(failure);
      if (keys.some((key) => lostKeys.has(key))) {
        return "lost";
      }
      return keys.some((key) => sending.has(key)) ? "in_flight" : undefined;
    },
    claim(failure) {
      for (const key of keysOf(failure)) {
        sending.add(key);
      }
    },
    settle(failure, lost) {
      for (const key of keysOf(failure)) {
        sending.delete(key);
        if (lost) {
          lostKeys.add(key);
        }
      }
    },
  };
}
