import { recordResourcePath } from "../../adapters/library/changes.js";
import { deleteRecordResource, recordDeletionQuery } from "../../adapters/library/files.js";
import type { LibraryTitle } from "../../adapters/library/titles.js";
import type { ApplicationAdapter } from "../../adapters/registry.js";
import { isUpstreamError } from "../../http/errors.js";
import { folderTarget } from "../../state/download-claims.js";
import {
  type FileDeletion,
  type TitleWrite,
  titleLockKey,
  withTitleWrite,
} from "../../state/title-locks.js";
import { toolErrorProvesNoEffect } from "../errors.js";
import type { MediaContext } from "./context.js";
import { reserveLibraryRemoval, sourceBarriers } from "./downloads.js";
import { type MediaError, mediaError, mediaErrorFor } from "./errors.js";
import { type DeclaredKind, declaredKindProfiles, type TitleKind } from "./kinds.js";
import type { RemoveResult } from "./schemas.js";
import { namedTitle, resolveTitle } from "./titles.js";
import type { TitleId } from "./units.js";

export interface RemoveRequest {
  readonly kind: DeclaredKind;
  readonly id: TitleId;
  readonly deleteFiles?: boolean;
}

/** A result for a kind that may not be published yet. */
export type DeclaredRemoveResult = Omit<RemoveResult, "kind" | "id"> & {
  readonly kind?: DeclaredKind | undefined;
  readonly id?: TitleId | undefined;
};

type Named = ReturnType<typeof namedTitle>;

function absent(named: Named): DeclaredRemoveResult {
  return { ...named, outcome: "not_in_library", files_deleted: false, warnings: [], errors: [] };
}

function failed(error: MediaError, named?: Named): DeclaredRemoveResult {
  return { ...named, warnings: [], errors: [error] };
}

/**
 * Removals of a title run one at a time so a retry reads what the previous
 * call left, even on an instance that accepts repeated deletions. A record
 * below a title shares that title's claim with its adds and removals.
 */
export function removeTitle(
  context: MediaContext,
  request: RemoveRequest & { kind: TitleKind; id: number },
): Promise<RemoveResult>;
export function removeTitle(
  context: MediaContext,
  request: RemoveRequest,
): Promise<DeclaredRemoveResult>;
export function removeTitle(
  context: MediaContext,
  request: RemoveRequest,
): Promise<DeclaredRemoveResult> {
  const { kind, id } = request;
  const route = declaredKindProfiles[kind];
  const removal = route.removal;
  if (removal.as !== "delete") {
    return Promise.resolve(failed(mediaError(kind, "unsupported_capability")));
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
      if (!held.ok) return failed(held.error ?? mediaError(kind, "conflict"), named);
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
          if (!write.reserveDeletion(deletion)) return failed(mediaError(kind, "conflict"), named);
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
async function confirmAbsence(
  adapter: ApplicationAdapter,
  named: Named,
): Promise<DeclaredRemoveResult> {
  const { kind, id } = named;
  const { heldUnmarked } = declaredKindProfiles[kind].library;
  try {
    const held = await heldUnmarked?.(adapter.client, [id]);
    return held?.has(id) ? failed(mediaError(kind, "conflict"), named) : absent(named);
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
): Promise<DeclaredRemoveResult> {
  const { kind, deleteFiles = false } = request;
  const route = declaredKindProfiles[kind];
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
    if (!unconfirmed) return failed(failure, named);
    const warning = `File deletion may be running in the background. ${wait}`;
    const remediation = `${warning} Ask the operator to verify completion and check the library before retrying.`;
    return { ...named, errors: [{ ...failure, remediation }], warnings: [warning] };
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
): Promise<DeclaredRemoveResult> {
  const { kind, id } = named;
  try {
    const current = await declaredKindProfiles[kind].library.read(adapter.client, id, previousId);
    return current ? failed(mediaError(kind, "conflict"), named) : confirmAbsence(adapter, named);
  } catch (error) {
    return failed(mediaErrorFor(kind, error), named);
  }
}
