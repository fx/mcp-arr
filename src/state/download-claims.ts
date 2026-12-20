import type { ApplicationId } from "../applications.js";
import type { DeclaredKind } from "../config/media-kinds.js";

/**
 * The downloads `media_fix` is acting on, or has started an import for, and
 * the movies, episodes and albums those imports are for.
 *
 * A `media` call has no plan to apply and no reference to retry, so the one
 * thing that stops two calls acting on one download is this map. A call
 * claims a download before it reads it, with a synchronous check-and-set, so
 * two overlapping calls cannot both hold it; the claim is released once a
 * replacement's request has returned, and an import's claim is kept until the
 * import is seen to finish. Where the answer to either was lost, the claim is
 * kept until there is evidence of what happened, or a bound passes.
 *
 * An import also claims every movie, episode or album it is for, so two
 * downloads cannot be imported into the same one at once. Those claims belong to the
 * download's claim and are released with it.
 *
 * It is process memory and lives exactly as long as the process: one map,
 * held by the workflow state, shared by the stdio session and by every HTTP
 * request alike. It is bounded per application, so one application's held
 * claims never take another's room, and a full application refuses a new
 * claim rather than evicting one, because evicting a claim is how a second
 * import would start.
 */

/** The most downloads of one application that may be claimed at once. */
export const maxDownloadClaims = 1_000;

/** The two actions whose outcome a claim can be left waiting on. */
export type PendingAction = "import" | "replace";

/**
 * What a claim is waiting on: an import that was started, or an action that
 * was sent and whose answer was lost, so whether it took effect is not known.
 */
export interface PendingOutcome {
  readonly action: PendingAction;
  readonly application: ApplicationId;
  /** Which kind to consult when checking for files after a lost answer. */
  readonly kind: DeclaredKind;
  /**
   * The upstream command identifier an import was accepted as, or `undefined`
   * where the request was sent and no usable answer came back. A replacement
   * has no command, so it is held only when its answer was lost.
   */
  readonly commandId?: string | undefined;
  /**
   * The queue entry an action was sent for, which a read of the queue
   * that still holds it under no download identifier still shows present.
   */
  readonly queueItemId?: number | undefined;
  /** When the action was sent, by the context's clock. */
  readonly attemptedAt: number;
  /** The library record the download is filed under. */
  readonly mediaId: number;
  /** The tracks or episodes an import is for; empty for a movie and for a replacement. */
  readonly unitIds: readonly number[];
}

/** An unanswered album write can take effect after the caller's first read. */
export interface PendingAlbumRemoval {
  readonly action: "remove";
  readonly application: ApplicationId;
  readonly kind: DeclaredKind;
  readonly metadataId: number | string;
  readonly album: {
    readonly id: number;
    readonly parent: { readonly id: number; readonly externalId: string };
  };
  /** The deletion's original file ids, absent for an unmonitor request. */
  readonly fileIds?: readonly number[] | undefined;
  readonly commandId?: never;
}

type PendingClaim = PendingOutcome | PendingAlbumRemoval;

/** An album import shares its artist with sibling imports. Removing the artist needs it exclusively. */
export function folderTarget(application: ApplicationId, mediaId: number): string {
  return `${application}\u0000folder:${mediaId}`;
}

export type ClaimRefusal = "held" | "full";
export type ClaimAttempt = "claimed" | ClaimRefusal;

export interface DownloadClaims {
  /** Claims a download, or says why it could not: someone holds it, or the map is full. */
  tryClaim(key: string): ClaimAttempt;
  /** Why a claim would be refused now, without taking one. */
  refusal(key: string): ClaimRefusal | undefined;
  /** Releases a claim, whatever it held, and every target it claimed. */
  release(key: string): void;
  /** Keeps a held claim until the outcome of what it sent is known. */
  markPending(key: string, claimed: PendingClaim): void;
  /** What a claim is waiting on, where it is waiting on anything. */
  pendingOf(key: string): PendingClaim | undefined;
  /**
   * Releases a claim only while it is still waiting on this very outcome, so
   * a refresh that finished late cannot release a claim another call has
   * since taken.
   */
  releasePending(key: string, claimed: PendingClaim): void;
  /**
   * Every claim waiting on an outcome, whatever its download now looks like —
   * including one whose download has left the queue, which no read of the
   * queue would ever name again. An optional target restricts this to its holders.
   */
  pending(target?: string): readonly (readonly [key: string, claimed: PendingClaim])[];
  /**
   * Claims every target for the download a held claim names, all or none: it
   * fails, claiming nothing, when another download holds any of them.
   * The optional shared target admits other shared holders but excludes a
   * removal claiming that target exclusively.
   */
  tryClaimTargets(owner: string, targets: readonly string[], shared?: string): boolean;
  /** Whether a download other than this one holds a target. */
  targetHeldByOther(owner: string, target: string, shared?: string): boolean;
  /** The pending outcome of the download holding this target, if any. */
  pendingForTarget(target: string): PendingClaim | undefined;
  /** How many downloads are claimed. */
  readonly size: number;
}

