# Library Management

## Overview

This specification defines observable library discovery, query, monitoring, metadata, file, and mutation behavior for Sonarr, Radarr, and Lidarr. Prowlarr has no media-library contract in this domain. Its requirements govern the `arr` toolset. The `media` toolset acts on the same upstream records under [Media Toolset](../media-toolset/) alone, and none of the requirements here binds a `media` tool.

## Background

Sonarr models series, seasons, episodes, and episode files. Radarr models movies, collections, and movie files. Lidarr models artists, albums (MusicBrainz release groups) with one selected release each, tracks, and track files, monitors only artists and albums, and names every record by a MusicBrainz id written as a UUID. Their APIs overlap but are not identical, so the MCP exposes normalized concepts with application-specific fields where needed.

Shared tool behavior is owned by [Tool Contracts](../tool-contracts/).

## Requirements

### Library Queries

- `arr_library_query` MUST support typed views for Sonarr series, seasons, episodes, episode files, missing episodes, cutoff-unmet episodes, and calendar entries.
- `arr_library_query` MUST support typed views for Radarr movies, collections, movie files, missing movies, cutoff-unmet movies, and calendar entries.
- `arr_library_query` MUST support typed views for Lidarr artists, an artist's albums, an album's tracks, an artist's or album's track files, missing albums, cutoff-unmet albums, and calendar entries.
- A view over a record's children, on a route that answers an unfiltered request with the whole library or refuses one, MUST always send the filter that bounds it: a Lidarr album read names an artist or albums, a track read names an album, and a track-file read names an artist or album. A top-level collection the application offers in no paged or filtered form, such as Lidarr's artists, is read whole and windowed by the server.
- Library queries MUST support application filtering, identifier filtering, monitored-state filtering, bounded pagination, and supported detail levels.
- A view unsupported by the selected application MUST return an unsupported-capability error.
- A calendar entry MUST be anchored to the date that placed it inside the requested window: where any of a record's candidate dates falls inside that window, the anchor MUST be one of them, and MUST be the earliest of them where several qualify.
- An entry the application returned none of whose candidate dates falls inside the requested window MUST be retained and anchored to its earliest candidate rather than discarded or left undated.
- Where a media record has several candidate dates, a calendar entry MUST identify which of them it was anchored to.

#### Scenario: Query missing media

- **GIVEN** Sonarr and Radarr are configured
- **WHEN** missing media is queried for both applications
- **THEN** bounded Sonarr episode results and Radarr movie results are returned with their application identity

#### Scenario: Read an artist's albums

- **GIVEN** Lidarr is configured
- **WHEN** a caller queries the albums of an artist reference
- **THEN** only that artist's albums are requested and returned, each with its MusicBrainz id, type, release date, and selected release, and no request for the whole album collection is sent

#### Scenario: Anchor a movie with several release dates

- **GIVEN** a Radarr movie whose cinema, digital, and physical release dates differ, and only its physical release falls inside the requested calendar window
- **WHEN** the calendar is queried for that window
- **THEN** the entry is anchored to the physical release date and names it as the anchor, rather than reporting a date outside the requested window

### Lookup and Add

- `arr_library_query` MUST support metadata lookup without adding the result.
- `arr_library_change` MUST support adding a Sonarr series or Radarr movie from a lookup result with explicit root, quality profile, monitoring, and application-specific options.
- `arr_library_change` MUST support adding a Lidarr artist, or one Lidarr album, from a lookup result with explicit root, quality profile, metadata profile, monitoring, and new-album monitoring.
- A Lidarr album add MUST leave that album, and an artist it adds, monitored after the application has applied its add options, MUST NOT monitor any other album an artist it adds already has, and MUST leave whether that artist monitors albums the metadata source reports later to the caller's explicit choice.
- A Lidarr album add of an album Lidarr holds no record of, whose artist is already in the library, MUST add the album under that artist and MUST NOT change the artist, and its plan MUST disclose that the add's root folder and profiles are not applied.
- A Lidarr album add of an album Lidarr already holds a record of, monitored or not, MUST be refused as `conflict` with a remediation pointing to setting its monitoring.
- Within one process, Lidarr artist adds, album adds, artist and album deletions, track-file deletions, renames, artist moves, and the writes the next requirement guards MUST run one at a time per artist, from the read that decides whether the artist exists until the write returns, so overlapping adds cannot each find a new artist absent and both create it.
- A write that adds an album under a Lidarr artist already in the library, sets an album's or artist's monitoring, or writes an artist record MUST first confirm the artist's record no longer carries the add options Lidarr applies after an added artist's first scan, MUST otherwise be refused as `conflict` with nothing written, and MUST keep that state in the plan's read set; an artist record it writes MUST NOT carry add options.
- A Lidarr lookup MUST answer by name and by MusicBrainz id, and each result MUST say whether it is an artist or an album.
- Add operations MUST detect existing library records and MUST NOT create duplicates silently.
- Search-on-add MUST be an explicit input rather than an implicit default.
- An add the application answers with a 409 MUST be reported as `conflict`, because the application's database refused the record.
  - For a series, movie, or artist, that proves the request added nothing: the error MUST say so and MUST say to check whether the title is already in the library, and the receipt MUST settle as `failed`. Metadata the application stores or refreshes for a title before it refuses the add is its own cache, not an effect of the request.
  - For a Lidarr album, it proves only that the request did not add the album: its artist may have been added first, and an import-list exclusion of either removed. The error MUST say so, MUST say to check the library before retrying, and MUST say to refresh the artist first where the library holds only the artist, because an artist added just before the conflict is not refreshed by that add and takes no album add until its next refresh; the receipt MUST settle as `outcome_unknown`, also where the artist was already in the library.
  - Every other failure of an add MUST keep its own error code, and MUST leave the outcome unknown unless that code proves the request had no effect.

