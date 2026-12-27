import {
  hasPendingTitleAdd,
  readLookupCandidate,
  recordResourcePath,
} from "../../adapters/library/changes.js";
import { deleteRecordResource, recordDeletionQuery } from "../../adapters/library/files.js";
import type { LibraryTitle } from "../../adapters/library/titles.js";
import { mediaApplicationProfiles } from "../../adapters/media-application.js";
import type { ApplicationAdapter } from "../../adapters/registry.js";
import { isUpstreamError } from "../../http/errors.js";
import { folderTarget } from "../../state/download-claims.js";
import {
  addingParents,
  type FileDeletion,
  isUnheld,
  runWithClaims,
  type TitleWrite,
  titleLockKey,
  unheld,
  withTitleWrite,
} from "../../state/title-locks.js";
import { toolErrorProvesNoEffect } from "../errors.js";
import { parentIdOf, settledTitle } from "./add.js";
import type { MediaContext } from "./context.js";
import {
  pendingFileRemoval,
  pendingRemovalConflict,
  removalMayStillRun,
  removalPending,
  reserveAlbumMembership,
  reserveAlbumRemoval,
  reserveLibraryRemoval,
  sourceBarriers,
} from "./downloads.js";
import {
  type MediaError,
  mediaError,
  mediaErrorFor,
  mergedIdError,
  stillRunningError,
  waitForChange,
} from "./errors.js";
import { type KindRemoval, profileForKind, type TitleKind } from "./kinds.js";
import type { RemoveResult } from "./schemas.js";
import { namedTitle, resolveTitle } from "./titles.js";
import type { TitleId } from "./units.js";

export interface RemoveRequest {
  readonly kind: TitleKind;
  readonly id: TitleId;
  readonly deleteFiles?: boolean;
}

type Named = ReturnType<typeof namedTitle>;

function absent(named: Named): RemoveResult {
  return { ...named, outcome: "not_in_library", files_deleted: false, warnings: [], errors: [] };
}

function failed(error: MediaError, named?: Named): RemoveResult {
  return { ...named, warnings: [], errors: [error] };
}

/**
 * Removals of a title run one at a time so a retry reads what the previous
 * call left, even on an instance that accepts repeated deletions. A record
 * below a title shares that title's claim with its adds and removals.
 */
export function removeTitle(context: MediaContext, request: RemoveRequest): Promise<RemoveResult> {
  const { kind, id } = request;
  const route = profileForKind(kind);
  const removal = route.removal;
  if (removal.as === "unmonitor") {
    return withTitleWrite(context.titleLocks, (write) =>
      removeChild(context, request, removal, write),
    );
  }
  const artistKey = titleLockKey(route.record, id);
  return withTitleWrite(context.titleLocks, (write) =>
    context.titleLocks.run(artistKey, async () => {
      write.beginDeletionRead();
      const resolved = await resolveTitle(context, kind, id);
      if (!resolved.ok) return failed(resolved.error);
      const named = namedTitle(kind, id, resolved.title);
      const { record, adapter } = resolved;
      if (record === undefined) return confirmAbsence(adapter, named);
      if (removal.files === "before_answer") {
        return deleteTitle(request, named, adapter, record);
      }

      // An import can move to this artist after validation. Even a
      // record-only DELETE would take the imported album with it.
      const held = await reserveLibraryRemoval(
        context,
        adapter,
        folderTarget(route.application, record.id),
        true,
      );
      if (!held.ok) return failed(held.error ?? stillRunningError(kind), named);
      try {
        const current = await route.library.read(adapter.client, id, record.id);
        if (!current) return await confirmAbsence(adapter, named);
        if (current.id !== record.id || current.path !== record.path) {
          return failed(mediaError(kind, "conflict"), named);
        }
        const deletion = { artistKey, artistId: current.id, folder: current.path };
        if (request.deleteFiles) {
          if (typeof current.path !== "string" || current.path.trim() === "") {
            return failed(mediaError(kind, "unexpected_response"), named);
          }
          if (!write.reserveDeletion(deletion)) return failed(stillRunningError(kind), named);
        }
        return await deleteTitle(request, named, adapter, current, { write, deletion });
      } catch (error) {
        return failed(mediaErrorFor(kind, error), named);
      } finally {
        context.claims.release(held.owner);
      }
    }),
  );
}

/**
 * Absence from an exact match is not final for an artist: the bounded
 * mbId query also resolves old ids merged into another artist's current
 * one. That artist is held under a different claim. Refuse the request
 * rather than delete under the old claim or report a false absence.
 */
