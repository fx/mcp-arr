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

export interface Folder {
  readonly drive: string | undefined;
  readonly prefix: string;
}

/**
 * A lexical folder prefix for comparing upstream paths, with a trailing
 * separator so /artist and /artist2 are disjoint. The volume may ignore case.
 * Lower then upper also folds distinct forms like final and ordinary sigma.
 * Ambiguous spellings have no key. We cannot resolve symlinks, mount
 * aliases or remote path mappings on the upstream filesystem.
 */
export function parseFolder(value: unknown): Folder | undefined {
  // Volumes may ignore characters like the zero-width non-joiner. Code points
  // unassigned in this runtime can also have case mappings on a newer volume.
  if (
    typeof value !== "string" ||
    /[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Cn}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)
  ) {
    return undefined;
  }
  // A UNC share can also be the current volume for a rooted path, and //
  // can start a POSIX path. Neither spelling proves separation here.
  if (value.startsWith("//") || (value.startsWith("/") && value.includes("\\"))) return undefined;
  const path = value.replaceAll("\\", "/");
  const drive = /^[A-Za-z]:\//u.test(path) ? path.slice(0, 2).toUpperCase() : undefined;
  if (!drive && !value.startsWith("/")) return undefined;

  // Greek iota subscript can move past other marks on decomposition but
  // becomes a separate letter when folded. Reject both spellings.
  const rest = path.slice(drive ? 3 : 1).normalize("NFD");
  if (rest.includes("\u0345")) return undefined;
  const parts = rest.split("/");
  const folders: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (folders.length === 0) return undefined;
      folders.pop();
      continue;
    }
    // Even a path without a drive can be Windows-rooted. Refuse namespaces,
    // streams, short names, names Windows can trim and reserved devices.
    if (/[?:*<>|"]|~\d|^\s|[.\s]$/u.test(part)) return undefined;
    if (/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/iu.test(part)) {
      return undefined;
    }
    folders.push(part);
  }
  const prefix = ["", ...folders, ""].join("/");
  // Include Turkish dotted and dotless I in one key even when another
  // combining mark separates the dot from the letter.
  const folded = prefix
    .toLowerCase()
    .toUpperCase()
    .replace(/I\p{M}+/gu, (letter) => letter.replaceAll("\u0307", ""));
  return { drive, prefix: folded.normalize() };
}

/** A conservative path key. The current drive can be omitted in a rooted path. */
export function folderPrefix(value: unknown): string | undefined {
  return parseFolder(value)?.prefix;
}

/** Unknown paths may overlap anything. Only explicit drives can prove a drive mismatch. */
export function foldersOverlap(left: Folder | undefined, right: Folder | undefined): boolean {
  if (!left || !right) return true;
  if (left.drive && right.drive && left.drive !== right.drive) return false;
  return left.prefix.startsWith(right.prefix) || right.prefix.startsWith(left.prefix);
}

/** Keys use titleLockKey. The folder is the artist's even for an album deletion. */
export type FileDeletion = {
  readonly artistKey: string;
  readonly artistId: number;
  readonly folder: unknown;
} & (
  | { readonly albumKey?: never; readonly albumId?: never }
  | { readonly albumKey: string; readonly albumId: number; readonly filePaths: readonly unknown[] }
);

export type AddDestination = {
  readonly artistKey: string;
  /** The local parent when adding or monitoring under an existing artist. */
  readonly artistId?: number | undefined;
  readonly path: unknown;
  /** Only a new artist's generated folder is known to be under this root. */
  readonly root?: unknown;
} & (
  | { readonly albumKey?: never; readonly albumId?: never; readonly createsArtist?: never }
  | { readonly albumKey: string; readonly albumId?: number; readonly createsArtist: boolean }
);

export interface MusicTarget {
  readonly artistKey: string;
  readonly artistId: number | undefined;
  readonly albumKey: string | undefined;
  /** Monitoring and search target a local id even if the metadata changes. */
  readonly albumId: number | undefined;
  readonly folder: Folder | undefined;
}

