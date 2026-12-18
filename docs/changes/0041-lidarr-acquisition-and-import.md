# 0041: Lidarr Acquisition and Guarded Import

## Summary

Extend the `arr` toolset's acquisition, queue, and import tools to Lidarr: interactive release search by album and by artist and grab through release references; automatic album, artist, missing, and cutoff-unmet searches as jobs; queue resolution with all four delete flags sent explicitly; history and blocklist changes; and guarded manual import that treats an album, not a file, as the unit. Lidarr's import is the most dangerous upstream workflow this server has met: its scan echoes a default that deletes every existing file of the album, its validation endpoint ignores the track mapping it is sent, its import command re-validates nothing, and an import can switch which release of an album the library tracks and rewrite the files' tags. This change makes the replace flag explicitly false everywhere, proves the command imports exactly the tracks validation returned, and discloses every effect the application does not ask about. [Acquisition and Import](../specs/acquisition-and-import/) and [Activity Management](../specs/activity-management/) own the behavior.

**Spec:** [Acquisition and Import](../specs/acquisition-and-import/)
**Status:** draft
**Depends On:** 0036, 0039

## Motivation

The `media` toolset's `media_fix` and `media_search_again` ([0042](./0042-music-media-kinds.md)) replace a failed download, start an album search, and import a finished one, through the same adapters the `arr` toolset's queue, search, and import tools use. Those adapters have to be right for Lidarr, and the `arr` toolset is where their effects are planned and disclosed. Lidarr's acquisition and import differ from Sonarr's in ways that are invisible in the request and consequential in the result:

- **Search and grab.** `GET /release?albumId=` and `?artistId=` search an album or an artist's monitored albums; with neither, the route is an RSS fetch. Results carry no mapped album ids — only parsed names and a discography flag — and are cached for 30 minutes under the indexer and guid a grab sends back.
- **Commands.** `AlbumSearch` searches the albums it is given whether or not they are monitored; `ArtistSearch` searches an artist's monitored albums; `MissingAlbumSearch` and `CutoffUnmetAlbumSearch` search monitored albums only and, for the cutoff search, ignore an artist scope.
- **Queue.** A queue row is one album of a download; deleting a row acts on the whole download, every album it covers, and a replacement search after a blocklist may search the whole artist. `removeFromClient` defaults to true, as on Sonarr and Radarr.
- **Manual import.**
  - The scan's `replaceExistingFiles` defaults to true, which both excludes existing tracks from matching and, carried into the command, deletes every existing file of the album.
  - Reprocessing judges a whole album group — missing tracks, unmatched tracks, too distant a match — so one row on its own fails, and it ignores the `trackIds` it is sent, so a track mapping cannot be corrected through it. In Lidarr 3.1.6.5079, `ManualImportService.UpdateItems`, behind reprocessing, groups the rows it is sent by album id and identifies each group against the first row's artist, album, and release, and `ManualImportService.Execute` groups the command's files by album id too. A group is therefore an album, not a release or a scan: rows for one album from two inspections are judged together, and rows for one album that name two releases are judged against whichever release comes first.
  - The `ManualImport` command trusts the `trackIds` and release it is given and re-validates nothing; a track that already has a file is replaced even with `replaceExistingFiles: false`.
  - An import may switch the album's selected release to the one the files match, and, depending on the instance's settings, rewrite the files' audio tags.

## Requirements

### Testing Requirements

This change MUST satisfy the project's standing testing rules (see [Architecture — Testing Contract](../specs/architecture/#testing-contract)). CI enforces these as merge gates:

- Exported behavior MUST have automated tests at the narrowest practical level.
- Adapter behavior MUST be covered by sanitized, version-labelled fixtures that the application they name genuinely produces. A fixture this change needs MUST be captured with the repeatable capture procedure, never authored.
- MCP tools MUST have protocol-level stdio integration tests for schemas, results, errors, and stdout cleanliness, for each toolset.
- `arr` toolset mutations MUST have tests for direct apply, planned apply, stale plans, retries, partial failure, and redaction.
- Committed tests MUST NOT be focused, skipped, or dependent on live personal *arr instances.
- Build, type check, lint, tests, and package verification MUST pass in CI.

