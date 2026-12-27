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
 * possibly the same write. So neither another reference nor another selection
 * sends it again while the first is unfinished or unknown, nor does another
 * grab of the same download where a call for the held one knew that download.
 *
 * Nothing expires, as no later reference shows that a lost one did nothing.
 */
export interface HistoryFailures {
  /**
   * What keeps a grab from being marked failed. A loss counts before one in
   * flight. A held grab whose download was not known is held by it from here on.
   */
  heldBy(failure: HistoryFailure): HistoryFailureHold | undefined;
  /** Marks a grab as being sent, right before it is. */
  claim(failure: HistoryFailure): void;
  /** Ends a claim, keeping the grab held where the outcome is unknown. */
  settle(failure: HistoryFailure, lost: boolean): void;
}

interface Held {
  downloadIdentity: string | undefined;
  hold: HistoryFailureHold;
}

export function createHistoryFailures(): HistoryFailures {
  const held = new Map<ApplicationId, Map<number, Held>>();
  const heldOf = (application: ApplicationId) => {
    const known = held.get(application) ?? new Map<number, Held>();
    held.set(application, known);
    return known;
  };
  return {
    heldBy({ application, historyRecordId, downloadIdentity }) {
      const known = heldOf(application);
      const own = known.get(historyRecordId);
      if (own !== undefined) {
        own.downloadIdentity ??= downloadIdentity;
      }
      const holds = [...known.values()]
        .filter(
          (other) =>
            other === own ||
            (downloadIdentity !== undefined && other.downloadIdentity === downloadIdentity),
        )
        .map(({ hold }) => hold);
      return holds.includes("lost") ? "lost" : holds[0];
    },
    claim({ application, historyRecordId, downloadIdentity }) {
      heldOf(application).set(historyRecordId, { downloadIdentity, hold: "in_flight" });
    },
    settle({ application, historyRecordId, downloadIdentity }, lost) {
      const known = heldOf(application);
      if (lost) {
        const learned = known.get(historyRecordId)?.downloadIdentity;
        known.set(historyRecordId, { downloadIdentity: downloadIdentity ?? learned, hold: "lost" });
      } else {
        known.delete(historyRecordId);
      }
    },
  };
}
