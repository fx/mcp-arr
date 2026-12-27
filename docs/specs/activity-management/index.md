# Activity Management

## Overview

This specification defines queue, history, blocklist, health, command, and job behavior. Queue mutation is modeled as typed state transitions rather than a generic delete operation. Its requirements govern the `arr` toolset. The `media` toolset acts on the same upstream records under [Media Toolset](../media-toolset/) alone, and none of the requirements here binds a `media` tool.

## Background

Sonarr, Radarr, and Lidarr queues contain tracked download-client items and pending delayed/fallback releases with different valid actions. Their delete flags have consequential precedence and can delete client data or trigger replacement searches. A Lidarr queue row is one album of a download, and deleting it acts on the whole download. Prowlarr contributes history, indexer status/statistics, health, scheduled tasks, and command activity.

Shared tool behavior is owned by [Tool Contracts](../tool-contracts/).

## Requirements

### Activity Queries

- `arr_activity_query` MUST support typed views for queue status, paged queue records, focused queue details, history, blocklist, health, command activity, and relevant disk conditions on supported applications.
- Prowlarr activity views MUST include indexer status and sanitized performance aggregates without returning caller hosts or user-agent aggregates.
- Activity output MUST preserve status messages, tracked download status/state, download identity through opaque references, and normalized application/media associations.
- Activity queries MUST use bounded upstream paging and MUST NOT fetch an entire queue merely to emulate a page.
- Where an application offers a paged route that serves the same media filter as an unpaged one, as Lidarr's paged history does for an artist or album, a scoped activity read MUST use the paged route with the query's page bound.
- A media filter that an application's route does not offer, such as a Lidarr blocklist filtered by artist, MUST be refused as unsupported rather than emulated by reading the whole collection.
- Tracked states and history events MUST be reported in each application's own vocabulary, including Lidarr's failed, failed-pending, and import-failed states and its track and album events.
- A download protocol the server does not model, including one a plug-in adds, MUST be reported as unknown rather than refused, guessed, or echoed.

#### Scenario: Diagnose a blocked import

- **GIVEN** a tracked Sonarr download is completed with import blocked
- **WHEN** queue details are queried
- **THEN** the result contains its tracked state, safe status messages, media association, and an opaque queue reference

### Queue Item Kinds

- Queue records MUST distinguish tracked downloads from pending delayed/fallback releases.
- Queue resolution intents MUST be validated against the queue item kind.
- An intent valid only for a pending release MUST be rejected for a tracked download and vice versa.

#### Scenario: Reject pending grab on tracked download

- **GIVEN** a reference identifies a tracked download-client item
- **WHEN** `force_pending_grab` is requested
- **THEN** validation fails before any upstream action

### Tracked Download Resolution

- `arr_queue_resolve` MUST support `ignore_tracking`, `remove_from_client_and_delete_data`, `blocklist_and_remove`, `change_category_mark_imported`, and `route_to_manual_import` for applicable tracked downloads.
- `remove_from_client_and_delete_data` MUST disclose that client payload data is requested for deletion.
- `blocklist_and_remove` MUST require an explicit replacement-search choice of allow or suppress.
- `change_category_mark_imported` MUST be compiled without also requesting client removal.
- `ignore_tracking` MUST be compiled without removal, blocklist, or category-change flags.
- Where an application's queue resolution acts on a whole download rather than on one queue item — Lidarr, whose queue lists one row per album of a download — resolving a queue item whose download spans several queue items, such as a download of several albums or of several artists' albums, MUST be refused as `conflict` with nothing sent, until a later change defines the shared outcome such a download's rows need; the download's extent MUST be established from the whole queue rather than from one artist's rows, and MUST be refused as `conflict` when the queue cannot be read completely within the server's read bound. Sonarr and Radarr resolve the selected queue item alone, as before. [0041](../../changes/0041-lidarr-acquisition-and-import.md) gives the reason: deleting one row acts on every row of the download, so several selected rows of it would share one request, one outcome, and one reconciliation.
- Where an application marks a whole download failed rather than one grab — Lidarr, whose failure fails every album the download's grabs name — marking a grab failed whose download holds more than that one grab, such as a download of several albums or of several artists' albums, MUST be refused as `conflict` with nothing sent, until a later change defines the shared outcome such a download's grabs need; the download's grabs MUST be established from one read of every grab of that download rather than from one artist's history, and MUST be refused as `conflict` when that read is not complete within the server's read bound. A plan to mark a download's one grab failed MUST disclose the album and artist it acts on, and where a replacement search is allowed, that it may search that artist. Sonarr and Radarr mark the selected grab failed, as before. [0041](../../changes/0041-lidarr-acquisition-and-import.md) gives the reason, as for queue resolution.

