import { defaultRemediation, type ToolError, toolErrorPolicy } from "./errors.js";
import type { ProjectedToolName } from "./names.js";

/**
 * What to do about a write whose outcome is unknown, per operation.
 *
 * The hint of an error code cannot say it: the same timeout is worth a retry
 * on a read, while a repeat of the write is only answered from its receipt.
 * Each text names what to check, that a repeat sends nothing, and
 * either that a new request has to wait until this one is known to have done
 * nothing, or, where nothing it names can show that, that a person has to look.
 */

/** Said for this process only, whose receipts end with it. */
export const repeatSendsNothing = "While this server runs, repeating this call sends nothing.";
const repeat = repeatSendsNothing;
const everyPage =
  "Entries can move between pages while you read, so read every page twice before taking something as not listed.";
/** Said of history and the blocklist, which can hold older entries of the same release. */
const newer =
  "Only an entry newer than the request counts, and it does not show which request made it.";
/** The end of each text whose operation a new call may carry out again. */
const newRequest = `${repeat} Make a new request only once it is clear that this one had no effect.`;

const commandTarget = `A command names no target, so go by when it was queued or started. ${everyPage}`;

const searchChecks = `The search may have started. Check arr_activity_query, view commands, for it and view history for recent grabs. ${newer} ${commandTarget}`;
const search = `${searchChecks} ${newRequest}`;
/** Its input names no reference, so every later call of it is a repeat of this one. */
const wantedSearch = `${searchChecks} ${repeat} Once it is clear that this one had no effect, search single episodes, movies or albums by their references from arr_library_query instead, or have someone start the search in the application.`;

/**
 * A queue item also leaves the queue by itself, so its absence shows only that,
 * and it can stay listed after the request worked, so no second one is advised.
 */
const queue = (gone: string) =>
  `Read arr_activity_query, view queue, again. ${gone} ${everyPage} ${repeat} If an item is still listed after a few minutes, someone has to check it in the application and the download client.`;
const left = "An item no longer listed has left the queue, by this request or by itself.";
const inClient = (effect: string) =>
  `Whether or not the item is still listed, someone has to check in the download client whether ${effect}.`;
const dataDeleted = inClient("its data was deleted");
const blocklisted = `View blocklist shows whether its release was blocklisted. ${newer}`;

const readRecords = "Read the records again with arr_library_query to see whether they changed.";
// Every write of a Lidarr artist queues a move, also where nothing else changes.
const changedTitles = `${readRecords} A write to a Lidarr artist also queues a move: check arr_activity_query, view commands, for it. ${commandTarget} ${newRequest}`;
const readDeleted = "Read the library again with arr_library_query.";

const checkGrab =
  "Check the application's history and the download client for this release before grabbing it again.";
const grabAgain =
  "To grab it again on purpose, repeat the release search and use the new reference.";
/** The advice for a grab whose answer was lost. */
const lostGrabRemediation = `${checkGrab} ${repeat} ${grabAgain}`;
/**
 * The advice for a release held back, for which nothing was sent. A repeat of
 * its call can send it once the grab that holds it was refused.
 */
export const heldGrabRemediation = `${checkGrab} ${grabAgain}`;

/** What to look for after another request to mark a grab's download failed. */
export const checkFailure =
  "read every page of arr_activity_query, view history, for a download_failed event newer than the request, with the same downloadIdentity as this grab. It shows that the download was marked failed, not by which request. Unless such an event is certain, someone has to check in the application before it is marked failed again.";

/** What to do about a grab whose mark-failed lost its answer, which is left to a person. */
export const lostHint = `This server does not mark it failed again while it runs. To learn whether it was, ${checkFailure}`;

/** Its operator has to act, and no lookup or retry settles anything meanwhile. */
export const metadataFailedRemediation = `The application's metadata source failed, so the outcome is unknown: its operator has to check what the request did. ${repeat}`;

/** Said after the metadata source failed, of a grab that stays held whatever names it. */
const grabHeld =
  "This server also does not mark this grab failed again while it runs, whichever selection names it.";

type Advice = string | Readonly<Record<string, string>>;

