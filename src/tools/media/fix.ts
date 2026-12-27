import { profileFor, readQueueForMedia, readQueueSnapshot } from "../../adapters/activity/media.js";
import type { QueueItem } from "../../adapters/activity/model.js";
import { compileQueueTransition } from "../../adapters/activity/transitions.js";
import { type AlbumSubmission, submitAlbumImport } from "../../adapters/import/albums.js";
import { submitManualImport } from "../../adapters/import/execute.js";
import type { ApplicationAdapter } from "../../adapters/registry.js";
import type { UpstreamQuery } from "../../http/client.js";
import { isUpstreamError } from "../../http/errors.js";
import { type TitleWrite, withTitleWrite } from "../../state/title-locks.js";
import { toolErrorProvesNoEffect } from "../errors.js";
import type { MediaContext } from "./context.js";
import {
  albumRefusalReason,
  type ConfirmedImport,
  claimReason,
  claimReasons,
  classifyDownload,
  type Download,
  type DownloadTarget,
  downloadConflict,
  downloadLabel,
  downloadReasons,
  downloadTarget,
  type FileHold,
  fileHoldExtent,
  finishFileChecks,
  groupDownloads,
  hasReplacementReply,
  importDeletionAdvice,
  importingOthers,
  judgeDownload,
  libraryFileProblem,
  multiEntryReason,
  pendingAction,
  queueScopeOf,
  refreshPending,
  rememberFileHold,
  restartFix,
  sourceGuard,
  unknownFix,
} from "./downloads.js";
import {
  distinctErrors,
  type MediaError,
  mediaErrorFor,
  mediaErrorForCode,
  notInLibraryError,
  unknownArtistIdError,
} from "./errors.js";
import { kindProfiles, type QueueScope, type TitleKind } from "./kinds.js";
import { type FixedDownload, type FixResult, maxListedEntries } from "./schemas.js";
import { resolveTitle } from "./titles.js";
import { partsOf, type TitleId, type UnitParts } from "./units.js";

/** The one sentence each outcome of a fix that did nothing is explained with. */
export const fixReasons = {
  alreadyFixing: claimReasons.held,
  tooManyFixes: claimReasons.full,
  noLongerStuck: "It is no longer stuck.",
  noLongerQueued: "Its source answered that it is no longer in the queue.",
  notReplaceable: "It cannot be replaced by this server.",
  requestFailed: "The change could not be made because a request failed.",
  importUncertain: "Its import may have started, but no usable answer came back.",
  replaceUncertain: "It may have been replaced, but no usable answer came back.",
} as const;

/**
 * Warned when the title's queue was longer than one read covers: the stuck
 * downloads beyond it are neither acted on nor counted in `remaining`.
 */
const truncatedQueueWarning =
  "this title has more queue entries than could be read, so remaining counts only those read";

const unreadTitleWarning = "one or more download titles could not be read";

export interface FixRequest {
  readonly kind: TitleKind;
  readonly id: TitleId;
}

/** The title's queue rows, and what acting on them needs. */
interface FixScope extends QueueScope {
  readonly write: TitleWrite;
  readonly context: MediaContext;
  readonly adapter: ApplicationAdapter;
  readonly version: string;
  readonly kind: TitleKind;
  readonly errors: MediaError[];
  /** Those of the errors above that leave the outcome of a write unknown. */
  readonly unresolved: MediaError[];
  readonly fileHolds: FileHold[];
  readonly targets: Map<string, DownloadTarget>;
}

type Outcome = Pick<FixedDownload, "action" | "reason">;
type Attempt = Outcome | { readonly held: string };

function none(reason: string): Outcome {
  return { action: "none", reason };
}

function leaveUnresolved(scope: FixScope, error: MediaError): void {
  scope.errors.push(error);
  scope.unresolved.push(error);
}

/**
 * Reports what holds a download. Only a restart ends a hold that is not
 * recoverable, and it ends every hold of this process, so the advice for it
 * does not depend on the change that left this one.
 */
