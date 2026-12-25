import type { ReleaseCacheIdentity } from "../adapters/acquisition/model.js";

/** Why a release may not be sent now. */
export type ReleaseGrabHold = "lost" | "in_flight";

/**
 * The releases this server is grabbing, and those whose grab lost its answer.
 *
 * An apply receipt answers a repeat of the same selection only. This tells the
 * release itself apart, so another selection, or another reference to it,
 * cannot send it again while its earlier grab is unfinished or unknown. A
 * reference minted after a loss knows of it, and may grab the release again.
 *
 * Nothing expires: a loss is one small entry, and the receipt of the call it
 * belongs to is kept for as long as the process lives too.
 */
export interface ReleaseGrabs {
  /** How many grabs of a release lost their answer. */
  losses(release: ReleaseCacheIdentity): number;
  /**
   * What keeps a release from being sent, given the losses its reference knows
   * of. A loss counts before a grab in flight.
   */
  heldBy(release: ReleaseCacheIdentity, knownLosses: number): ReleaseGrabHold | undefined;
  /** Marks a release as being sent, right before it is. */
  claim(release: ReleaseCacheIdentity): void;
  /** Ends a claim, counting a loss where the grab's outcome is unknown. */
  settle(release: ReleaseCacheIdentity, lost: boolean): void;
}

/** One release's identity as a comparable string, whichever reference names it. */
export function releaseKey(release: ReleaseCacheIdentity): string {
  return JSON.stringify([release.application, release.indexerId ?? null, release.guid]);
}

export function createReleaseGrabs(): ReleaseGrabs {
  const lostGrabs = new Map<string, number>();
  const sending = new Set<string>();
  const losses = (release: ReleaseCacheIdentity) => lostGrabs.get(releaseKey(release)) ?? 0;
  return {
    losses,
    heldBy(release, knownLosses) {
      if (losses(release) > knownLosses) {
        return "lost";
      }
      return sending.has(releaseKey(release)) ? "in_flight" : undefined;
    },
    claim(release) {
      sending.add(releaseKey(release));
    },
    settle(release, lost) {
      sending.delete(releaseKey(release));
      if (lost) {
        lostGrabs.set(releaseKey(release), losses(release) + 1);
      }
    },
  };
}