#### Scenario: Add one album of a new artist

- **GIVEN** an album whose artist is not in the Lidarr library
- **WHEN** the caller applies an album add
- **THEN** the artist is added monitored with only that album monitored and, unless the caller chose otherwise, new albums unmonitored, and the plan disclosed the artist it adds and that any import-list exclusion of the album or artist is removed

#### Scenario: Add without automatic search

- **GIVEN** a lookup result is not already in the target library
- **WHEN** the caller applies an add intent with search-on-add disabled
- **THEN** the record is added without launching an acquisition search

#### Scenario: Add a title the application refuses with a conflict

- **GIVEN** the application answers a movie add with a 409
- **WHEN** the caller checks the library, finds the movie missing, and applies the same add again
- **THEN** the first add is reported as a `conflict` that added nothing, its receipt is `failed`, and the second add is sent

#### Scenario: Add an album the application refuses with a conflict

- **GIVEN** Lidarr answers an album add with a 409
- **WHEN** the caller applies the same add again
- **THEN** the first add is reported as a `conflict` that may have added the artist, its receipt is `outcome_unknown`, and the second is answered from that receipt with nothing sent

### Monitoring and Bulk Editing

- `arr_library_change` MUST support setting monitoring for Sonarr series, seasons, or episodes, for Radarr movies or collections, and for Lidarr artists or albums.
- Profile, root-folder, tag, series-type, minimum-availability, and other application-specific changes MUST be represented by typed fields.
- Bulk changes MUST report an outcome for each selected item and MUST NOT claim transactional behavior.
- When a library change of any intent had no effect, its receipt MUST settle as `failed`. A `failed` receipt MUST NOT answer a retry: an identical retry MUST be handled like any other apply, validated against current state and sending whatever writes the change still needs. A change had no effect when the application accepted none of its writes, at least one selected item failed, and no write's outcome is unknown; an item that already matched the requested state sends no write. A write whose outcome is unknown, such as one whose answer was lost, MUST leave the whole change's outcome unknown; otherwise a change with at least one accepted write MUST settle as succeeded with each item's own outcome. Repeating either MUST send nothing.

#### Scenario: Partial bulk monitoring update

- **GIVEN** a bulk request contains one valid and one stale media reference
- **WHEN** the change is applied
- **THEN** the valid item result and stale-item error are both returned

#### Scenario: Retry a change the application refused

- **GIVEN** the application refused every write of a monitoring change, and its receipt settled as `failed`
- **WHEN** the caller applies the same change again
- **THEN** the change is validated and applied like a first attempt rather than answered from the receipt

### Deletion Effects

- Deleting a library record MUST require an explicit choice about deleting physical media where the upstream API offers that choice.
- A deletion plan MUST distinguish database-record removal, physical file removal, import-list exclusion, and follow-on list behavior.
- The server MUST NOT default physical-file deletion to true.
- A Lidarr album deletion plan that does not add an import-list exclusion MUST disclose that the album returns at its artist's next refresh.
- Where a deletion asks for physical file deletion and the application deletes a record's files only after answering the request that removes the record, as Lidarr does for artists and albums, the plan, result, and receipt MUST report file deletion as requested and unconfirmed and MUST NOT report the files deleted; a deletion that does not ask for file deletion MUST report none requested.
- A plan MUST disclose every effect the application performs that its request does not name, including a move the application queues on every Lidarr artist edit.

#### Scenario: Remove a series but preserve files

- **GIVEN** a Sonarr series exists with episode files
- **WHEN** the caller applies deletion with physical-file deletion disabled
- **THEN** the requested record deletion is sent without requesting file deletion

### Media File Operations

