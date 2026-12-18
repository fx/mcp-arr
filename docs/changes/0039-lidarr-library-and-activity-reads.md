# 0039: Lidarr Library and Activity Reads

## Summary

Make Lidarr the third media application of the `arr` toolset, read-only. Lidarr 3.1.6.5079 becomes a supported application on API v1, configured by `LIDARR_URL` and `LIDARR_API_KEY`, with its minimum-version fixtures captured live through the sanitizing capture. It joins the media application set [0036](./0036-media-application-profiles.md) declares, with a profile that describes a three-level record (artist, album, track), string metadata identifiers, its activity routes, and its error for a failing metadata source. The `arr` toolset gains the music library views, serves queue, history, blocklist, health, command, and disk-space reads for Lidarr, and observes its configuration including the new metadata-profile domain. Nothing here writes to a Lidarr instance or starts or cancels a Lidarr job: library mutations, and the job tools for the commands they start, are [0040](./0040-lidarr-library-mutations.md), and search, grab, queue resolution, and import are [0041](./0041-lidarr-acquisition-and-import.md). [Library Management](../specs/library-management/) owns the views; [Architecture](../specs/architecture/), [Activity Management](../specs/activity-management/), [Configuration Reconciliation](../specs/configuration-reconciliation/), and [Tool Contracts](../specs/tool-contracts/) own the rest.

**Spec:** [Library Management](../specs/library-management/)
**Status:** complete
**Depends On:** 0036, 0037, 0038

## Motivation

The user has decided that music is served, through the `media` toolset as its primary interface, by Lidarr. The `media` toolset sits on the same adapters as the `arr` toolset, so Lidarr has to exist in the arr layer first: as a configured application with a recorded minimum, as a member of the media application set with a complete profile, and as adapters that read its library and activity. Reads come first because every later Lidarr change — mutations, acquisition, import, and the music kinds — decides from what these reads return, and because they carry most of the fixtures `test/applications.test.ts` requires before a descriptor can exist at all.

Lidarr is close to Sonarr in its API and far from it in its model, and the differences decide the design:

- **A deeper record.** An artist holds albums (MusicBrainz release groups); an album holds releases of which exactly one is selected; a release holds media and tracks; a track file may span tracks. Monitoring exists at the artist and album levels only. The profile [0036](./0036-media-application-profiles.md) introduces names a record and whether it has children; Lidarr needs a record with two levels beneath it.
- **Text identifiers.** Every metadata id is a MusicBrainz UUID, where the arr layer assumes an integer TVDB or TMDB id in its model, lookups, and references.
- **Unbounded reads.** `GET /album` with no filter returns every album of the library with every release, hundreds of kilobytes even for a modest library, `GET /track` with no filter is refused, and the artist route is not paged. In 3.1.6.5079, `history/artist` and `history/since` are unpaged — the first returns every per-track event of an artist — while the paged `history` route accepts `artistIds` and `albumId`; and `queue/details` is unpaged and answers the whole queue when it names neither `artistId` nor `albumIds`, while the paged `queue` accepts `includeUnknownArtistItems`. The child views — albums, tracks, track files — must always send the filter that bounds their read, every view must read a paged route wherever one serves the same filter, and a top-level collection with no paged or filtered form — `artist`, and the configuration's `importlistexclusion` — is read whole and windowed adapter-side, as the existing unpaged routes are.
- **An open protocol set.** Lidarr serializes a protocol as `UsenetDownloadProtocol` or `TorrentDownloadProtocol`, not as the words its OpenAPI document claims, and plug-ins add protocols of their own.
- **Different states and events.** Its tracked states add `downloadFailed`, `downloadFailedPending`, and `importFailed`; its history events are about tracks and albums.
- **A failing dependency.** Lidarr's lookups, adds, and refreshes depend on a metadata service that has been degraded for long periods. Lidarr reports that as HTTP 503 with an error body whose message names its metadata service, `LidarrAPI`, and whose description is an exception trace. Today that is an `unexpected_response`, which tells a caller nothing it can act on.
- **Configuration it alone has.** Metadata profiles decide which album types and release statuses an artist's library holds, and import-list exclusions are an unpaged list of artists and albums.

