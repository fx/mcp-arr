import { type ToolError, toolErrorPolicy } from "./errors.js";
import type { ProjectedToolName } from "./names.js";

/**
 * What to do about a write whose outcome is unknown, per operation.
 *
 * The hint of an error code cannot say it: the same timeout is worth a retry
 * on a read, while a repeat of the write is only answered from its receipt.
 * Each text names what shows the outcome, that a repeat sends nothing, and,
 * where a new call may follow, what has to be ruled out before it.
 */

const repeat = "Repeating this call sends nothing.";

const search =
  "The search may have started. Check arr_activity_query, view commands, for it and view history for what it grabbed.";
const targetedSearch = `${search} ${repeat} If neither shows it, read the records again and search with their new references.`;
const wantedSearch = `${search} ${repeat} If neither shows it, search for the wanted items by their references, which the missing and cutoff_unmet views of arr_library_query list.`;

const queue = `Read arr_activity_query, view queue, again. An item no longer listed was resolved. ${repeat} If an item is still listed unchanged after a while, resolve it with its new reference.`;

const changedRecords = `Read the records again with arr_library_query. ${repeat} If a record is unchanged, make the change again with its new reference.`;
const readDeleted = "Read the library again with arr_library_query.";
const deleteAgain = `${repeat} If it is still listed, delete it with its new reference.`;

const checkGrab =
  "Check the application's history and the download client for this release before grabbing it again.";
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
    missing: wantedSearch,
    cutoff_unmet: wantedSearch,
  },
  arr_release_grab: lostGrabRemediation,
  arr_queue_resolve: {
    ignore_tracking: queue,
    remove_from_client_and_delete_data: queue,
    blocklist_and_remove: queue,
    change_category_mark_imported: queue,
    force_pending_grab: `Read arr_activity_query, view queue, again, and view history for the grab. ${repeat} If neither shows the grab and the item is still pending after a while, resolve it with its new reference.`,
    remove_pending: queue,
    blocklist_pending: queue,
  },
  arr_activity_change: {
    // Held back from then on, so no call of this server sends it again.
    mark_history_failed:
      "Check arr_activity_query, view history, for a newer download_failed event of this download. This server does not mark it failed again. If there is none, someone has to mark it failed in the application itself.",
    remove_blocklist_record: `Read arr_activity_query, view blocklist, again. A record no longer listed was removed. ${repeat} If it is still listed, remove it with its new reference.`,
  },
  arr_import_execute: `The import may have started. Check arr_activity_query, view commands, for it and view history for the imported files. ${repeat} If neither shows it after a while, inspect the files again and import the new candidates.`,
  arr_library_change: {
    add_media: `Look the title up again with arr_library_query and check whether it is in the library. ${repeat} If it is missing, add it from the new lookup result.`,
    set_monitoring: changedRecords,
    edit_media: changedRecords,
    update_file_metadata: changedRecords,
    delete_media: `${readDeleted} A record no longer listed was deleted, which does not show that its files were: if you asked for that, someone has to check its folder on disk. ${deleteAgain}`,
    delete_file: `${readDeleted} What is no longer listed was deleted. ${deleteAgain}`,
    rename: `The rename may have started. Check arr_activity_query, view commands, for it. ${repeat} Once no rename runs, plan it again with a new reference, which lists what is left to rename.`,
    move_media: `The move may have started. Check arr_activity_query, view commands, for it. ${repeat} Only if no such command ran and the files are still in the old folder, move the record again with its new reference.`,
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
 * only the hint of the error's code is replaced.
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
  return { ...error, remediation };
}
