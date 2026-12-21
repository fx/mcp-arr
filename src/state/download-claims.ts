import type { ApplicationId } from "../applications.js";
import type { DeclaredKind } from "../config/media-kinds.js";
import type { MusicTarget } from "./title-locks.js";

/**
 * Downloads under repair, explicit album imports, album removals and
 * the movies, episodes and albums those imports are for.
 *
 * A `media` call has no plan to apply and no reference to retry, so the one
 * thing that stops two calls acting on one download is this map. A call
 * claims a download before it reads it, with a synchronous check-and-set, so
 * two overlapping calls cannot both hold it; the claim is released once a
 * replacement's request has returned, and an import's claim is kept until the
 * import is seen to finish. Where the answer to either was lost, the claim is
 * kept until there is evidence of what happened, or an applicable bound passes.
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
export interface PendingDownload {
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
  /** Monotonic milliseconds at the album reply. No reply means no safe retry window. */
  readonly albumReplyAt?: number | undefined;
  /** A whole-download deletion can also target a row with no known artist. */
  readonly mediaId: number | undefined;
  /** The tracks or episodes an import is for; empty for a movie and for a replacement. */
  readonly unitIds: readonly number[];
}

/** A late unmonitor or synchronous file deletion has no command record. */
export interface PendingAlbumRemoval {
  readonly action: "remove";
  readonly application: ApplicationId;
  readonly metadataId: string;
  readonly album: {
    readonly id: number;
    readonly parent: { readonly id: number; readonly externalId: string };
  };
  /** Only an unanswered file deletion can still affect this destination. */
  readonly files?: MusicTarget;
  readonly commandId?: never;
}

export type PendingOutcome = PendingDownload | PendingAlbumRemoval;

/** An album import shares its artist with sibling imports. Removing the artist needs it exclusively. */
export function folderTarget(application: ApplicationId, mediaId: number): string {
  return `${application}\u0000folder:${mediaId}`;
}

export type ClaimRefusal = "held" | "full";
export type ClaimAttempt = "claimed" | ClaimRefusal;

/** Identifies one acquisition, even if its owner later reuses the same key. */
export interface BlockingClaim {
  readonly current: () => boolean;
  readonly pending: PendingOutcome | undefined;
}

export interface DownloadClaims {
  /** Claims a download, or says why it could not: someone holds it, or the map is full. */
  tryClaim(key: string): ClaimAttempt;
  /** Why a claim would be refused now, without taking one. */
  refusal(key: string): ClaimRefusal | undefined;
  /** Releases a claim, whatever it held, and every target it claimed. */
  release(key: string): void;
  /** Keeps a held claim until the outcome of what it sent is known. */
  markPending(key: string, claimed: PendingOutcome, releaseTargets?: readonly string[]): void;
  /** What a claim is waiting on, where it is waiting on anything. */
  pendingOf(key: string): PendingOutcome | undefined;
  /**
   * Releases a claim only while it is still waiting on this very outcome, so
   * a refresh that finished late cannot release a claim another call has
   * since taken.
   */
  releasePending(key: string, claimed: PendingOutcome): void;
  /**
   * Every claim waiting on an outcome, whatever its download now looks like —
   * including one whose download has left the queue, which no read of the
   * queue would ever name again. With targets, only their holders and
   * exclusive holders of the requested shared resources can block us.
   */
  pending(
    target?: string | readonly string[],
    shared?: readonly string[],
  ): readonly (readonly [key: string, claimed: PendingOutcome])[];
  /**
   * An acting owner claims one or more exclusive targets and any shared
   * targets together, all or none. Shared targets (artist folder and source)
   * admit other shared holders but exclude an exclusive claim.
   */
  tryClaimTargets(owner: string, targets: readonly string[], shared?: readonly string[]): boolean;
  /** A write that needs no download slot can share a target until its reply. */
  tryShareTarget(target: string): (() => void) | undefined;
  /** Whether a download other than this one holds a target. */
  targetHeldByOther(owner: string, target: string, shared?: readonly string[]): boolean;
  /** Current blockers, including acting owners which have no pending outcome yet. */
  blockingClaims(exclusive: readonly string[], shared: readonly string[]): Iterable<BlockingClaim>;
  /** One pending outcome for this target, if any. */
  pendingForTarget(target: string): PendingOutcome | undefined;
  /** Slots per application, including both pending and active owners. */
  readonly capacityPerApplication: number;
  /** How many downloads are claimed. */
  readonly size: number;
}

