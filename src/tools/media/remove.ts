import { readLookupCandidate, recordResourcePath } from "../../adapters/library/changes.js";
import { deleteRecordResource, recordDeletionQuery } from "../../adapters/library/files.js";
import type { LibraryTitle } from "../../adapters/library/titles.js";
import { mediaApplicationProfiles } from "../../adapters/media-application.js";
import type { ApplicationAdapter } from "../../adapters/registry.js";
import { isUpstreamError } from "../../http/errors.js";
import { folderTarget } from "../../state/download-claims.js";
import {
  addingParents,
  isUnheld,
  noteFileDeletion,
  runWithClaims,
  titleLockKey,
  unheld,
} from "../../state/title-locks.js";
import { toolErrorProvesNoEffect } from "../errors.js";
import { parentIdOf, settledTitle } from "./add.js";
import type { MediaContext } from "./context.js";
import { reserveImportTarget } from "./downloads.js";
import { type MediaError, mediaError, mediaErrorFor } from "./errors.js";
import {
  type DeclaredKind,
  declaredKindProfiles,
  type KindRemoval,
  type TitleKind,
} from "./kinds.js";
import type { RemoveResult } from "./schemas.js";
import { namedTitle, resolveTitle, sameAlbum } from "./titles.js";
import type { TitleId } from "./units.js";

export interface RemoveRequest {
  readonly kind: DeclaredKind;
  readonly id: TitleId;
  readonly deleteFiles: boolean;
}

/** A result for a kind that may not be published yet. */
export type DeclaredRemoveResult = Omit<RemoveResult, "kind" | "id"> & {
  readonly kind?: DeclaredKind | undefined;
  readonly id?: TitleId | undefined;
};