function reportHold(scope: FixScope, error: MediaError | undefined): void {
  if (error) scope.errors.push(error.recoverable ? error : { ...error, ...restartFix });
}

/**
 * The call's errors, none of which asks for another call once the outcome of
 * one of its writes is unknown. One advice covers them, a restart's if needed.
 */
function settledAdvice({ errors, unresolved }: FixScope): readonly MediaError[] {
  if (unresolved.length === 0) return errors;
  const restart = errors.some(({ remediation }) => remediation === restartFix.remediation);
  const advice = restart ? restartFix : unknownFix;
  return errors.map((error) =>
    error.recoverable || unresolved.includes(error) ? { ...error, ...advice } : error,
  );
}

/**
 * Submits an import this call has confirmed, keeping the download's claim
 * until {@link refreshPending} releases it.
 *
 * The library's records for every approved movie, episode or track are read once
 * more after every file has been recovered, immediately before the command is
 * sent, and a file found there withholds it. A failure before the command is
 * sent proves nothing was started, and is thrown for {@link fixOne} to release.
 * A failure after it may have reached the instance — no answer, or one that
 * could not be read — leaves the outcome unknown, so the claim is kept with no
 * command to follow and is reconciled by later calls. While it is held, the
 * download is reported as importing and a second import is refused.
 */
async function startImport(scope: FixScope, key: string, plan: ConfirmedImport): Promise<Outcome> {
  const { context, adapter, kind, mediaId } = scope;
  const claims = context.claims;
  const { application, units } = kindProfiles[kind];
  const queueItemId =
    "wholeDownload" in plan ? plan.wholeDownload.row.context.queueItemId : undefined;
  const unitIds = [
    ...new Set(
      "files" in plan
        ? plan.files.flatMap((file) => file.approved?.episodeIds ?? [])
        : plan.album.members.flatMap((member) => member.patch.trackIds),
    ),
  ];
  let attemptedAt: number | undefined;
  let albumReplyAt: number | undefined;
  let gained: string | undefined;
  let queueProblem: string | undefined;
  let submission: Awaited<ReturnType<typeof submitManualImport>> | AlbumSubmission;
  try {
    if ("files" in plan) {
      const startedAt = context.clock.now();
      submission = await submitManualImport(adapter.client, application, plan.files, "auto", {
        confirm: async () => {
          gained = await libraryFileProblem(
            adapter,
            kind,
            mediaId,
            units.ofImport(mediaId, unitIds),
          );
          if (gained !== undefined) {
            return false;
          }
          attemptedAt = startedAt;
          return true;
        },
      });
    } else {
      submission = await submitAlbumImport(adapter.client, application, [plan.album], "auto", {
        wholeDownload: plan.wholeDownload,
        confirmQueue: async () => {
          queueProblem = await plan.recheckQueue();
          return queueProblem === undefined;
        },
        onDispatch: () => {
          attemptedAt = context.clock.now();
        },
        onReply: () => {
          albumReplyAt = context.clock.elapsedMs();
        },
      });
    }
  } catch (error) {
    const failure = mediaErrorFor(kind, error);
    if (attemptedAt === undefined || toolErrorProvesNoEffect(failure.code)) {
      throw error;
    }
    claims.markPending(key, {
      action: "import",
      albumReplyAt,
      application,
      kind,
      queueItemId,
      attemptedAt,
      mediaId,
      unitIds,
    });
    const restart = "album" in plan && albumReplyAt === undefined;
    leaveUnresolved(scope, {
      ...failure,
      ...(restart ? restartFix : unknownFix),
    });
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
      "album" in plan ? albumRefusalReason(submission.error) : downloadReasons.changed;
    return none(gained ?? queueProblem ?? refused);
  }
  claims.markPending(key, {
    action: "import",
    application,
    kind,
    commandId: submission.command.upstreamId,
    attemptedAt: attemptedAt ?? context.clock.now(),
    queueItemId,
    mediaId,
    unitIds,
  });
  return { action: "import_started" };
}