Skipping or weakening any of these rules to land the PR MUST be treated as a bug in the PR, not in the rule.

Additionally:

- The read routes this change parses — `release`, `manualimport`, and `indexerflag` — MUST each be captured once at 3.1.6.5079 from whatever the instance holds and registered, one fixture per route as [0039](./0039-lidarr-library-and-activity-reads.md)'s Fixtures approach describes: `release` with `--query artistId=` for an artist with several monitored albums, since an artist search returns single-album and discography releases alike, its `albumId` variant covered by a test asserting the request it sends over that body; `manualimport` with `--query downloadId=` of a completed download when the instance's queue holds one, and otherwise with `--query folder=` naming an artist's own folder, its other variant covered the same way and the PR saying which was captured; and `indexerflag` with no query. Both `manualimport` variants carry `replaceExistingFiles=false` and the adapter's `filterExistingFiles`, as every scan this server sends does. Every write — a grab, a command, a queue delete, a reprocess, an import — is asserted against a loopback stub and never sent to a live instance. A state no live instance holds is classified by unit tests over inline rows shaped like the captured records, and the PR lists each one.
- A test MUST prove `replaceExistingFiles: false` is sent explicitly on every manual-import scan, reprocess, and `ManualImport` command this server builds for Lidarr, and that no path can send `true` or omit it.
- A test MUST prove that execution refuses, sending no command, when the track ids or the release a fresh reprocess returns for an album group differ in any element from those the command would send, and when the selection omits a candidate of that group the scan returned.
- A test MUST prove that inspection presents one group per album with each candidate's release, marks a group whose candidates name two releases as mixed and not executable, and clears the mark once a reprocess corrects the group to one release.
- A test MUST prove that a selection combining candidates of one album from two separate inspections is reprocessed as one album group exactly as it will be sent, and executes only when that combined reprocess passes the equality guard; and that a selection whose rows for one album name two different releases is refused with nothing sent.
- A test MUST prove that every queue delete sends all four flags explicitly, as [REVIEW.md](../../REVIEW.md) requires, and that a plan for a queue row whose download covers several albums lists every album the delete acts on — including a download whose rows name different artists, found by the paged queue walk, and an apply refused as a stale plan when the walk finds the download's rows changed; that a walk cut short by the scan limit refuses the plan as `conflict` with nothing sent; that no queue-resolution plan reads `queue/details` scoped to one artist as the download's scope; and that a `mark_history_failed` plan lists every album the download's grabbed history names.
- A test MUST prove that a Lidarr candidate correction naming tracks is refused as `unsupported_capability` before any upstream request.
- The `arr` listing MUST be re-measured and its recorded ceiling moved as [0039](./0039-lidarr-library-and-activity-reads.md) states, and the `media` listing MUST be byte-identical.

### Functional requirements

[Acquisition and Import](../specs/acquisition-and-import/) owns release search, grab, automatic search, and manual import, and [Activity Management](../specs/activity-management/) owns queue resolution and history and blocklist changes, including the Lidarr requirements this change adds to each. Their scenarios are this change's acceptance criteria and are not restated here. What implementing them requires of this change:

- **Support lists extended deliberately.** `arr_release_search`, `arr_release_grab`, `arr_search_start`, `arr_queue_resolve`, `arr_activity_change`, `arr_import_inspect`, and `arr_import_execute` MUST name Lidarr in their written-out support lists for exactly the variants below.
- **Job tools.** This is one of the two changes that first start a Lidarr command. Whichever of [0040](./0040-lidarr-library-mutations.md) and [0041](./0041-lidarr-acquisition-and-import.md) lands first MUST extend the support lists of `arr_job_get` and `arr_job_cancel` to Lidarr, as [Activity Management — Commands and Jobs](../specs/activity-management/#commands-and-jobs) and [Tool Contracts — Job Projection](../specs/tool-contracts/#job-projection) require, with tests over a captured `command` body and the job contract's queued, running, terminal, failed, unknown, and not-cancellable outcomes; the other finds them extended. [0039](./0039-lidarr-library-and-activity-reads.md) deliberately leaves both unextended, since it starts no command.
- **Profile completed.** Each not-served member [0039](./0039-lidarr-library-and-activity-reads.md) left in Lidarr's profile for these operations MUST be replaced by Lidarr's builder: the search commands, the queue include flags already present, the manual-import row's record fields (`artistId`, `albumId`, `albumReleaseId`, `trackIds`), and the import command body.
- **Variants.** Release search gains `lidarr_album` (an album reference) and `lidarr_artist` (an artist reference). `arr_search_start` gains `lidarr_album` (bulk album references, to `AlbumSearch`) and `lidarr_artist` (one artist reference, to `ArtistSearch`), and its `missing` and `cutoff_unmet` targets accept `lidarr`. Every other existing variant is unchanged.
- **Monitored-only searches.** `MissingAlbumSearch` and `CutoffUnmetAlbumSearch` search monitored albums only, so `monitoredOnly: false` for Lidarr MUST be refused as `unsupported_capability` rather than ignored.
- **Album groups.** A Lidarr import candidate MUST carry the album and album release it maps to. Inspection MUST present candidates in one group per album, each naming its release, and MUST mark a group whose candidates name more than one release as mixed and not executable until a reprocess corrects it to one release. Reprocessing and execution MUST group a submission by album across the whole submission, whichever inspections its candidates came from, exactly as Lidarr does. A submission MUST be refused, with nothing sent, when rows of one album name different releases, and when it omits a candidate of that album that any inspection it draws on returned. The fresh reprocess before execution MUST be sent for each album's complete group exactly as the command will carry it, so the group Lidarr executes is the group it validated.

## Design

### Approach

- **Release search.** `lidarr_album` reads `release?albumId=`, `lidarr_artist` reads `release?artistId=`; neither variant can reach the unparameterized RSS form. Results are normalized as Sonarr's are, with the protocol mapped through Lidarr's profile, indexer flags named through `indexerflag`, and each result associated with the album or artist the search targeted and marked as a discography release where Lidarr says so, since the results themselves carry no mapped ids. Release references expire with Lidarr's 30-minute cache. A grab sends `{ guid, indexerId }` from the reference, as Sonarr's does.
- **Automatic search.** `lidarr_album` sends `AlbumSearch { albumIds }` and its plan discloses that unmonitored albums are searched too; `lidarr_artist` sends `ArtistSearch { artistId }` and discloses that only monitored albums are searched; `missing` sends `MissingAlbumSearch` and `cutoff_unmet` sends `CutoffUnmetAlbumSearch`, both library-wide, as the existing targets are.
- **Queue resolution.** The tracked and pending intents compile to Lidarr's queue routes with all four flags explicit, exactly as for Sonarr. Every plan for a tracked row establishes the download's complete scope: it walks the paged `queue` with `includeUnknownArtistItems=true`, page by page within the adapter's scan limit, collecting every row with the same download id whatever artist it names, since one download — a compilation or a split release — can carry rows for several artists, and Lidarr's queue route offers no download-id filter. A walk that reaches the scan limit before the queue ends cannot establish the scope, and the plan is refused as `conflict` — recoverable, proving no effect, with a message that the download's full extent could not be read within the bound — rather than disclosing a partial list. A complete walk's rows, by queue id, album, and artist, are the plan's read set, so an apply whose fresh walk finds any row added to or gone from the download is refused as a stale plan. The plan discloses every album and artist the delete removes and, where a replacement search is allowed, that the replacement may search each artist the download covers. `route_to_manual_import` hands the row's download to import inspection.
- **History and blocklist.** `mark_history_failed` and `remove_blocklist_record` compile to Lidarr's `history/failed/{id}` and `blocklist/{id}`, with the same disclosures as for Sonarr. Marking a history record failed acts on its whole download: Lidarr 3.1.6.5079's `FailedDownloadService.MarkAsFailed` gathers every grabbed history record with the record's download id and fails every album they name. So its plan reads the paged `history` with `downloadId` and the grabbed event type, within the scan limit, refuses as `conflict` when the walk is cut short, lists every album and artist that read names, and keeps them in its read set. Removing a blocklist record acts on that record alone.
- **Import inspection.** A queue reference scans `manualimport?downloadId=&replaceExistingFiles=false&filterExistingFiles=…`; a library context of an artist scans the artist's folder by the path the library record holds, never a caller path, since Lidarr refuses an artist id on its own. Candidates carry the artist, album, album release, and tracks they map to, quality, release group, audio tags reduced to the fields the candidate model already publishes, and structured rejections; Lidarr sends no languages or custom formats, and their absence is not an error. Candidates are grouped by album, the unit Lidarr reprocesses and executes, each candidate naming its own release; an album whose candidates name more than one release is reported as one group marked mixed, with each candidate's release shown, and is not executable until a reprocess corrects the group to one release.
- **Corrections.** A reprocess may correct a group's artist, album, or release, its quality, or its release group, and is always sent for the whole group with `replaceExistingFiles: false`. A correction naming tracks is refused as `unsupported_capability`, because Lidarr discards it.
- **Execution.** Immediately before sending, the server groups the selection by album across every inspection it came from, refuses an album whose rows name more than one release or that omits a candidate one of those inspections returned for it, and reprocesses each album's complete group exactly as the command will carry it, refuses on any blocking rejection, and refuses unless the track ids and release the reprocess returned for every row equal, element for element, those the command will carry. The `ManualImport` command is then built from those rows with `replaceExistingFiles: false` and `importMode` from the caller. The pre-send reprocess and comparison, the constant replace value, and the command builder live together in the import adapter as the only function that sends a Lidarr `ManualImport`, so every path that imports into Lidarr — this tool and [0042](./0042-music-media-kinds.md)'s `media_fix` — goes through the same guard. The plan discloses: that the album's selected release may switch to the imported release; that the application may rewrite the imported files' audio tags, according to its own settings; that any track the library already has a file for, by the library's own track records read in the plan, has that file replaced; and that the import may consume the source, as every tracked-download import does.

### Decisions

- **Decision:** `replaceExistingFiles` is a constant, `false`, never an input.
  - **Why:** `true` deletes every existing file of the album, not just the ones the import overlaps, and the application's own default and client both send it. The overlap a caller might want replaced is replaced anyway, and disclosed. Making the destructive value unreachable is the same rule [REVIEW.md](../../REVIEW.md) states for queue-delete flags, for the same reason.
  - **Alternatives considered:** An explicit input defaulting to false, rejected because no request the user made needs the destructive value and a plan disclosure is a weaker guard than an absent option.
- **Decision:** Execution compares the track ids and release a fresh reprocess returns with those the command sends, and refuses on any difference.
  - **Why:** Lidarr's reprocess ignores the mapping it is sent and its command trusts the mapping it is given, so neither guards the other. The comparison is the only point at which this server can know that what it validated is what will be imported.
  - **Alternatives considered:** Trusting the scan's mapping, rejected because the scan and the import can see different library states; re-scanning instead of reprocessing, rejected because a scan does not apply the group's corrections.
- **Decision:** The album group is the unit of inspection, correction, and execution.
  - **Why:** Lidarr judges an import by album — missing and unmatched tracks are properties of the group — and copies a group's rejection to every row. In Lidarr 3.1.6.5079, `ManualImportService.UpdateItems`, behind reprocessing, groups the rows it is sent by album id and identifies each group against the first row's artist, album, and release, and `ManualImportService.Execute` groups the command's files by album id too. Grouping by release or by scan would let two groups validated apart be executed as one album group nobody validated, or let a second release ride under the first's identification. A subset of a group is validated against a different group than the one imported.
  - **Alternatives considered:** Per-file execution with a warning, rejected because reprocessing one file of an album is refused upstream.
- **Decision:** Release switching is disclosed, not prevented, in the `arr` toolset; `disableReleaseSwitching` is never sent as `true`.
  - **Why:** Preventing a switch permanently sets the album to refuse any other release, a lasting change to a different setting than the import. Disclosing the switch lets the operator decide. The `media` toolset ([0042](./0042-music-media-kinds.md)) avoids the switch entirely by importing only into the album's selected release.
  - **Alternatives considered:** Sending `disableReleaseSwitching: true`, rejected for the lasting side effect.
- **Decision:** Tag rewriting is disclosed as possible rather than read from the instance's settings.
  - **Why:** The setting lives in `config/metadataprovider`, which no configuration domain observes, and adding a domain for one flag is out of scope. "May rewrite tags, according to the instance's settings" is true whatever the setting.
  - **Alternatives considered:** Observing the setting, recorded as an open question in [0039](./0039-lidarr-library-and-activity-reads.md).

### Non-Goals

- Track-mapping correction, which Lidarr cannot perform through its API.
- Any `media` toolset kind or published `media` byte, which belongs to [0042](./0042-music-media-kinds.md).
- Exposing `disableReleaseSwitching`, `replaceExistingFiles`, or any command name as an input.
- Any change to Sonarr, Radarr, or Prowlarr acquisition or import.

## Tasks

- [ ] Search, grab, and automatic search
  - [ ] Capture `release` once with `--query artistId=` and `indexerflag`, cover the `albumId` variant by request assertion, add the `lidarr_album` and `lidarr_artist` release-search variants and grab support, and add the `lidarr_album` and `lidarr_artist` search-start targets and Lidarr's `missing` and `cutoff_unmet`, refusing `monitoredOnly: false`
  - [ ] Test search normalization over the fixtures, the never-RSS rule, grab, each command body, disclosures, and the mutation matrix
- [ ] Queue, history, and blocklist changes
  - [ ] Extend queue resolution, `mark_history_failed`, and `remove_blocklist_record` to Lidarr with the four explicit flags, the complete-download scope walk with its bound refusal, and the multi-album, multi-artist disclosure, tested against a loopback stub through the mutation matrix
- [ ] Guarded manual import
  - [ ] Capture `manualimport` once, from a download id or else an artist folder as the Testing Requirements state, cover the other variant by request assertion, and extend inspection with one group per album, each candidate's release shown, the mixed-release mark, and the track-correction refusal
  - [ ] Extend execution with whole-album selection across inspections, the mixed-release refusal, the pre-send reprocess of each complete album group, the track-id and release equality guard, the explicit `replaceExistingFiles: false`, and the four disclosures, tested through the mutation matrix
  - [ ] Re-measure the `arr` listing and move its ceiling, and record the byte-identical `media` listing
  - [ ] Extend `arr_job_get` and `arr_job_cancel` to Lidarr, if [0040](./0040-lidarr-library-mutations.md) has not already, with their tests
- [x] Amend [Acquisition and Import](../specs/acquisition-and-import/) and [Activity Management](../specs/activity-management/) with their Lidarr requirements and changelog rows

## Open Questions

None. Each ambiguity was resolved with the safer reading and recorded under Decisions.

## References

- Spec: [Acquisition and Import](../specs/acquisition-and-import/)
- Spec: [Activity Management](../specs/activity-management/)
- Related changes: [0005-release-search-and-grab](./0005-release-search-and-grab.md), [0006-queue-resolution](./0006-queue-resolution.md), [0007-manual-import](./0007-manual-import.md), [0024-manual-import-request-shape](./0024-manual-import-request-shape.md), [0039-lidarr-library-and-activity-reads](./0039-lidarr-library-and-activity-reads.md), [0042-music-media-kinds](./0042-music-media-kinds.md)