async function confirmAbsence(adapter: ApplicationAdapter, named: Named): Promise<RemoveResult> {
  const { kind, id } = named;
  const { heldUnmarked } = profileForKind(kind).library;
  try {
    const held = await heldUnmarked?.(adapter.client, [id]);
    return held?.has(id) ? failed(mergedIdError(kind), named) : absent(named);
  } catch (error) {
    return failed(mediaErrorFor(kind, error), named);
  }
}

/** Keep every overlapping write protected unless the server definitively refused the DELETE. */
async function deleteTitle(
  request: RemoveRequest,
  named: Named,
  adapter: ApplicationAdapter,
  record: LibraryTitle,
  guard?: { write: TitleWrite; deletion: FileDeletion },
): Promise<RemoveResult> {
  const { kind, deleteFiles = false } = request;
  const route = profileForKind(kind);
  const client = adapter.client;
  const unconfirmed = guard !== undefined && deleteFiles;
  const wait =
    `Wait for folder deletion to finish before re-adding this ${route.singular} or reusing the folder. ` +
    "Otherwise, new files there could be deleted.";
  let failure: MediaError | undefined;
  try {
    await deleteRecordResource(
      client,
      recordResourcePath(route.record, record.id),
      recordDeletionQuery(route.application, { deleteFiles, addImportListExclusion: false }),
    );
  } catch (error) {
    const missing = isUpstreamError(error) && error.kind === "not-found";
    failure = mediaErrorFor(kind, error);
    if (missing || toolErrorProvesNoEffect(failure.code)) {
      if (guard && deleteFiles) guard.write.cancelDeletion(guard.deletion);
      if (!missing) return failed(failure, named);
      // A 404 on the local record must not conceal a merged or reassigned id.
      if (!guard) return absent(named);
      return checkGone(adapter, named, record.id);
    }
  }
  if (guard && !deleteFiles) {
    guard.write.noteRecordDeletion(sourceBarriers(route.application, "import").shared);
  }
  // Even an unreadable reply can follow a completed deletion.
  if (failure && (await checkGone(adapter, named, record.id)).outcome !== "not_in_library") {
    if (!unconfirmed) return failed({ ...failure, ...unknownRemoval }, named);
    const warning = `File deletion may be running in the background. ${wait}`;
    const remediation = `${warning} Ask this server's operator to verify that the deletion completed and to check the library.`;
    return {
      ...named,
      errors: [{ ...failure, recoverable: false, remediation }],
      warnings: [warning],
    };
  }
  return {
    ...named,
    outcome: "removed",
    ...(unconfirmed ? {} : { files_deleted: deleteFiles }),
    warnings: unconfirmed
      ? [
          "File deletion was requested and runs in the background. The result is unconfirmed. " +
            wait,
        ]
      : [],
    errors: [],
  };
}

/** Only exact absence and no surviving alias can reconcile a lost reply. */
async function checkGone(
  adapter: ApplicationAdapter,
  named: Named,
  previousId: number,
): Promise<RemoveResult> {
  const { kind, id } = named;
  try {
    const current = await profileForKind(kind).library.read(adapter.client, id, previousId);
    return current ? failed(mediaError(kind, "conflict"), named) : confirmAbsence(adapter, named);
  } catch (error) {
    return failed(mediaErrorFor(kind, error), named);
  }
}

type ChildRemoval = Extract<KindRemoval, { as: "unmonitor" }>;
type Album = {
  readonly id: number;
  readonly parent: { readonly id: number; readonly externalId: string };
};

function sameAlbum(current: LibraryTitle, album: Album): boolean {
  return (
    current.id === album.id &&
    current.parent?.id === album.parent.id &&
    current.parent.externalId === album.parent.externalId
  );
}

/** A missing album can still be created by the artist's pending setup. */
async function checkMissing(
  adapter: ApplicationAdapter,
  named: Named,
  removal: ChildRemoval,
  parents: Set<string>,
  previousId?: number,
): Promise<RemoveResult> {
  const { kind, id } = named;
  const { application, library } = profileForKind(kind);
  const find = mediaApplicationProfiles[application].findTitle;
  if (!find) return failed(mediaError(kind, "unsupported_capability"), named);
  if (!parents.size && (await hasPendingTitleAdd(adapter.client, removal.parent))) {
    return failed(stillRunningError(kind), named);
  }
  for (const parentId of parents) {
    const parent = await find(adapter.client, application, parentId);
    if (!parent) continue;
    const title = await settledTitle(adapter, kind, removal.parent, parent.id, parentId);
    if ("error" in title && !title.missing) return failed(title.error, named);
  }
  // The initial scan can create the album and clear addOptions together.
  if (
    (await library.read(adapter.client, id)) ||
    (previousId && (await removal.local(adapter.client, previousId)))
  ) {
    return failed(mediaError(kind, "conflict"), named);
  }
  return absent(named);
}

