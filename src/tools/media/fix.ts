import { profileFor, readQueueForMedia } from "../../adapters/activity/media.js";
import { compileQueueTransition } from "../../adapters/activity/transitions.js";
import { type AlbumSubmission, submitAlbumImport } from "../../adapters/import/albums.js";
import { submitManualImport } from "../../adapters/import/execute.js";
import type { ApplicationAdapter } from "../../adapters/registry.js";
import type { UpstreamQuery } from "../../http/client.js";
import { isUpstreamError } from "../../http/errors.js";
import { toolErrorProvesNoEffect } from "../errors.js";
import type { MediaContext } from "./context.js";
import {
  albumRefusalReason,
  type ConfirmedImport,
  claimReasons,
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
  replacementRecovery,
  unansweredReplacement,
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
  alreadyFixing: claimReasons.held,
  tooManyFixes: claimReasons.full,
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
 * The library's records for every approved movie, episode or track are read once
 * more after every file has been recovered, immediately before the command is
 * sent, and a file found there withholds it. A failure before the command is
 * sent proves nothing was started, and is thrown for {@link fixOne} to release.
 * A failure after it may have reached the instance — no answer, or one that
 * could not be read — leaves the outcome unknown, so the claim is kept with no
 * command to follow and is reconciled by later calls; reporting the download
 * as importing and refusing a second import until then is what keeps a lost
 * answer from becoming two imports.
 */
async function startImport(scope: FixScope, key: string, plan: ConfirmedImport): Promise<Outcome> {
  const { context, adapter, kind, mediaId } = scope;
  const claims = context.claims;
  const { application, units } = declaredKindProfiles[kind];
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
    if ("album" in plan && albumReplyAt === undefined) {
      scope.errors.push({
        ...failure,
        recoverable: false,
        remediation:
          "This server will hold the album until it restarts. Ask the operator to verify that the request can no longer start an import and that all imports have ended before restarting.",
      });
    } else {
      scope.errors.push(failure);
    }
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
      "album" in plan ? albumRefusalReason(submission.error.code) : downloadReasons.changed;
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
 * A missing queue entry or unreadable success is a reply. A proxy can send
 * a 500 while the original DELETE is still in flight.
 */
function hasReplacementReply(error: unknown): boolean {
  if (!isUpstreamError(error)) return false;
  if (error.kind === "not-found") return true;
  const { status } = error;
  return (
    error.kind === "unexpected-response" && status !== undefined && status >= 200 && status < 300
  );
}

/**
 * Sends one replacement and releases the download's claim, unless the answer
 * leaves whether it took effect unknown.
 *
 * A refusal that proves nothing was done is thrown for {@link fixOne} to
 * release. A whole-download replacement without a direct reply can
 * outlive the queue row, so the claim lasts for this process.
 */
async function replace(
  scope: FixScope,
  key: string,
  queueItemId: number | undefined,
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
    const { application } = declaredKindProfiles[kind];
    const whole = profileFor(application).downloadScope.kind === "download";
    const replied = hasReplacementReply(error);
    context.claims.markPending(key, {
      action: "replace",
      application,
      albumReplyAt: whole && replied ? context.clock.elapsedMs() : undefined,
      kind,
      queueItemId,
      attemptedAt,
      mediaId,
      unitIds: [],
    });
    scope.errors.push(whole && !replied ? { ...failure, ...unansweredReplacement } : failure);
    return none(fixReasons.replaceUncertain);
  }
  context.claims.release(key);
  return { action: "replaced" };
}

const replacementConflict: MediaError = {
  code: "conflict",
  message: "An unanswered replacement is holding a download for this title.",
  ...unansweredReplacement,
};

function refusedDownload(scope: FixScope, download: Download, reason: string): Outcome {
  // A concurrent replacement may have lost its reply since the first read.
  if (replacementRecovery(scope.context, download)) scope.errors.push(replacementConflict);
  return none(reason);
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
  const attempt = claims.tryClaim(key);
  if (attempt !== "claimed") {
    return refusedDownload(scope, download, claimReasons[attempt]);
  }

  const application = declaredKindProfiles[kind].application;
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
    // A retained entry may belong to a different claim after an id change.
    if (pendingAction(context, current) !== undefined) {
      claims.release(key);
      return refusedDownload(scope, current, fixReasons.alreadyFixing);
    }
    // An import claims every movie, episode or album it is for, with the download's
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
      return await replace(scope, key, first?.context.queueItemId, compiled.transition.action);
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
 * The first read selects stuck downloads and any still held after an
 * unanswered replacement, even if they now appear to be making progress.
 * The fresh read {@link fixOne} takes under the claim decides what to do.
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
  // keeps unmonitored — is not in the library either; one that does not say
  // whether it is held is an answer this server cannot read.
  let held: boolean;
  try {
    held = record !== undefined && library.held(record);
  } catch (error) {
    return { ...named, warnings: [], errors: [mediaErrorFor(kind, error)] };
  }
  if (record === undefined || !held) {
    return { ...named, warnings: [], errors: [notInLibraryError(kind)] };
  }
  const adapter = resolved.adapter;
  // Only a title of a kind the queue files its rows under has rows there;
  // any other kind's identifier would name some other title's download. A
  // kind whose downloads are not served yet says so from its declaration,
  // before anything else is read or settled.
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
  const stuck: Download[] = [];
  const retained = new Set<Download>();
  for (const download of downloads) {
    if (replacementRecovery(context, download)) retained.add(download);
    else if (classifyDownload(download, undefined).state === "stuck") stuck.push(download);
  }
  // A process-lifetime hold cannot progress on a later call. Give it only
  // spare result slots, keeping both actions and reports in queue order.
  const selected = new Set([...stuck, ...retained].slice(0, maxListedEntries));
  const considered = downloads.filter((download) => selected.has(download));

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
    // Even a full batch of independent work must disclose the held downloads.
    errors: retained.size > 0 ? [replacementConflict] : [],
  };
  const outcomes: FixedDownload[] = [];
  for (const download of considered) {
    const episodes = downloadLabel(kind, download, parts, warnings);
    const outcome = retained.has(download)
      ? none(fixReasons.alreadyFixing)
      : await fixOne(scope, download);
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
