import { profileFor, readQueueForMedia } from "../../adapters/activity/media.js";
import { compileQueueTransition } from "../../adapters/activity/transitions.js";
import { type AlbumSubmission, submitAlbumImport } from "../../adapters/import/albums.js";
import { submitManualImport } from "../../adapters/import/execute.js";
import type { ApplicationAdapter } from "../../adapters/registry.js";
import type { UpstreamQuery } from "../../http/client.js";
import { toolErrorProvesNoEffect } from "../errors.js";
import type { MediaContext } from "./context.js";
import {
  albumRefusalReason,
  type ConfirmedImport,
  classifyDownload,
  type Download,
  downloadLabel,
  downloadReasons,
  groupDownloads,
  importingOthers,
  judgeDownload,
  libraryFileProblem,
  pendingAction,
  queueScopeOf,
  refreshPending,
} from "./downloads.js";
import {
  distinctErrors,
  type MediaError,
  mediaErrorFor,
  mediaErrorForCode,
  notInLibraryError,
} from "./errors.js";
import {
  type DeclaredKind,
  declaredKindProfiles,
  type QueueScope,
  type TitleKind,
} from "./kinds.js";
import { type FixedDownload, type FixResult, maxListedEntries } from "./schemas.js";
import { resolveTitle } from "./titles.js";
import { partsOf, type TitleId, type UnitParts } from "./units.js";

/** The one sentence each outcome of a fix that did nothing is explained with. */
export const fixReasons = {
  alreadyFixing: downloadReasons.alreadyFixing,
  tooManyFixes: "Too many fixes are in progress; try again later.",
  noLongerStuck: "It is no longer stuck.",
  notReplaceable: "It cannot be replaced by this server.",
  requestFailed: "The change could not be made because a request failed.",
  importUncertain:
    "Its import may have started but no answer came back, so it is not started again until that is known.",
  replaceUncertain:
    "It may have been replaced but no answer came back, so it is not replaced again until that is known.",
} as const;

/**
 * Warned when the title's queue was longer than one read covers: the stuck
 * downloads beyond it are neither acted on nor counted in `remaining`.
 */
const truncatedQueueWarning =
  "this title has more queue entries than could be read, so remaining counts only those read";

export interface FixRequest {
  readonly kind: DeclaredKind;
  readonly id: TitleId;
}

/** A result for a kind that may not be published yet, naming it as the call did. */
export type DeclaredFixResult = Omit<FixResult, "kind" | "id"> & {
  readonly kind?: DeclaredKind | undefined;
  readonly id?: TitleId | undefined;
};

/** The title's queue rows, and what acting on them needs. */
interface FixScope extends QueueScope {
  readonly context: MediaContext;
  readonly adapter: ApplicationAdapter;
  readonly version: string;
  readonly kind: DeclaredKind;
  readonly errors: MediaError[];
}

type Outcome = Pick<FixedDownload, "action" | "reason">;

function none(reason: string): Outcome {
  return { action: "none", reason };
}

/**
 * Submits an import this call has confirmed, keeping the download's claim for
 * as long as the import may still be running.
 *
 * The library's records for every approved movie or episode are read once
 * more after every file has been recovered, immediately before the command is
 * sent, and a file found there withholds it. A failure before the command is
 * sent proves nothing was started, and is thrown for {@link fixOne} to release.
 * A failure after it may have reached the instance — no answer, or one that
 * could not be read — leaves the outcome unknown, so the claim is kept with no
 * command to follow and is reconciled by later calls; reporting the download
 * as importing and refusing a second import until then is what keeps a lost
 * answer from becoming two imports.
 */