#### Scenario: Resolve one album of a multi-album download

- **GIVEN** a failed Lidarr download covers two albums and is listed as two queue rows
- **WHEN** the caller plans `blocklist_and_remove` for one row
- **THEN** the plan is refused as `conflict`, nothing is sent, and the refusal tells the caller to resolve the download in Lidarr directly

#### Scenario: Blocklist without replacement search

- **GIVEN** a failed tracked download can be blocklisted
- **WHEN** the caller applies `blocklist_and_remove` with replacement search suppressed
- **THEN** the exact removal/blocklist request suppresses automatic redownload where the upstream API supports that flag

### Pending Release Resolution

- `arr_queue_resolve` MUST support `force_pending_grab`, `remove_pending`, and `blocklist_pending` for applicable pending releases.
- Pending-release resolution MUST NOT claim to remove download-client data when no tracked client item exists.
- Bulk pending grabs MUST report each sequential outcome and MUST NOT claim atomicity.

#### Scenario: One pending bulk grab expires

- **GIVEN** two pending release references and one becomes stale
- **WHEN** both are applied
- **THEN** the successful grab and stale-reference error are reported independently

### History and Blocklist

- `arr_activity_query` MUST support paged history and blocklist inspection with media and event filters.
- `arr_activity_change` MUST support typed `mark_history_failed` and `remove_blocklist_record` intents.
- Queue failure and history failure MUST remain distinct intents because they have different effects on active download-client state.
- A grab MUST NOT be marked failed again by this process while an earlier `mark_history_failed` request for it is still in progress, nor, where the answer was lost and could not be reconciled before the call settled, for as long as the process runs. This holds whichever reference or selection names the grab, and for another grab of the same download where the history names the download when the request is made. A second request could start a second replacement search.
- A result about a grab held after a lost answer MUST name the history event, newer than the request and with the same `downloadIdentity` as the grab, that shows that the download was marked failed, MUST say that unless such an event is certain, someone has to check in the application before it is marked failed again, and MUST NOT be recoverable.
- A `mark_history_failed` call that sent nothing and named a held grab MUST say that nothing was sent and carry the hint of a hold, one that ends with its request before one kept after a loss, while each record keeps its own error.
- Removing a blocklist record MUST be described as re-allowing a release and MUST NOT be described as deleting media or downloads.
- Clearing all blocklist records MUST NOT be exposed through a generic command escape hatch.

#### Scenario: Name a grab again after its answer was lost

- **GIVEN** a caller marked a grab of "Example Movie" failed, the answer was lost, and the history did not show the failure before the call settled
- **WHEN** it reads the history again and marks the same grab failed through the new reference
- **THEN** nothing is sent, and the error says to look in the history for a newer failure of the same download, which shows that the download was marked failed, and that unless such an event is certain, someone has to check in the application before it is marked failed again

#### Scenario: Remove one blocklist record

- **GIVEN** a blocklist record exists
- **WHEN** its typed removal intent is planned
- **THEN** the plan states that the release may be considered again and that no media file is deleted

### Commands and Jobs