/** A concurrent add can supply the parent even during a metadata outage.
 * The first read is only a hint. Decide membership under the artist claim. */
async function removeChild(
  context: MediaContext,
  request: RemoveRequest,
  removal: ChildRemoval,
  write: TitleWrite,
): Promise<RemoveResult> {
  const { kind, id, deleteFiles = false } = request;
  const route = profileForKind(kind);
  if (typeof id !== "string") return failed(mediaError(kind, "invalid_input"));
  const first = await resolveTitle(context, kind, id);
  if (!first.ok) return failed(first.error);
  const hints = addingParents(context.titleLocks, kind, id);
  if (!hints) return failed(stillRunningError(kind));
  const parents = new Set(hints);
  if (first.record) {
    const parent = first.record.parent?.externalId;
    if (!parent) return failed(mediaError(kind, "unexpected_response"));
    parents.add(parent);
  } else if (!parents.size) {
    try {
      const candidate = await readLookupCandidate(
        first.adapter.client,
        route.application,
        route.lookup,
        id,
      );
      const parent = candidate && parentIdOf(route, candidate);
      if (parent) parents.add(parent);
    } catch {
      // Only a hint. The next library read still decides absence.
    }
  }

  const keys = () => [...parents].map((parent) => titleLockKey(removal.parent, parent));
  const run = await runWithClaims(context.titleLocks, keys(), async (held) => {
    write.beginDeletionRead();
    const resolved = await resolveTitle(context, kind, id);
    if (!resolved.ok) return failed(resolved.error);
    const { record, adapter } = resolved;
    const named = namedTitle(kind, id, resolved.title);
    const pending = removalPending(context.claims, titleLockKey(kind, id));
    if (pending) return failed(pending, named);
    try {
      if (!record) {
        const adding = addingParents(context.titleLocks, kind, id);
        if (!adding) return failed(stillRunningError(kind), named);
        for (const parent of adding) parents.add(parent);
        return (
          unheld(held, keys()) ??
          (await checkMissing(adapter, named, removal, parents, first.record?.id))
        );
      }
      const parent = record.parent;
      if (!parent?.externalId || record.id <= 0) {
        return failed(mediaError(kind, "unexpected_response"), named);
      }
      parents.add(parent.externalId);
      const missing = unheld(held, keys());
      if (missing) return missing;
      const album = { id: record.id, parent: { id: parent.id, externalId: parent.externalId } };
      if (!route.library.held(record)) {
        // A no-op needs the same local membership guard as an add, even
        // after a move. It never needs the instance-wide deletion barrier.
        const guard = reserveAlbumMembership(context.claims, route.units.claimKey(record.id));
        if (guard.error) return failed(guard.error, named);
        try {
          const checked = await checkAlbum(adapter, named, removal, album);
          return "folder" in checked ? failed(mediaError(kind, "conflict"), named) : checked;
        } finally {
          guard.release();
        }
      }
      const reservation = await reserveAlbumRemoval(context, adapter, id, album, deleteFiles);
      if (!reservation.ok) return failed(reservation.error, named);
      try {
        return await unmonitor(
          adapter,
          named,
          removal,
          album,
          write,
          deleteFiles,
          reservation.retain,
        );
      } finally {
        reservation.release();
      }
    } catch (error) {
      return failed(mediaErrorFor(kind, error), named);
    }
  });
  return isUnheld(run) ? failed(mediaError(kind, "conflict")) : run;
}

/** Recheck after claim acquisition and each listing. A local id that
 * survives a metadata change cannot be mistaken for absence. */
async function checkAlbum(
  adapter: ApplicationAdapter,
  named: Named,
  removal: ChildRemoval,
  album: Album,
): Promise<{ folder: unknown } | RemoveResult> {
  const { kind, id } = named;
  const { library } = profileForKind(kind);
  const { client } = adapter;
  try {
    const current = await library.read(client, id);
    if (current && !sameAlbum(current, album)) return failed(mediaError(kind, "conflict"), named);
    const parent = await settledTitle(
      adapter,
      kind,
      removal.parent,
      album.parent.id,
      album.parent.externalId,
    );
    if ("error" in parent && !parent.missing) return failed(parent.error, named);
    const after = await library.read(client, id);
    if (!after) {
      return (await removal.local(client, album.id))
        ? failed(mediaError(kind, "conflict"), named)
        : absent(named);
    }
    if ("error" in parent) return failed(parent.error, named);
    if (!current || !sameAlbum(after, album)) return failed(mediaError(kind, "conflict"), named);
    if (!library.held(after)) return absent(named);
    return library.held(current)
      ? { folder: parent.resource.path }
      : failed(mediaError(kind, "conflict"), named);
  } catch (error) {
    return failed(mediaErrorFor(kind, error), named);
  }
}