/**
 * Sends one replacement and releases the download's claim, unless the answer
 * leaves whether it took effect unknown.
 *
 * A refusal that proves nothing was done is thrown for {@link fixOne} to
 * release. A whole-download replacement without a direct reply can
 * outlive the queue row, so the claim lasts for this process.
 *
 * A 404 is reported as the source's answer that the entry is no longer in the
 * queue, which is no error. The claim is still kept for {@link refreshPending}
 * to release, because the download's files can be in use after its entry is
 * gone.
 */
async function replace(
  scope: FixScope,
  key: string,
  row: QueueItem | undefined,
  target: DownloadTarget,
  action: { readonly path: string; readonly query: UpstreamQuery },
): Promise<Outcome> {
  const { context, adapter, kind, mediaId } = scope;
  const { application } = kindProfiles[kind];
  const attemptedAt = context.clock.now();
  const write = {
    application,
    mediaId: row?.context.mediaId,
    downloadIdentity: row?.origin?.downloadIdentity,
  };
  context.downloadWrites.record(write);
  try {
    await adapter.client.delete(action.path, action.query);
  } catch (error) {
    const failure = mediaErrorFor(kind, error);
    if (toolErrorProvesNoEffect(failure.code)) {
      context.downloadWrites.takeBack(write);
      throw error;
    }
    const whole = profileFor(application).downloadScope.kind === "download";
    const replied = hasReplacementReply(error);
    context.claims.markPending(
      key,
      {
        action: "replace",
        application,
        albumReplyAt: whole && replied ? context.clock.elapsedMs() : undefined,
        kind,
        queueItemId: row?.context.queueItemId,
        attemptedAt,
        mediaId,
        unitIds: [],
      },
      target ? [target.unit, target.folder] : [],
    );
    if (isUpstreamError(error) && error.kind === "not-found") {
      return none(fixReasons.noLongerQueued);
    }
    leaveUnresolved(scope, {
      ...failure,
      ...(whole && !replied ? restartFix : unknownFix),
    });
    return none(fixReasons.replaceUncertain);
  }
  context.claims.release(key);
  return { action: "replaced" };
}

function refusedDownload(scope: FixScope, download: Download, reason: string): Attempt {
  // A concurrent write may have lost its reply since the first read.
  const conflict = downloadConflict(scope.context, download);
  reportHold(scope, conflict?.error);
  return conflict ? { held: reason } : none(reason);
}

/**
 * Acts on one download, holding its claim while it does, and afterwards where
 * the action may not be over.
 *
 * The download is re-read once the claim is held and judged from that
 * reading, so a download that recovered, left the queue, or changed in any way
 * since the call began is decided as it is now. A replacement's claim is
 * released when its request returns; an import's is kept, with the command it
 * started, for {@link refreshPending} to release in a later call. A failure
 * that proves nothing was done releases the claim; one after which the action
 * may have taken effect keeps it for that too. Either is reported as this
 * download's outcome.
 */