- Long-running searches, refreshes, scans, imports, renames, backups, and supported synchronization operations MUST return normalized job references.
- Only allowlisted semantic workflows MAY create upstream commands.
- Arbitrary command names MUST NOT be accepted.
- `arr_job_get` and `arr_job_cancel` MUST follow the shared job contract.

#### Scenario: Poll an upstream command

- **GIVEN** a supported search returns a job reference
- **WHEN** the caller queries that job
- **THEN** queued, running, terminal, failed, or unknown state is returned without requiring the upstream command payload shape

### Diagnosis

- Activity diagnosis SHOULD correlate queue state, safe status messages, relevant history/blocklist records, health, and media state.
- Diagnosis MUST distinguish observed evidence from suggested next actions.
- Suggested actions MUST use declared tool intents and MUST NOT execute automatically.

#### Scenario: Diagnose without mutating

- **GIVEN** a queue item has warning status
- **WHEN** activity diagnosis is requested
- **THEN** evidence and applicable action names are returned without changing upstream state

## Design

### Architecture

An activity service normalizes application-specific queue, history, health, and command models. Queue references retain adapter context required for safe follow-up actions without exposing paths or download IDs directly.

### Data Models

Core models include queue item kind, queue/tracked status, status evidence, history event, blocklist record, health check, job record, and per-item mutation outcome.

### API Surface

Reads use `arr_activity_query`; queue mutations use `arr_queue_resolve`; typed history/blocklist mutations use `arr_activity_change`; job inspection and cancellation use `arr_job_get` and `arr_job_cancel`.

### Business Logic

Queue resolution is a finite state machine. Each intent compiles to one valid upstream flag combination, with exact effects shown in plan mode and revalidated in apply mode.

## Constraints

- Bulk activity mutations are not transactional.
- Raw logs, route diagnostics, arbitrary scheduled-task commands, shutdown, restart, API-key reset, and clear-all commands are outside the default surface.
- Import execution is owned by [Acquisition and Import](../acquisition-and-import/).

## Open Questions

None.

## References

- [Tool Contracts](../tool-contracts/)
- [Acquisition and Import](../acquisition-and-import/)

## Changelog

| Date | Change | Document |
|------|--------|----------|
| 2026-08-25 | Initial desired-state specification created | [0004-activity-diagnostics](../../changes/0004-activity-diagnostics.md) |
| 2026-08-25 | Queue-resolution implementation planned | [0006-queue-resolution](../../changes/0006-queue-resolution.md) |
| 2026-08-25 | History/blocklist mutation implementation planned | [0010-history-and-blocklist-mutations](../../changes/0010-history-and-blocklist-mutations.md) |
| 2026-11-07 | Requirements scoped to the `arr` toolset | [0031-media-toolset-library](../../changes/0031-media-toolset-library.md) |
| 2026-12-18 | Lidarr activity reads added: per-application tracked states and events, unsupported media filters refused, scoped reads kept on paged routes, and unmodelled protocols reported as unknown | [0039-lidarr-library-and-activity-reads](../../changes/0039-lidarr-library-and-activity-reads.md) |
| 2026-12-18 | Resolution of a download covering several records required to list every record it acts on, established from the whole download, and refused when that cannot be read within the bound | [0041-lidarr-acquisition-and-import](../../changes/0041-lidarr-acquisition-and-import.md) |
| 2026-12-19 | Resolution of a queue item whose download spans several queue items refused until shared outcomes are defined; the listing requirement kept for marking such a download's history failed | [0041-lidarr-acquisition-and-import](../../changes/0041-lidarr-acquisition-and-import.md) |
| 2026-12-19 | Marking a grab failed whose download holds more than that one grab refused until shared outcomes are defined, its grabs established from one complete read, and the one grab's album and artist disclosed | [0041-lidarr-acquisition-and-import](../../changes/0041-lidarr-acquisition-and-import.md) |
| 2026-12-27 | A grab whose mark-failed request is unfinished, or lost its answer without the history settling it in that call, held back with the other grabs of its download, whichever reference names it | [0046-no-second-write](../../changes/0046-no-second-write.md) |
