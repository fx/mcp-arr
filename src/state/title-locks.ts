import { posix, win32 } from "node:path";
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

/** Folder paths stay internal. Only an artist deletion can remove a whole tree. */
export interface FileDeletion {
  readonly key: string;
  readonly folder?: string;
}

/**
 * The upstream host may use either separator. Compare complete path components
 * and err on the side of a case-insensitive volume. A relative path cannot
 * establish that the two folders are separate.
 */
function folderPrefix(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const path = value.replaceAll("\\", "/").normalize().toLowerCase();
  const unc = path.startsWith("//");
  if (!unc && path.startsWith("/") && !value.includes("\\")) {
    return posix.normalize(`${path}/`);
  }

  // Windows clamps .. at a share root. Reject ambiguous namespaces, short
  // names, alternate streams and components Windows can silently trim.
  if (unc ? !/^\/\/[^/]+\/[^/]+/u.test(path) : !/^[a-z]:\//u.test(path)) return undefined;
  const parts = path.slice(2).split("/");
  if (unc && parts.slice(0, 2).some((part) => part === "." || part === "..")) return undefined;
  if (parts.some((part) => part !== "." && part !== ".." && /[?:*<>|"]|~\d|[. ]$/u.test(part))) {
    return undefined;
  }
  const normalized = win32.normalize(`${path}/`).replaceAll("\\", "/");
  if (!unc) return normalized;
  // Two leading slashes can also be a POSIX spelling. If traversal would
  // land elsewhere under that interpretation, separation is uncertain.
  const prefix = normalized.slice(1);
  if (value.startsWith("//") && posix.normalize(`${path}/`) !== prefix) return undefined;
  return prefix;
}

interface AddDestination {
  readonly childKey: string | undefined;
  /** The artist folder, or the entire root if the name will be generated. */
  readonly folder: string | undefined;
}

function intersects(deletion: FileDeletion, add: AddDestination): boolean {
  if (deletion.key === add.childKey) return true;
  if (deletion.folder === undefined) return false;
  const removed = folderPrefix(deletion.folder);
  return (
    add.folder === undefined ||
    removed === undefined ||
    add.folder.startsWith(removed) ||
    removed.startsWith(add.folder)
  );
}

/**
 * A write can begin before it knows which title to claim. From the first
 * probe through all claim retries, remember the records whose file deletion
 * overlapped this call. An independent later call inherits none of them.
 * A child add publishes its parent as soon as the lookup names one so a
 * removal can queue behind it even during a metadata outage.
 */
export interface TitleWrite {
  /** Check and reserve in one synchronous step, immediately before sending. */
  reserveAdd(path: unknown, root?: unknown): "files" | "folder" | undefined;
  cancelAdd(): void;
  beginDeletionRead(): void;
  reserveDeletion(deletion: FileDeletion): boolean;
  cancelDeletion(deletion: FileDeletion): void;
  overlapsFileDeletion(key: string): boolean;
  /** The metadata source and the library can file one child under different parents. */
  rememberParent(key: string, parentId: string): void;
}

interface ActiveWrite extends TitleWrite {
  destination?: AddDestination;
  addsSinceRead?: Set<AddDestination>;
  readonly deletingFiles: Set<FileDeletion>;
  readonly fileDeletions: Set<FileDeletion>;
  readonly parents: Set<string>;
  childKey?: string;
}

const active = new WeakMap<TitleLocks, Set<ActiveWrite>>();

export function addingParents(locks: TitleLocks, kind: string, id: MetadataId): string[] {
  const key = titleLockKey(kind, id);
  return Array.from(active.get(locks) ?? []).flatMap((write) =>
    write.childKey === key ? [...write.parents] : [],
  );
}

export async function withTitleWrite<T>(
  locks: TitleLocks,
  action: (write: TitleWrite) => Promise<T>,
): Promise<T> {
  const writes = active.get(locks) ?? new Set<ActiveWrite>();
  // An album can already resolve to another artist, and therefore a
  // different claim, before its DELETE has even answered.
  function overlaps(matches: (deletion: FileDeletion) => boolean): boolean {
    for (const other of writes) {
      for (const deletion of other.deletingFiles) if (matches(deletion)) return true;
    }
    for (const deletion of write.fileDeletions) if (matches(deletion)) return true;
    return false;
  }

  const write: ActiveWrite = {
    deletingFiles: new Set(),
    fileDeletions: new Set(),
    overlapsFileDeletion: (key) => overlaps((deletion) => deletion.key === key),
    reserveAdd(path, root) {
      if (this.childKey !== undefined && this.overlapsFileDeletion(this.childKey)) return "files";
      const generated =
        path === undefined || path === null || (typeof path === "string" && path.trim() === "");
      const add = { childKey: this.childKey, folder: folderPrefix(generated ? root : path) };
      if (overlaps((deletion) => intersects(deletion, add))) return "folder";
      this.destination = add;
      return undefined;
    },
    cancelAdd() {
      delete this.destination;
    },
    beginDeletionRead() {
      // Discard stale observations on a claim retry. A later add can
      // invalidate this read even if it finishes before DELETE is sent.
      this.addsSinceRead = new Set();
    },
    reserveDeletion(deletion) {
      for (const other of writes) {
        if (other.destination && intersects(deletion, other.destination)) return false;
      }
      for (const add of this.addsSinceRead ?? []) {
        if (intersects(deletion, add)) return false;
      }
      this.deletingFiles.add(deletion);
      return true;
    },
    cancelDeletion(deletion) {
      this.deletingFiles.delete(deletion);
    },
    parents: new Set(),
    rememberParent(key, parentId) {
      this.childKey = key;
      this.parents.add(canonicalMetadataId(parentId));
    },
  };
  active.set(locks, writes);
  writes.add(write);
  try {
    return await action(write);
  } finally {
    writes.delete(write);
    for (const other of writes) {
      for (const deletion of write.deletingFiles) other.fileDeletions.add(deletion);
      if (write.destination) other.addsSinceRead?.add(write.destination);
    }
    if (writes.size === 0) active.delete(locks);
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