async function startImport(
  scope: FixScope,
  key: string,
  { files, album }: ConfirmedImport,
): Promise<Outcome> {
  const { context, adapter, kind, mediaId } = scope;
  const claims = context.claims;
  const { application, units } = declaredKindProfiles[kind];
  const episodeIds = [
    ...new Set(
      album === undefined
        ? files.flatMap((file) => file.approved?.episodeIds ?? [])
        : album.members.flatMap((member) => member.patch.trackIds),
    ),
  ];
  const attemptedAt = context.clock.now();
  let sent = false;
  let gained: string | undefined;
  let submission: Awaited<ReturnType<typeof submitManualImport>> | AlbumSubmission;
  try {
    if (album === undefined) {
      submission = await submitManualImport(adapter.client, application, files, "auto", {
        confirm: async () => {
          gained = await libraryFileProblem(
            adapter,
            kind,
            mediaId,
            units.ofImport(mediaId, episodeIds),
          );
          sent = gained === undefined;
          return sent;
        },
      });
    } else {
      // The album sender answers every refusal of its own validation — the
      // held tracks read again, and the whole download scanned again, among
      // it — and throws only from the command.
      sent = true;
      submission = await submitAlbumImport(adapter.client, application, [album], "auto", {
        wholeSource: true,
      });
    }
  } catch (error) {
    const failure = mediaErrorFor(kind, error);
    if (!sent || toolErrorProvesNoEffect(failure.code)) {
      throw error;
    }
    claims.markPending(key, { action: "import", application, attemptedAt, mediaId, episodeIds });
    scope.errors.push(failure);
    return none(fixReasons.importUncertain);
  }
  if (submission.status !== "ok") {
    claims.release(key);
    if ("failed" in submission) {
      // A request failed before the command: nothing was sent, and nothing
      // is known about the files either.
      scope.errors.push(mediaErrorForCode(kind, submission.error.code));
      return none(fixReasons.requestFailed);
    }
    // An album sender's refusal says why, as the confirmation's own would.
    const refused =
      album !== undefined && "error" in submission
        ? albumRefusalReason(submission.error.code)
        : downloadReasons.changed;
    return none(gained ?? refused);
  }
  claims.markPending(key, {
    action: "import",
    application,
    commandId: submission.command.upstreamId,
    attemptedAt,
    mediaId,
    episodeIds,
  });
  return { action: "import_started" };
}

/**
 * Sends one replacement and releases the download's claim, unless the answer
 * leaves whether it took effect unknown.
 *
 * A refusal that proves nothing was done is thrown for {@link fixOne} to
 * release. A lost answer, or one that could not be read, may follow a removal
 * that happened, and a download whose removal has not yet shown in the queue
 * still looks stuck; so the claim is kept, waiting on that replacement, until
 * a complete read of the title's queue shows the download gone or the hold
 * bound passes — the same rule an import whose answer was lost is held by.
 */
async function replace(
  scope: FixScope,
  key: string,
  action: { readonly path: string; readonly query: UpstreamQuery },
): Promise<Outcome> {
  const { context, adapter, kind, mediaId } = scope;
  const attemptedAt = context.clock.now();
  try {
    await adapter.client.delete(action.path, action.query);
  } catch (error) {
    const failure = mediaErrorFor(kind, error);
    if (toolErrorProvesNoEffect(failure.code)) {
      throw error;
    }
    context.claims.markPending(key, {
      action: "replace",
      application: declaredKindProfiles[kind].application,
      attemptedAt,
      mediaId,
      episodeIds: [],
    });
    scope.errors.push(failure);
    return none(fixReasons.replaceUncertain);
  }
  context.claims.release(key);
  return { action: "replaced" };
}

/**
 * Acts on one download, holding its claim for exactly as long as the remedy
 * needs it.
 *
 * The download is re-read once the claim is held and judged from that
 * reading, so a download that recovered, left the queue, or changed in any way
 * since the call began is decided as it is now. A replacement's claim is
 * released when its request returns; an import's is kept, with the command it
 * started, until a later call sees that command finish. A failure that proves
 * nothing was done releases the claim; one after which the action may have
 * taken effect keeps it, waiting on that outcome. Either is reported as this
 * download's outcome.
 */
async function fixOne(scope: FixScope, download: Download): Promise<Outcome> {
  const { context, adapter, kind, mediaId } = scope;
  const claims = context.claims;
  const key = download.key;
  if (pendingAction(context, key) !== undefined) {
    return none(fixReasons.alreadyFixing);
  }
  const attempt = claims.tryClaim(key);
  if (attempt === "held") {
    return none(fixReasons.alreadyFixing);
  }
  if (attempt === "full") {
    return none(fixReasons.tooManyFixes);
  }

  const application = declaredKindProfiles[kind].application;
  try {
    const fresh = await readQueueForMedia(
      adapter.client,
      mediaId,
      profileFor(application),
      "summary",
    );
    const downloads = groupDownloads(fresh.items.filter((row) => scope.includes(row)));
    const current = downloads.find((candidate) => candidate.key === key);
    if (current === undefined) {
      claims.release(key);
      // Gone from a read that stopped at its bound is not gone: the download
      // may sit beyond it, so nothing is concluded about it.
      return none(fresh.truncated ? downloadReasons.queueIncomplete : fixReasons.noLongerStuck);
    }
    // An import claims every movie or episode it is for, with the download's
    // own claim, before the library is asked whether they have a file.
    const judgement = await judgeDownload(adapter, kind, mediaId, current, undefined, {
      others: importingOthers(context, downloads, current),
      complete: !fresh.truncated,
      reserve: (targets) => claims.tryClaimTargets(key, targets),
    });
    if (judgement.state !== "stuck") {
      claims.release(key);
      return none(fixReasons.noLongerStuck);
    }

    if (judgement.remedy === "replace") {
      const first = current.rows[0];
      const compiled =
        first === undefined
          ? undefined
          : compileQueueTransition({
              application,
              version: scope.version,
              intent: "blocklist_and_remove",
              replacementSearch: "allow",
              observed: {
                application,
                queueItemId: first.context.queueItemId,
                itemKind: first.kind,
                status: first.evidence.status,
                trackedState: first.evidence.trackedState,
                mediaId: first.context.mediaId,
              },
            });
      if (compiled?.status !== "compiled" || compiled.transition.action.kind !== "upstream") {
        claims.release(key);
        if (compiled?.status === "rejected") {
          scope.errors.push(mediaErrorForCode(kind, compiled.error.code));
        }
        return none(fixReasons.notReplaceable);
      }
      return await replace(scope, key, compiled.transition.action);
    }

    if (judgement.remedy === "import") {
      return await startImport(scope, key, judgement);
    }

    claims.release(key);
    return none(judgement.reason);
  } catch (error) {
    claims.release(key);
    scope.errors.push(mediaErrorFor(kind, error));
    return none(fixReasons.requestFailed);
  }
}

