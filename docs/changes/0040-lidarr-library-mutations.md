# 0040: Lidarr Library Mutations

## Summary

Extend `arr_library_change` to Lidarr: add an artist, or add one album, from a lookup reference with an explicit metadata profile; set monitoring on artists and albums; edit an artist's profiles, root folder, tags, and new-album monitoring; delete an artist or an album with explicit file and exclusion choices; delete track files; preview and run renames; and move an artist. The add is the consequential part. Lidarr applies an add's monitoring options only after its first refresh, so an add that asks for no albums and names none unmonitors everything, including the album it was asked to add; this change makes the safe payload the only one an album add can send. [Library Management](../specs/library-management/) owns the behavior.

**Spec:** [Library Management](../specs/library-management/)
**Status:** draft
**Depends On:** 0036, 0039

## Motivation

[0039](./0039-lidarr-library-and-activity-reads.md) lets a caller see a music library through the `arr` toolset and refuses every write to it. The `media` toolset's add and remove ([0042](./0042-music-media-kinds.md)) need adapter builders that are correct for Lidarr, and the `arr` toolset is where those builders are planned, disclosed, and tested against the plan-and-apply contract first.

Lidarr's library writes differ from Sonarr's in ways a caller cannot see and a wrong payload makes destructive:

- **Two add units.** `POST /artist` adds an artist and, through its `addOptions`, decides which of its albums are monitored. `POST /album` adds one album and adds its artist too when the artist is new. The user has decided music is added by both.
- **Monitoring applied late.** `addOptions.monitor` and `albumsToMonitor` are applied after the artist's first refresh, about ten seconds later. `monitor: "none"` with no `albumsToMonitor` unmonitors every album, the one just added included. A non-empty `albumsToMonitor` takes precedence over `monitor` for album selection, but `monitor` still decides the artist: `AddArtistService` sets a new artist unmonitored whenever `addOptions.monitor` is `none`, whatever `monitored` says, so `none` would leave the album monitored under an artist Lidarr never searches for.
- **A second profile.** Every artist carries a metadata profile that decides which album types and release statuses its library holds. An add without one fails.
- **Side effects the request does not name.** `POST /album` removes any import-list exclusion of that album and its artist. An artist `PUT` queues a move job on every edit. Deleting an album without an exclusion leaves it to return at the artist's next refresh. Deleting a track file always deletes it from disk.
- **File deletion after the answer.** In Lidarr 3.1.6.5079, `ArtistService.DeleteArtist` and `AlbumService.DeleteAlbum` delete the record and publish `ArtistsDeletedEvent` or `AlbumDeletedEvent`, and the request returns; `MediaFileDeletionService` deletes the files in its `IHandleAsync` handlers, which the event aggregator runs on a background task whose exceptions are only logged. The artist handler also stops without deleting anything, logging an error only, when the artist's folder is the folder of, or a parent of, another artist's. So a successful `DELETE` with `deleteFiles=true` confirms the record is gone and nothing about the files. Track-file deletion, `DELETE /trackfile/{id}` and `/trackfile/bulk`, is synchronous: `DeleteTrackFile` deletes the file before answering and answers 409 or 500 when it cannot.
- **Post-add actions applied after the first scan.** Lidarr 3.1.6.5079 stores an artist's add options on the artist record and applies them only after the artist's first scan: `ArtistScannedHandler`, on `ArtistScannedEvent` or `ArtistScanSkippedEvent`, calls `AlbumMonitoredService.SetAlbumMonitoredStatus`, which, when `albumsToMonitor` is non-empty, monitors exactly those albums and unmonitors every other album the artist has, and only then clears the options with `RemoveAddOptions`. `ArtistResource` publishes them as `addOptions`, and Lidarr's serializer omits a null member, so an artist record that carries `addOptions` is one whose post-add actions have not run, and one that carries none is settled. A write made in between — a second album added under the artist, an album monitored or unmonitored, or the artist record written back with the options it was read with — is undone or re-armed when they run, after the write has reported success.
- **Metadata re-fetched on add.** Lidarr re-reads the artist or album from its metadata service on every add, so an add fails when that service does. [0039](./0039-lidarr-library-and-activity-reads.md) reports such a failure as `metadata_unavailable` when Lidarr's 503 names its metadata service, and any other 503 as `unexpected_response`.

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