/** The id may name another record by now, whose files a repeated removal would delete. */
const finishRemoval =
  "the title again, make sure it is still the intended one, and remove it again with delete_files: true to finish. Some or all files may already be deleted.";

/** A 409 can follow earlier successful file deletions in the same batch.
 * Classify it for the caller only, never as proof the batch had no effect. */
function removalFailure(kind: TitleKind, error: unknown, deleteFiles: boolean): MediaError {
  if (!isUpstreamError(error) || error.status !== 409) return mediaErrorFor(kind, error);
  const conflict = mediaError(kind, "conflict");
  // Finding the title again does not show whether the refusal is over.
  return deleteFiles
    ? { ...conflict, remediation: mediaError(kind, "unavailable_application").remediation }
    : conflict;
}

type Advice = Partial<Pick<MediaError, "message" | "recoverable" | "remediation">>;

/** After a write whose effect could not be confirmed. */
const unknownRemoval: Advice = {
  recoverable: false,
  remediation:
    "What this removal did is unknown. Do not repeat it: ask this server's operator to check what it did.",
};

/** Another change took the title out of the library, so removing it again changes nothing. */
const removedMeanwhile: Advice = {
  message: "Another change took the title out of the library.",
  recoverable: false,
  remediation:
    "The title is no longer in the library, so removing it again does nothing. Some or all files may already be deleted.",
};

const changedMeanwhile: Advice = {
  recoverable: true,
  remediation: `The album or its artist changed. Find ${finishRemoval}`,
};

/**
 * What stopped a removal has to end before removing the title again can finish
 * it. A cause that can end by itself advises a retry, which would come before
 * the title is confirmed, so its own advice is left out, except for the lookup
 * a metadata outage leaves working. Any other cause keeps its advice, and only
 * the operator can say when it has ended.
 */
function finishAfter(cause: MediaError | undefined): Advice {
  if (cause === undefined) return { recoverable: true, remediation: `Find ${finishRemoval}` };
  const { code, recoverable, remediation } = cause;
  const wait = "Wait until what stopped this removal is over.";
  const lookup =
    "Until then, media_status can still check the title by its id if it is in the library.";
  const waiting = code === "metadata_unavailable" ? `${wait} ${lookup}` : wait;
  const first = recoverable
    ? `${waiting} Then find`
    : `${remediation} Once the operator says the cause is cleared, find`;
  return { recoverable, remediation: `${first} ${finishRemoval}` };
}

/** The cause is listed too, with the same next step, which it decides where no advice is given. */
function partial(
  named: Named,
  deleted: boolean,
  cause?: MediaError,
  advice: Advice = finishAfter(cause),
): RemoveResult {
  const message = deleted
    ? "The files were deleted, but removal from the library could not be confirmed."
    : "Some or all requested files are gone. This call did not stop monitoring.";
  const error = { ...mediaError(named.kind, "partial_failure"), message, ...advice };
  return {
    ...named,
    ...(deleted ? { files_deleted: true } : {}),
    warnings: [],
    errors: [error, ...(cause ? [{ ...cause, remediation: error.remediation }] : [])],
  };
}

/** Neither an empty listing nor changed monitoring proves our own request
 * finished. Carry the same operator instructions as blocked retries. */
function unanswered(result: RemoveResult, bulk: boolean): RemoveResult {
  const { remediation } = bulk ? pendingFileRemoval : pendingRemovalConflict;
  const warning = bulk
    ? "File deletion may still be running. This call did not stop monitoring."
    : "The request to stop monitoring may still take effect.";
  return {
    ...result,
    warnings: [warning],
    errors: result.errors.map((error) => ({ ...error, recoverable: false, remediation })),
  };
}