/**
 * Fixes the stuck downloads of one title, at most ten per call, in the order
 * the queue lists them, one at a time.
 *
 * Which downloads are considered is decided from a first reading, without
 * regard to claims, so a download another call is already fixing is reported
 * as such rather than silently skipped. Everything that decides what is done
 * to a download comes from the reading {@link fixOne} takes once it holds the
 * claim.
 */
export function fixTitle(
  context: MediaContext,
  request: { readonly kind: TitleKind; readonly id: number },
): Promise<FixResult>;
export function fixTitle(context: MediaContext, request: FixRequest): Promise<DeclaredFixResult>;
export async function fixTitle(
  context: MediaContext,
  request: FixRequest,
): Promise<DeclaredFixResult> {
  const { kind, id } = request;
  const resolved = await resolveTitle(context, kind, id);
  if (!resolved.ok) {
    return { warnings: [], errors: [resolved.error] };
  }
  const named = { kind, id, ...(resolved.title === undefined ? {} : { title: resolved.title }) };
  const { application, label, library, units } = declaredKindProfiles[kind];
  const record = resolved.record;
  // A record the kind does not count as held — an album its application
  // keeps unmonitored — is not in the library either.
  if (record === undefined || !library.held(record)) {
    return { ...named, warnings: [], errors: [notInLibraryError(kind)] };
  }
  const adapter = resolved.adapter;
  await refreshPending(context, adapter);

  // Only a title of a kind the queue files its rows under has rows there;
  // any other kind's identifier would name some other title's download.
  const queue = queueScopeOf(kind, record);
  let downloads: Download[] = [];
  let truncated = false;
  if (queue !== undefined) {
    try {
      const rows = await readQueueForMedia(
        adapter.client,
        queue.mediaId,
        profileFor(application),
        "summary",
      );
      downloads = groupDownloads(rows.items.filter((row) => queue.includes(row)));
      truncated = rows.truncated;
    } catch (error) {
      return { ...named, warnings: [], errors: [mediaErrorFor(kind, error)] };
    }
  }
  const stuck = downloads.filter(
    (download) => classifyDownload(download, undefined).state === "stuck",
  );
  const considered = stuck.slice(0, maxListedEntries);

  const warnings: string[] = truncated ? [truncatedQueueWarning] : [];
  let parts: UnitParts | undefined;
  if (label !== undefined && considered.length > 0) {
    try {
      parts = partsOf(await units.read(adapter.client, record));
    } catch {
      parts = undefined;
    }
  }

  const scope: FixScope = {
    context,
    adapter,
    version: resolved.version,
    kind,
    mediaId: queue?.mediaId ?? record.id,
    includes: (row) => queue?.includes(row) ?? false,
    errors: [],
  };
  const outcomes: FixedDownload[] = [];
  for (const download of considered) {
    const episodes = downloadLabel(kind, download, parts, warnings);
    const outcome = await fixOne(scope, download);
    outcomes.push({
      ...(resolved.title === undefined ? {} : { title: resolved.title }),
      ...(episodes === undefined ? {} : { episodes }),
      ...outcome,
    });
  }

  return {
    ...named,
    downloads: outcomes,
    remaining: Math.max(0, stuck.length - maxListedEntries),
    warnings,
    errors: distinctErrors(scope.errors),
  };
}
