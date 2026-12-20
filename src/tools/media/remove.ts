import { readLookupCandidate, recordResourcePath } from "../../adapters/library/changes.js";
import { deleteRecordResource, recordDeletionQuery } from "../../adapters/library/files.js";
import type { LibraryTitle } from "../../adapters/library/titles.js";
import { mediaApplicationProfiles } from "../../adapters/media-application.js";
import type { ApplicationAdapter } from "../../adapters/registry.js";
import { isUpstreamError } from "../../http/errors.js";
import { isUnheld, runWithClaims, titleLockKey, unheld } from "../../state/title-locks.js";
import { toolErrorProvesNoEffect } from "../errors.js";
import { addingParents, parentIdOf, settledTitle } from "./add.js";
import type { MediaContext } from "./context.js";
import { type MediaError, mediaError, mediaErrorFor } from "./errors.js";
import {
  type DeclaredKind,
  declaredKindProfiles,
  type KindRemoval,
  type TitleKind,
} from "./kinds.js";
import type { RemoveResult } from "./schemas.js";
import { namedTitle, resolveTitle } from "./titles.js";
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
    return context.titleLocks.run(titleLockKey(route.record, id), async () => {
      const resolved = await resolveTitle(context, kind, id);
      if (!resolved.ok) {
        return failed(resolved.error);
      }
      const named = namedTitle(kind, id, resolved.title);
      return resolved.record === undefined
        ? confirmAbsence(resolved.adapter, named)
        : deleteTitle(request, named, resolved.adapter, resolved.record, removal.files);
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

/** Only a confirmed record removal can have requested background file deletion. */
async function deleteTitle(
  request: RemoveRequest,
  named: Named,
  adapter: ApplicationAdapter,
  record: LibraryTitle,
  files: "before_answer" | "after_answer",
): Promise<DeclaredRemoveResult> {
  const { kind, id, deleteFiles } = request;
  const route = declaredKindProfiles[kind];
  const client = adapter.client;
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
    // An answer lost after the delete can be confirmed by absence.
    try {
      if (
        (await route.library.read(client, id)) !== undefined ||
        (await confirmAbsence(adapter, named)).outcome !== "not_in_library"
      ) {
        return failed(failure, named);
      }
    } catch {
      return failed(failure, named);
    }
  }
  const unconfirmed = deleteFiles && files === "after_answer";
  return {
    ...named,
    outcome: "removed",
    ...(unconfirmed ? {} : { files_deleted: deleteFiles }),
    warnings: unconfirmed
      ? [
          "File deletion was requested and runs in the background. The result is unconfirmed. " +
            `Wait for folder deletion to finish before re-adding this ${route.singular} or reusing the folder. ` +
            "Otherwise, new files there could be deleted.",
        ]
      : [],
    errors: [],
  };
}

/**
 * A missing record can still be created or monitored by its parent's pending
 * setup. Check the known parent under its claim just as an add does.
 */
async function checkAbsentParent(
  adapter: ApplicationAdapter,
  kind: DeclaredKind,
  removal: ChildRemoval,
  parentId: string,
): Promise<MediaError | undefined> {
  const { application } = declaredKindProfiles[kind];
  const find = mediaApplicationProfiles[application].findTitle;
  if (find === undefined) {
    return mediaError(kind, "unsupported_capability");
  }
  try {
    const parent = await find(adapter.client, application, parentId);
    if (parent === undefined) {
      return undefined;
    }
    const title = await settledTitle(adapter, kind, removal.parent, parent.id, parentId);
    return "error" in title ? title.error : undefined;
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
  const parents = new Set(addingParents(context, kind, id));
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
      for (const parentId of addingParents(context, kind, id)) {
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
        const error = await checkAbsentParent(adapter, kind, removal, parentId);
        if (error !== undefined) {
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
    const title = await settledTitle(adapter, kind, removal.parent, parent.id, parent.externalId);
    if ("error" in title) {
      return failed(title.error, named);
    }
    try {
      if (!route.library.held(record)) {
        return absent(named);
      }
    } catch (error) {
      return failed(mediaErrorFor(kind, error), named);
    }
    return unmonitor(request, named, adapter, record, removal);
  });
  return isUnheld(run) ? failed(mediaError(kind, "conflict")) : run;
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
      await removal.deleteFiles(client, files);
    } catch (error) {
      if (files.length > 0) {
        try {
          const left = new Set(await removal.files(client, record.id));
          if (files.some((id) => !left.has(id))) {
            return failed(mediaError(kind, "partial_failure"), named);
          }
        } catch {
          // No evidence of a partial deletion. Return the original error.
        }
      }
      return failed(mediaErrorFor(kind, error), named);
    }

    // Imports do not take this claim. A new file can arrive during a
    // successful deletion or after an empty listing. Keep monitoring on
    // until a fresh listing shows no files, so a retry can remove the rest.
    try {
      if ((await removal.files(client, record.id)).length > 0) {
        return failed(mediaError(kind, files.length > 0 ? "partial_failure" : "conflict"), named);
      }
    } catch (error) {
      const failure = mediaErrorFor(kind, error);
      if (files.length === 0) {
        return failed(failure, named);
      }
      return { ...named, warnings: [], errors: [mediaError(kind, "partial_failure"), failure] };
    }
  }

  // A lost answer and an accepted request both need confirmation. The
  // monitoring endpoint can silently leave a record unchanged.
  let failure: MediaError | undefined;
  try {
    await client.put(monitoring.route, monitoring.body([record.id], false));
  } catch (error) {
    failure = mediaErrorFor(kind, error);
  }
  if (failure === undefined || !toolErrorProvesNoEffect(failure.code)) {
    try {
      const after = await route.library.read(client, request.id);
      if (after === undefined && files.length === 0 && failure === undefined) {
        return absent(named);
      }
      if (after?.id === record.id && !route.library.held(after)) {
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
  if (files.length === 0) {
    return failed(failure, named);
  }
  return {
    ...named,
    files_deleted: true,
    warnings: [],
    errors: [
      {
        ...mediaError(kind, "partial_failure"),
        message: "The files were deleted, but removal from the library could not be confirmed.",
        remediation: "Retry the call to finish the removal.",
      },
      failure,
    ],
  };
}