type Named = ReturnType<typeof namedTitle>;
type ChildRemoval = Extract<KindRemoval, { as: "unmonitor" }>;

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
export async function removeTitle(
  context: MediaContext,
  request: RemoveRequest,
): Promise<DeclaredRemoveResult> {
  const { kind, id } = request;
  const route = declaredKindProfiles[kind];
  const removal = route.removal;
  if (removal.as === "delete") {
    const key = titleLockKey(route.record, id);
    return context.titleLocks.run(key, async () => {
      const resolved = await resolveTitle(context, kind, id);
      if (!resolved.ok) {
        return failed(resolved.error);
      }
      const named = namedTitle(kind, id, resolved.title);
      const { record, adapter } = resolved;
      if (record === undefined) return confirmAbsence(adapter, named);
      if (removal.files !== "after_answer") {
        return deleteTitle(request, named, adapter, record);
      }
      // An import of any album shares this folder. Take it exclusively
      // without serializing imports of different albums with each other.
      const owner = await reserveImportTarget(
        context,
        adapter,
        folderTarget(route.application, record.id),
      );
      if (owner === undefined) return failed(mediaError(kind, "conflict"), named);
      try {
        // A pending import may have ended while acquiring the folder.
        // Match the original metadata id to this exact record once more.
        const current = await route.library.read(adapter.client, id);
        if (current?.id !== record.id) return failed(mediaError(kind, "conflict"), named);
        return await deleteTitle(
          request,
          named,
          adapter,
          current,
          request.deleteFiles ? () => noteFileDeletion(context.titleLocks, key) : undefined,
        );
      } catch (error) {
        return failed(mediaErrorFor(kind, error), named);
      } finally {
        context.claims.release(owner);
      }
    });
  }
  return removeChild(context, request, removal);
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

/** Even an unanswered deletion may already be removing files. */
async function deleteTitle(
  request: RemoveRequest,
  named: Named,
  adapter: ApplicationAdapter,
  record: LibraryTitle,
  onFolderDeletion?: () => void,
): Promise<DeclaredRemoveResult> {
  const { kind, id, deleteFiles } = request;
  const route = declaredKindProfiles[kind];
  const client = adapter.client;
  const unconfirmed = onFolderDeletion !== undefined;
  const wait =
    `Wait for folder deletion to finish before re-adding this ${route.singular} or reusing the folder. ` +
    "Otherwise, new files there could be deleted.";
  try {
    await deleteRecordResource(
      client,
      recordResourcePath(route.record, record.id),
      recordDeletionQuery(route.application, { deleteFiles, addImportListExclusion: false }),
    );
  } catch (error) {
    if (isUpstreamError(error) && error.kind === "not-found") {
      return confirmAbsence(adapter, named);
    }
    const failure = mediaErrorFor(kind, error);
    if (toolErrorProvesNoEffect(failure.code)) {
      return failed(failure, named);
    }
    const uncertain = {
      ...failed(failure, named),
      warnings: unconfirmed ? [`File deletion may be running in the background. ${wait}`] : [],
    };
    // An answer lost after the delete can be confirmed by absence.
    try {
      if (
        (await route.library.read(client, id)) !== undefined ||
        (await confirmAbsence(adapter, named)).outcome !== "not_in_library"
      ) {
        onFolderDeletion?.();
        return uncertain;
      }
    } catch {
      onFolderDeletion?.();
      return uncertain;
    }
  }
  onFolderDeletion?.();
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

/**
 * Even a missing album can still be created by its artist's pending setup.
 * If that artist disappeared, only a fresh album read proves absence.
 */
async function checkParent(
  adapter: ApplicationAdapter,
  named: Named,
  removal: ChildRemoval,
  parentId: string,
  recordId?: number,
): Promise<MediaError | "absent" | undefined> {
  const { kind, id } = named;
  const { application, library } = declaredKindProfiles[kind];
  try {
    let parentRecord = recordId;
    if (parentRecord === undefined) {
      const find = mediaApplicationProfiles[application].findTitle;
      if (find === undefined) {
        return mediaError(kind, "unsupported_capability");
      }
      parentRecord = (await find(adapter.client, application, parentId))?.id;
      if (parentRecord === undefined) {
        return undefined;
      }
    }
    const title = await settledTitle(adapter, kind, removal.parent, parentRecord, parentId);
    if (!("error" in title)) {
      return undefined;
    }
    return title.missing && (await library.read(adapter.client, id)) === undefined
      ? "absent"
      : title.error;
  } catch (error) {
    return mediaErrorFor(kind, error);
  }
}

/**
 * Name the parent from the library or a concurrent add. A lookup can also
 * identify a parent for a missing album, but a failed metadata lookup cannot
 * invalidate a library read. Re-read under the claim before deciding.
 */
async function removeChild(
  context: MediaContext,
  request: RemoveRequest,
  removal: ChildRemoval,
): Promise<DeclaredRemoveResult> {
  const { kind, id } = request;
  const route = declaredKindProfiles[kind];
  const first = await resolveTitle(context, kind, id);
  if (!first.ok) {
    return failed(first.error);
  }
  const parents = new Set(addingParents(context.titleLocks, kind, id));
  if (first.record !== undefined) {
    const parentId = first.record.parent?.externalId;
    if (parentId === undefined) {
      return failed(mediaError(kind, "unexpected_response"));
    }
    parents.add(parentId);
  } else if (parents.size === 0) {
    try {
      const candidate = await readLookupCandidate(
        first.adapter.client,
        route.application,
        route.lookup,
        id,
      );
      const parentId = candidate === undefined ? undefined : parentIdOf(route, candidate);
      if (parentId !== undefined) {
        parents.add(parentId);
      }
    } catch {
      // Only a hint. The fresh library read below decides absence.
    }
  }

  const keys = [...parents].map((parentId) => titleLockKey(removal.parent, parentId));
  const run = await runWithClaims(context.titleLocks, keys, async (held) => {
    const resolved = await resolveTitle(context, kind, id);
    if (!resolved.ok) {
      return failed(resolved.error);
    }
    const { record, adapter } = resolved;
    const named = namedTitle(kind, id, resolved.title);
    if (record === undefined) {
      for (const parentId of addingParents(context.titleLocks, kind, id)) {
        parents.add(parentId);
      }
      const missing = unheld(
        held,
        [...parents].map((parentId) => titleLockKey(removal.parent, parentId)),
      );
      if (missing !== undefined) {
        return missing;
      }
      for (const parentId of parents) {
        const error = await checkParent(adapter, named, removal, parentId);
        if (error !== undefined && error !== "absent") {
          return failed(error, named);
        }
      }
      return absent(named);
    }
    const parent = record.parent;
    if (parent?.externalId === undefined || record.id <= 0) {
      return failed(mediaError(kind, "unexpected_response"), named);
    }
    parents.add(parent.externalId);
    const missing = unheld(held, [titleLockKey(removal.parent, parent.externalId)]);
    if (missing !== undefined) {
      return missing;
    }
    // Hold both identities. Imports address the numeric record, while
    // an add can name the album before its library id is known.
    const owner = await reserveImportTarget(context, adapter, route.units.claimKey(record.id));
    if (owner === undefined) return failed(mediaError(kind, "conflict"), named);
    let retained = false;
    const artistMetadataId = parent.externalId;
    try {
      if (!context.claims.tryClaimTargets(owner, [titleLockKey(kind, id)])) {
        return failed(mediaError(kind, "conflict"), named);
      }
      const checked = await checkAlbum(adapter, named, record, removal);
      if (checked !== undefined) {
        return checked === "absent" ? absent(named) : failed(checked, named);
      }
      return await unmonitor(request, named, adapter, record, removal, (fileIds) => {
        context.claims.markPending(owner, {
          action: "remove",
          application: route.application,
          kind,
          metadataId: id,
          album: { id: record.id, parent: { id: parent.id, externalId: artistMetadataId } },
          fileIds,
        });
        retained = true;
      });
    } finally {
      if (!retained) context.claims.release(owner);
    }
  });
  return isUnheld(run) ? failed(mediaError(kind, "conflict")) : run;
}

/** The advisory read may predate an import refresh or a file deletion.
 * Recheck both identities and the artist's add options before writing. */
async function checkAlbum(
  adapter: ApplicationAdapter,
  named: Named,
  record: LibraryTitle,
  removal: ChildRemoval,
): Promise<MediaError | "absent" | undefined> {
  const { kind, id } = named;
  const { library } = declaredKindProfiles[kind];
  try {
    const current = await library.read(adapter.client, id);
    if (!sameAlbum(current, record)) return mediaError(kind, "conflict");
    const parent = current.parent;
    const checked = await checkParent(adapter, named, removal, parent.externalId, parent.id);
    return checked ?? (library.held(current) ? undefined : "absent");
  } catch (error) {
    return mediaErrorFor(kind, error);
  }
}

/** A gateway can lose the application's reply too. Neither a bad gateway
 * nor a gateway timeout establishes that the application stopped writing. */
function lostResponse(error: unknown): boolean {
  return (
    isUpstreamError(error) &&
    (error.kind === "timeout" ||
      error.kind === "unavailable" ||
      error.status === 502 ||
      error.status === 504)
  );
}

const lateWrite =
  "Wait for the write to finish before retrying. If the album stays blocked, ask the operator to verify completion before restarting this server.";

const retryDeletion = "Retry the removal to delete any remaining files before stopping monitoring.";

function incompleteDeletion(named: Named, ...errors: MediaError[]): DeclaredRemoveResult {
  return {
    ...named,
    warnings: [],
    errors: [
      {
        ...mediaError(named.kind, "partial_failure"),
        message: "Some or all requested files are gone. This call did not stop monitoring.",
        remediation: retryDeletion,
      },
      ...errors,
    ],
  };
}

/**
 * Keep the record monitored until every requested deletion succeeds.
 * A bulk error can arrive after earlier files were deleted, so compare the
 * ids that remain rather than the counts, which new files could mask.
 */
async function unmonitor(
  request: RemoveRequest,
  named: Named,
  adapter: ApplicationAdapter,
  record: LibraryTitle,
  removal: ChildRemoval,
  retain: (fileIds?: readonly number[]) => void,
): Promise<DeclaredRemoveResult> {
  const { kind, deleteFiles } = request;
  const route = declaredKindProfiles[kind];
  const monitoring = mediaApplicationProfiles[route.application].childMonitoring;
  if (monitoring === undefined) {
    return failed(mediaError(kind, "unsupported_capability"), named);
  }
  const client = adapter.client;
  let files: readonly number[] = [];
  if (deleteFiles) {
    try {
      files = await removal.files(client, record.id);
      if (files.length > 0) {
        const checked = await checkAlbum(adapter, named, record, removal);
        if (checked !== undefined) {
          return checked === "absent" ? absent(named) : failed(checked, named);
        }
        await removal.deleteFiles(client, files);
      }
    } catch (error) {
      const failure = mediaErrorFor(kind, error);
      if (files.length > 0 && !toolErrorProvesNoEffect(failure.code)) {
        let left: Set<number> | undefined;
        try {
          const remaining = await removal.files(client, record.id);
          if (
            !lostResponse(error) ||
            sameAlbum(await route.library.read(client, request.id), record)
          ) {
            left = new Set(remaining);
          }
        } catch {
          // A failed read provides no evidence that the write settled.
        }
        const partial = left !== undefined && files.some((id) => !left.has(id));
        if (lostResponse(error) && (left === undefined || files.some((id) => left.has(id)))) {
          retain(files);
          return {
            ...(partial ? incompleteDeletion(named, failure) : failed(failure, named)),
            warnings: [
              `File deletion may still be running. Some files may already have been deleted. This call did not stop monitoring. ${lateWrite} ${retryDeletion}`,
            ],
          };
        }
        if (partial) return incompleteDeletion(named);
        if (left === undefined) {
          return {
            ...failed(failure, named),
            warnings: [
              `Some files may already have been deleted. This call did not stop monitoring. ${retryDeletion}`,
            ],
          };
        }
      }
      return failed(failure, named);
    }

    // Other clients can still add files during a successful deletion
    // or after an empty listing. Keep monitoring on
    // until a fresh listing shows no files, so a retry can remove the rest.
    try {
      if ((await removal.files(client, record.id)).length > 0) {
        return files.length > 0
          ? incompleteDeletion(named)
          : failed(mediaError(kind, "conflict"), named);
      }
    } catch (error) {
      const failure = mediaErrorFor(kind, error);
      if (files.length === 0) {
        return failed(failure, named);
      }
      return incompleteDeletion(named, failure);
    }
    const checked = await checkAlbum(adapter, named, record, removal);
    if (checked !== undefined) {
      const failure = checked === "absent" ? mediaError(kind, "conflict") : checked;
      return files.length === 0 ? failed(failure, named) : monitoringFailed(named, failure, []);
    }
  }

  // A lost answer and an accepted request both need confirmation. The
  // monitoring endpoint can silently leave a record unchanged.
  let failure: MediaError | undefined;
  let lost = false;
  try {
    await client.put(monitoring.route, monitoring.body([record.id], false));
  } catch (error) {
    lost = lostResponse(error);
    failure = mediaErrorFor(kind, error);
  }
  if (failure === undefined || !toolErrorProvesNoEffect(failure.code)) {
    try {
      const after = await route.library.read(client, request.id);
      if (after === undefined && files.length === 0 && failure === undefined) {
        return absent(named);
      }
      if (sameAlbum(after, record) && !route.library.held(after)) {
        return {
          ...named,
          outcome: "removed",
          files_deleted: files.length > 0,
          warnings: [],
          errors: [],
        };
      }
      failure ??= mediaError(kind, "unexpected_response");
    } catch (error) {
      failure ??= mediaErrorFor(kind, error);
    }
  }
  if (lost) retain();
  const warnings = lost
    ? [`The request to stop monitoring may still take effect. ${lateWrite}`]
    : [];
  if (files.length === 0) {
    return { ...failed(failure, named), warnings };
  }
  return monitoringFailed(named, failure, warnings);
}

function monitoringFailed(
  named: Named,
  failure: MediaError,
  warnings: string[],
): DeclaredRemoveResult {
  const { kind } = named;
  return {
    ...named,
    files_deleted: true,
    warnings,
    errors: [
      {
        ...mediaError(kind, "partial_failure"),
        message: "The files were deleted, but removal from the library could not be confirmed.",
        remediation: retryDeletion,
      },
      failure,
    ],
  };
}