## Requirements

### Testing Requirements

This change MUST satisfy the project's standing testing rules (see [Architecture — Testing Contract](../specs/architecture/#testing-contract)). CI enforces these as merge gates:

- Exported behavior MUST have automated tests at the narrowest practical level.
- Adapter behavior MUST be covered by sanitized, version-labelled fixtures that the application they name genuinely produces. A fixture this change needs MUST be captured with the repeatable capture procedure, never authored.
- A recorded fixture MUST NOT carry what identifies the library it was captured from or the services behind it, and every capture MUST hold every fact in its neutral form and carry the capture's provenance mark.
- MCP tools MUST have protocol-level stdio integration tests for schemas, results, errors, and stdout cleanliness, for each toolset.
- Committed tests MUST NOT be focused, skipped, or dependent on live personal *arr instances.
- Build, type check, lint, tests, and package verification MUST pass in CI.

Skipping or weakening any of these rules to land the PR MUST be treated as a bug in the PR, not in the rule.

Additionally:

- Every Lidarr fixture MUST be captured from an instance reporting 3.1.6.5079, through `scripts/capture-fixture.mjs` and the vocabulary [0038](./0038-music-fixture-vocabulary.md) adds, and recorded as that minimum's fixture. Captures are reads only: no state may be induced on the instance to obtain a body. A state no live instance holds at capture time — a failed download, a pending release, an import-failed row — is classified by unit tests over inline rows shaped like the captured route's records, and the PR lists each such state, as [0032](./0032-media-toolset-activity.md) did.
- The PR description and every committed file MUST be free of the capture instance's address, its API key, and anything naming the library it holds. The capture's screens enforce this for fixtures; the author checks it for prose.
- At most one fixture MUST exist per route. A route read with more than one query MUST be captured once, from the variant the Fixtures table under Design names, and each other variant MUST be covered by a test that asserts the request that variant sends while serving the same captured body.
- `test/applications.test.ts` MUST hold the Lidarr descriptor to the minimum-version fixture tuples, as it does for the other applications, and to membership of the declared media application set.
- The `arr` listing MUST be re-measured over stdio and the ceiling in `test/tool-stdio.test.ts` raised to the new measurement plus a margin smaller than the smallest single `arr` tool's published payload schema, with the comment above it restating both numbers. The ceiling MUST NOT be raised by more than this change's measured growth plus that margin.
- The `media` listing MUST be byte-identical to the previous commit's, with `media_remove` published, and the PR MUST record the diff: Lidarr is described below the `media` toolset, not served by it, until [0042](./0042-music-media-kinds.md).
- Every existing Sonarr, Radarr, and Prowlarr test MUST pass with its assertions unchanged.
- Tests MUST prove each child view sends the filter that bounds its read — an album read always names an artist or album ids, a track read always names an album, a track-file read always names an artist or album, an artist-scoped or album-scoped history read goes to the paged `history` route with `artistIds` or `albumId` and a page bound, and a queue-detail read always names an artist or albums or goes to the paged `queue` — and that `history/artist`, `history/since`, an unscoped `queue/details`, or any other request the route would answer unbounded is never sent; and that the `artists` view reads the unpaged `artist` collection once and windows it adapter-side, as the existing unpaged routes are.
- Tests MUST prove that a Lidarr 503 whose error body's `message` names `LidarrAPI` is reported as `metadata_unavailable` without its body, trace, or message; that a Lidarr 503 whose body does not — no body, a body that is not JSON, or a message that does not name `LidarrAPI` — is reported as `unexpected_response`, as every 503 is today; that a 503 from Sonarr or Radarr is reported exactly as it is today; and that the new code's remediation and recoverability are those [Tool Contracts — Error Contract](../specs/tool-contracts/#error-contract) states.
- Tests MUST prove that a protocol word outside Lidarr's two built-ins is reported as `unknown` and never refused or echoed.

### Functional requirements

The specifications own the behavior, and their scenarios are this change's acceptance criteria and are not restated here:

- [Architecture — Environment-Only Instance Configuration](../specs/architecture/#environment-only-instance-configuration), [Version Compatibility](../specs/architecture/#version-compatibility), and [Media Application Generality](../specs/architecture/#media-application-generality), for the Lidarr variables, its minimum, and its membership of the media application set;
- [Library Management — Library Queries](../specs/library-management/#library-queries), [Lookup and Add](../specs/library-management/#lookup-and-add) for lookup only, and [Application-Specific Extensions](../specs/library-management/#application-specific-extensions);
- [Activity Management — Activity Queries](../specs/activity-management/#activity-queries) and [History and Blocklist](../specs/activity-management/#history-and-blocklist) for the read requirements, including the command-activity view;
- [Configuration Reconciliation — Observe Configuration](../specs/configuration-reconciliation/#observe-configuration);
- [Tool Contracts — Capabilities](../specs/tool-contracts/#capabilities) and [Error Contract](../specs/tool-contracts/#error-contract), including the `metadata_unavailable` code.

What implementing them requires of this change:

- **Declared and described.** `lidarr` MUST be added to `applicationIds` and to the media application set with a descriptor of API v1 and minimum 3.1.6.5079, in the same commit series as its minimum-version fixtures, and its profile MUST be written in full. Where a profile member serves an operation this change does not extend to Lidarr — an add payload, a deletion query, a move, a manual-import row — Lidarr's entry MUST state that it is not served, in a form the profile's type admits and that refuses as `unsupported_capability`, rather than borrow another application's. [0040](./0040-lidarr-library-mutations.md) and [0041](./0041-lidarr-acquisition-and-import.md) replace each such entry.
- **Support lists extended deliberately.** Each read operation this change serves for Lidarr MUST name `lidarr` in its written-out support list; every mutation, search, grab, queue-resolution, and import operation, and `arr_job_get` and `arr_job_cancel`, MUST NOT, so a caller naming Lidarr for one is refused as `unsupported_capability` as [Architecture — Media Application Generality](../specs/architecture/#media-application-generality) requires.
- **No `media` change.** `src/tools/media/` MUST NOT change beyond what the profile's new member types require to compile; `downloadKindFor` and the kind declarations [0037](./0037-media-toolset-kind-profiles.md) introduces are keyed by the media application set, so declaring `lidarr` fails their compilation until a kind is placed. This change MUST place Lidarr in `downloadKindFor` only as refused — a value the table's type admits meaning "no kind serves this application" — and MUST NOT declare a kind. [0042](./0042-music-media-kinds.md) replaces it.
- **Metadata identifiers are text.** The library model's metadata identifier MUST admit a string for Lidarr records and lookup results, and every reference minted for a Lidarr record MUST carry the library id the application assigned, not the MusicBrainz id, as Sonarr and Radarr references do.
- **Metadata-source failure.** Lidarr's profile MUST name the upstream condition that means its metadata service failed — a 503 whose JSON error body has a `message` naming `LidarrAPI`, as every metadata-service exception Lidarr 3.1.6.5079 raises does — so the upstream error boundary reports exactly that as `metadata_unavailable`, for Lidarr only. Every other Lidarr 503 MUST keep the code the boundary gives a 503 today, `unexpected_response`. The body MUST be read only to classify the response, and no part of it may reach a result or a diagnostic.

## Design

### Approach

- **Descriptor and environment.** Add `describe("lidarr", "v1", "3.1.6.5079")` to `src/applications.ts`, `lidarr` to `applicationIds`, and `"lidarr"` to `mediaApplicationIds`. `LIDARR_URL` and `LIDARR_API_KEY` follow from the descriptor; add them to `test/support/spawned-stdio.ts`, `scripts/verify-package.mjs`'s filter, and the README's configuration section. Approve the minimum's routes in `scripts/fixture-contract.mjs` as a new per-application record with `apiVersion: "v1"` and `minimum: "3.1.6.5079"`.
- **Fixtures.** Capture, at 3.1.6.5079, one fixture per route this change reads, as [Architecture — Testing Contract](../specs/architecture/#testing-contract) allows one per application, version, and route. `scripts/capture-fixture.mjs` takes the route as `--route` and each query parameter as a repeatable `--query name=value`; the fixture's file name and endpoint are derived from the route alone, and the query is neither recorded nor named in any committed file, since a lookup term or a folder could name the library. Approve each route, without its query, in the Lidarr record in `scripts/fixture-contract.mjs`, and register each in `test/fixture-contract.test.ts`. A route whose record shape an adapter maps is captured while the instance holds at least one such record. Where the adapter sends one route with more than one query, every variant returns the same resource list, so the route is captured once, from the variant the table names because it exercises the richest shape, and every other variant is covered by a test that asserts the path and query that variant sends, on a loopback stub serving the same captured body through `fixtureBody(application, route)`:

  | Route | Captured with | Other variants the adapter sends, covered by request assertions |
  |---|---|---|
  | `system/status`, `artist`, `queue/status`, `health`, `command`, `diskspace` | no query | — |
  | `album` | `artistId` of an artist with several albums | `albumIds` |
  | `track` | `albumId` of an album with several media or tracks | — |
  | `trackfile` | `artistId` of an artist with files in more than one album | `albumId` |
  | `wanted/missing`, `wanted/cutoff`, `blocklist` | the paging and include flags the adapter sends | — |
  | `history` | the paging and include flags the adapter sends, with `artistIds` of an artist with history | no artist filter; `albumId` |
  | `calendar` | a window holding at least one album release, within the view's maximum window | — |
  | `artist/lookup` | `term` set to a name whose results include an artist in the library and one that is not | `term` set to `lidarr:<id>` |
  | `album/lookup` | `term` set to a name whose results include an album in the library and one that is not | `term` set to `lidarr:<id>` |
  | `queue` | the paging and include flags the adapter sends, with `includeUnknownArtistItems` | — |
  | `queue/details` | `artistId` of an artist with a queued download | `albumIds` |
  | configuration routes in the domain table below | no query | — |
- **Profile.** Lidarr's `MediaApplicationProfile`:
  - Record `artist` at route `artist`; children as an ordered list of levels rather than one optional child — `album` (route `album`, filtered by `artistId` or `albumIds`) and beneath it `track` (route `track`, filtered by `albumId`) — with the album as the level monitoring and wanted state live at; file kind `track_file` at route `trackfile`. The two-level profile shape [0036](./0036-media-application-profiles.md) introduces becomes a list of levels, with Sonarr's `[episode]` and Radarr's `[]` expressing today's facts unchanged.
  - Lookup: `artist/lookup` and `album/lookup`, term prefix `lidarr:`, metadata identifier fields `foreignArtistId` and `foreignAlbumId`, typed as strings.
  - Association fields: a queue row files under `artistId` and `albumId`; a history row under `artistId`, `albumId`, and `trackId`; a blocklist row under `artistId` and `albumIds`.
  - Activity view: queue include flags `includeArtist` and `includeAlbum`; media-scoped history on the paged `history` route with `artistIds` — every artist the query names, in one request — or `albumId` for one album, always with the query's page bound, never `history/artist` or `history/since`; focused queue detail on `queue/details` always with `artistId` or `albumIds`, and a row that names no artist found on the paged `queue` with `includeUnknownArtistItems` rather than an unscoped `queue/details`; the calendar always within the view's bounded window; no media filter on the blocklist, which Lidarr does not offer.
  - Commands, monitor selections, and mutation builders: not served, as above.
  - Protocol words: `UsenetDownloadProtocol` to `usenet`, `TorrentDownloadProtocol` to `torrent`, anything else to `unknown`.
  - Metadata-source failure: a 503 response whose JSON error body has a `message` containing `LidarrAPI`, the name every metadata-service exception message in Lidarr 3.1.6.5079's metadata proxy carries; the qualifying messages are listed from that source in a comment beside the entry.
- **Library views.** Add `artists`, `albums` (requires an artist reference; optional monitored filter), `tracks` (requires an album reference; returns the selected release's tracks), `track_files` (requires an artist reference; optional album reference), `missing_albums`, and `cutoff_unmet_albums` to `arr_library_query`, and extend `calendar` and `lookup` to Lidarr. `artists` reads the unpaged `artist` route and windows it adapter-side, as the existing unpaged routes are. `lookup` reads `artist/lookup` and `album/lookup` for the term and returns both, each result discriminated by its record kind and carrying its MusicBrainz id. Calendar entries are albums anchored on their release date. Lidarr results carry namespaced extensions: an artist's MusicBrainz id, type, disambiguation, `monitorNewItems`, and metadata-profile pointer; an album's MusicBrainz id, type and secondary types, release date, selected release (its MusicBrainz id, track and medium counts), and file statistics; a track's medium and track numbers, duration, and whether it has a file; a track file's quality, size, and the tracks it holds.
- **Activity.** Serve `queue_status`, `queue`, `queue_details`, `history`, `blocklist`, `health`, `commands`, and `disk_space` for Lidarr through the profile's activity view. Tracked states and history event types are normalized from Lidarr's own words, listed in the activity model beside Sonarr's and Radarr's. A media filter on the blocklist for Lidarr is refused as `unsupported_capability`.
- **Configuration.** Add the `metadata_profiles` domain to the observe schema and the domain table, profile family, served by Lidarr alone. Lidarr's routes:

  | Domain | Route |
  |---|---|
  | `indexers` | `indexer` |
  | `download_clients` | `downloadclient` |
  | `notifications` | `notification` |
  | `import_lists` | `importlist` |
  | `metadata` | `metadata` |
  | `quality_profiles` | `qualityprofile` |
  | `metadata_profiles` | `metadataprofile` |
  | `custom_formats` | `customformat` |
  | `release_profiles` | `releaseprofile` |
  | `delay_profiles` | `delayprofile` |
  | `tags` | `tag` |
  | `root_folders` | `rootfolder` |
  | `remote_path_mappings` | `remotepathmapping` |
  | `import_list_exclusions` | `importlistexclusion` |

  `import_list_exclusions` is not listed among the upstream-paged domains for Lidarr, so its window is applied adapter-side, as the domain table already supports. A root folder's default quality profile, metadata profile, and monitoring choices are published as pointers and words through the allowlist.
- **Errors.** Add `metadata_unavailable` to `toolErrorCodes` and its policy to `src/tools/errors.ts`: recoverable, a static remediation saying the application's metadata source is failing and to retry later or look a title up by its MusicBrainz id, which Lidarr can answer from its own library, and not proving no effect. Add the upstream kind it maps from and have the upstream boundary choose it from the answering application's profile, so only a Lidarr 503 that meets the profile's condition takes it; any other 503 takes the existing mapping. A metadata-service failure cannot be induced on a live instance, so the classifier is unit-tested over inline error bodies built from the messages in Lidarr's source, and the PR lists it among the unobserved states.
- **Jobs.** `arr_job_get` and `arr_job_cancel` act on a job reference this server mints when it starts a command, and this change starts none for Lidarr, so their support lists do not name Lidarr here. [0040](./0040-lidarr-library-mutations.md), the first change that starts a Lidarr command, extends both. The `commands` activity view, which reads the instance's command list, is served here.

### Decisions

- **Decision:** Lidarr's minimum is 3.1.6.5079, the newest stable release, and the only recorded version.
  - **Why:** The user asked for the newest version. It is also the version the live instance runs, so every minimum-version fixture can be captured truthfully, and nothing earlier has been observed. The v4 pre-release has the same API operations; it is not recorded until a change needs it, as [0035](./0035-fixtures-at-newer-versions.md) provides.
  - **Alternatives considered:** An older 2.x minimum, rejected because no instance at that version is available to capture from and fixtures may not be authored.
- **Decision:** The album is the level monitoring, wanted state, and acquisition live at; the track is read-only detail.
  - **Why:** Lidarr monitors artists and albums and nothing finer; its wanted lists, its searches, and its queue rows are per album. Treating the track as a unit would invent state the application does not keep.
  - **Alternatives considered:** Treating the release as the child, rejected because a caller cannot monitor or search a release, only select one.
- **Decision:** Children as a list of levels in the application profile.
  - **Why:** A boolean "has children" is a two-way condition under another name, and the deeper hierarchy is the first thing a third application breaks. A list lets Sonarr say `[episode]`, Radarr `[]`, and Lidarr `[album, track]` in one shape that every reader walks the same way.
  - **Alternatives considered:** A Lidarr-only grandchild member, rejected because it makes the profile describe Lidarr as a special case.
- **Decision:** A new error code for a failing metadata source, chosen per application.
  - **Why:** The condition is real, frequent, and recoverable, and none of the existing codes describes it: the instance is reachable and authenticated, so `unavailable_application` would send the operator to check a healthy instance, and `unexpected_response` says nothing can be done. The published envelope carries error codes unconstrained, so the code costs no listing byte. It is chosen from Lidarr's profile because a 503 from Sonarr or Radarr has not been observed to mean the same thing, and changing their behavior is outside this work. It is chosen from the body's message, not the status alone, because a 503 can also come from something in front of the instance or from another failure, and calling those a metadata-service failure would send the caller to retry a lookup for nothing.
  - **Alternatives considered:** Mapping Lidarr's 503 to `unavailable_application` with a different message, rejected because remediations are chosen by code and the caller acts on the code; a global 503 mapping, rejected as an unrequested change to Sonarr and Radarr, recorded as an open question.
- **Decision:** `lookup` reads both of Lidarr's lookups rather than its combined `search` route.
  - **Why:** The `media` toolset searches artists and albums as separate kinds, through the same adapter reads; using the two typed routes here means one set of fixtures and one parser serve both toolsets, and each result's kind comes from the route that returned it rather than from guessing at a combined entry.
  - **Alternatives considered:** The combined `search` route, rejected for the reasons above.
- **Decision:** One fixture per route, captured from its richest query variant, with the other variants covered by request assertions.
  - **Why:** The Testing Contract allows one fixture per application, version, and route, and the capture names a fixture by route alone. Every query variant this change sends returns the same resource list, so a second body would show no shape the first does not; what differs between variants is the request, and that is what their tests assert.
  - **Alternatives considered:** Keying fixtures by query as well as route, rejected because no variant here returns a different shape, so it would widen the fixture contract for nothing.
- **Decision:** References name Lidarr's library ids, not MusicBrainz ids.
  - **Why:** The arr layer's references name library records everywhere else, and the library id is what every Lidarr route takes. The MusicBrainz id is published as a namespaced extension and is what a lookup reference carries for an add.
  - **Alternatives considered:** MusicBrainz ids in references, rejected because every route would need a translation read first.

### Non-Goals

- Any write to a Lidarr instance, and `arr_job_get` and `arr_job_cancel` for Lidarr jobs, which only a started command produces: library mutations and the job tools ([0040](./0040-lidarr-library-mutations.md)), release search, grab, automatic search, queue resolution, history and blocklist changes, and manual import ([0041](./0041-lidarr-acquisition-and-import.md)).
- Any `media` toolset kind or any published `media` byte ([0042](./0042-music-media-kinds.md)).
- Any change to Sonarr, Radarr, or Prowlarr behavior, minimum versions, or fixtures.
- Readarr or any other application.
- Configuration writes, withdrawn by [0020](./0020-withdraw-configuration-writes.md).

## Tasks

- [x] Declare Lidarr and record its minimum
  - [x] Capture the Lidarr 3.1.6.5079 fixtures this change reads, one per route from the variant the Fixtures table names, with `--route` and `--query`, approve each route in `scripts/fixture-contract.mjs`, and register them in `test/fixture-contract.test.ts`, listing in the PR every state no live instance held
  - [x] Add the Lidarr descriptor, `lidarr` in `applicationIds` and the media application set, and the environment variables in `test/support/spawned-stdio.ts`, `scripts/verify-package.mjs`, and `README.md`, with `test/applications.test.ts` holding the descriptor to the fixtures
  - [x] Write Lidarr's profile in full, generalize the profile's children into a list of levels with Sonarr and Radarr unchanged, and state the not-yet-served members and Lidarr's `downloadKindFor` entry as refused
  - [x] Add `metadata_unavailable` with its policy and upstream mapping, chosen from the profile's body condition, with tests for a qualifying Lidarr 503, a non-qualifying Lidarr 503, and Sonarr's and Radarr's unchanged 503
  - [x] Report Lidarr in `arr_capabilities`, and extend `arr_config_observe` with the `metadata_profiles` domain and Lidarr's routes, with tests over the fixtures for every domain and the adapter-side exclusion window
- [x] Read Lidarr's library
  - [x] Add the `artists`, `albums`, `tracks`, `track_files`, `missing_albums`, and `cutoff_unmet_albums` views and extend `calendar` and `lookup` to Lidarr, with namespaced extensions and string metadata ids, and tests over the fixtures for every view, the bounding filters, and lookup by name and by `lidarr:` id, the id form asserted by the request it sends over the same captured lookup body
- [x] Read Lidarr's activity
  - [x] Serve the queue, queue status, queue details, history, blocklist, health, command, and disk-space views for Lidarr, with the tracked-state, event-type, and protocol normalization and the blocklist media-filter refusal, tested over the fixtures and inline rows for unobserved states
  - [x] Re-measure the `arr` listing and raise its recorded ceiling as the Testing Requirements state, and record in the PR that the `media` listing is byte-identical
- [x] Amend [Architecture](../specs/architecture/), [Library Management](../specs/library-management/), [Activity Management](../specs/activity-management/), [Configuration Reconciliation](../specs/configuration-reconciliation/), and [Tool Contracts](../specs/tool-contracts/) with changelog rows

## Open Questions

- **Should a 503 from Sonarr or Radarr also be `metadata_unavailable`?** Both applications use a metadata service the same way, and may report its failure the same way. Default: no; this change maps Lidarr's only, because only Lidarr's has been observed, and a later change may extend the profile entry to the others with a captured body as evidence.
- **Retagging and the `config/metadataprovider` settings.** Whether an import rewrites audio tags depends on Lidarr's metadata-provider settings, which no domain observes. Default: not observed here; [0041](./0041-lidarr-acquisition-and-import.md) discloses tag rewriting as possible whenever an import is planned rather than reading the setting.

## References

- Spec: [Library Management](../specs/library-management/)
- Spec: [Architecture](../specs/architecture/)
- Spec: [Activity Management](../specs/activity-management/)
- Spec: [Configuration Reconciliation](../specs/configuration-reconciliation/)
- Spec: [Tool Contracts — Error Contract](../specs/tool-contracts/#error-contract)
- Related changes: [0036-media-application-profiles](./0036-media-application-profiles.md), [0037-media-toolset-kind-profiles](./0037-media-toolset-kind-profiles.md), [0038-music-fixture-vocabulary](./0038-music-fixture-vocabulary.md), [0040-lidarr-library-mutations](./0040-lidarr-library-mutations.md), [0041-lidarr-acquisition-and-import](./0041-lidarr-acquisition-and-import.md), [0042-music-media-kinds](./0042-music-media-kinds.md)
