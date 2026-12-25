import type { KnownGaps } from "./model.js";

/**
 * The cases no matrix cell runs yet, one entry per operation, application, and
 * case. A note names the nearest existing test, as a place to start: one
 * through the tool, or one of the code below it. That test may show the case
 * only in part and is not proof of it, which is why the entry is a gap. A title
 * its file uses more than once is given after its describe's.
 *
 * This list only shrinks: give the row the case and delete its line here. A
 * change that adds a mutation, or an application to one, adds no entry. The
 * test compares only the current rows and list, so review enforces this.
 */
export const knownGaps: KnownGaps = {
  "search.start.sonarr_episode sonarr directApply":
    'nearest test: test/search-start-tool.test.ts, "sends one allowlisted command and returns the job it was projected into"',
  "search.start.sonarr_episode sonarr plannedApply": "no test",
  "search.start.sonarr_episode sonarr stalePlan": "no test",
  "search.start.sonarr_episode sonarr retry": "no test",
  "search.start.sonarr_episode sonarr partialFailure": "no test",
  "search.start.sonarr_episode sonarr redaction":
    'nearest test: test/search-start-tool.test.ts, "withholds a configured API key the instance\'s answer quotes"',
  "search.start.sonarr_season sonarr directApply":
    'nearest test, below the tool: test/search-start-adapter.test.ts, "compiles each target into its own allowlisted command and payload"',
  "search.start.sonarr_season sonarr plannedApply":
    'nearest test: test/search-start-tool.test.ts, "applies a recorded plan without the caller restating the intent"',
  "search.start.sonarr_season sonarr stalePlan": "no test",
  "search.start.sonarr_season sonarr retry": "no test",
  "search.start.sonarr_season sonarr redaction": "no test",
  "search.start.sonarr_series sonarr directApply":
    'nearest test: test/acquisition-stdio.test.ts, "starts an allowlisted command and hands back a readable job"',
  "search.start.sonarr_series sonarr plannedApply": "no test",
  "search.start.sonarr_series sonarr stalePlan":
    'nearest test: test/search-start-tool.test.ts, "fails a recorded plan as stale once a searched record\'s monitoring changes"',
  "search.start.sonarr_series sonarr retry":
    'nearest test: test/search-start-tool.test.ts, "returns the existing receipt rather than starting the same search twice"',
  "search.start.sonarr_series sonarr redaction":
    'nearest test: test/search-start-tool.test.ts, "keeps a planted upstream secret out of the job, its warnings, and the envelope"',
  "search.start.radarr_movie radarr directApply":
    'nearest test, below the tool: test/search-start-adapter.test.ts, "compiles each target into its own allowlisted command and payload"',
  "search.start.radarr_movie radarr plannedApply": "no test",
  "search.start.radarr_movie radarr stalePlan": "no test",
  "search.start.radarr_movie radarr retry": "no test",
  "search.start.radarr_movie radarr partialFailure": "no test",
  "search.start.radarr_movie radarr redaction": "no test",
  "search.start.lidarr_album lidarr directApply": "no test",
  "search.start.lidarr_album lidarr plannedApply":
    'nearest test: test/lidarr-acquisition.test.ts, "searches the named albums whatever their monitoring, and says so before sending"',
  "search.start.lidarr_album lidarr stalePlan":
    'nearest test: test/lidarr-acquisition.test.ts, "fails a recorded plan as stale once a searched album\'s monitoring changes"',
  "search.start.lidarr_album lidarr retry": "no test",
  "search.start.lidarr_album lidarr partialFailure": "no test",
  "search.start.lidarr_album lidarr redaction": "no test",
  "search.start.lidarr_artist lidarr directApply":
    'nearest test: test/lidarr-acquisition.test.ts, "searches an artist\'s monitored albums only, and says so"',
  "search.start.lidarr_artist lidarr plannedApply": "no test",
  "search.start.lidarr_artist lidarr stalePlan": "no test",
  "search.start.lidarr_artist lidarr retry": "no test",
  "search.start.lidarr_artist lidarr redaction": "no test",
  "search.start.missing sonarr directApply":
    'nearest test: test/acquisition-stdio.test.ts, "runs a wanted-list search on the one application the published schema makes it name"',
  "search.start.missing sonarr plannedApply": "no test",
  "search.start.missing sonarr stalePlan": "no test",
  "search.start.missing sonarr retry": "no test",
  "search.start.missing sonarr redaction": "no test",
  "search.start.missing radarr directApply":
    'nearest test, below the tool: test/search-start-adapter.test.ts, "compiles each target into its own allowlisted command and payload"',
  "search.start.missing radarr plannedApply": "no test",
  "search.start.missing radarr stalePlan": "no test",
  "search.start.missing radarr retry": "no test",
  "search.start.missing radarr redaction": "no test",
  "search.start.missing lidarr directApply":
    'nearest test: test/lidarr-acquisition.test.ts, "sends a wanted-list search with no filter, since Lidarr\'s covers monitored albums only"',
  "search.start.missing lidarr plannedApply": "no test",
  "search.start.missing lidarr stalePlan": "no test",
  "search.start.missing lidarr retry": "no test",
  "search.start.missing lidarr redaction": "no test",
  "search.start.cutoff_unmet sonarr directApply":
    'nearest test, below the tool: test/search-start-adapter.test.ts, "compiles each target into its own allowlisted command and payload"',
  "search.start.cutoff_unmet sonarr plannedApply": "no test",
  "search.start.cutoff_unmet sonarr stalePlan": "no test",
  "search.start.cutoff_unmet sonarr retry": "no test",
  "search.start.cutoff_unmet sonarr redaction": "no test",
  "search.start.cutoff_unmet radarr directApply":
    'nearest test, below the tool: test/search-start-adapter.test.ts, "compiles each target into its own allowlisted command and payload"',
  "search.start.cutoff_unmet radarr plannedApply": "no test",
  "search.start.cutoff_unmet radarr stalePlan": "no test",
  "search.start.cutoff_unmet radarr retry": "no test",
  "search.start.cutoff_unmet radarr redaction": "no test",
  "search.start.cutoff_unmet lidarr directApply":
    'nearest test: test/lidarr-acquisition.test.ts, "sends a wanted-list search with no filter, since Lidarr\'s covers monitored albums only"',
  "search.start.cutoff_unmet lidarr plannedApply": "no test",
  "search.start.cutoff_unmet lidarr stalePlan": "no test",
  "search.start.cutoff_unmet lidarr retry": "no test",
  "search.start.cutoff_unmet lidarr redaction": "no test",
  "release.grab sonarr directApply":
    'nearest test: test/acquisition-tool.test.ts, "grabs only through a reference a search minted, sending the cache identity"',
  "release.grab sonarr plannedApply":
    'nearest test: test/acquisition-tool.test.ts, "discloses the effects in plan mode and sends nothing until the plan is applied"',
  "release.grab sonarr stalePlan":
    'nearest test: test/acquisition-tool.test.ts, "refuses a grab plan whose window has passed rather than grabbing on it"',
  "release.grab sonarr retry":
    'nearest test: test/acquisition-tool.test.ts, "returns the existing receipt when the same grab is repeated"',
  "release.grab sonarr partialFailure":
    'nearest test: test/acquisition-tool.test.ts, "reports each release\'s own outcome when only some are accepted"',
  "release.grab sonarr redaction":
    'nearest test: test/acquisition-tool.test.ts, "keeps a planted upstream secret out of every result, reference, and receipt"',
  "release.grab radarr directApply":
    'nearest test, below the tool: test/release-grab-adapter.test.ts, "posts only the cache identity, to each application\'s own grab route"',
  "release.grab radarr plannedApply": "no test",
  "release.grab radarr stalePlan": "no test",
  "release.grab radarr retry": "no test",
  "release.grab radarr partialFailure": "no test",
  "release.grab radarr redaction":
    'nearest test, below the tool: test/release-grab-adapter.test.ts, "discards the echoed release rather than mapping anything out of it"',
  "release.grab lidarr directApply":
    'nearest test: test/lidarr-acquisition.test.ts, "plans without sending, then grabs by the cache identity alone"',
  "release.grab lidarr plannedApply":
    'nearest test: test/lidarr-acquisition.test.ts, "plans without sending, then grabs by the cache identity alone"',
  "release.grab lidarr stalePlan": "no test",
  "release.grab lidarr retry":
    'nearest test: test/lidarr-acquisition.test.ts, "plans without sending, then grabs by the cache identity alone"',
  "release.grab lidarr partialFailure":
    'nearest test: test/lidarr-acquisition.test.ts, "reports each release\'s own outcome when the cache no longer holds one"',
  "release.grab lidarr redaction": "no test",
  "release.grab prowlarr directApply":
    'nearest test, below the tool: test/release-grab-adapter.test.ts, "posts only the cache identity, to each application\'s own grab route"',
  "release.grab prowlarr plannedApply": "no test",
  "release.grab prowlarr stalePlan": "no test",
  "release.grab prowlarr retry": "no test",
  "release.grab prowlarr partialFailure":
    'nearest test, below the tool: test/release-grab-adapter.test.ts, "reports an outcome for every selected release and never abandons the rest"',
  "release.grab prowlarr redaction": "no test",
  "queue.resolve.ignore_tracking sonarr directApply":
    'nearest test: test/queue-resolve-tool.test.ts, "applies a direct intent and sends the reviewed request"',
  "queue.resolve.ignore_tracking sonarr plannedApply": "no test",
  "queue.resolve.ignore_tracking sonarr stalePlan": "no test",
  "queue.resolve.ignore_tracking sonarr retry":
    'nearest test: test/queue-resolve-tool.test.ts, "answers a repeated apply from its receipt instead of sending again"',
  "queue.resolve.ignore_tracking sonarr partialFailure":
    'nearest test: test/queue-resolve-tool.test.ts, "reports each selected row independently when one is stale"',
  "queue.resolve.ignore_tracking sonarr redaction":
    'nearest test, below the tool: test/queue-transitions.test.ts, "compiles from a resolved queue reference and leaks nothing it was read from"',
  "queue.resolve.ignore_tracking radarr directApply":
    'nearest test, below the tool: test/queue-transitions.test.ts, "compiles each intent to its one reviewed request shape on radarr"',
  "queue.resolve.ignore_tracking radarr plannedApply": "no test",
  "queue.resolve.ignore_tracking radarr stalePlan": "no test",
  "queue.resolve.ignore_tracking radarr retry": "no test",
  "queue.resolve.ignore_tracking radarr partialFailure": "no test",
  "queue.resolve.ignore_tracking radarr redaction": "no test",
  "queue.resolve.ignore_tracking lidarr directApply":
    'nearest test: test/lidarr-queue-resolve.test.ts, "sends all four flags explicitly for every deleting intent"',
  "queue.resolve.ignore_tracking lidarr plannedApply": "no test",
  "queue.resolve.ignore_tracking lidarr stalePlan": "no test",
  "queue.resolve.ignore_tracking lidarr retry":
    'nearest test: test/lidarr-queue-resolve.test.ts, "replays a repeated apply, and refuses a selection of two downloads whole"',
  "queue.resolve.ignore_tracking lidarr partialFailure":
    'nearest test: test/lidarr-queue-resolve.test.ts, "refuses a selection of two tracked downloads whole, sending nothing"',
  "queue.resolve.ignore_tracking lidarr redaction":
    'nearest test: test/lidarr-queue-resolve.test.ts, "keeps a configured key the queue row quotes out of the view, the plan, and the apply"',
  "queue.resolve.remove_from_client_and_delete_data sonarr directApply":
    'nearest test: test/queue-resolve-stdio.test.ts, "sends each tracked intent\'s exact flag combination"',
  "queue.resolve.remove_from_client_and_delete_data sonarr plannedApply": "no test",
  "queue.resolve.remove_from_client_and_delete_data sonarr stalePlan": "no test",
  "queue.resolve.remove_from_client_and_delete_data sonarr retry": "no test",
  "queue.resolve.remove_from_client_and_delete_data sonarr partialFailure": "no test",
  "queue.resolve.remove_from_client_and_delete_data sonarr redaction":
    'nearest test, below the tool: test/queue-transitions.test.ts, "compiles from a resolved queue reference and leaks nothing it was read from"',
  "queue.resolve.remove_from_client_and_delete_data radarr directApply":
    'nearest test, below the tool: test/queue-transitions.test.ts, "compiles each intent to its one reviewed request shape on radarr"',
  "queue.resolve.remove_from_client_and_delete_data radarr plannedApply": "no test",
  "queue.resolve.remove_from_client_and_delete_data radarr stalePlan": "no test",
  "queue.resolve.remove_from_client_and_delete_data radarr retry": "no test",
  "queue.resolve.remove_from_client_and_delete_data radarr partialFailure": "no test",
  "queue.resolve.remove_from_client_and_delete_data radarr redaction": "no test",
  "queue.resolve.remove_from_client_and_delete_data lidarr directApply":
    'nearest test: test/lidarr-queue-resolve.test.ts, "sends all four flags explicitly for every deleting intent"',
  "queue.resolve.remove_from_client_and_delete_data lidarr plannedApply": "no test",
  "queue.resolve.remove_from_client_and_delete_data lidarr stalePlan":
    'nearest test: test/lidarr-queue-resolve.test.ts, "refuses a recorded plan as stale once the download gains a row, sending nothing"',
  "queue.resolve.remove_from_client_and_delete_data lidarr retry": "no test",
  "queue.resolve.remove_from_client_and_delete_data lidarr partialFailure":
    'nearest test: test/lidarr-queue-resolve.test.ts, "replays a repeated apply, and refuses a selection of two downloads whole"',
  "queue.resolve.remove_from_client_and_delete_data lidarr redaction": "no test",
  "queue.resolve.blocklist_and_remove sonarr directApply":
    'nearest test, below the tool: test/queue-transitions.test.ts, "compiles each intent to its one reviewed request shape on sonarr"',
  "queue.resolve.blocklist_and_remove sonarr plannedApply":
    'nearest test: test/queue-resolve-tool.test.ts, "applies a plan whose state has not moved"',
  "queue.resolve.blocklist_and_remove sonarr stalePlan":
    'nearest test: test/queue-resolve-tool.test.ts, "applies a recorded plan and refuses one whose state moved"',
  "queue.resolve.blocklist_and_remove sonarr retry": "no test",
  "queue.resolve.blocklist_and_remove sonarr partialFailure": "no test",
  "queue.resolve.blocklist_and_remove sonarr redaction":
    'nearest test: test/queue-resolve-tool.test.ts, "leaks nothing the instance authored into a result, plan, or receipt"',
  "queue.resolve.blocklist_and_remove radarr directApply":
    'nearest test: test/queue-resolve-stdio.test.ts, "carries the replacement-search choice into the blocklisting request"',
  "queue.resolve.blocklist_and_remove radarr plannedApply": "no test",
  "queue.resolve.blocklist_and_remove radarr stalePlan": "no test",
  "queue.resolve.blocklist_and_remove radarr retry": "no test",
  "queue.resolve.blocklist_and_remove radarr partialFailure": "no test",
  "queue.resolve.blocklist_and_remove radarr redaction": "no test",
  "queue.resolve.blocklist_and_remove lidarr directApply":
    'nearest test: test/lidarr-queue-resolve.test.ts, "sends all four flags explicitly for every deleting intent"',
  "queue.resolve.blocklist_and_remove lidarr plannedApply":
    'nearest test: test/lidarr-queue-resolve.test.ts, "applies a recorded plan for one row, and a direct retry sends nothing more"',
  "queue.resolve.blocklist_and_remove lidarr stalePlan": "no test",
  "queue.resolve.blocklist_and_remove lidarr retry":
    'nearest test: test/lidarr-queue-resolve.test.ts, "applies a recorded plan for one row, and a direct retry sends nothing more"',
  "queue.resolve.blocklist_and_remove lidarr partialFailure": "no test",
  "queue.resolve.blocklist_and_remove lidarr redaction": "no test",
  "queue.resolve.change_category_mark_imported sonarr directApply":
    'nearest test: test/queue-resolve-stdio.test.ts, "changes category without asking the client to remove anything"',
  "queue.resolve.change_category_mark_imported sonarr plannedApply": "no test",
  "queue.resolve.change_category_mark_imported sonarr stalePlan":
    'nearest test: test/queue-resolve-tool.test.ts, "refuses a plan made against a different instance version"',
  "queue.resolve.change_category_mark_imported sonarr retry": "no test",
  "queue.resolve.change_category_mark_imported sonarr partialFailure": "no test",
  "queue.resolve.change_category_mark_imported sonarr redaction":
    'nearest test, below the tool: test/queue-transitions.test.ts, "compiles from a resolved queue reference and leaks nothing it was read from"',
  "queue.resolve.change_category_mark_imported radarr directApply":
    'nearest test, below the tool: test/queue-transitions.test.ts, "compiles each intent to its one reviewed request shape on radarr"',
  "queue.resolve.change_category_mark_imported radarr plannedApply": "no test",
  "queue.resolve.change_category_mark_imported radarr stalePlan": "no test",
  "queue.resolve.change_category_mark_imported radarr retry": "no test",
  "queue.resolve.change_category_mark_imported radarr partialFailure": "no test",
  "queue.resolve.change_category_mark_imported radarr redaction": "no test",
  "queue.resolve.change_category_mark_imported lidarr directApply":
    'nearest test: test/lidarr-queue-resolve.test.ts, "resolves every remaining queue intent with its exact request, from one read of the queue"',
  "queue.resolve.change_category_mark_imported lidarr plannedApply": "no test",
  "queue.resolve.change_category_mark_imported lidarr stalePlan": "no test",
  "queue.resolve.change_category_mark_imported lidarr retry": "no test",
  "queue.resolve.change_category_mark_imported lidarr partialFailure": "no test",
  "queue.resolve.change_category_mark_imported lidarr redaction": "no test",
  "queue.resolve.route_to_manual_import sonarr directApply":
    'nearest test: test/queue-resolve-tool.test.ts, "routes a manual import without sending anything and still succeeds"',
  "queue.resolve.route_to_manual_import sonarr plannedApply": "no test",
  "queue.resolve.route_to_manual_import sonarr stalePlan": "no test",
  "queue.resolve.route_to_manual_import sonarr retry": "no test",
  "queue.resolve.route_to_manual_import sonarr partialFailure": "no test",
  "queue.resolve.route_to_manual_import sonarr redaction":
    'nearest test, below the tool: test/queue-transitions.test.ts, "compiles from a resolved queue reference and leaks nothing it was read from"',
  "queue.resolve.route_to_manual_import radarr directApply": "no test",
  "queue.resolve.route_to_manual_import radarr plannedApply": "no test",
  "queue.resolve.route_to_manual_import radarr stalePlan": "no test",
  "queue.resolve.route_to_manual_import radarr retry": "no test",
  "queue.resolve.route_to_manual_import radarr partialFailure": "no test",
  "queue.resolve.route_to_manual_import radarr redaction": "no test",
  "queue.resolve.route_to_manual_import lidarr directApply":
    'nearest test: test/lidarr-queue-resolve.test.ts, "routes a download to manual import, sending nothing"',
  "queue.resolve.route_to_manual_import lidarr plannedApply": "no test",
  "queue.resolve.route_to_manual_import lidarr stalePlan": "no test",
  "queue.resolve.route_to_manual_import lidarr retry": "no test",
  "queue.resolve.route_to_manual_import lidarr partialFailure": "no test",
  "queue.resolve.route_to_manual_import lidarr redaction": "no test",
  "queue.resolve.force_pending_grab sonarr directApply":
    'nearest test: test/queue-resolve-tool.test.ts, "grabs a pending release through its own route"',
  "queue.resolve.force_pending_grab sonarr plannedApply": "no test",
  "queue.resolve.force_pending_grab sonarr stalePlan": "no test",
  "queue.resolve.force_pending_grab sonarr retry": "no test",
  "queue.resolve.force_pending_grab sonarr partialFailure": "no test",
  "queue.resolve.force_pending_grab sonarr redaction": "no test",
  "queue.resolve.force_pending_grab radarr directApply":
    'nearest test, below the tool: test/queue-transitions.test.ts, "compiles each intent to its one reviewed request shape on radarr"',
  "queue.resolve.force_pending_grab radarr plannedApply": "no test",
  "queue.resolve.force_pending_grab radarr stalePlan": "no test",
  "queue.resolve.force_pending_grab radarr retry": "no test",
  "queue.resolve.force_pending_grab radarr partialFailure": "no test",
  "queue.resolve.force_pending_grab radarr redaction": "no test",
  "queue.resolve.force_pending_grab lidarr directApply":
    'nearest test: test/lidarr-queue-resolve.test.ts, "resolves every remaining queue intent with its exact request, from one read of the queue"',
  "queue.resolve.force_pending_grab lidarr plannedApply": "no test",
  "queue.resolve.force_pending_grab lidarr stalePlan": "no test",
  "queue.resolve.force_pending_grab lidarr retry": "no test",
  "queue.resolve.force_pending_grab lidarr partialFailure": "no test",
  "queue.resolve.force_pending_grab lidarr redaction": "no test",
  "queue.resolve.remove_pending sonarr directApply":
    'nearest test, below the tool: test/queue-transitions.test.ts, "compiles each intent to its one reviewed request shape on sonarr"',
  "queue.resolve.remove_pending sonarr plannedApply": "no test",
  "queue.resolve.remove_pending sonarr stalePlan": "no test",
  "queue.resolve.remove_pending sonarr retry": "no test",
  "queue.resolve.remove_pending sonarr partialFailure": "no test",
  "queue.resolve.remove_pending sonarr redaction": "no test",
  "queue.resolve.remove_pending radarr directApply":
    'nearest test, below the tool: test/queue-transitions.test.ts, "compiles each intent to its one reviewed request shape on radarr"',
  "queue.resolve.remove_pending radarr plannedApply": "no test",
  "queue.resolve.remove_pending radarr stalePlan": "no test",
  "queue.resolve.remove_pending radarr retry": "no test",
  "queue.resolve.remove_pending radarr partialFailure": "no test",
  "queue.resolve.remove_pending radarr redaction": "no test",
  "queue.resolve.remove_pending lidarr directApply":
    'nearest test: test/lidarr-queue-resolve.test.ts, "resolves every remaining queue intent with its exact request, from one read of the queue"',
  "queue.resolve.remove_pending lidarr plannedApply": "no test",
  "queue.resolve.remove_pending lidarr stalePlan": "no test",
  "queue.resolve.remove_pending lidarr retry": "no test",
  "queue.resolve.remove_pending lidarr partialFailure":
    'nearest test, below the tool: test/lidarr-queue-resolve.test.ts, "keeps a release the instance refused refused when a lost answer beside it is reconciled"',
  "queue.resolve.remove_pending lidarr redaction": "no test",
  "queue.resolve.blocklist_pending sonarr directApply":
    'nearest test, below the tool: test/queue-transitions.test.ts, "compiles each intent to its one reviewed request shape on sonarr"',
  "queue.resolve.blocklist_pending sonarr plannedApply": "no test",
  "queue.resolve.blocklist_pending sonarr stalePlan": "no test",
  "queue.resolve.blocklist_pending sonarr retry": "no test",
  "queue.resolve.blocklist_pending sonarr partialFailure": "no test",
  "queue.resolve.blocklist_pending sonarr redaction": "no test",
  "queue.resolve.blocklist_pending radarr directApply":
    'nearest test, below the tool: test/queue-transitions.test.ts, "compiles each intent to its one reviewed request shape on radarr"',
  "queue.resolve.blocklist_pending radarr plannedApply": "no test",
  "queue.resolve.blocklist_pending radarr stalePlan": "no test",
  "queue.resolve.blocklist_pending radarr retry": "no test",
  "queue.resolve.blocklist_pending radarr partialFailure": "no test",
  "queue.resolve.blocklist_pending radarr redaction": "no test",
  "queue.resolve.blocklist_pending lidarr directApply":
    'nearest test: test/lidarr-queue-resolve.test.ts, "resolves every remaining queue intent with its exact request, from one read of the queue"',
  "queue.resolve.blocklist_pending lidarr plannedApply": "no test",
  "queue.resolve.blocklist_pending lidarr stalePlan": "no test",
  "queue.resolve.blocklist_pending lidarr retry": "no test",
  "queue.resolve.blocklist_pending lidarr partialFailure": "no test",
  "queue.resolve.blocklist_pending lidarr redaction": "no test",
  "activity.change.mark_history_failed sonarr directApply":
    'nearest test: test/activity-change-tool.test.ts, "marks exactly the named history record failed and receipts it"',
  "activity.change.mark_history_failed sonarr plannedApply": "no test",
  "activity.change.mark_history_failed sonarr stalePlan": "no test",
  "activity.change.mark_history_failed sonarr retry":
    'nearest test: test/activity-change-tool.test.ts, "answers a repeat from the receipt rather than sending the write again"',
  "activity.change.mark_history_failed sonarr partialFailure": "no test",
  "activity.change.mark_history_failed sonarr redaction":
    'nearest test, below the tool: test/activity-changes.test.ts, "keeps a planted secret out of the record, its effects, and its read set"',
  "activity.change.mark_history_failed radarr directApply": "no test",
  "activity.change.mark_history_failed radarr plannedApply": "no test",
  "activity.change.mark_history_failed radarr stalePlan": "no test",
  "activity.change.mark_history_failed radarr retry": "no test",
  "activity.change.mark_history_failed radarr partialFailure": "no test",
  "activity.change.mark_history_failed radarr redaction": "no test",
  "activity.change.mark_history_failed lidarr directApply":
    'nearest test: test/lidarr-activity-changes.test.ts, "applies directly, and answers a retry from its receipt"',
  "activity.change.mark_history_failed lidarr plannedApply":
    'nearest test: test/lidarr-activity-changes.test.ts, "applies a plan once, however often it is applied"',
  "activity.change.mark_history_failed lidarr stalePlan":
    'nearest test: test/lidarr-activity-changes.test.ts, "refuses a plan whose record has gone since, sending nothing"',
  "activity.change.mark_history_failed lidarr retry":
    'nearest test: test/lidarr-activity-changes.test.ts, "applies directly, and answers a retry from its receipt"',
  "activity.change.mark_history_failed lidarr partialFailure":
    'nearest test: test/lidarr-activity-changes.test.ts, "refuses a selection of two grabs whole: one Lidarr download per call"',
  "activity.change.mark_history_failed lidarr redaction":
    'nearest test: test/lidarr-activity-changes.test.ts, "withholds the configured key an instance echoes in a refusal"',
  "activity.change.remove_blocklist_record sonarr directApply":
    'nearest test: test/activity-change-tool.test.ts, "removes exactly the named blocklist record, and a later read no longer lists it"',
  "activity.change.remove_blocklist_record sonarr plannedApply": "no test",
  "activity.change.remove_blocklist_record sonarr stalePlan": "no test",
  "activity.change.remove_blocklist_record sonarr retry":
    'nearest test: test/activity-change-tool.test.ts, "confirms a removal whose answer was lost by re-reading the blocklist"',
  "activity.change.remove_blocklist_record sonarr partialFailure": "no test",
  "activity.change.remove_blocklist_record sonarr redaction": "no test",
  "activity.change.remove_blocklist_record radarr directApply":
    'nearest test, below the tool: test/activity-changes.test.ts, "removes exactly one blocklist record and sends no body"',
  "activity.change.remove_blocklist_record radarr plannedApply": "no test",
  "activity.change.remove_blocklist_record radarr stalePlan": "no test",
  "activity.change.remove_blocklist_record radarr retry": "no test",
  "activity.change.remove_blocklist_record radarr partialFailure": "no test",
  "activity.change.remove_blocklist_record radarr redaction":
    'nearest test, below the tool: test/activity-changes.test.ts, "keeps a planted secret out of a blocked release and its effects"',
  "activity.change.remove_blocklist_record lidarr directApply":
    'nearest test: test/lidarr-activity-changes.test.ts, "applies directly, and answers a retry from its receipt"',
  "activity.change.remove_blocklist_record lidarr plannedApply":
    'nearest test: test/lidarr-activity-changes.test.ts, "applies a plan once, however often it is applied"',
  "activity.change.remove_blocklist_record lidarr stalePlan":
    'nearest test: test/lidarr-activity-changes.test.ts, "refuses a plan whose record has gone since, sending nothing"',
  "activity.change.remove_blocklist_record lidarr retry":
    'nearest test: test/lidarr-activity-changes.test.ts, "applies directly, and answers a retry from its receipt"',
  "activity.change.remove_blocklist_record lidarr partialFailure":
    'nearest test: test/lidarr-activity-changes.test.ts, "removes each that is still held and fails the one that is not"',
  "activity.change.remove_blocklist_record lidarr redaction":
    'nearest test: test/lidarr-activity-changes.test.ts, "withholds the configured key an instance echoes in a refusal"',
  "job.cancel sonarr directApply":
    'nearest test: test/tool-jobs.test.ts, "returns the existing receipt rather than requesting cancellation twice"',
  "job.cancel sonarr plannedApply": "no test",
  "job.cancel sonarr stalePlan":
    'nearest test: test/tool-jobs.test.ts, "fails a recorded cancellation plan as stale once the job has ended"',
  "job.cancel sonarr retry":
    'nearest test: test/tool-jobs.test.ts, "returns the existing receipt rather than requesting cancellation twice"',
  "job.cancel sonarr redaction": "no test",
  "job.cancel radarr directApply": "no test",
  "job.cancel radarr plannedApply": "no test",
  "job.cancel radarr stalePlan": "no test",
  "job.cancel radarr retry": "no test",
  "job.cancel radarr redaction": "no test",
  "job.cancel lidarr directApply":
    'nearest test: test/lidarr-jobs.test.ts, "is reported uncancellable, and cancelling it sends nothing"',
  "job.cancel lidarr plannedApply": "no test",
  "job.cancel lidarr stalePlan": "no test",
  "job.cancel lidarr retry": "no test",
  "job.cancel lidarr redaction": "no test",
  "job.cancel prowlarr directApply": "no test",
  "job.cancel prowlarr plannedApply": "no test",
  "job.cancel prowlarr stalePlan": "no test",
  "job.cancel prowlarr retry": "no test",
  "job.cancel prowlarr redaction": "no test",
  "library.change.add_media sonarr directApply":
    'nearest test: test/library-change-stdio.test.ts, "refuses to add a candidate the library already holds"',
  "library.change.add_media sonarr plannedApply":
    'nearest test: test/library-change-tool.test.ts, "plans an add without creating anything and applies the recorded plan"',
  "library.change.add_media sonarr stalePlan":
    'nearest test: test/library-change-tool.test.ts, "refuses a plan whose candidate is no longer the one it disclosed"',
  "library.change.add_media sonarr retry": "no test",
  "library.change.add_media sonarr redaction": "no test",
  "library.change.add_media radarr directApply":
    'nearest test: test/library-change-tool.test.ts, "launches a search only when the caller asked for one"',
  "library.change.add_media radarr plannedApply": "no test",
  "library.change.add_media radarr stalePlan": "no test",
  "library.change.add_media radarr retry": "no test",
  "library.change.add_media radarr redaction": "no test",
  "library.change.add_media lidarr directApply":
    "nearest test: test/lidarr-library-change.test.ts, \"sends the lookup's artist with the caller's profiles, root folder, and add options\"",
  "library.change.add_media lidarr plannedApply":
    'nearest test: test/lidarr-library-change.test.ts, "sends new-album monitoring none when the caller names none, and says so in the plan"',
  "library.change.add_media lidarr stalePlan":
    'nearest test: test/lidarr-library-change.test.ts, "refuses a plan whose disclosed artist has since become a different one"',
  "library.change.add_media lidarr retry":
    'nearest test: test/lidarr-library-change.test.ts, "answers a repeat from its receipt and sends the add once"',
  "library.change.add_media lidarr redaction":
    'nearest test: test/lidarr-library-change.test.ts, "the Lidarr add plan-and-apply matrix > carries nothing an instance\'s answer said into the result"',
  "library.change.set_monitoring sonarr directApply":
    'nearest test: test/library-change-tool.test.ts, "reports per-record outcomes and sends nothing for a record already in state"',
  "library.change.set_monitoring sonarr plannedApply":
    'nearest test: test/library-change-stdio.test.ts, "plans a monitoring change, applies the plan, and answers a repeat from its receipt"',
  "library.change.set_monitoring sonarr stalePlan":
    'nearest test: test/library-change-tool.test.ts, "refuses a plan whose record changed underneath it"',
  "library.change.set_monitoring sonarr retry":
    'nearest test: test/library-change-tool.test.ts, "answers a repeated apply from its receipt instead of sending it again"',
  "library.change.set_monitoring sonarr partialFailure":
    'nearest test: test/library-change-tool.test.ts, "returns the working item and the failed item together"',
  "library.change.set_monitoring sonarr redaction":
    'nearest test: test/library-change-tool.test.ts, "arr_library_change disclosure > keeps upstream payload content and credentials out of every published field"',
  "library.change.set_monitoring radarr directApply": "no test",
  "library.change.set_monitoring radarr plannedApply": "no test",
  "library.change.set_monitoring radarr stalePlan": "no test",
  "library.change.set_monitoring radarr retry": "no test",
  "library.change.set_monitoring radarr partialFailure": "no test",
  "library.change.set_monitoring radarr redaction": "no test",
  "library.change.set_monitoring lidarr directApply":
    'nearest test: test/lidarr-library-change.test.ts, "sets the albums\' monitoring in one request and reports each album from a re-read"',
  "library.change.set_monitoring lidarr plannedApply":
    'nearest test: test/lidarr-library-change.test.ts, "writes an artist\'s whole record and discloses the move job Lidarr queues for it"',
  "library.change.set_monitoring lidarr stalePlan":
    'nearest test: test/lidarr-library-change.test.ts, "refuses a plan whose album has since changed, sending nothing"',
  "library.change.set_monitoring lidarr retry":
    'nearest test: test/lidarr-library-change.test.ts, "answers a repeat from its receipt and sends the write once"',
  "library.change.set_monitoring lidarr partialFailure":
    'nearest test: test/lidarr-library-change.test.ts, "fails only an album that cannot be read, and changes the other"',
  "library.change.set_monitoring lidarr redaction":
    'nearest test: test/lidarr-library-change.test.ts, "the Lidarr plan-and-apply matrix > carries nothing an instance\'s answer said into the result"',
  "library.change.edit_media sonarr directApply":
    'nearest test: test/library-change-tool.test.ts, "applies typed profile and tag changes against each record\'s own tags"',
  "library.change.edit_media sonarr plannedApply": "no test",
  "library.change.edit_media sonarr stalePlan": "no test",
  "library.change.edit_media sonarr retry": "no test",
  "library.change.edit_media sonarr partialFailure": "no test",
  "library.change.edit_media sonarr redaction": "no test",
  "library.change.edit_media radarr directApply": "no test",
  "library.change.edit_media radarr plannedApply": "no test",
  "library.change.edit_media radarr stalePlan": "no test",
  "library.change.edit_media radarr retry": "no test",
  "library.change.edit_media radarr partialFailure": "no test",
  "library.change.edit_media radarr redaction": "no test",
  "library.change.edit_media lidarr directApply":
    'nearest test: test/lidarr-library-change.test.ts, "re-points an artist at a root folder by its path, not its display name"',
  "library.change.edit_media lidarr plannedApply":
    'nearest test: test/lidarr-library-change.test.ts, "edits an artist\'s profiles and new-album monitoring over its whole record"',
  "library.change.edit_media lidarr stalePlan": "no test",
  "library.change.edit_media lidarr retry":
    'nearest test: test/lidarr-library-change.test.ts, "answers two overlapping applies of one plan from one receipt, writing once"',
  "library.change.edit_media lidarr partialFailure":
    'nearest test: test/lidarr-library-change.test.ts, "claims no artist for an item the intent refuses by its kind"',
  "library.change.edit_media lidarr redaction": "no test",
  "library.change.delete_media sonarr directApply":
    'nearest test: test/library-change-tool.test.ts, "returns the removed record and the stale one together"',
  "library.change.delete_media sonarr plannedApply":
    'nearest test: test/library-change-tool.test.ts, "plans a deletion, discloses what goes with it, and sends nothing"',
  "library.change.delete_media sonarr stalePlan":
    'nearest test: test/library-change-tool.test.ts, "refuses a plan whose record no longer holds what the plan disclosed"',
  "library.change.delete_media sonarr retry": "no test",
  "library.change.delete_media sonarr partialFailure":
    'nearest test: test/library-change-tool.test.ts, "returns the removed record and the stale one together"',
  "library.change.delete_media sonarr redaction": "no test",
  "library.change.delete_media radarr directApply":
    'nearest test: test/library-change-tool.test.ts, "requests physical deletion only when the caller asked for it"',
  "library.change.delete_media radarr plannedApply": "no test",
  "library.change.delete_media radarr stalePlan": "no test",
  "library.change.delete_media radarr retry": "no test",
  "library.change.delete_media radarr partialFailure": "no test",
  "library.change.delete_media radarr redaction": "no test",
  "library.change.delete_media lidarr directApply":
    'nearest test: test/lidarr-library-change.test.ts, "reports no file deletion for an artist deleted without its files"',
  "library.change.delete_media lidarr plannedApply":
    'nearest test: test/lidarr-library-change.test.ts, "deletes an album with both flags explicit, and says it returns at the next refresh without an exclusion"',
  "library.change.delete_media lidarr stalePlan":
    'nearest test: test/lidarr-library-change.test.ts, "refuses at apply an artist deletion with its files once the artist\'s folder has changed"',
  "library.change.delete_media lidarr retry":
    'nearest test: test/lidarr-library-change.test.ts, "answers a repeat of an album deletion with its files from the receipt, the files still unconfirmed"',
  "library.change.delete_media lidarr partialFailure":
    'nearest test: test/lidarr-library-change.test.ts, "deletes an artist beside an album the instance no longer holds"',
  "library.change.delete_media lidarr redaction": "no test",
  "library.change.update_file_metadata sonarr directApply":
    'nearest test: test/library-change-tool.test.ts, "writes the instance\'s own quality over the file and keeps the rest"',
  "library.change.update_file_metadata sonarr plannedApply":
    'nearest test: test/library-change-tool.test.ts, "arr_library_change file and path disclosure > keeps upstream payload content and credentials out of every published field"',
  "library.change.update_file_metadata sonarr stalePlan": "no test",
  "library.change.update_file_metadata sonarr retry": "no test",
  "library.change.update_file_metadata sonarr partialFailure":
    'nearest test: test/library-change-tool.test.ts, "refuses a selection that spans two parent records rather than splitting it"',
  "library.change.update_file_metadata sonarr redaction":
    'nearest test: test/library-change-tool.test.ts, "arr_library_change file and path disclosure > keeps upstream payload content and credentials out of every published field"',
  "library.change.update_file_metadata radarr directApply": "no test",
  "library.change.update_file_metadata radarr plannedApply": "no test",
  "library.change.update_file_metadata radarr stalePlan": "no test",
  "library.change.update_file_metadata radarr retry": "no test",
  "library.change.update_file_metadata radarr partialFailure": "no test",
  "library.change.update_file_metadata radarr redaction": "no test",
  "library.change.delete_file sonarr directApply":
    'nearest test: test/library-change-tool.test.ts, "deletes each selected file and says so as a destructive effect"',
  "library.change.delete_file sonarr plannedApply": "no test",
  "library.change.delete_file sonarr stalePlan": "no test",
  "library.change.delete_file sonarr retry": "no test",
  "library.change.delete_file sonarr partialFailure":
    'nearest test: test/library-change-tool.test.ts, "fails a malformed file naming another series on its own, and deletes the file beside it"',
  "library.change.delete_file sonarr redaction": "no test",
  "library.change.delete_file radarr directApply":
    'nearest test, below the tool: test/library-files.test.ts, "sends a file deletion to the file\'s own route"',
  "library.change.delete_file radarr plannedApply": "no test",
  "library.change.delete_file radarr stalePlan": "no test",
  "library.change.delete_file radarr retry": "no test",
  "library.change.delete_file radarr partialFailure": "no test",
  "library.change.delete_file radarr redaction": "no test",
  "library.change.delete_file lidarr directApply":
    'nearest test: test/lidarr-library-change.test.ts, "deletes a track file, and an album with its files, when a file names an unreadable artist"',
  "library.change.delete_file lidarr plannedApply":
    'nearest test: test/lidarr-library-change.test.ts, "deletes a track file from disk and reports it deleted only once the request succeeded"',
  "library.change.delete_file lidarr stalePlan":
    'nearest test: test/lidarr-library-change.test.ts, "refuses at apply a track-file deletion once the file\'s path has changed"',
  "library.change.delete_file lidarr retry":
    'nearest test: test/lidarr-library-change.test.ts, "leaves a track-file deletion whose answer was lost unknown, not refused"',
  "library.change.delete_file lidarr partialFailure":
    'nearest test: test/lidarr-library-change.test.ts, "reports a deleted file and a refused one of one album apart, and keeps both on a repeat"',
  "library.change.delete_file lidarr redaction":
    'nearest test: test/lidarr-library-change.test.ts, "reports a track file deleted only once its deletion succeeded"',
  "library.change.rename sonarr directApply":
    'nearest test: test/library-change-tool.test.ts, "renames exactly the files the preview named, as an allowlisted command"',
  "library.change.rename sonarr plannedApply":
    'nearest test: test/library-change-stdio.test.ts, "previews a rename without starting one, then renames exactly what it previewed"',
  "library.change.rename sonarr stalePlan":
    'nearest test: test/library-change-tool.test.ts, "refuses a plan whose proposed paths have changed"',
  "library.change.rename sonarr retry": "no test",
  "library.change.rename sonarr redaction":
    'nearest test: test/library-change-tool.test.ts, "withholds a proposed path carrying the configured key and quotes a plain one as written"',
  "library.change.rename radarr directApply": "no test",
  "library.change.rename radarr plannedApply": "no test",
  "library.change.rename radarr stalePlan": "no test",
  "library.change.rename radarr retry": "no test",
  "library.change.rename radarr redaction": "no test",
  "library.change.rename lidarr directApply":
    'nearest test: test/lidarr-library-change.test.ts, "starts RenameFiles on a direct apply, and sends none again when a lost answer is repeated"',
  "library.change.rename lidarr plannedApply":
    'nearest test: test/lidarr-library-change.test.ts, "previews an artist\'s renames and starts RenameFiles with exactly the previewed files"',
  "library.change.rename lidarr stalePlan":
    'nearest test: test/lidarr-library-change.test.ts, "names the artist or album a rename acts on, and refuses its plan once that name changes"',
  "library.change.rename lidarr retry":
    'nearest test: test/lidarr-library-change.test.ts, "starts RenameFiles on a direct apply, and sends none again when a lost answer is repeated"',
  "library.change.rename lidarr redaction":
    'nearest test: test/lidarr-library-change.test.ts, "withholds an artist name or a proposed path that carries the configured key"',
  "library.change.move_media sonarr directApply":
    'nearest test: test/library-change-tool.test.ts, "starts only the commands the allowlist names, whatever the intent"',
  "library.change.move_media sonarr plannedApply":
    'nearest test: test/library-change-tool.test.ts, "moves a record with paths the instance reported, not paths a caller wrote"',
  "library.change.move_media sonarr stalePlan": "no test",
  "library.change.move_media sonarr retry": "no test",
  "library.change.move_media sonarr redaction": "no test",
  "library.change.move_media radarr directApply": "no test",
  "library.change.move_media radarr plannedApply": "no test",
  "library.change.move_media radarr stalePlan": "no test",
  "library.change.move_media radarr retry": "no test",
  "library.change.move_media radarr redaction": "no test",
  "import.execute sonarr directApply":
    'nearest test: test/import-inspect-tool.test.ts, "withholds a configured API key the instance\'s answer to the import quotes"',
  "import.execute sonarr plannedApply": "no test",
  "import.execute sonarr stalePlan": "no test",
  "import.execute sonarr retry": "no test",
  "import.execute sonarr partialFailure":
    'nearest test, below the tool: test/import-execute.test.ts, "submits nothing at all when one file can no longer be found"',
  "import.execute sonarr redaction":
    'nearest test: test/import-inspect-tool.test.ts, "withholds a configured API key the instance\'s answer to the import quotes"',
  "import.execute radarr directApply":
    'nearest test, below the tool: test/import-quality.test.ts, "an uncorrected radarr manual-import row > is imported with the quality its scan reported, whole"',
  "import.execute radarr plannedApply": "no test",
  "import.execute radarr stalePlan": "no test",
  "import.execute radarr retry": "no test",
  "import.execute radarr partialFailure": "no test",
  "import.execute radarr redaction": "no test",
  "import.execute lidarr directApply":
    'nearest test: test/lidarr-import.test.ts, "imports the missing tracks of a partly held album without the library\'s own"',
  "import.execute lidarr plannedApply":
    'nearest test: test/lidarr-import.test.ts, "discloses every effect the import may have before anything is sent"',
  "import.execute lidarr stalePlan":
    'nearest test: test/lidarr-import.test.ts, "refuses an apply as a stale plan when a track the album holds has changed"',
  "import.execute lidarr retry":
    'nearest test: test/lidarr-import.test.ts, "never resends an accepted command, and discloses no path, download, or secret"',
  "import.execute lidarr partialFailure":
    'nearest test: test/lidarr-import.test.ts, "refuses, sending nothing, when a file\'s scanned quality or release group has drifted"',
  "import.execute lidarr redaction":
    'nearest test: test/lidarr-import.test.ts, "never resends an accepted command, and discloses no path, download, or secret"',
};