- `arr_library_query` MUST support reading normalized episode-file, movie-file, and track-file metadata.
- `arr_library_change` MUST support typed metadata updates, deletion, rename preview, and rename execution for supported files.
- Physical file deletion and move/rename effects MUST be disclosed in plan results.
- Bulk file operations MUST reject application-incompatible or cross-parent combinations that upstream handlers cannot process safely.
- A Lidarr `delete_file` apply MUST claim the artist of the file's album. The claim read, plan, and apply MUST each select the file by id and accept only a single row with that id. An empty result or a 404 means the reference is stale.
- A Lidarr track-file deletion plan MUST disclose deletion from disk and observe the file id, album id, and exact path, including trailing spaces. A change to any of them MUST invalidate the plan. The server MUST refuse deletion of a file whose path is missing, blank, or unreadable.
- A Lidarr track-file deletion spanning albums MUST be refused in full, even when a file names its album but lacks a usable path.
- A file deletion MUST count and send each distinct deletion once. Its result and receipt MUST report deletion from disk only for items whose requests succeeded. A 409 response MUST be a recoverable `conflict` proving no effect. The receipt settles as [Monitoring and Bulk Editing](#monitoring-and-bulk-editing) requires of every library change.

#### Scenario: Preview rename

- **GIVEN** a media item has files eligible for rename
- **WHEN** rename is requested in plan mode
- **THEN** proposed old and new paths are returned without starting a rename command

### Application-Specific Extensions

- Sonarr results MAY include season numbers, episode numbers, absolute numbers, air dates, and series type.
- Radarr results MAY include collection identity, minimum availability, editions, credits, and alternative titles.
- Lidarr results MAY include MusicBrainz ids, artist type and disambiguation, album types, release dates, the selected release, medium and track numbers, durations, and the metadata profile.
- A metadata identifier MUST be published in the form its source writes it, an integer or a string, and a library reference MUST name the application's own library id.
- Application-specific fields MUST remain namespaced or discriminated so consumers can distinguish them from normalized shared fields.

#### Scenario: Preserve Sonarr episode identity

- **GIVEN** a Sonarr episode uses absolute numbering
- **WHEN** the episode is returned
- **THEN** its normalized identity retains both available aired and absolute numbering fields

## Design

### Architecture

A shared library service coordinates the Sonarr, Radarr, and Lidarr adapters, each described by its application profile. Normalized media references always include the application kind so overlapping numeric IDs cannot collide.

### Data Models

Core models include media summary, media detail, monitoring state, profile/root/tag references, file summary, wanted state, and calendar event. Sonarr, Radarr, and Lidarr extensions are discriminated by application.

### API Surface

Read behavior is exposed through `arr_library_query`; mutations are exposed through `arr_library_change`. Upstream series/movie/editor/file/rename endpoints and commands remain private.

### Business Logic

Queries use real server-side filters or bounded adapter-side filtering where the upstream API lacks paging. Mutations validate current media and dependent configuration immediately before apply.

## Constraints

- Prowlarr is outside this domain.
- Raw filesystem browsing is not exposed.
- Generic series/movie editor payloads are not accepted.

## Open Questions

None.

## References

- [Tool Contracts](../tool-contracts/)
- [Activity Management](../activity-management/)
- [Acquisition and Import](../acquisition-and-import/)

## Changelog

| Date | Change | Document |
|------|--------|----------|
| 2026-08-25 | Initial desired-state specification created | [0003-library-queries](../../changes/0003-library-queries.md) |
| 2026-08-25 | Library-mutation implementation planned | [0009-library-mutations](../../changes/0009-library-mutations.md) |
| 2026-08-26 | Calendar entries required to anchor inside the requested window and name their anchor | [0014-calendar-anchoring](../../changes/0014-calendar-anchoring.md) |
| 2026-08-27 | Earliest in-window candidate fixed as the anchor, and the out-of-window residual case defined | [0014-calendar-anchoring](../../changes/0014-calendar-anchoring.md) |
| 2026-11-07 | Requirements scoped to the `arr` toolset | [0031-media-toolset-library](../../changes/0031-media-toolset-library.md) |
| 2026-12-18 | Lidarr library views, lookup by name and MusicBrainz id, bounded album and track reads, string metadata ids, and track-file metadata added | [0039-lidarr-library-and-activity-reads](../../changes/0039-lidarr-library-and-activity-reads.md) |
| 2026-12-18 | Lidarr artist and album adds with a metadata profile, the album-stays-monitored rule, album adds under an existing artist that leave it unchanged, writes refused until an added artist's post-add actions have run, artist and album monitoring, album-refresh and queued-move disclosures, per-artist serialization including renames and track-file deletions, and single-album track-file deletion with exact path checks and per-file refusal reporting added | [0040-lidarr-library-mutations](../../changes/0040-lidarr-library-mutations.md) |
| 2026-12-25 | A library change of any intent that had no effect settles its receipt as `failed`, so an identical retry is applied afresh rather than answered from the receipt, as file deletions already did | [Tasks](../../tasks.md) |
| 2026-12-26 | An add answered with a 409 reported as `conflict`: a series, movie, or artist add settles as `failed`, an album add stays unknown because its artist may have been added | [Tasks](../../tasks.md) |
