import { type ToolError, toolErrorPolicy } from "./errors.js";
import type { ProjectedToolName } from "./names.js";

/**
 * What to do about a write whose outcome is unknown, per operation.
 *
 * The hint of an error code cannot say it: the same timeout is worth a retry
 * on a read, while a repeat of the write is only answered from its receipt.
 * Each text names what shows the outcome, that a repeat sends nothing, and,
 * where a new call may follow, what has to be ruled out before it and how long
 * to wait, since a slow request can still arrive after the first look. Where
 * nothing it names can rule that out, it sends a person to look instead.
 */

export const repeatSendsNothing = "Repeating this call sends nothing.";
const repeat = repeatSendsNothing;

const commandTarget = "A command names no target, so go by when it was queued or started.";

const search = `The search may have started. Check arr_activity_query, view commands, for it and view history for what it grabbed. ${commandTarget}`;
const targetedSearch = `${search} ${repeat} If neither shows it after a few minutes, read the records again and search with their new references.`;
const wantedSearch = (list: "missing" | "cutoff_unmet") =>
  `${search} ${repeat} If neither shows it after a few minutes, search for the wanted items by the references arr_library_query lists: Sonarr in view ${list}_episodes, Radarr in view ${list}_movies, Lidarr in view ${list}_albums.`;

/**
 * A queue item also leaves the queue by itself, so its absence shows only that,
 * and it can stay listed after the request worked, so no second one is advised.
 */
const queue = (gone: string) =>
  `Read arr_activity_query, view queue, again. ${gone} ${repeat} If an item is still listed after a few minutes, someone has to check it in the application and the download client.`;
const left = "An item no longer listed has left the queue, by this request or by itself.";
const dataUnknown = "That does not show whether its data was deleted from the download client.";
const blocklisted = "View blocklist shows whether its release was blocklisted.";

const changedRecords = `Read the records again with arr_library_query. ${repeat} If a record is still unchanged after a few minutes, make the change again with its new reference.`;
// Every write of a Lidarr artist queues a move, also where nothing else changes.
const changedTitles = `${changedRecords} Before writing a Lidarr artist again, check arr_activity_query, view commands, for a move the first write may have queued. ${commandTarget}`;
const readDeleted = "Read the library again with arr_library_query.";
const deleteAgain = `${repeat} If it is still listed after a few minutes, delete it with its new reference.`;

// The wait is part of the check, since a slow request can still arrive.
const checkGrab =
  "After a few minutes, check the application's history and the download client for this release before grabbing it again.";
const grabAgain =
  "To grab it again on purpose, repeat the release search and use the new reference.";
/** The advice for a grab whose answer was lost. */
export const lostGrabRemediation = `${checkGrab} ${repeat} ${grabAgain}`;
/**
 * The advice for a release held back, for which nothing was sent. A repeat of
 * its call can send it once the grab that holds it was refused.
 */
export const heldGrabRemediation = `${checkGrab} ${grabAgain}`;

type Advice = string | Readonly<Record<string, string>>;

const advice: Readonly<Partial<Record<ProjectedToolName, Advice>>> = {
  arr_search_start: {
    sonarr_episode: targetedSearch,
    sonarr_season: targetedSearch,
    sonarr_series: targetedSearch,
    radarr_movie: targetedSearch,
    lidarr_album: targetedSearch,
    lidarr_artist: targetedSearch,
    missing: wantedSearch("missing"),
    cutoff_unmet: wantedSearch("cutoff_unmet"),
  },
  arr_release_grab: lostGrabRemediation,
  arr_queue_resolve: {
    ignore_tracking: queue(left),
    remove_from_client_and_delete_data: queue(`${left} ${dataUnknown}`),
    blocklist_and_remove: queue(`${left} ${dataUnknown} ${blocklisted}`),
    change_category_mark_imported: queue(left),
    force_pending_grab: queue(`${left} View history shows whether its release was grabbed.`),
    remove_pending: queue(left),
    blocklist_pending: queue(`${left} ${blocklisted}`),
  },
  arr_activity_change: {
    // Held back from then on, so no call of this server sends it again.
    mark_history_failed:
      "Check arr_activity_query, view history, for a download_failed event of this release, or of another one from the same download, newer than the request. While it runs, this server does not mark it failed again. If there is none after a few minutes, someone has to mark it failed in the application itself.",
    remove_blocklist_record: `Read arr_activity_query, view blocklist, again. A record no longer listed is gone. ${repeat} If it is still listed after a few minutes, remove it with its new reference.`,
  },
  arr_import_execute: `The import may have started. Check arr_activity_query, view commands, for it and view history for the imported files. ${commandTarget} ${repeat} If neither shows it after a few minutes and every listed command has ended, inspect the files again and import the new candidates, applying any corrected mapping again first.`,
  arr_library_change: {
    add_media: `Look the title up again with arr_library_query, view lookup, by the metadata id it was added with: tvdb:<id> for Sonarr, tmdb:<id> for Radarr, or lidarr:<id> for Lidarr. A result that names an existing record is in the library. ${repeat} If it names none after a few minutes, add the title from the new result.`,
    set_monitoring: changedTitles,
    edit_media: changedTitles,
    update_file_metadata: changedRecords,
    delete_media: `${readDeleted} A record no longer listed is gone, which does not show that its files are: if you asked for that, someone has to check its folder on disk. ${deleteAgain}`,
    delete_file: `${readDeleted} A file no longer listed is gone from the library, which does not show that it was deleted from disk: someone has to check its folder for that. ${deleteAgain}`,
    rename: `The rename may have started. Check arr_activity_query, view commands, for it. ${commandTarget} ${repeat} If none is running after a few minutes, plan it again with a new reference, which lists what is left to rename.`,
    move_media: `The move may have started. Check arr_activity_query, view commands, for it. ${commandTarget} ${repeat} If no such command is listed after a few minutes and the files are still in the old folder, move the record again with its new reference.`,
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
 * only the hint of the error's code is replaced. Advice that leaves the write to
 * a person makes the error unrecoverable.
 */
export function withUnknownOutcomeAdvice(
  error: ToolError,
  tool: ProjectedToolName,
  variant: string | undefined,
): ToolError {
  const remediation = unknownOutcomeAdvice(tool, variant);
  if (remediation === undefined || error.remediation !== toolErrorPolicy(error.code).remediation) {
    return error;
  }
  const person = tool === "arr_queue_resolve" || variant === "mark_history_failed";
  return { ...error, remediation, ...(person ? { recoverable: false } : {}) };
}