- No test or capture may write to a live instance. Request bodies are asserted against a loopback stub; any read-only route this change needs that [0039](./0039-lidarr-library-and-activity-reads.md) did not capture is captured at 3.1.6.5079 and registered, one fixture per route as 0039's Fixtures approach describes. The `rename` route is captured once, with `--query artistId=` for an artist whose files span more than one album; the album-scoped preview, `rename?artistId=&albumId=`, returns the same resource list and is covered by a test asserting the request it sends over that body.
- A test MUST prove that a second album add, or an album or artist monitoring change, or an artist edit, made while the artist created by an earlier add still carries `addOptions` — whether its `RefreshArtist` command is queued, started, or failed — is refused as `conflict` with nothing written, and that the same write proceeds once the stub's artist record carries none.
- A test MUST prove that two successive album adds of distinct albums of one artist, the first creating the artist and the second made after its record carries no `addOptions`, send for the second the existing artist record unchanged with no `addOptions`, add and monitor only the second album, and change nothing about the artist, and that its plan discloses that the add's root folder, profiles, and new-album monitoring are not applied.
- A test MUST prove that every album add that creates its artist sends `monitored: true`, `monitor: "all"`, and `albumsToMonitor` naming exactly that album, and sends the album monitored, whatever monitoring the caller chose for a new artist; that no album add sends `monitor: "none"`; and that an artist add whose caller chose `monitor: "none"` is planned and disclosed as adding an unmonitored artist.
- A test MUST prove that the plan, apply result, and receipt of an artist and of an album deletion with `deleteFiles: true` report file deletion as requested and unconfirmed and never as done, and that a track-file deletion reports its files deleted only after the request succeeded and reports the application's refusal otherwise.
- A test MUST prove that every deletion query sends `deleteFiles` and `addImportListExclusion` explicitly, `false` included, as [REVIEW.md](../../REVIEW.md) requires of queue-delete flags.
- A test MUST prove that every effect listed under Requirements below appears in the plan of the intent that causes it, and that a plan's read set observes every value its disclosure names.
- The `arr` listing MUST be re-measured and its recorded ceiling moved as [0039](./0039-lidarr-library-and-activity-reads.md) states, and the `media` listing MUST be byte-identical.

### Functional requirements