export interface AddTarget extends MusicTarget {
  readonly createsArtist: boolean;
}

export type Conflict = "files" | "folder";

// Editing an artist's folder need not move its tracks. Only use that folder
// to rule out an overlap when all observed track files are inside it.
function deletionFolder(deletion: FileDeletion): Folder | undefined {
  const folder = parseFolder(deletion.folder);
  if (!folder || deletion.albumKey === undefined) return folder;
  if (deletion.filePaths.length === 0) return undefined;
  for (const path of deletion.filePaths) {
    const file = parseFolder(path);
    if (!file || file.drive !== folder.drive || !file.prefix.startsWith(folder.prefix)) {
      return undefined;
    }
  }
  return folder;
}

function localId(id: number | undefined, expected?: number): number | undefined {
  if (expected !== undefined && expected !== id) return undefined;
  return id !== undefined && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export function deletionTarget(deletion: FileDeletion): MusicTarget {
  return {
    artistKey: deletion.artistKey,
    artistId: deletion.artistId,
    albumKey: deletion.albumKey,
    albumId: deletion.albumId,
    folder: deletionFolder(deletion),
  };
}

export function addTarget({
  artistKey,
  artistId,
  albumKey,
  albumId,
  createsArtist = true,
  path,
  root,
}: AddDestination): AddTarget {
  const missingPath =
    path === undefined || path === null || (typeof path === "string" && path.trim() === "");
  return {
    artistKey,
    artistId: localId(artistId),
    albumKey,
    albumId: localId(albumId),
    createsArtist,
    folder: parseFolder(createsArtist && missingPath ? root : path),
  };
}

export function destinationConflict(deletion: MusicTarget, add: AddTarget): Conflict | undefined {
  if (deletion.albumKey !== undefined) {
    // The same album can move to another artist. A different album is
    // independent only under an existing artist: a new artist's first
    // refresh can recreate other albums admitted by its metadata profile.
    if (
      deletion.albumKey === add.albumKey ||
      (add.albumId !== undefined && deletion.albumId === add.albumId)
    ) {
      return "files";
    }
    if (!add.createsArtist) return undefined;
  } else if (add.albumId !== undefined) {
    // An existing album may have moved into the deleted artist's folder.
    // Neither its last known parent nor the artist read proves separation.
    return "folder";
  }
  if (
    deletion.artistKey === add.artistKey ||
    deletion.artistId === add.artistId ||
    (!add.createsArtist && add.artistId === undefined) ||
    foldersOverlap(deletion.folder, add.folder)
  ) {
    return deletion.albumKey === undefined ? "folder" : "files";
  }
  return undefined;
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
  reserveAdd(destination: AddDestination): Conflict | undefined;
  /** Record the one upstream reply, even if it only establishes a partial identity. */
  confirmAdd(artistId: number | undefined, createdAlbumId?: number): void;
  /** Cancel a reservation only when the upstream response proves no effect. */
  cancelAdd(): void;
  /** Start each validation attempt before reading the first record in a batch. */
  beginDeletionRead(): void;
  reserveDeletion(deletion: FileDeletion): boolean;
  /** Cancel just this request after a confirmed refusal, even in a batch. */
  cancelDeletion(deletion: FileDeletion): void;
  /** Record a successful or uncertain record-only DELETE while its reservation is held. */
  noteRecordDeletion(target: string): void;
  /** Check both the application-wide import barrier and the particular album. */
  overlapsRecordDeletion(allImports: string, album: string): boolean;
  /** Probe one record, or any deletion for an import whose source can be anywhere. */
  overlapsFileDeletion(key?: string): boolean;
  /** The metadata source and the library can file one child under different parents. */
  rememberParent(key: string, parentId: string): void;
}

// A queued call can outlive many unrelated writes. Keep more than one full
// deletion batch, then refuse to infer separation from a saturated history.
const historyLimit = 64;

interface ConfirmedArtist extends AddTarget {
  readonly artistId: number;
}

// Only a pending add can receive a reply. Album adds and uncertain
// artist adds stay reserved for the full lifetime of overlapping calls.
type AddReservation =
  | { readonly status: "pending" | "retained"; readonly target: AddTarget }
  | { readonly status: "confirmedArtist"; readonly target: ConfirmedArtist };

interface ActiveWrite {
  add?: AddReservation;
  readonly retainedAdds: AddTarget[];
  readonly confirmedArtists: ConfirmedArtist[];
  artistsBeforeRead?: number;
  readonly deletingFiles: Map<FileDeletion, MusicTarget>;
  readonly completedDeletions: MusicTarget[];
  readonly removedRecords: Set<string>;
  readonly overlappingRecords: Set<string>;
  readonly parents: { key: string; id: string }[];
}

const active = new WeakMap<TitleLocks, Set<ActiveWrite>>();

/** All active adds' hints for this child. Refuse the operation if the list is incomplete. */
export function addingParents(
  locks: TitleLocks,
  kind: string,
  id: MetadataId,
): string[] | undefined {
  const key = titleLockKey(kind, id);
  const parents = new Set<string>();
  for (const write of active.get(locks) ?? []) {
    if (write.parents.length >= historyLimit) return undefined;
    for (const parent of write.parents) {
      if (parent.key !== key) continue;
      parents.add(parent.id);
      if (parents.size >= historyLimit) return undefined;
    }
  }
  return [...parents];
}

// Transfer only to calls already in flight. Neither returning nor throwing
// tells us whether the upstream write took effect.
function rememberOverlap(other: ActiveWrite, finished: ActiveWrite): void {
  // Transfer only this call's own deletions. Inherited history belongs to
  // the calls that actually overlapped the DELETE.
  for (const target of finished.removedRecords) {
    if (other.overlappingRecords.size >= historyLimit) break;
    other.overlappingRecords.add(target);
  }
  for (const deletion of finished.deletingFiles.values()) {
    if (other.completedDeletions.length >= historyLimit) break;
    other.completedDeletions.push(deletion);
  }
  if (
    finished.add &&
    finished.add.status !== "confirmedArtist" &&
    other.retainedAdds.length < historyLimit
  ) {
    other.retainedAdds.push(finished.add.target);
  }
}

/** Wrap an add, import or deletion batch, including the initial lookup and all claim attempts. */
export async function withTitleWrite<T>(
  locks: TitleLocks,
  action: (write: TitleWrite) => Promise<T>,
): Promise<T> {
  const writes = active.get(locks) ?? new Set<ActiveWrite>();
  const write: ActiveWrite = {
    retainedAdds: [],
    confirmedArtists: [],
    deletingFiles: new Map(),
    completedDeletions: [],
    removedRecords: new Set(),
    overlappingRecords: new Set(),
    parents: [],
  };

  // A confirmed artist add may still be finishing when a deletion starts.
  for (const other of writes) {
    if (write.confirmedArtists.length >= historyLimit) break;
    if (other.add?.status === "confirmedArtist") write.confirmedArtists.push(other.add.target);
  }

  function* overlappingDeletions() {
    for (const other of writes) yield* other.deletingFiles.values();
    yield* write.completedDeletions;
  }

  const reservation: TitleWrite = {
    noteRecordDeletion(target) {
      // At most one target per record in this call's bounded selection.
      write.removedRecords.add(target);
    },
    overlapsRecordDeletion(allImports, album) {
      const matches = (records: Set<string>) => records.has(allImports) || records.has(album);
      if (write.overlappingRecords.size >= historyLimit || matches(write.overlappingRecords))
        return true;
      for (const other of writes) {
        if (matches(other.removedRecords)) return true;
      }
      return false;
    },
    overlapsFileDeletion(key) {
      if (write.completedDeletions.length >= historyLimit) return true;
      for (const deletion of overlappingDeletions()) {
        if (key === undefined || (deletion.albumKey ?? deletion.artistKey) === key) return true;
      }
      return false;
    },
    reserveAdd(destination) {
      if (
        write.add ||
        write.completedDeletions.length >= historyLimit ||
        write.parents.length >= historyLimit
      ) {
        return "folder";
      }
      const target = addTarget(destination);
      if (destination.artistId !== target.artistId) return "folder";
      if (destination.albumId !== target.albumId) return "files";
      for (const deletion of overlappingDeletions()) {
        const reason = destinationConflict(deletion, target);
        if (reason) return reason;
      }
      write.add = { status: "pending", target };
      return undefined;
    },
    confirmAdd(artistId, createdAlbumId) {
      if (write.add?.status !== "pending" || !writes.has(write)) return;
      const target = write.add.target;
      const parent = localId(artistId, target.artistId);
      if (target.albumKey !== undefined || parent === undefined) {
        // A local album id can distinguish siblings. No artist read can
        // establish where that album and its tracks are now.
        const albumId = localId(createdAlbumId ?? target.albumId, target.albumId);
        write.add = { status: "retained", target: { ...target, artistId: parent, albumId } };
        return;
      }
      const accepted = { ...target, artistId: parent };
      write.add = { status: "confirmedArtist", target: accepted };
      for (const other of writes) {
        if (other.confirmedArtists.length < historyLimit) other.confirmedArtists.push(accepted);
      }
    },
    cancelAdd() {
      if (write.add?.status === "pending") delete write.add;
    },
    beginDeletionRead() {
      // A fresh read sees its own artist, never another artist that could
      // share the same folder. Keep both across retries until we know which
      // artist this read found. A lost reply stays uncertain throughout.
      write.artistsBeforeRead = write.confirmedArtists.length;
    },
    reserveDeletion(deletion) {
      const beforeRead = write.artistsBeforeRead;
      if (
        beforeRead === undefined ||
        localId(deletion.artistId) === undefined ||
        (deletion.albumKey !== undefined && localId(deletion.albumId) === undefined) ||
        write.confirmedArtists.length >= historyLimit ||
        write.retainedAdds.length >= historyLimit ||
        write.deletingFiles.size >= historyLimit ||
        write.deletingFiles.has(deletion)
      ) {
        return false;
      }
      const target = deletionTarget(deletion);
      // A deletion already sent cannot name a record created later. In
      // this order the create may have landed and the record may have
      // moved before its reply establishes the local id.
      const conflicts = (add: AddTarget) =>
        (add.albumKey !== undefined && add.albumId === undefined) ||
        (add.createsArtist && add.artistId === undefined) ||
        destinationConflict(target, add) !== undefined;
      for (const other of writes) {
        if (other.add && other.add.status !== "confirmedArtist" && conflicts(other.add.target))
          return false;
      }
      if (
        write.retainedAdds.some(conflicts) ||
        write.confirmedArtists.some((add, index) => {
          const sameArtist =
            add.artistKey === target.artistKey && add.artistId === deletion.artistId;
          return (index >= beforeRead || !sameArtist) && conflicts(add);
        })
      ) {
        return false;
      }
      write.deletingFiles.set(deletion, target);
      return true;
    },
    cancelDeletion(deletion) {
      write.deletingFiles.delete(deletion);
    },
    rememberParent(key, parentId) {
      if (write.parents.length >= historyLimit) return;
      const id = canonicalMetadataId(parentId);
      if (!write.parents.some((parent) => parent.key === key && parent.id === id)) {
        write.parents.push({ key, id });
      }
    },
  };
  active.set(locks, writes);
  writes.add(write);
  try {
    return await action(reservation);
  } finally {
    writes.delete(write);
    for (const other of writes) rememberOverlap(other, write);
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