const advice: Readonly<Partial<Record<ProjectedToolName, Advice>>> = {
  arr_search_start: {
    sonarr_episode: search,
    sonarr_season: search,
    sonarr_series: search,
    radarr_movie: search,
    lidarr_album: search,
    lidarr_artist: search,
    missing: wantedSearch,
    cutoff_unmet: wantedSearch,
  },
  arr_release_grab: lostGrabRemediation,
  arr_queue_resolve: {
    ignore_tracking: queue(left),
    remove_from_client_and_delete_data: queue(`${left} ${dataDeleted}`),
    blocklist_and_remove: queue(`${left} ${dataDeleted} ${blocklisted}`),
    change_category_mark_imported: queue(`${left} ${inClient("its category was changed")}`),
    force_pending_grab: queue(
      `${left} View history shows whether its release was grabbed. ${newer} ${inClient("its release arrived there")}`,
    ),
    remove_pending: queue(left),
    blocklist_pending: queue(`${left} ${blocklisted}`),
  },
  arr_activity_change: {
    // Held back while this process runs, so none of its calls sends it again.
    mark_history_failed: lostHint,
    remove_blocklist_record: `Read arr_activity_query, view blocklist, again. A record no longer listed is gone. ${everyPage} ${newRequest}`,
  },
  arr_import_execute: `The import may have started. Check arr_activity_query, view commands, for it and view history for recent imports. ${newer} History does not name the file; the library folder shows whether it is there. ${commandTarget} ${newRequest} A new import starts from a new inspection, with any corrected mapping applied again.`,
  arr_library_change: {
    add_media: `Look the title up again with arr_library_query, view lookup, by the metadata id it was added with: tvdb:<id> for Sonarr, tmdb:<id> for Radarr, or lidarr:<id> for Lidarr. A result that names an existing record is in the library. ${newRequest}`,
    set_monitoring: changedTitles,
    edit_media: changedTitles,
    update_file_metadata: `${readRecords} ${newRequest}`,
    delete_media: `${readDeleted} A record no longer listed is gone, which does not show that its files are; if you asked for that, only its folder on disk does. ${everyPage} ${newRequest}`,
    delete_file: `${readDeleted} A file no longer listed is gone from the library, which does not show that it was deleted from disk; only its folder does. ${everyPage} ${newRequest}`,
    rename: `The rename may have started. Check arr_activity_query, view commands, for it. ${commandTarget} ${newRequest}`,
    move_media: `The move may have started. Check arr_activity_query, view commands, for it. ${commandTarget} ${newRequest}`,
  },
  arr_job_cancel: `Read the job with arr_job_get to see whether it was cancelled. ${repeat}`,
};

/** The advice of one operation, or `undefined` for one that writes nothing. */
export function unknownOutcomeAdvice(
  tool: ProjectedToolName,
  variant: string | undefined,
): string | undefined {
  const own = advice[tool];
  return typeof own === "object" ? own[variant ?? ""] : own;
}

/**
 * The error of a write whose outcome is unknown, advising what fits that state.
 *
 * Advice the handler wrote for the failure itself is more specific and stays;
 * only the hint of the error's code is replaced. Where only the operator can
 * correct what the code names, that hint stays first, since the checks may need
 * it. The error is recoverable unless that is so or its advice leaves the write
 * to a person. Where the metadata source failed it always does, and what the
 * handler wrote, such as what is held until a restart, follows that.
 */
export function withUnknownOutcomeAdvice(
  error: ToolError,
  tool: ProjectedToolName,
  variant: string | undefined,
): ToolError {
  const remediation = unknownOutcomeAdvice(tool, variant);
  if (remediation !== undefined && error.code === "metadata_unavailable") {
    // Applied to an item and then to its call, it says so once.
    if (error.remediation.startsWith(metadataFailedRemediation)) {
      return error;
    }
    const written = error.remediation !== defaultRemediation(error.code, error.application);
    const held =
      variant === "mark_history_failed" ? grabHeld : written ? error.remediation : undefined;
    return {
      ...error,
      remediation: [metadataFailedRemediation, held].filter(Boolean).join(" "),
      recoverable: false,
    };
  }
  const policy = toolErrorPolicy(error.code);
  if (remediation === undefined || error.remediation !== policy.remediation) {
    return error;
  }
  const person = tool === "arr_queue_resolve" || variant === "mark_history_failed";
  return {
    ...error,
    remediation: policy.recoverable ? remediation : `${policy.remediation} ${remediation}`,
    recoverable: policy.recoverable && !person,
  };
}