[Library Management — Lookup and Add](../specs/library-management/#lookup-and-add), [Monitoring and Bulk Editing](../specs/library-management/#monitoring-and-bulk-editing), [Deletion Effects](../specs/library-management/#deletion-effects), [Media File Operations](../specs/library-management/#media-file-operations), and [Application-Specific Extensions](../specs/library-management/#application-specific-extensions) own the behavior, including the Lidarr requirements this change adds to them. Their scenarios are this change's acceptance criteria and are not restated here. What implementing them requires of this change:

- **Support lists extended deliberately.** `add_media`, `set_monitoring`, `edit_media`, `delete_media`, `delete_file`, `rename`, and `move_media` MUST name Lidarr in their written-out support lists. `update_file_metadata` MUST NOT: Lidarr's track-file editor is not extended here, and a caller naming Lidarr for it is refused as `unsupported_capability`.
- **Job tools.** This is one of the two changes that first start a Lidarr command. Whichever of [0040](./0040-lidarr-library-mutations.md) and [0041](./0041-lidarr-acquisition-and-import.md) lands first MUST extend the support lists of `arr_job_get` and `arr_job_cancel` to Lidarr, as [Activity Management — Commands and Jobs](../specs/activity-management/#commands-and-jobs) and [Tool Contracts — Job Projection](../specs/tool-contracts/#job-projection) require, with tests over a captured `command` body and the job contract's queued, running, terminal, failed, unknown, and not-cancellable outcomes; the other finds them extended. [0039](./0039-lidarr-library-and-activity-reads.md) deliberately leaves both unextended, since it starts no command.
- **Profile completed for these intents.** Each not-served member [0039](./0039-lidarr-library-and-activity-reads.md) left in Lidarr's profile for an intent above MUST be replaced by Lidarr's builder, and no other.
- **Published variants.** The values Lidarr alone accepts — the `latest` and `first` monitoring selections, `monitorNewItems`, and the metadata-profile pointer — MUST be published on the existing intents and described in their generated variant documentation as accepted only for Lidarr, so the published schema admits nothing no variant accepts for some application, as [Tool Contracts — Stable Typed Surface](../specs/tool-contracts/#stable-typed-surface) requires.
- **Settled artists only.** Every write that adds an album under an artist already in the library, sets an album's monitoring, or writes an artist record — `add_media` for an album whose artist is in the library, `set_monitoring` on albums or artists, and `edit_media` — MUST first read the artist record and MUST proceed only when it carries no `addOptions`. An artist still carrying them MUST be refused as `conflict` — recoverable, proving no effect, with a static message that the application is still applying the artist's initial add and a remediation to retry shortly — with nothing written. The artist's `addOptions` state MUST be in the plan's read set, so a plan made while the artist was settled is re-checked at apply, and a plan made while it was not is refused rather than recorded. A write of the artist record MUST never send `addOptions`.
- **Plans disclose every effect.** A plan MUST disclose, for an artist add whose monitoring selection is `none`, that the artist is created unmonitored, and for an album add, the artist it also adds when the artist is new, with that artist's monitoring, or, when the artist is already in the library, that the add's root folder, profiles, and new-album monitoring are not applied and the artist is unchanged, and in both cases that any import-list exclusion of the album or its artist is removed; for any add, that the application re-reads metadata from its metadata service and the add fails if that service does; for an artist edit, the move job the application queues; for an album deletion without an exclusion, that the album returns at the artist's next refresh; for an artist or album deletion with `deleteFiles`, that the application deletes the files after answering, that this server cannot confirm it, and, for an artist, that the application skips it when the artist's folder is, or contains, another artist's; for a track-file deletion, that the file is deleted from disk.
- **No unconfirmed claim.** The apply result and receipt of an artist or album deletion with `deleteFiles` MUST report the record removed and file deletion as requested and unconfirmed, and MUST NOT report the files deleted on the strength of the request's success.

## Design

### Approach

- **Add.** `add_media` with a Lidarr lookup reference builds one of two payloads, decided by the reference's record kind:
  - An **artist** reference sends `POST /artist` with the lookup's `foreignArtistId` and name, the caller's quality profile, metadata profile, root folder, tags, and `monitored`, `monitorNewItems` as the caller chose, and `addOptions` of `{ monitor, albumsToMonitor: [], monitored, searchForMissingAlbums }` from the caller's monitoring selection and search-on-add. Because Lidarr creates the artist unmonitored whenever `monitor` is `none`, a plan for that selection discloses an unmonitored artist whatever `monitored` asked for.
  - An **album** reference sends `POST /album` with the album's `foreignAlbumId`, `monitored: true`, and `addOptions.searchForNewAlbum` from search-on-add, and nests the artist payload. When the artist is already in the library and Lidarr holds no record of the album — as for an artist an earlier album add created, whose metadata profile does not admit the album — the payload is the existing artist record exactly as read, with no `addOptions`; Lidarr finds the artist by its MusicBrainz id, adds the album under it, and leaves the artist's folder, profiles, monitoring, and `monitorNewItems` unchanged, so the add's own root folder, profiles, and new-album monitoring are not applied and the plan says so. When the artist is new, the caller's profiles and root folder, `monitored: true`, `monitorNewItems` as the caller chose (default `none`), and `addOptions` of `{ monitor: "all", albumsToMonitor: [<that album's id>], monitored: true, searchForMissingAlbums: false }`. In Lidarr 3.1.6.5079, `AddArtistService` sets a new artist unmonitored whenever `addOptions.monitor` is `none`, whatever `monitored` says, and `AlbumMonitoredService.SetAlbumMonitoredStatus` consults `monitor` only when `albumsToMonitor` is empty: a non-empty list monitors exactly its albums and unmonitors every other album of the artist, whatever `monitor` is. So `all` keeps the created artist monitored, and the singleton list keeps every other album unmonitored. Neither `monitor` nor the `albumsToMonitor` entry is a caller input.
  
  Before an album add whose artist is in the library is sent, the settled-artist guard above reads `artist/{id}`; an artist still carrying `addOptions` refuses the add as `conflict`.

  Duplicate detection reads the lookup's existing-record marker: an artist add of an artist in the library, and an album add of an album Lidarr already holds a record of, monitored or not, are refused as `conflict` as Sonarr and Radarr duplicates are, the album's remediation pointing to `set_monitoring`. An album add of an album with no record, whose artist is in the library, is not a duplicate and takes the existing-artist payload above. A 201 and a 202 are both success.
- **Monitoring.** Both forms of `set_monitoring` pass the settled-artist guard for every artist the selection touches, an unsettled one failing its items as `conflict` with the others' outcomes reported. `set_monitoring` on artists sends the artist's full record with `monitored` changed; on albums it sends `PUT album/monitor` with `{ albumIds, monitored }`, one request for the bulk selection, with per-item outcomes derived from a re-read.
- **Edit and move.** `edit_media` edits an artist's quality profile, metadata profile, root folder, tags, `monitored`, and `monitorNewItems` through `PUT /artist/{id}` with the complete current record, preserving every field it does not own, after the settled-artist guard, and never sending `addOptions`. `move_media` starts Lidarr's `MoveArtist` command, the entry Lidarr's profile gives the `move_record` workflow, as the existing move starts `MoveSeries` and `MoveMovie`; `rename_files` is `RenameFiles`.
- **Delete.** `delete_media` for an artist sends `DELETE /artist/{id}` and for an album `DELETE /album/{id}`, each with `deleteFiles` and `addImportListExclusion` sent explicitly; because Lidarr deletes those files after answering, the effect reported for them is a request, not an outcome. `delete_file` sends `DELETE /trackfile/{id}` or `DELETE /trackfile/bulk`, and refuses a bulk selection spanning albums, as a cross-parent combination.
- **Rename.** `rename` in plan mode reads `rename?artistId=` (with `albumId` when the selection names an album) and in apply runs `RenameFiles` with the previewed file ids, as Sonarr's rename does.
- **Monitor vocabulary.** Lidarr's monitor selections are `all`, `future`, `missing`, `existing`, `latest`, `first`, and `none`, and `monitorNewItems` takes `all`, `none`, or `new`; both are entries in Lidarr's profile.

### Decisions

- **Decision:** Guard every album-monitoring and artist-record write on the artist's `addOptions` being cleared, and refuse with `conflict` otherwise.
  - **Why:** Lidarr 3.1.6.5079 stores an artist's add options on the artist record and applies them only after the artist's first scan: `ArtistScannedHandler`, on `ArtistScannedEvent` or `ArtistScanSkippedEvent`, calls `AlbumMonitoredService.SetAlbumMonitoredStatus`, which, when `albumsToMonitor` is non-empty, monitors exactly those albums and unmonitors every other album the artist has, and only then clears the options with `RemoveAddOptions`. `ArtistResource` publishes them as `addOptions`, and Lidarr's serializer omits a null member, so an artist record that carries `addOptions` is one whose post-add actions have not run, and one that carries none is settled. Clearing the options is the last step of those actions, so their absence is the exact, source-backed mark that nothing pending can overwrite a write. The state is a property of current upstream state that conflicts with the request and resolves on its own, which is what `conflict` already means: recoverable, proving no effect, remedied by re-reading and retrying. A new code would describe the same thing.
  - **Alternatives considered:** Waiting on the artist's `RefreshArtist` command, rejected because the actions run in the scan handler, a refresh that fails leaves the options in place until a later scan, and a finished command proves neither; waiting inside the call until the options clear, rejected because the first scan can take minutes on a large discography or never come while the metadata service is failing, and a tool call should not hold that long; `unavailable_application`, rejected because the instance is healthy.

- **Decision:** An album add always names its album in `albumsToMonitor`, and the caller cannot change that.
  - **Why:** Anything else is the trap a "just this album" add falls into: the artist's first scan, seconds after the add reports success, unmonitors the album. The list is paired with `monitor: "all"` rather than `none`, because `none` makes Lidarr create the artist unmonitored, and a non-empty list overrides `monitor` for every album, so `all` monitors nothing beyond the list. A caller who wants other albums of the artist monitored asks for that with an artist add or a monitoring change, both of which say so.
  - **Alternatives considered:** Exposing `albumsToMonitor` as an input, rejected because the only safe value for an album add is the album itself, and a wider value is a different intent; sending `monitor: "missing"` instead, rejected because it monitors every album the artist lacks.
- **Decision:** New artists created by an album add default to `monitorNewItems: "none"`.
  - **Why:** An album add asks for one album. Monitoring albums the metadata service later reports for the artist would extend the request to a discography nobody asked for. A caller can choose otherwise, and the plan shows the choice.
  - **Alternatives considered:** Defaulting to the root folder's `defaultNewItemMonitorOption`, rejected because the root folder's default is set for whole-artist adds.
- **Decision:** The metadata profile is a required pointer on every Lidarr add, never defaulted by the `arr` toolset.
  - **Why:** The `arr` toolset's add takes every configuration choice explicitly, as it does quality profiles and root folders; defaults are the `media` toolset's job ([0042](./0042-music-media-kinds.md)).
  - **Alternatives considered:** Defaulting to the root folder's `defaultMetadataProfileId`, rejected for consistency with the explicit quality profile and root folder.
- **Decision:** Deleting an album is offered, with the refresh caveat disclosed, rather than refused.
  - **Why:** Deleting an album with its files, or with an exclusion so it stays gone, is a real operator task, and the effect a caller might not expect — the album returning at the next refresh without an exclusion — is disclosable. Refusing would leave the `arr` toolset unable to do something Lidarr's own client does.
  - **Alternatives considered:** Requiring the exclusion, rejected because it would silently stop the album from ever being re-added by an import list.
- **Decision:** Track-file metadata editing and retagging are not extended.
  - **Why:** Neither is needed by any request the user made, and retagging rewrites audio files in place, which deserves its own intent and disclosure if it is ever exposed.
  - **Alternatives considered:** Mapping retag onto `rename`, rejected because the two have different effects on the files.

### Non-Goals

- `update_file_metadata` and retagging for Lidarr.
- Automatic searches beyond search-on-add, release search and grab, queue resolution, and manual import, which belong to [0041](./0041-lidarr-acquisition-and-import.md).
- Any `media` toolset kind or published `media` byte, which belongs to [0042](./0042-music-media-kinds.md).
- Any change to Sonarr or Radarr mutations.

## Tasks

- [ ] Add artists and albums
  - [ ] Replace Lidarr's not-served add member with the artist and album payload builders, publish the Lidarr-only monitoring values, `monitorNewItems`, and the metadata-profile pointer with their variant documentation, and extend `add_media`'s support list
  - [ ] Test every payload against a loopback stub, the `albumsToMonitor` rule, the existing-artist album add over two successive adds of one artist's albums, duplicate refusal, `metadata_unavailable` on an add whose 503 names the metadata service and `unexpected_response` on any other 503, plan disclosure of the nested artist and the exclusion removal, and the plan/apply, stale-plan, retry, partial-failure, and redaction matrix
- [ ] Monitor, edit, move, and delete
  - [ ] Replace Lidarr's not-served monitoring, edit, move, deletion, track-file deletion, and rename members with builders, extend the six intents' support lists, and capture `rename` once with `--query artistId=`, and any other read-only route the plans read that is not yet recorded, one fixture per route
  - [ ] Test the settled-artist guard on a loopback stub for `add_media` of an album under an existing artist, `set_monitoring` on albums and on artists, and `edit_media`: serving the artist record with `addOptions` present — with its `RefreshArtist` command queued, started, or already failed — refuses as `conflict` and writes nothing; serving it without `addOptions` — even with a refresh command still running — proceeds; a plan made settled and applied after the stub re-arms the options is refused at apply; and no artist write carries `addOptions`. The pending state is an unobserved state served as a captured `artist` record with `addOptions` added inline, and the PR lists it
  - [ ] Test each intent's request and disclosure — explicit deletion flags, file deletion reported as requested and unconfirmed for artist and album deletions, the album-refresh caveat, the queued move on edit, on-disk track-file deletion, cross-album bulk refusal — through the same matrix
  - [ ] Re-measure the `arr` listing and move its ceiling, and record the byte-identical `media` listing
  - [ ] Extend `arr_job_get` and `arr_job_cancel` to Lidarr, if [0041](./0041-lidarr-acquisition-and-import.md) has not already, with their tests
- [x] Amend [Library Management](../specs/library-management/) with its Lidarr requirements and a changelog row

## Open Questions

None. Each ambiguity was resolved with the safer reading and recorded under Decisions.

## References

- Spec: [Library Management](../specs/library-management/)
- Spec: [Tool Contracts — Plan and Apply](../specs/tool-contracts/#plan-and-apply)
- Related changes: [0009-library-mutations](./0009-library-mutations.md), [0039-lidarr-library-and-activity-reads](./0039-lidarr-library-and-activity-reads.md), [0041-lidarr-acquisition-and-import](./0041-lidarr-acquisition-and-import.md), [0042-music-media-kinds](./0042-music-media-kinds.md)