async function fixOne(scope: FixScope, download: Download): Promise<Attempt> {
  const { context, adapter, kind, mediaId } = scope;
  const claims = context.claims;
  const key = download.key;
  const attempt = claims.tryClaim(key);
  if (attempt !== "claimed") {
    // Without a slot to re-read the download, keep any known reason
    // it needs manual resolution. Otherwise always judge the fresh rows.
    if (attempt === "full") {
      const manual = multiEntryReason(download, classifyDownload(download, undefined));
      if (manual !== undefined) return none(manual);
    }
    return refusedDownload(
      scope,
      download,
      claimReason(claims, kindProfiles[kind].application, attempt),
    );
  }

  // Once a claim was acquired, never fall back to the earlier album
  // if this read fails or the download has disappeared.
  scope.targets.set(key, undefined);
  const application = kindProfiles[kind].application;
  try {
    const fresh = await readQueueForMedia(
      adapter.client,
      mediaId,
      profileFor(application),
      "summary",
    );
    const downloads = groupDownloads(
      fresh.items.filter((row) => scope.includes(row)),
      fresh.verbatimIdentities,
    );
    const current = downloads.find((candidate) => candidate.key === key);
    if (current === undefined) {
      claims.release(key);
      // Gone from a read that stopped at its bound is not gone: the download
      // may sit beyond it, so nothing is concluded about it.
      return none(fresh.truncated ? downloadReasons.queueIncomplete : fixReasons.noLongerStuck);
    }
    const target = downloadTarget(context, adapter, kind, scope, current);
    scope.targets.set(key, target);
    // A grouped download can lose rows. Its surviving entry must still
    // refer to the same record, even within a single artist's discography.
    if (scope.reportAs && current.rows.length === 1) {
      const row = current.rows[0];
      const units = kindProfiles[kind].units;
      if (
        !row ||
        !download.rows.some(
          (prior) =>
            prior.context.queueItemId === row.context.queueItemId &&
            units.ofRow(prior) === units.ofRow(row),
        )
      ) {
        claims.release(key);
        return none(downloadReasons.extentUnread);
      }
    }
    // A retained entry may belong to a different claim after an id change.
    if (pendingAction(context, current) !== undefined) {
      claims.release(key);
      return refusedDownload(scope, current, fixReasons.alreadyFixing);
    }
    // An import claims every movie, episode or album it is for, with the download's
    // own claim, before the library is asked whether they have a file.
    let held = false;
    const judgement = await judgeDownload(adapter, kind, mediaId, current, undefined, {
      target,
      others: importingOthers(context, downloads, current),
      complete: !fresh.truncated,
      onFileCheck: (exclusive, shared) =>
        rememberFileHold(context, scope.fileHolds, current, exclusive, shared),
      reserve: sourceGuard(context, key, "reserve", (error) => {
        held = profileFor(application).downloadScope.kind === "download";
        reportHold(scope, error);
      }),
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
      return await replace(scope, key, first, target, compiled.transition.action);
    }

    if (judgement.remedy === "import") {
      // The source is now reserved. Check even deletions that answered
      // during the title or queue read, before we took the reservation.
      if ("album" in judgement) {
        const advice = importDeletionAdvice(scope.write, application, judgement.album.albumId);
        if (advice) {
          claims.release(key);
          return none(advice);
        }
      }
      return await startImport(scope, key, judgement);
    }

    claims.release(key);
    return held ? { held: judgement.reason } : none(judgement.reason);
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
 * The first read selects stuck downloads and any still held after an
 * unanswered write, even if they now appear to be making progress.
 * The fresh read {@link fixOne} takes under the claim decides what to do.
 */
export async function fixTitle(context: MediaContext, request: FixRequest): Promise<FixResult> {
  return withTitleWrite(context.titleLocks, (write) => fixDownloads(context, request, write));
}

async function fixDownloads(
  context: MediaContext,
  request: FixRequest,
  write: TitleWrite,
): Promise<FixResult> {
  const { kind, id } = request;
  const resolved = await resolveTitle(context, kind, id);
  if (!resolved.ok) {
    return { warnings: [], errors: [resolved.error] };
  }
  const named = { kind, id, ...(resolved.title === undefined ? {} : { title: resolved.title }) };
  const { application, label, library, units } = kindProfiles[kind];
  const record = resolved.record;
  // A record the kind does not count as held — an album its application
  // keeps unmonitored — is not in the library either; one that does not say
  // whether it is held is an answer this server cannot read.
  let held: boolean;
  try {
    held = record !== undefined && library.held(record);
  } catch (error) {
    return { ...named, warnings: [], errors: [mediaErrorFor(kind, error)] };
  }
  if (record === undefined || !held) {
    // This read takes the id as it is, unlike one that also finds merged ids.
    const merged = record === undefined && library.readIncludingMerged !== undefined;
    const error = merged ? unknownArtistIdError(kind) : notInLibraryError(kind);
    return { ...named, warnings: [], errors: [error] };
  }
  const adapter = resolved.adapter;
  // Only a title of a kind the queue files its rows under has rows there;
  // any other kind's identifier would name some other title's download.
  let queue: QueueScope | undefined;
  try {
    queue = queueScopeOf(kind, record);
  } catch (error) {
    return { ...named, warnings: [], errors: [mediaErrorFor(kind, error)] };
  }
  await refreshPending(context, adapter);

  let downloads: Download[] = [];
  let truncated = false;
  try {
    if (queue !== undefined) {
      const rows = await readQueueForMedia(
        adapter.client,
        queue.mediaId,
        profileFor(application),
        "summary",
      );
      const scoped = queue;
      downloads = groupDownloads(
        rows.items.filter((row) => scoped.includes(row)),
        rows.verbatimIdentities,
      );
      truncated = rows.truncated;
    }
  } catch (error) {
    return { ...named, warnings: [], errors: [mediaErrorFor(kind, error)] };
  }
  const candidates = downloads.filter(
    (download) =>
      classifyDownload(download, undefined).state === "stuck" ||
      downloadConflict(context, download),
  );

  const warnings: string[] = truncated ? [truncatedQueueWarning] : [];
  let parts: UnitParts | undefined;
  if (label !== undefined && candidates.length > 0) {
    try {
      parts = partsOf(await units.read(adapter.client, record));
    } catch {
      parts = undefined;
    }
  }

  const scope: FixScope = {
    write,
    context,
    adapter,
    version: resolved.version,
    kind,
    ...(queue ?? { mediaId: record.id, includes: () => false }),
    targets: new Map(),
    errors: [],
    unresolved: [],
    fileHolds: [],
  };
  // Allow one extra batch of fresh checks for file holds discovered only
  // during the scan. Each check can read the whole queue. More work waits
  // for a retry, which can skip the same downloads while still reserved.
  const extent = await fileHoldExtent(context, candidates, (activity) =>
    readQueueSnapshot(adapter.client, activity),
  );
  const attempts: { download: Download; result: Attempt }[] = [];
  let checks = 2 * maxListedEntries;
  let slots = maxListedEntries;
  let remaining = 0;
  for (const download of candidates) {
    // Earlier actions may have acquired or released a claim.
    const conflict = downloadConflict(context, download, extent, scope.fileHolds);
    if (conflict?.manual) {
      if (slots === 0) remaining++;
      else {
        attempts.push({ download, result: none(conflict.reason) });
        slots--;
      }
      continue;
    }
    if (conflict) {
      attempts.push({ download, result: { held: conflict.reason } });
      reportHold(scope, conflict.error);
      continue;
    }
    const classified = classifyDownload(download, undefined);
    if (classified.state !== "stuck") continue;
    if (slots === 0 || checks === 0) {
      remaining++;
      continue;
    }
    checks--;
    const result = await fixOne(scope, download);
    attempts.push({ download, result });
    if (!("held" in result)) slots--;
  }
  finishFileChecks(context, scope.fileHolds, remaining > 0 && slots > 0);

  // Only spare slots go to holds. Keep the original queue order.
  const outcomes: FixedDownload[] = [];
  for (const { download, result } of attempts) {
    if ("held" in result) {
      if (slots === 0) continue;
      slots--;
    }
    const outcome = "held" in result ? none(result.held) : result;
    const episodes = downloadLabel(kind, download, parts, warnings);
    let title = resolved.title;
    if (scope.reportAs) {
      const target = scope.targets.has(download.key)
        ? scope.targets.get(download.key)
        : downloadTarget(context, adapter, kind, scope, download);
      try {
        title = (await target?.title())?.title;
      } catch {
        if (!warnings.includes(unreadTitleWarning)) warnings.push(unreadTitleWarning);
        title = undefined;
      }
    }
    outcomes.push({
      ...(title === undefined ? {} : { title }),
      ...(episodes === undefined ? {} : { episodes }),
      ...outcome,
    });
  }

  return {
    ...named,
    downloads: outcomes,
    remaining,
    warnings,
    errors: distinctErrors(settledAdvice(scope)),
  };
}
