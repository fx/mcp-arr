# 0042: Music Media Kinds

## Summary

Serve music through the `media` toolset by declaring two kinds, `artist` and `album`, both served by Lidarr. A caller finds an artist or an album by name or by its MusicBrainz id, adds either — an artist with all its albums or only future ones, an album on its own without the rest of the artist's discography — asks how it is going, fixes a stuck download, searches again, and, where removal is enabled, removes it, with the same six tools and the same inputs it uses for movies and series. The album is the unit the music kinds count, search, and import by. The published `id` widens to admit a MusicBrainz id beside the integer ids the existing kinds keep, `resolution` is refused for a kind with no picture size, a metadata-profile setting joins each music kind's deployment defaults, and the listing cap is re-measured and raised once, with every byte the kinds add accounted for. [Media Toolset](../specs/media-toolset/) owns the behavior.

**Spec:** [Media Toolset](../specs/media-toolset/)
**Status:** draft
**Depends On:** 0037, 0039, 0040, 0041

## Motivation

The user has decided that music is served through the `media` toolset, the primary interface, kept as small and general as possible; that titles are added both by artist and by album; and that a caller can search by name and by MusicBrainz id. [0037](./0037-media-toolset-kind-profiles.md) made a kind a complete declaration and every tool decide from it, so a music kind is added by declaring it. [0039](./0039-lidarr-library-and-activity-reads.md) through [0041](./0041-lidarr-acquisition-and-import.md) give the declarations correct adapters to call. What remains are the decisions a kind's declaration carries that no existing kind needed:

- **Which kinds.** Lidarr adds by artist and by album, and the user wants both.
- **Identity.** A MusicBrainz id is a UUID string; the published `id` is a positive integer.
- **What counts.** A movie is its own unit and a series counts episodes. An artist has albums and an album has tracks, but monitoring, wanted state, searches, and queue rows are all per album.
- **Membership.** Lidarr holds a record, monitored or not, for every album its metadata profile admits for an artist in the library, so "in the library" cannot mean "has a record" for an album without making `media_add` of an album a no-op.
- **Quality.** Lidarr's quality profiles have no resolution.
- **Settings.** A new artist needs a metadata profile as well as a quality profile and root folder, and Lidarr always has at least two metadata profiles, one of them its reserved empty one.
- **The safe add.** An album add must not monitor the rest of the discography, and must not let Lidarr's first refresh unmonitor the album.
- **The degraded source.** Lidarr's metadata service fails for long periods; name search is affected far more than id lookup.
- **Bytes.** The listing has 134 bytes of headroom under its 12,000-byte cap, and two kinds, a wider `id`, and a monitoring input cost more than that.

## Requirements

### Testing Requirements

This change MUST satisfy the project's standing testing rules (see [Architecture — Testing Contract](../specs/architecture/#testing-contract)). CI enforces these as merge gates:

- Exported behavior MUST have automated tests at the narrowest practical level.
- Adapter behavior MUST be covered by sanitized, version-labelled fixtures that the application they name genuinely produces. A fixture this change needs MUST be captured with the repeatable capture procedure, never authored.
- MCP tools MUST have protocol-level stdio integration tests for schemas, results, errors, and stdout cleanliness, for each toolset.
- `media` toolset mutations MUST have tests for repeated and concurrent calls, partial failure, and redaction.
- Committed tests MUST NOT be focused, skipped, or dependent on live personal *arr instances.
- Build, type check, lint, tests, and package verification MUST pass in CI.

Skipping or weakening any of these rules to land the PR MUST be treated as a bug in the PR, not in the rule.

Additionally:

- The `media` listing MUST be measured over stdio with `media_remove` published, and the PR MUST record the measurement before and after and attribute every added byte to its source: the kind enumerations, the `id` inputs and outputs, the `albums` input, variant documentation, and descriptions. The ceiling in `test/media-stdio.test.ts` MUST be set to the measurement plus a margin smaller than the smallest single `media` tool definition, and MUST be at or under the cap [Minimal Footprint](../specs/media-toolset/#minimal-footprint) states.
- The forbidden-term scan in `test/media-stdio.test.ts` MUST add Lidarr and metadata profile to its written-out word list — MusicBrainz is the metadata source a caller may name an id by, as TMDB and TVDB are, and is not forbidden —, and the published-input test MUST add `albums` for `media_add`.
- The source scan [0036](./0036-media-application-profiles.md) adds and [0037](./0037-media-toolset-kind-profiles.md) extends MUST pass with no new allow-list entry: no `media` tool may compare applications or kinds to decide.
- The test [0037](./0037-media-toolset-kind-profiles.md) adds, that every input's published `kind` enumeration equals the kinds its variants accept, MUST pass for every tool, `media_remove` included.
- The test that derives each kind's settings variables MUST cover the six music variables, and every [Deployment Defaults](../specs/media-toolset/#deployment-defaults) rule for the metadata profile MUST be unit-tested without a network: configured, the only profile other than the reserved empty one, several, a configured name the instance lacks, and the album kind's reserved-profile default.
- Tests MUST prove the album add can neither monitor other albums of a new artist nor leave the added album unmonitored after the artist's first refresh, by asserting the request it sends against a loopback stub, and MUST prove an add of an album already in the library sends no write.
- A test MUST prove, on a loopback stub, that `media_remove` of an album with `delete_files: true` sends the track-file deletion before the unmonitoring; that when the deletion fails, wholly or in part, the album stays monitored, the call fails with the deletion's error or `partial_failure`, and a retry deletes the remaining files and then unmonitors it and reports `removed`; and that `media_add` of an album that creates its artist sends `monitor: "all"` with the singleton `albumsToMonitor` and never `monitor: "none"`.
- A test MUST prove, on a loopback stub, that a second `media_add` of another album of an artist whose record still carries `addOptions` — its first scan queued, started, or failed — fails with `conflict` and sends nothing, as does `media_add` of an unmonitored album record or `media_remove` of an album under such an artist, and that each proceeds once the artist record carries none.
- A test MUST prove that two successive `media_add` calls for distinct albums of one artist, the second made after the artist's record carries no `addOptions`, the first creating the artist with the album kind's defaults, add and monitor only the second album on the second call, resolve no default and read no album-kind variable for it — so a stale album-kind variable does not fail it — and send the existing artist unchanged, so the artist's folder, profiles, monitoring, and new-album monitoring are what the first call set.
- Tests MUST prove `media_fix` never chooses `import` for an album whose files map to a release other than its selected one, or to a track the library already has a file for, and never acts on a download whose rows cover an album outside the title being fixed.
- Tests MUST prove that `media_fix` sends no `ManualImport` command for Lidarr when the pre-send reprocess returns track ids or a release that differ in any element from those the command would carry, or omits a candidate of the album group, and reports the download `none`; and that every Lidarr scan, reprocess, and import it sends carries `replaceExistingFiles: false` and never `disableReleaseSwitching: true`, asserted against a loopback stub.
- Any fixture this change needs that [0039](./0039-lidarr-library-and-activity-reads.md) through [0041](./0041-lidarr-acquisition-and-import.md) did not record MUST be captured once per route, as 0039's Fixtures approach describes; a route read with another query is covered by a test asserting the request that query sends over the same body.
- A live sweep against a Lidarr 3.1.6.5079 instance MAY be run before merge, read-only apart from calls the PR describes, and its record MUST NOT name the instance or anything it holds.

### Functional requirements

[Media Toolset](../specs/media-toolset/) owns the behavior, including what this change adds to [Kinds](../specs/media-toolset/#kinds), [Media Identity](../specs/media-toolset/#media-identity), [Deployment Defaults](../specs/media-toolset/#deployment-defaults), [Resolution](../specs/media-toolset/#resolution), [Find](../specs/media-toolset/#find), [Add](../specs/media-toolset/#add), [Status](../specs/media-toolset/#status), [Fix](../specs/media-toolset/#fix), [Search Again](../specs/media-toolset/#search-again), [Remove](../specs/media-toolset/#remove), and [Minimal Footprint](../specs/media-toolset/#minimal-footprint). Its scenarios are this change's acceptance criteria and are not restated here. What implementing them requires of this change:

- **Two declarations.** `artist` and `album` MUST be added to the kind list in `src/config/media-kinds.ts` and declared in `kindRoutes` with every member [0037](./0037-media-toolset-kind-profiles.md) defines, and `downloadKindFor.lidarr` MUST become `album`, replacing the refusal [0039](./0039-lidarr-library-and-activity-reads.md) placed.
- **No tool learns the kinds.** Every difference the music kinds make MUST be carried by their declarations. Where a declaration member's type cannot express a music answer — `identity` admitting a string, `units` reading albums, a kind with no quality axis — the member's type MUST widen, and the existing kinds' entries MUST keep their answers.
- **Bytes paid once.** The published `id` MUST widen once, for every tool, rather than per kind; `kind` enumerations MUST list the four kinds in declaration order; and every description MUST name the toolset's subjects without growing by more than the words the new kinds need.

## Design

### Approach

- **Declarations.** Both kinds name Lidarr, Lidarr's lookups, and the words "artist" and "album".
  - `artist`: record the artist; lookup `artist/lookup`; identity its MusicBrainz artist id (`foreignArtistId`); units its albums, from `album?artistId=`, each monitored when it and the artist both are, released by release date, and having its file when every track of its selected release has one; label none; search command `AlbumSearch` over the units in scope; scope none; add options `albums: all | future`; quality axis none; settings quality profile, root folder, metadata profile; due dates its albums' release dates; record of a download its artist.
  - `album`: record the album; lookup `album/lookup`; identity its MusicBrainz release-group id (`foreignAlbumId`); units the album itself, with the same monitored, released, and has-its-file rules; label none; search command `AlbumSearch`; scope none; add options none; quality axis none; settings quality profile, root folder, metadata profile; due dates its release date; record of a download the album.
  - In the library: an artist is in the library when Lidarr holds its record; an album is in the library when Lidarr holds it monitored. Both answers come from the declaration, read by every tool that reports `in_library`.
- **Identity.** The published `id` input becomes a positive integer or a lowercase MusicBrainz UUID, and the output `id` an integer or a string. Which form a kind takes is cross-property, so the generated variant documentation names it per kind: `kind=artist: id (MusicBrainz id)`. Validation refuses a string id for `movie` and `series` and an integer for `artist` and `album`. The implementer chooses the cheapest published form that publishes exactly what validation admits, and the PR records the bytes of the form chosen.
- **Find.** `media_find` searches artists and albums by name through the two lookups, and, where the search text is a MusicBrainz UUID, asks the music kinds to look that id up through `lidarr:<id>`; the movie and series kinds search the same text by name, as they would any other. An album's `title` names its artist and the album — `<artist> – <album>` — so two albums of the same name can be told apart without another field; its `year` is its release year. An artist carries no year. A music kind whose lookup failed with `metadata_unavailable` is listed unavailable with that error, as any kind whose source failed is.
- **Add.**
  - An artist add resolves the three defaults and sends the artist add [0040](./0040-lidarr-library-mutations.md) builds, monitored, with `monitor: "all"` and `monitorNewItems: "all"` for `albums: "all"`, or `monitor: "future"` and `monitorNewItems: "new"` for `albums: "future"`, and search for missing albums on.
  - An album add whose artist is not in the library resolves the album kind's three defaults and sends the album add [0040](./0040-lidarr-library-mutations.md) builds, with the artist monitored, `monitor: "all"` beside only the added album in `albumsToMonitor` — which keeps the artist monitored, since Lidarr creates an artist unmonitored when `monitor` is `none`, and monitors no other album, since a non-empty list overrides `monitor` for album selection — `monitorNewItems: "none"`, and the album searched on add.
  - An album add whose artist is in the library and of which Lidarr holds no record — every album beyond the first of an artist an album add created, whose reserved empty metadata profile admits only the albums added to it — sends the album add [0040](./0040-lidarr-library-mutations.md) builds with the existing artist record unchanged, so the album is added monitored under the artist's own folder and profiles and searched on add, no default is resolved, and nothing about the artist changes.
  - An album add whose artist is in the library and whose album record is unmonitored sets the album monitored and starts `AlbumSearch` for it, consulting no default.
  - An album add of an album Lidarr holds monitored is `already_in_library` and sends nothing, as any add of a title in the library is. The `media` toolset therefore splits an album of a library artist three ways — no record: add under the artist; unmonitored record: monitor and search; monitored record: already in the library — where the `arr` toolset ([0040](./0040-lidarr-library-mutations.md)) splits it two ways — no record: add under the artist; any record: `conflict` pointing to `set_monitoring` — because a `media` add means "have this album" and an `arr` add means "create this record".
  - Both existing-artist paths that send a request pass [0040](./0040-lidarr-library-mutations.md)'s settled-artist guard first: they read the artist record and proceed only when it carries no `addOptions`, because Lidarr applies an added artist's monitoring options after its first scan and would otherwise unmonitor the album this call just added or monitored. An artist still carrying them fails the call with `conflict`, nothing sent, and the remediation to find the title again and retry; this is the case of two albums of a new artist added in quick succession, and the second call succeeds once the first add's scan has run.
  - In either existing-artist case that sends a request, if the artist itself is not monitored, the result warns that the application will not look for the album again on its own until the artist is.
  - `resolution` is refused with `invalid_input` for both kinds, as a value no variant admits, and the quality profile comes from the deployment default alone.
- **Status.** The overview reads Lidarr's queue, history, and calendar beside the other applications' when the music kinds are served; Lidarr's downloads are reported as `album` downloads with no `episodes` label. A title's counts are of its units: an artist's complete albums and its monitored, released, incomplete ones; an album's own one. Tracked states map as the existing ones do, with `downloadFailed` and `downloadFailedPending` as failed and `importFailed` as an import that needs a human.
- **Fix.** A download is claimed by its download id, as season packs are. A `replace` remedy uses the queue resolution [0041](./0041-lidarr-acquisition-and-import.md) builds, with all four flags explicit. An `import` remedy scans the download and requires every file importable without correction, every candidate mapped to one album of the title, that album's selected release, and tracks the library's own track records show no file for. Immediately before sending, it re-checks the track records, then reprocesses the whole album group exactly as it will import it and sends nothing unless the track ids and release the reprocess returned for every row equal, element for element, those the `ManualImport` command will carry — the guard [0041](./0041-lidarr-acquisition-and-import.md) builds, called through the same adapter function rather than reimplemented, because Lidarr's import command re-validates nothing. Every scan, reprocess, and command sends `replaceExistingFiles: false` as a constant, and no request sends `disableReleaseSwitching: true`. A guard that fails leaves the download untouched and reports it `none` with its reason. A download whose rows cover an album that is not the title's own, or, for an artist, not one of its albums, has the remedy `none`.
- **Search again.** Both kinds search their missing units — monitored, released, incomplete albums — with one `AlbumSearch` naming them, and start none when none is missing. It writes no monitoring, so it needs no settled-artist guard; for an artist whose add options are still pending, the monitored set it reads is the one the application currently holds, as for any search. `media_fix` likewise writes no monitoring.
- **Remove.** Removing an artist deletes its record through [0040](./0040-lidarr-library-mutations.md)'s artist deletion, with `addImportListExclusion: false` and `deleteFiles` from `delete_files`. That is one request, which removes the record and its files together or not at all, so it has no ordering to get wrong. Removing an album passes the same settled-artist guard, since a pending add of its artist would monitor the album again; then, when `delete_files` is true, it deletes the album's track files first, and only once that deletion has succeeded sets the album unmonitored. A deletion that fails, wholly or in part, leaves the album monitored and fails the call with the deletion's error, or `partial_failure` where some files were deleted, so the album is still in the library and a retry re-reads its remaining files, deletes them, and unmonitors it. It never deletes the album record, which Lidarr would re-create at the artist's next refresh.
- **Defaults.** `kindSettings` gives both music kinds `qualityProfile`, `rootFolder`, and `metadataProfile`, so the environment accepts `ARR_MCP_MEDIA_ARTIST_QUALITY_PROFILE`, `…_ARTIST_ROOT_FOLDER`, `…_ARTIST_METADATA_PROFILE`, and the same three for `ALBUM`, by the derivation [0037](./0037-media-toolset-kind-profiles.md) introduces. The metadata-profile rule is a function of the kind's declaration: the artist kind resolves configured, else the only profile other than Lidarr's reserved empty one, else `deployment_configuration`; the album kind resolves configured, else the reserved empty profile, which is what Lidarr's own client gives an artist created by an album add.
- **Errors.** A metadata-service failure, as [0039](./0039-lidarr-library-and-activity-reads.md) classifies it — a Lidarr 503 whose error body names the metadata service — reaches a caller as `metadata_unavailable`, whose remediation already names the id search; any other Lidarr 503 is `unexpected_response`, as it is in the `arr` toolset.

### Listing estimate

Measured against today's listing of 11,866 bytes, the parts the kinds change are, before any trimming:

| Part | Where it is published | Estimated bytes |
|---|---|---|
| Two more kinds in each `kind` enumeration | 6 inputs | about 110 |
| `id` input admitting a UUID | 5 inputs | about 300–450, by the form chosen |
| `id` output admitting a string | 9 result fields | about 100–350, by the form chosen |
| `albums` input for an artist add | `media_add` | about 60 |
| Variant documentation for the two kinds | `media_add`, `media_search_again`, and the `id` form | about 150 |
| Descriptions naming music | all six tools | about 100 |

That is about 0.8–1.2 KB, a listing of about 12.7–13.1 KB. The cap rises to 13,500 bytes.

### Decisions

- **Decision:** Refuse an existing-artist album add or an album removal with `conflict` while the artist's initial add options are pending, rather than wait.
  - **Why:** Lidarr clears an artist's `addOptions` only after its first scan has applied them, and applying them sets the monitoring of every album the artist has; a write before that is silently undone after this call reported success, which [Safety Without Plan and Apply](../specs/media-toolset/#safety-without-plan-and-apply) does not allow. `conflict` is the existing recoverable code for a current state that conflicts with the request, and a retry moments later succeeds. Waiting inside the call was rejected because the first scan can take minutes, or not come while the metadata service is failing.
  - **Alternatives considered:** Watching the artist's refresh command, rejected for the reasons [0040](./0040-lidarr-library-mutations.md) records; adding the second album to the pending `albumsToMonitor`, rejected because it writes the artist record and races the same scan.

- **Decision:** Two kinds, `artist` and `album`, rather than one.
  - **Why:** The user wants titles added both ways, and the two adds do different things: an artist add follows an artist, an album add wants one album. A single `music` kind would have to take an input saying which, which is a kind under another name. Two kinds keep each tool's input the pair it already is.
  - **Alternatives considered:** `album` alone, with artists implicit, rejected because it cannot follow an artist; `artist` alone, rejected because it cannot add one album; a `track` kind, rejected because Lidarr does not monitor, search, or download tracks.
- **Decision:** The album is the unit both music kinds count, search, and import by.
  - **Why:** It is the unit Lidarr monitors, lists as wanted, searches for, and queues. An album with some tracks missing is incomplete, as Lidarr's own wanted list treats it, and searching it again is what Lidarr's album search does.
  - **Alternatives considered:** Counting tracks, rejected because a caller cannot monitor or search one.
- **Decision:** An album is in the library when Lidarr holds it monitored, and removing it stops monitoring it.
  - **Why:** Lidarr keeps an unmonitored record for every album of an artist in the library that the metadata profile admits. If a record were membership, adding any album of a library artist would report `already_in_library` and do nothing, and removing one would be undone at the next refresh. "Wanted by the library" is what a caller means by in the library, and it is the state `media_add` and `media_remove` can change and keep changed.
  - **Alternatives considered:** Record existence, rejected for the reasons above; refusing `media_remove` for albums, rejected because it would make one kind's result unusable by another tool, which [Media Identity](../specs/media-toolset/#media-identity) forbids.
- **Decision:** Widen the published `id` once, to an integer or a MusicBrainz UUID, rather than make every id a string.
  - **Why:** Every caller holding an integer id keeps working, and the widening is the generality 0037 deferred to this change. A per-kind id property would cost more bytes and break "one pair identifies any title".
  - **Alternatives considered:** Strings for every kind, rejected as a breaking change for existing callers; Lidarr library ids instead of MusicBrainz ids, rejected because they do not survive a remove and re-add and do not exist before an add, which [Media Identity](../specs/media-toolset/#media-identity) requires.
- **Decision:** Refuse `resolution` for the music kinds, as [0037](./0037-media-toolset-kind-profiles.md#open-questions) recommended.
  - **Why:** Music quality has no picture size, and a kind-neutral quality vocabulary — lossless or lossy, a bitrate — is a new axis nobody has asked for. The deployment default chooses the profile, as it does for a movie or series add that names no resolution.
  - **Alternatives considered:** A `quality` input with music words, deferred until a caller needs it, recorded as an open question in the spec.
- **Decision:** A new `albums` input for an artist add, rather than reusing `episodes`.
  - **Why:** [0037](./0037-media-toolset-kind-profiles.md#open-questions) recommended that a kind declares its own monitoring option rather than renaming the series one; `episodes` on an artist would publish a word that means nothing for it.
  - **Alternatives considered:** No monitoring choice for artists, rejected because following an artist's future releases without its back catalogue is the commonest reason to add one.
- **Decision:** A stale album-kind variable fails only an album add that creates the album's artist.
  - **Why:** [Deployment Defaults](../specs/media-toolset/#deployment-defaults) fails an add on a stale variable so a setting the add would use is reported rather than silently bypassed. An album added under an artist already in the library uses the artist's own folder and profiles; the album-kind variables decide nothing it sends, so nothing is bypassed, and failing it would refuse a correct add over a setting it cannot use. This is the same reason an add of a title already in the library ignores the defaults today.
  - **Alternatives considered:** Reading and validating the album-kind variables on every album add, rejected because it would make a second album of an artist fail for a setting only the first album's add consulted, with nothing the caller can change.
- **Decision:** The album kind's metadata profile defaults to Lidarr's reserved empty profile.
  - **Why:** An artist created by an album add should hold the albums added to it, not a discography; the reserved profile is what Lidarr's own client uses for exactly this, and it keeps the artist's library from growing at every refresh. An operator who wants otherwise sets the variable.
  - **Alternatives considered:** The artist kind's rule, rejected because "the only profile other than the reserved one" is usually a full-discography profile.
- **Decision:** `media_fix` imports only into the album's selected release.
  - **Why:** The `arr` toolset discloses a release switch; the `media` toolset has no plan to disclose it in, so it avoids the switch rather than performing it unasked. For the same reason it inherits every guard the `arr` import has — the pre-send reprocess and equality check, and the constant non-destructive replace value — rather than trusting the scan it decided from: a remedy is only as safe as the request it finally sends.
  - **Alternatives considered:** Importing and warning, rejected because [Safety Without Plan and Apply](../specs/media-toolset/#safety-without-plan-and-apply) limits the toolset to effects that are additive or confined to a failing download.
- **Decision:** Raise the cap from 12,000 to 13,500 bytes.
  - **Why:** The cap was set for two kinds and is now asked to carry four and a wider identity; the estimate above exceeds the old cap however the descriptions are trimmed. 13,500 bytes is still about a quarter of the `arr` listing, and the test's ceiling, not the cap, remains the regression guard, set to the measurement plus less than one tool.
  - **Alternatives considered:** Holding 12,000 by cutting descriptions, rejected because it would cut the explanations the existing kinds' callers rely on to pay for kinds they may not use; a cap per kind, rejected as a formula nobody needs.

### Non-Goals

- A `track` kind, a quality choice for music, or any choice of release.
- Changing any answer the `movie` and `series` kinds give, or any input they accept.
- Any change to the `arr` toolset beyond what [0039](./0039-lidarr-library-and-activity-reads.md) through [0041](./0041-lidarr-acquisition-and-import.md) specify.

## Tasks

- [ ] Declare the music kinds and widen identity
  - [ ] Add `artist` and `album` to `src/config/media-kinds.ts` with their settings, and test the six derived variables and the metadata-profile rule
  - [ ] Declare both kinds in `kindRoutes`, set `downloadKindFor.lidarr` to `album`, widen the declaration members whose types need it, and unit-test each member over the Lidarr fixtures
  - [ ] Widen the published `id` and the `kind` enumerations, add `albums`, refuse `resolution` for the music kinds, generalize the descriptions, and measure and record the listing with every byte attributed
- [ ] Find and add
  - [ ] Serve `media_find` for both kinds by name and by MusicBrainz id — the id form tested by asserting the `lidarr:<id>` request it sends over the same captured lookup bodies, since [0039](./0039-lidarr-library-and-activity-reads.md) records one fixture per route — with the composed album title, and `media_add` for both, with the safe album add, the existing-artist album add over two successive adds of one artist's albums and the settled-artist guard refusing the second while the first's add options are pending, and the monitored-album path for an album Lidarr holds unmonitored, tested against fixtures and a loopback stub
- [ ] Status, fix, search again, and remove
  - [ ] Serve `media_status`, `media_fix`, `media_search_again`, and `media_remove` for both kinds, with the album unit, the selected-release and track-file guards, the pre-send reprocess and equality guard with the constant replace value, the cross-album refusal, album removal as unmonitoring behind the settled-artist guard, deleting files before unmonitoring and retrying cleanly after a failure between the two, tested for repeated and concurrent calls, partial failure, and redaction
  - [ ] Update `README.md`'s media section with the music kinds and their variables
- [x] Amend [Media Toolset](../specs/media-toolset/) with the music kinds and the new cap, with a changelog row

## Open Questions

None. Each was settled by the user's decisions or by the defaults [0037](./0037-media-toolset-kind-profiles.md#open-questions) recorded, and is recorded under Decisions. The spec keeps one open question of its own, a music quality choice, deferred until a caller asks for it.

## References

- Spec: [Media Toolset](../specs/media-toolset/)
- Spec: [Architecture — Media Application Generality](../specs/architecture/#media-application-generality)
- Related changes: [0031-media-toolset-library](./0031-media-toolset-library.md), [0032-media-toolset-activity](./0032-media-toolset-activity.md), [0037-media-toolset-kind-profiles](./0037-media-toolset-kind-profiles.md), [0039-lidarr-library-and-activity-reads](./0039-lidarr-library-and-activity-reads.md), [0040-lidarr-library-mutations](./0040-lidarr-library-mutations.md), [0041-lidarr-acquisition-and-import](./0041-lidarr-acquisition-and-import.md)