// A claim keeps one identity while an acting owner becomes pending.
// Blocked callers can then see an outcome that arrived after their scan.
interface Claim extends BlockingClaim {
  pending: PendingOutcome | undefined;
}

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
  // A target has one exclusive owner or a set of shared owners, never both.
  const targets = new Map<string, string | Set<string | BlockingClaim>>();
  function* blockers(exclusive: readonly string[], shared: readonly string[] = []) {
    for (const target of exclusive) {
      const owners = targets.get(target);
      if (typeof owners === "string") yield owners;
      else if (owners !== undefined) yield* owners;
    }
    for (const target of shared) {
      const owner = targets.get(target);
      if (typeof owner === "string") yield owner;
    }
  }
  const heldByOther = (
    owner: string,
    exclusive: readonly string[],
    shared?: readonly string[],
  ): boolean => {
    for (const holder of blockers(exclusive, shared)) {
      if (holder !== owner) return true;
    }
    return false;
  };
  const drop = (key: string): void => {
    claims.delete(key);
    for (const [target, owners] of targets) {
      if (owners === key || (owners instanceof Set && owners.delete(key) && owners.size === 0)) {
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
    capacityPerApplication: maxEntries,
    refusal,
    tryClaim(key) {
      const refused = refusal(key);
      if (refused !== undefined) {
        return refused;
      }
      const claim: Claim = { current: () => claims.get(key) === claim, pending: undefined };
      claims.set(key, claim);
      return "claimed";
    },
    release(key) {
      drop(key);
    },
    markPending(key, claimed, releaseTargets = []) {
      const claim = claims.get(key);
      if (!claim || claim.pending !== undefined) return;
      claim.pending = claimed;
      // Retain only the targets the outstanding request can still affect.
      // For example a delayed unmonitor cannot delete files.
      for (const target of releaseTargets) {
        const owners = targets.get(target);
        if (owners === key || (owners instanceof Set && owners.delete(key) && owners.size === 0)) {
          targets.delete(target);
        }
      }
    },
    pendingOf(key) {
      return claims.get(key)?.pending;
    },
    releasePending(key, claimed) {
      if (claims.get(key)?.pending === claimed) {
        drop(key);
      }
    },
    pending(target, shared) {
      const exclusive = typeof target === "string" ? [target] : target;
      const owners = exclusive === undefined ? undefined : new Set(blockers(exclusive, shared));
      return [...claims].flatMap(([key, claim]) =>
        claim.pending !== undefined && (owners === undefined || owners.has(key))
          ? [[key, claim.pending] as const]
          : [],
      );
    },
    tryClaimTargets(owner, wanted, shared = []) {
      const claim = claims.get(owner);
      if (
        !claim ||
        claim.pending !== undefined ||
        wanted.length === 0 ||
        heldByOther(owner, wanted, shared)
      ) {
        return false;
      }
      for (const target of wanted) {
        targets.set(target, owner);
      }
      for (const target of shared) {
        const owners = targets.get(target);
        if (owners === undefined) targets.set(target, new Set([owner]));
        else if (owners instanceof Set) owners.add(owner);
      }
      return true;
    },
    tryShareTarget(target) {
      const owners = targets.get(target) ?? new Set<string | BlockingClaim>();
      if (typeof owners === "string") return undefined;
      const claim: BlockingClaim = { current: () => owners.has(claim), pending: undefined };
      owners.add(claim);
      targets.set(target, owners);
      return () => {
        if (owners.delete(claim) && owners.size === 0) targets.delete(target);
      };
    },
    targetHeldByOther(owner, target, shared) {
      return heldByOther(owner, [target], shared);
    },
    *blockingClaims(exclusive, shared) {
      for (const key of new Set(blockers(exclusive, shared))) {
        const holder = typeof key === "string" ? claims.get(key) : key;
        if (holder) yield holder;
      }
    },
    pendingForTarget(target) {
      for (const key of blockers([target])) {
        if (typeof key !== "string") continue;
        const pending = claims.get(key)?.pending;
        if (pending) return pending;
      }
      return undefined;
    },
    get size() {
      return claims.size;
    },
  };
}