type Claim =
  | { readonly kind: "acting" }
  | { readonly kind: "pending"; readonly outcome: PendingClaim };

/**
 * The application a download key names, before its first NUL, as every key a
 * download is claimed by does; a key that names none shares one bound with
 * every other such key.
 */
function applicationOf(key: string): string {
  const end = key.indexOf("\u0000");
  return end < 0 ? "" : key.slice(0, end);
}

export function createDownloadClaims(maxEntries = maxDownloadClaims): DownloadClaims {
  const claims = new Map<string, Claim>();
  const targets = new Map<string, string>();
  const sharedTargets = new Map<string, Set<string>>();
  const heldByOther = (owner: string, target: string, shared?: string): boolean => {
    const holders = sharedTargets.get(target);
    return (
      (targets.get(target) ?? owner) !== owner ||
      (holders !== undefined && (holders.size > 1 || !holders.has(owner))) ||
      (shared !== undefined && (targets.get(shared) ?? owner) !== owner)
    );
  };
  const drop = (key: string): void => {
    claims.delete(key);
    for (const [target, owners] of sharedTargets) {
      if (owners.delete(key) && owners.size === 0) sharedTargets.delete(target);
    }
    for (const [target, owner] of targets) {
      if (owner === key) {
        targets.delete(target);
      }
    }
  };
  const refusal = (key: string): ClaimRefusal | undefined => {
    if (claims.has(key)) {
      return "held";
    }
    const application = applicationOf(key);
    let held = 0;
    for (const other of claims.keys()) {
      if (applicationOf(other) === application) {
        held += 1;
      }
    }
    return held >= maxEntries ? "full" : undefined;
  };
  return {
    refusal,
    tryClaim(key) {
      const refused = refusal(key);
      if (refused !== undefined) {
        return refused;
      }
      claims.set(key, { kind: "acting" });
      return "claimed";
    },
    release(key) {
      drop(key);
    },
    markPending(key, claimed) {
      claims.set(key, { kind: "pending", outcome: claimed });
    },
    pendingOf(key) {
      const claim = claims.get(key);
      return claim?.kind === "pending" ? claim.outcome : undefined;
    },
    releasePending(key, claimed) {
      const claim = claims.get(key);
      if (claim?.kind === "pending" && claim.outcome === claimed) {
        drop(key);
      }
    },
    pending(target) {
      return [...claims].flatMap(([key, claim]) =>
        claim.kind === "pending" &&
        (target === undefined || targets.get(target) === key || sharedTargets.get(target)?.has(key))
          ? [[key, claim.outcome] as const]
          : [],
      );
    },
    tryClaimTargets(owner, wanted, shared) {
      if (shared !== undefined && wanted.length === 0) return false;
      if (wanted.some((target) => heldByOther(owner, target, shared))) {
        return false;
      }
      if (shared !== undefined) {
        const owners = sharedTargets.get(shared) ?? new Set<string>();
        owners.add(owner);
        sharedTargets.set(shared, owners);
      }
      for (const target of wanted) {
        targets.set(target, owner);
      }
      return true;
    },
    targetHeldByOther: heldByOther,
    pendingForTarget(target) {
      const owner = targets.get(target);
      const claim = owner === undefined ? undefined : claims.get(owner);
      return claim?.kind === "pending" ? claim.outcome : undefined;
    },
    get size() {
      return claims.size;
    },
  };
}
