# 0038: Music Fixture Vocabulary

## Summary

Teach the capture and the fixture screen what a music library's recorded body says about the library it came from, before the first Lidarr fixture is captured. A Lidarr body names artists, albums, releases, tracks, and recordings by MusicBrainz ids written as UUID strings, carries track titles, disambiguations, labels, links, and cover art, and uses state, event, and type words neither Sonarr nor Radarr ship. Today the sanitizer knows only integer metadata ids and the Sonarr, Radarr, and Prowlarr vocabularies, and it keys every enumeration by field name across applications, so a Lidarr state word admitted for a field would be admitted in a Sonarr or Radarr body too. This change adds a stand-in for text metadata identifiers, classifies the music identifying and fact fields, lists the words Lidarr ships, and keys each enumeration word to the applications that ship it. [Architecture — Testing Contract](../specs/architecture/#testing-contract) owns the contract.

**Spec:** [Architecture](../specs/architecture/)
**Status:** complete
**Depends On:** —

## Motivation

[0021](./0021-live-verified-fixtures.md) and [0032](./0032-media-toolset-activity.md) built the capture around one rule: every string a recorded body holds is identifying unless an exact structural rule lists it, and each identifying value is replaced by a stand-in of the same type. That rule fails closed for a new application — a Lidarr word nobody listed becomes `Example text N` — but failing closed is not the same as being right:

- **Text identifiers.** A MusicBrainz id is a string. Classified as free text it would become `Example text N`, which is no longer a UUID, so a fixture would stop showing the shape an adapter parses, and the same artist id in an album's `artist` object and in an import-list exclusion would no longer agree. The existing per-field integer bases (`tvdbId` from 100 000, `tmdbId` from 200 000) have no string counterpart.
- **Music fields.** `artistName`, `disambiguation`, `links`, `label`, a track's `title`, and the tag block a manual-import row carries are identifying and not classified. A track's `duration` and an album's `ratings` are facts that place a title, which [Architecture — Testing Contract](../specs/architecture/#testing-contract) requires a capture to neutralize.
- **Vocabulary.** Lidarr's tracked states (`downloadFailed`, `downloadFailedPending`, `importFailed`), history event types (`trackFileImported`, `albumImportIncomplete`, `trackFileRetagged`, `downloadIgnored`), album and release types, its monitor vocabulary, its serialized protocol names, its built-in quality and profile names, its health checks, and its commands are closed sets the application ships. Unlisted, every one of them would be neutralized and a fixture would stop showing the state an adapter decides from.
- **Keying.** `enumerations` in `scripts/identifying-content.mjs` is keyed by field name across applications. [0037](./0037-media-toolset-kind-profiles.md#open-questions) left global keying as the default and handed the decision to the change that adds an application's fixtures. Admitting `importFailed` for `trackedDownloadState` globally passes no identifying content, but it lets a Sonarr or Radarr fixture carry a state its application never produces and still pass the screen — exactly the mislabelling [Architecture — Testing Contract](../specs/architecture/#testing-contract) forbids. This is that change, and it decides for per-application keying.

The vocabulary has to exist before the first capture, because a capture that neutralizes a state word records a body that misstates the application, and a capture that passes an unclassified identifying string commits it.

## Requirements

### Testing Requirements

This change MUST satisfy the project's standing testing rules (see [Architecture — Testing Contract](../specs/architecture/#testing-contract)). CI enforces these as merge gates:

- Exported behavior MUST have automated tests at the narrowest practical level.
- A recorded fixture MUST NOT carry what identifies the library it was captured from or the services behind it; every string a recorded body holds, at any depth, MUST be treated as identifying unless an explicit structural rule lists its exact value in a closed set.
- A capture MUST replace the facts that place a title and MUST move every date by one per-capture offset, and every fixture captured after this change MUST hold every fact in its neutral form and carry the capture's provenance mark.
- Refreshing the recorded fixtures MUST be a repeatable procedure that sanitizes what it captures and stays outside the test suite.
- Committed tests MUST NOT be focused, skipped, or dependent on live personal *arr instances.
- Build, type check, lint, tests, and package verification MUST pass in CI.

Skipping or weakening any of these rules to land the PR MUST be treated as a bug in the PR, not in the rule.

Additionally:

- No fixture file may be added, changed, or removed. This change captures nothing; the first Lidarr fixtures belong to [0039](./0039-lidarr-library-and-activity-reads.md).
- Every existing fixture MUST still pass the screen unchanged, and every existing sanitizer test MUST pass with its assertions unchanged, so per-application keying is proven to change no verdict for Sonarr, Radarr, and Prowlarr. The one permitted exception is a test that asserts a word is structural in a body labelled with an application whose own source shows it does not ship that word; the PR MUST name each such test and the source.
- The table-driven test that puts title-like values at every structural rule and every named identifying field MUST cover every rule and field this change adds, requiring the screen to refuse each and the capture to replace each.
- A test MUST prove that one MusicBrainz id recurring under different keys within one body — an artist's `foreignArtistId`, the same id inside an album's `artist` object, and an import-list exclusion's `foreignId` — is replaced by one stand-in everywhere, and that two different ids get two different stand-ins.
- A test MUST prove that a word listed only for Lidarr is structural in a body labelled Lidarr and is refused by the screen and neutralized by the capture in a body labelled Sonarr, Radarr, or Prowlarr, and that a word listed for every application is structural in all four.
- A test MUST assert that every word every recorded fixture carries in a listed field is a member for that fixture's application, and every narrowing of an existing word's membership MUST name, in a comment, the application source that shows the word is not shipped.
- Every list this change adds for Lidarr MUST name, in a comment, the Lidarr 3.1.6.5079 enumeration or built-in it was taken from, and a test MUST assert that no word is listed twice under one field for one application. Once [0039](./0039-lidarr-library-and-activity-reads.md) has captured fixtures, its contract test holds the Lidarr words those fixtures carry to these lists, as the existing language list is held to the recorded `language` fixtures.

### Functional requirements

[Architecture — Testing Contract](../specs/architecture/#testing-contract) owns what a fixture may carry, including the two rules this change adds to it: a text metadata identifier is replaced by a stand-in of its own form, consistent across every key it recurs under, and an enumeration word is structural only in a body recorded from an application that ships it. Its scenarios are this change's acceptance criteria and are not restated here. What implementing them requires of this change:

- **Lidarr is a capture target before it is a served application.** The sanitizer and the screen MUST accept `lidarr` as an application a body is labelled with, so [0039](./0039-lidarr-library-and-activity-reads.md) can capture its minimum-version fixtures. This change MUST NOT add Lidarr to the fixture inventory, the application descriptors, or anything under `src/`.
- **Application-aware screening.** The screen and the capture MUST know which application a body is recorded from and MUST judge every enumeration word against that application's list. Which applications a word is listed for MUST be decided by what each application ships, as the membership rule under Design states, never by which recorded fixtures happen to carry it, so a word an application ships and no fixture yet shows is not neutralized in that application's next capture, and no existing fixture's verdict changes.
- **Text identifier stand-ins.** Every field that holds a MusicBrainz id, under any key, MUST take one stand-in family whose form is a lowercase UUID, assigned by value within one capture so a recurring id keeps one stand-in wherever it appears.
- **Classified music fields.** Every identifying and fact field the routes [0039](./0039-lidarr-library-and-activity-reads.md), [0040](./0040-lidarr-library-mutations.md), and [0041](./0041-lidarr-acquisition-and-import.md) will approve carry, as Lidarr 3.1.6.5079 defines them, MUST be classified here, so no capture those changes make has to widen the sanitizer in the same PR it commits a fixture.
- **No pattern rules.** Every structural value this change adds MUST be an exact value in a closed set, as the Testing Contract requires. A plug-in's protocol name, a music genre, a medium format, a label, and a country are not listed: they fail closed as text.

## Design

### Approach

- **Application through the screen.** Thread the fixture's application into `validateSanitizedValue` in `scripts/fixture-contract.mjs` and into the classifier the capture uses in `scripts/capture-sanitizer.mjs`, taken from the fixture's metadata and path at validation time and from the capture target at capture time. `classifyValue` in `scripts/identifying-content.mjs` gains the application as an argument.
- **Per-application vocabularies.** Restate every closed list the classifier consults as, per word, the applications that ship it — `enumerations`, `applicationNames`, `healthChecks`, `commandNames`, `sortKeys`, `qualityVocabulary`, `qualitySources`, `profileVocabulary`, `profileGroupVocabulary`, `codecVocabulary`, `languageVocabulary`, `genreVocabulary`, `certificationVocabulary`, and the provider implementation names, contracts, and settings descriptors in `scripts/structural-vocabulary.mjs` — and derive the structural rules from it per application. Lidarr's own product name is structural only in a Lidarr body.
- **Membership rule.** Membership is decided from what each application ships — its source enumerations, built-in definitions, provider schemas, and its own vocabulary routes at its recorded versions — and never from which fixtures carry a word:
  - **Existing words.** Every word in a list today stays a member for every application that list applies to today — Sonarr, Radarr, and Prowlarr for a list that is global now — unless that application's own source at each of its recorded versions shows it does not ship the word in that field. Each such narrowing names, in a comment beside the word, the source that shows it. The lists were built from the applications, so their existing grouping comments (a queue item's words, a command's, a series' and a movie's) are where an implementer starts.
  - **A word no fixture carries** — a command's `orphaned` or `cancelled`, a state no instance was in at capture — is decided by the same source check, and where the source has not been checked, it keeps every membership it has today. Narrowing therefore only ever removes a word an application provably does not ship, and this change never neutralizes a word an application ships.
  - **Lidarr words** are taken from Lidarr 3.1.6.5079's source, and an existing word is listed for Lidarr as well only where that source shows Lidarr ships it in that field. A family Lidarr does not ship has no Lidarr members.
  - **Fixtures are evidence only.** A contract test asserts that every word a recorded fixture carries is a member for that fixture's application, which catches a narrowing a real body contradicts; it never adds or removes a membership.
- **MusicBrainz stand-in.** Add one identifying field, `musicBrainzId`, with the stand-in form `00000000-0000-4000-8000-NNNNNNNNNNNN` — a fixed prefix and a twelve-digit ordinal — assigned per distinct value within one capture. Name it from `foreignArtistId`, `foreignAlbumId`, `foreignReleaseId`, `foreignTrackId`, `foreignRecordingId`, the `oldForeign*Ids` lists, an import-list exclusion's `foreignId`, and the MusicBrainz ids in a manual-import row's tag block.
- **Identifying fields.** Classify, by key and where needed by parent and container as the existing table does:
  - names and titles: `artistName`, `albumTitle`, `artistTitle`, a track's and a medium's `title` and `mediumName`, an artist's `sortName` and `cleanName` (taking the `title`, `sortTitle`, and `cleanTitle` families, so an artist's name and the album that names it agree);
  - text: `disambiguation`, `overview`, a link's `url` and `name`, a release's `label` list, `catalogNumber`, `country` list, `format` of a medium, and every field of a manual-import row's tag block not named above;
  - artwork: an image's `url` and `remoteUrl`;
  - paths and download identity: the existing `path` and `downloadId` families already cover a Lidarr artist's `path`, a track file's `path`, and a queue row's `downloadId`.
- **Audio file extensions.** A stand-in path keeps its last segment's extension when it is one of the audio extensions Lidarr 3.1.6.5079 imports, as its `MediaFileExtensions` lists them, beside the video and subtitle extensions it keeps already; an extension says what kind of file a track is, never whose.
- **Where the screen sets text aside.** A key is always screened whole, and a key that is not a field's name — an identifier of letters, digits, and underscores — is refused by the screen and replaced by the capture with a field name of its own, so a file's name, a title, or an address never survives as a key. Inside a provider field's value, whose keys the operator chose rather than the application's schema, every key is replaced by the capture's stand-in however it is spelled, and the screen accepts nothing else there, save the two keys of a key-value list entry, which are the schema's. Elsewhere a key shaped like a field's name is kept as one: an application names its own fields, and telling such a key from a field name an instance invented would need every application's full list of field names, which no fixture rule holds. A file's own tags are judged as tags even where one is shaped like a provider field. A known extension is set aside before the hostname check only for a value whose own check then accepts nothing but a file's: a path in the exact form the capture writes one, a legacy value listed against its fixture, or a value a `path` field holds; any other text ending in an extension is screened whole, and `evil.example.flac` is refused even where the extension is set aside. Separately, the two hostname screens do not apply to an exact member of a closed list in the position its rule names, for the application the body is labelled with — a settings schema's `tvshow.nfo with full series metadata` or a provider's `ntfy.sh` — while every other screen still does; the same text anywhere else, or as a key, is screened whole.
- **Fact fields.** Classify a track's and an album's `duration` (milliseconds) and a manual-import tag block's `year` as facts with neutral forms in their own type, and an artist's and an album's `ratings` as the existing ratings fact. `trackNumber`, which Lidarr writes as text and which may hold a side letter, becomes a number written as text in its neutral form. Counts — `trackCount`, `totalTrackCount`, `mediumCount`, `mediumNumber`, `absoluteTrackNumber` — stay structural. Dates move by the capture's offset as every date does.
- **Lidarr vocabulary.** List, each from the named Lidarr 3.1.6.5079 source and for Lidarr only unless an existing application ships the same word:
  - `trackedDownloadState`: `downloading`, `downloadFailed`, `downloadFailedPending`, `importBlocked`, `importPending`, `importing`, `importFailed`, `imported`, `ignored`;
  - history `eventType`: `grabbed`, `artistFolderImported`, `trackFileImported`, `downloadFailed`, `trackFileDeleted`, `trackFileRenamed`, `albumImportIncomplete`, `downloadImported`, `trackFileRetagged`, `downloadIgnored`, `unknown`;
  - an artist's `status`, an album's `albumType` and `secondaryTypes`, a release's `status`, an add's `monitor` (`all`, `future`, `missing`, `existing`, `latest`, `first`, `none`, `unknown`) and `monitorNewItems` (`all`, `none`, `new`). An artist's `artistType` is not listed: Lidarr copies it from the metadata server's response, so its source defines no closed set, and it is neutralized as text;
  - `protocol`: the two serialized built-ins, `UsenetDownloadProtocol` and `TorrentDownloadProtocol`. Lidarr writes a protocol only as one of the two `DownloadProtocol` class names and never as `unknown`; the `unknown`, `usenet`, and `torrent` enum its bundled `openapi.json` shows is stale. A protocol a plug-in defines is written under its own class name, is not listed, and is neutralized as text;
  - Lidarr's built-in quality names and quality groups, its install-time quality profile names, and the two install-time metadata profile names, `None` and `Standard`;
  - the audio format names its media-information formatter writes, in `codecVocabulary`;
  - its health check classes and its command names, from the classes it registers.

### Decisions

- **Decision:** Key enumeration words to the applications that ship them, rather than keep global keying.
  - **Why:** The screen is the guard that a fixture shows what its application produces. Global keying lets a Lidarr-only state pass in a Sonarr fixture, so a test reading that fixture could assert a state Sonarr never sends and stay green. Per-application keying is cheap where it matters: the existing words keep their verdicts, so no existing fixture moves, and each new word states which application it came from, which is the evidence a reviewer checks anyway.
  - **Alternatives considered:** Global keying, the default 0037 recorded, rejected for the reason above — it is safe for privacy and wrong for fidelity. Keying by application only for the words Lidarr adds, with the existing lists left global, rejected because it makes the rule depend on when a word was listed rather than on which application ships it.
- **Decision:** Membership comes from what an application ships, with the recorded fixtures as evidence only.
  - **Why:** The fixtures show what one library held on the day it was captured, not what the application can send. Deriving membership from them would drop every shipped word no instance happened to be in — a cancelled or orphaned command, a failed download — and the next capture that met one would neutralize a genuine state, recording a body that misstates its application. Defaulting an unchecked word to its current memberships keeps the change from narrowing anything on a guess.
  - **Alternatives considered:** Deriving memberships from the recorded fixtures, rejected for the reason above; re-deriving every list from each application's source before landing, rejected as a large audit nobody needs to land Lidarr, since unchecked words keep the memberships they already have.
- **Decision:** One MusicBrainz stand-in family assigned by value, rather than a base per field.
  - **Why:** The integer bases exist because a TVDB id and a TMDB id can be the same number and mean different titles. A MusicBrainz id is a UUID and names one entity wherever it appears, and Lidarr repeats it under different keys — an artist's `foreignArtistId`, the nested artist of an album, an exclusion's `foreignId`, a tag block's artist id. Keying by value keeps all of those in agreement, which is what lets a fixture still show that an exclusion names a library artist.
  - **Alternatives considered:** A distinct prefix per key, rejected because one id under two keys would get two stand-ins and the agreement would be lost; keeping the real id, rejected because a MusicBrainz id is a public metadata id and identifies the library as surely as a title.
- **Decision:** Classify the fields of every route the three Lidarr changes will approve now, rather than route by route as each change captures.
  - **Why:** Strings fail closed, but numbers do not — an unclassified numeric field is structural — and a capture made against an incomplete vocabulary records state words as text. Doing the whole vocabulary in one reviewed change means each later change commits fixtures against a settled screen.
  - **Alternatives considered:** Per-change vocabulary, rejected for the reason above; it remains the path for a field a later capture finds that this change missed, which that change classifies before committing the fixture.
- **Decision:** Leave music genres, medium formats, labels, countries, and plug-in protocols unlisted.
  - **Why:** Each is either an open set or one large enough that listing it invites a pattern, and none is read by an adapter. Neutralized as text they keep their type and presence, which is all a fixture owes them.
  - **Alternatives considered:** Listing MusicBrainz's genre and format vocabularies, rejected as a maintenance cost for fields nothing decides from.

### Non-Goals

- Capturing any fixture, approving any route, or adding Lidarr to the fixture inventory or the application descriptors.
- Any change under `src/`.
- Changing any verdict the screen gives an existing fixture.

## Tasks

- [x] Screen and capture by application
  - [x] Thread the fixture's application through `validateSanitizedValue` in `scripts/fixture-contract.mjs`, the classifier in `scripts/capture-sanitizer.mjs`, and `classifyValue` in `scripts/identifying-content.mjs`, accepting `lidarr` as an application a body is labelled with
  - [x] Restate every closed vocabulary the Per-application vocabularies approach lists with the applications that ship each word, by the membership rule: existing words keep today's memberships unless an application's source shows otherwise, each narrowing citing that source, and fixtures used only as the evidence check
  - [x] Prove every existing fixture's verdict and every existing sanitizer test result is unchanged
- [x] Add the music vocabulary
  - [x] Add the `musicBrainzId` field and its stand-in form, assigned by value, and name it from every key listed above
  - [x] Classify the music identifying and fact fields listed above
  - [x] List Lidarr's state, event, type, monitor, protocol, quality, profile, codec, health-check, and command words, each with a comment naming its Lidarr 3.1.6.5079 source
  - [x] Extend the table-driven rule test, and add the recurring-id test and the per-application word test, in `test/fixture-contract.test.ts` and `test/fixture-capture.test.ts`
- [x] Record the two rules in [Architecture — Testing Contract](../specs/architecture/#testing-contract), with a changelog row

## Open Questions

None. Each ambiguity was resolved with the recommended default or the safer reading and is recorded under Decisions; the one default this change departs from — global enumeration keying, which [0037](./0037-media-toolset-kind-profiles.md#open-questions) recorded as provisional — is departed from because it would let a fixture misstate its application.

## References

- Spec: [Architecture — Testing Contract](../specs/architecture/#testing-contract)
- Related changes: [0021-live-verified-fixtures](./0021-live-verified-fixtures.md), [0032-media-toolset-activity](./0032-media-toolset-activity.md), [0035-fixtures-at-newer-versions](./0035-fixtures-at-newer-versions.md), [0036-media-application-profiles](./0036-media-application-profiles.md), [0037-media-toolset-kind-profiles](./0037-media-toolset-kind-profiles.md), [0039-lidarr-library-and-activity-reads](./0039-lidarr-library-and-activity-reads.md)