async function unmonitor(
  adapter: ApplicationAdapter,
  named: Named,
  removal: ChildRemoval,
  album: Album,
  write: TitleWrite,
  deleteFiles: boolean,
  retain: (deletion?: FileDeletion) => void,
): Promise<RemoveResult> {
  const { kind, id } = named;
  const { library, application } = profileForKind(kind);
  const monitoring = mediaApplicationProfiles[application].childMonitoring;
  if (!monitoring) return failed(mediaError(kind, "unsupported_capability"), named);
  const { client } = adapter;
  const check = () => checkAlbum(adapter, named, removal, album);
  const initial = await check();
  if (!("folder" in initial)) return initial;
  let deleted = false;
  const failure = (error: MediaError, advice?: Advice) => {
    const cause = { ...error, ...advice };
    return deleted ? partial(named, true, cause, advice) : failed(cause, named);
  };
  if (deleteFiles) {
    const list = () => removal.files(client, album.id, album.parent.id);
    const files = await list();
    if (files.length) {
      const checked = await check();
      if (!("folder" in checked)) return checked;
      if (checked.folder !== initial.folder) return failed(mediaError(kind, "conflict"), named);
      // The album and artist checks took several requests. Check ownership
      // again and require the same paths for every id just before sending.
      const paths = new Map(files.map((file) => [file.id, file.path]));
      const latest = await list();
      if (latest.length !== paths.size || latest.some((file) => paths.get(file.id) !== file.path)) {
        return failed(mediaError(kind, "conflict"), named);
      }
      const deletion = {
        artistKey: titleLockKey(removal.parent, album.parent.externalId),
        artistId: album.parent.id,
        albumKey: titleLockKey(kind, id),
        albumId: album.id,
        folder: checked.folder,
        filePaths: files.map((file) => file.path),
      };
      if (!write.reserveDeletion(deletion)) return failed(stillRunningError(kind), named);
      try {
        await removal.deleteFiles(
          client,
          files.map((file) => file.id),
        );
      } catch (error) {
        const failure = mediaErrorFor(kind, error);
        const uncertain = removalMayStillRun(error);
        if (uncertain) retain(deletion);
        else if (toolErrorProvesNoEffect(failure.code)) {
          write.cancelDeletion(deletion);
          return failed(failure, named);
        }
        // A synchronous failure can follow earlier deletions. Compare ids,
        // since new files could hide a partial failure from a count.
        const stopped = removalFailure(kind, error, true);
        let result = failed(stopped, named);
        try {
          const left = new Set((await list()).map((file) => file.id));
          if (files.some((file) => !left.has(file.id))) {
            result = uncertain
              ? partial(named, false, failure)
              : partial(named, false, undefined, finishAfter(stopped));
          } else if (!uncertain) write.cancelDeletion(deletion);
        } catch {
          result = {
            ...failed({ ...stopped, ...unknownRemoval }, named),
            warnings: [
              `Some files may already have been deleted. This call did not stop monitoring. ${unknownRemoval.remediation}`,
            ],
          };
        }
        return uncertain ? unanswered(result, true) : result;
      }
      deleted = true;
    }
    try {
      // Verify the DELETE before reporting its effect if the identity check fails.
      if (deleted && (await list()).length) return partial(named, false);
      const checked = await check();
      if (!("folder" in checked)) {
        if (!deleted) return checked;
        const [stopped] = checked.errors;
        if (!stopped) return failure(mediaError(kind, "conflict"), removedMeanwhile);
        // Every other conflict of the check is a changed identity.
        return stopped.code === "conflict" && stopped.remediation !== waitForChange
          ? failure(stopped, changedMeanwhile)
          : failure(stopped);
      }
      // An independent import can finish during the identity reads. Keep
      // the validated listing adjacent to the PUT, even for an empty album.
      if ((await list()).length) {
        return deleted ? partial(named, false) : failed(mediaError(kind, "conflict"), named);
      }
    } catch (error) {
      const failure = mediaErrorFor(kind, error);
      return deleted ? partial(named, false, failure) : failed(failure, named);
    }
  }

  let refused: MediaError | undefined;
  try {
    await client.put(monitoring.route, monitoring.body([album.id], false));
  } catch (error) {
    refused = removalFailure(kind, error, deleteFiles);
    if (removalMayStillRun(error)) {
      retain();
      return unanswered(failure(refused), false);
    }
    if (toolErrorProvesNoEffect(mediaErrorFor(kind, error).code)) return failure(refused);
  }
  try {
    const after = await library.read(client, id);
    if (!after && !deleted && !refused && !(await removal.local(client, album.id))) {
      return absent(named);
    }
    if (after && sameAlbum(after, album) && !library.held(after)) {
      return { ...named, outcome: "removed", files_deleted: deleted, warnings: [], errors: [] };
    }
    // The album is still monitored after a refusal, so the refusal held.
    if (refused && after && sameAlbum(after, album)) return failure(refused);
    return failure(refused ?? mediaError(kind, "unexpected_response"), unknownRemoval);
  } catch (error) {
    return refused ? failure(refused, unknownRemoval) : failure(mediaErrorFor(kind, error));
  }
}
