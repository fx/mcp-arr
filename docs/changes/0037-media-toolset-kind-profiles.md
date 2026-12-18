# 0037: Media Toolset Kind Profiles

## Summary

Organize the `media` toolset around one declaration per kind of title, so that every tool decides what to do with a title from its kind's declaration and never from which application answered. `kindRoutes` in `src/tools/media/kinds.ts` already pairs a kind with its application, lookup, record, and words; this change makes it carry the rest of what the tools decide today by comparing applications — which unit a title is counted and searched by, how a download's parts are labelled, which search command runs, how an import's targets are claimed, which deployment-default settings a kind needs — and makes the one table that runs the other way, from an application to the kind its downloads are reported as, exhaustive over the applications. The published `media` surface is byte-identical: no schema, description, or listing byte changes. [Media Toolset — Kinds](../specs/media-toolset/#kinds) owns the contract.

**Spec:** [Media Toolset](../specs/media-toolset/)
**Status:** complete
**Depends On:** 0036

## Motivation

The `media` toolset is the product's primary interface and is meant to stay small and general: a caller names a kind and an id and the server decides everything else. The deciding is half organized. Kind selects the application, lookup, record, and words through `kindRoutes`, and `configuredKinds` and the error texts read it. But once a tool holds a library record or a queue row, it goes back to asking which application it came from:

- `src/tools/media/downloads.ts` decides what a candidate is matched to, how an import's targets are claimed, whether another download covers them, and whether every target has a file by `application === "radarr"` (lines 294, 314, 382, 394, 608).
- `src/tools/media/status.ts` decides which dates a calendar entry may be due on and which record an entry belongs to by `media.application === "radarr"` / `"sonarr"` (lines 182, 452–465), and `fix.ts` builds an import's target list the same way (line 106).
- `src/tools/media/find.ts` reads a lookup result's metadata identifier by comparing (line 25), and `src/adapters/library/titles.ts` maps a title's external id and per-record flags the same way.
- The kinds are declared twice: `titleKinds` in `kinds.ts` and `mediaDefaultVariables`'s keys in `src/config/environment.ts`, held together by a `satisfies`.

Each of these would serve a third kind of title as a movie or as a series and compile. For music, which the user has decided will be served through this toolset, the misrouting would be silent in exactly the places that matter: what counts as missing, what a search covers, what an import may replace. Making the kind declaration complete, and the application-to-kind table exhaustive, is what lets a music kind be added by writing its declaration and nothing else — or fail to compile until it is.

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

Additionally, because this change claims to preserve the published surface and behavior:

- No existing test file's assertions may change, except to import a renamed symbol. A test that has to assert something different is evidence that behavior changed, and the PR MUST explain which behavior and why before it lands.
- No fixture file may be added, changed, or removed.
- The `media` listing measurement recorded in `test/media-stdio.test.ts` (11,866 bytes) MUST be unchanged, and the implementer MUST diff the complete `media` `tools/list` response, with `media_remove` published, against the one the previous commit produces and record in the PR that it is byte-identical.
- The source scan [0036](./0036-media-application-profiles.md) adds MUST be extended to `src/tools/media/`, so that no file under `src/` outside the declaring modules compares an application to `"sonarr"` or `"radarr"`.
- A type-level test MUST prove that the application-to-kind table does not compile when a member of the media application set is missing from it, and that the per-kind variant tables the input schemas are built from do not compile when a kind is missing.
- A test MUST prove that the published `kind` enumeration of every `media` input admits exactly the kinds some accepted variant of that input admits, so a kind declared later cannot be published by `kind` and refused by every variant.
- A test MUST prove the environment reads each kind's settings from exactly the variables [Deployment Defaults](../specs/media-toolset/#deployment-defaults) names, derived from the kind and setting names, and that the derived names equal the four written out today.

### Functional requirements

[Media Toolset — Kinds](../specs/media-toolset/#kinds) owns the contract — one declaration per kind, tools decide from the kind alone, several kinds may share an application — and [Media Identity](../specs/media-toolset/#media-identity), [Deployment Defaults](../specs/media-toolset/#deployment-defaults), and [Resolution](../specs/media-toolset/#resolution) own the generalized wording of identity, settings variables, and the quality axis. [Architecture — Media Application Generality](../specs/architecture/#media-application-generality) owns the no-published-change rule. Their scenarios are this change's acceptance criteria and are not restated here. What implementing them requires of this change:

- **One declaration per kind.** `kindRoutes` MUST become the complete declaration, and every decision a `media` tool makes from a record, a queue row, a calendar entry, a lookup result, or an import candidate MUST be made through it.
- **Kinds declared once.** The list of kinds and each kind's settings MUST be declared in one place the environment parser and the toolset both read, and each kind's variable names MUST be derived from the kind and setting names rather than written out.
- **Application to kind, exhaustively.** The kind a download of an application is reported as MUST be one `Record<MediaApplication, TitleKind>` table.
- **Per-kind schema variants, exhaustively.** The per-kind variants of `media_add` and `media_search_again` MUST be built from tables keyed by kind, so the union a tool validates with and the `kind` enumeration it publishes cannot name different sets.
- **Byte-identical surface.** Every published `media` tool's name, title, description, input schema, output schema, and annotations MUST be unchanged, and so MUST the request sequence each tool sends upstream for every scenario the existing tests cover.

## Design

### Approach

- **Kinds in configuration.** Move the kind list to `src/config/media-kinds.ts`: `titleKinds = ["movie", "series"] as const` and `kindSettings: Record<TitleKind, readonly MediaDefaultSetting[]>`, both kinds naming `qualityProfile` and `rootFolder`. `src/config/environment.ts` derives `mediaDefaultVariables` from them as `ARR_MCP_MEDIA_${KIND}_${SETTING}` with the setting rendered in upper snake case, and `mediaDefaultVariableNames` in the declared order. `src/tools/media/kinds.ts` imports the list rather than declaring it; `MediaDefaultKind` and `TitleKind` become one type.
- **The declaration.** Rename `KindRoute` to `KindProfile`, and `kindRoutes` to `kindProfiles`, and add to it:
  - `identity`: the metadata identifier of a lookup result (`result.sonarr.tvdbId` / `result.radarr.tmdbId`) and the published leaf the id is validated with — today `titleIdSchema` for both kinds, so the schema module reads it from the profile and nothing published moves. The lookup term prefix and a library title's identifier field stay in the application's profile, which [0036](./0036-media-application-profiles.md) already made the one place they are written.
  - `units`: how a title is counted and searched, as units of one shape — a movie is its own unit, a series' units are its episodes — each with its id, whether it is monitored (an episode only when its series is too), whether it has a file, whether it is released, its dates, and the part it labels (season and episode numbers, or nothing). `read(client, title)` returns them from the title's library record, reading nothing more for a movie; `fileStates(client, mediaId)` reads only whether each has a file, by the record's library id; `fileResolutions` reads its files' resolutions; `ofRow` and `ofImport` name the units a queue row or an import is for; `search(ids)` builds the `MoviesSearch` or `EpisodeSearch` request through the existing command allowlist; and `claimKey(unitId)`, derived from the application and the unit's record kind, is today's `targetKey`.
  - `label`: present only for a kind whose downloads and calendar entries are labelled — it renders the `episodes` label as the comma-separated runs [Status](../specs/media-toolset/#status) requires and names the part a calendar entry is for — and absent for a movie, so no tool reads a movie's units to label it.
  - `scope`: how `media_search_again` narrows a title — none for a movie; `season` and optional `episode` for a series — read from the whole validated input as the predicate that selects units within its scope and the fields the result repeats back, with `describeScope` naming that scope in the one-line summary.
  - `addOptions(request)`: the upstream monitor selection the whole validated `media_add` input becomes: `all` for a movie; the `all` or `future` the series form carries for a series. Tools hand every validated input to its kind whole and read no kind-specific option themselves; a kind reads its own forms' options through a guard that narrows an input to them.
  - `qualityAxis`: today `profileResolution`, so the axis a profile is chosen on is the kind's rather than the module's.
  - `settings`: the kind's entry in `kindSettings`.
  - `dueDates(event)`: the calendar dates a title of this kind may be due on — a movie's release dates, an episode's air date — today's `dueWithin` branch.
  - `recordOf(media)`: the library record a `MediaItem` belongs to — a movie itself, an episode's series — today's branch in `status.ts`.
- **Application to kind.** `downloadKindFor: Readonly<Record<MediaApplication, TitleKind>>` in `kinds.ts`, `{ sonarr: "series", radarr: "movie" }`, read wherever a queue row's or a claim's application is turned into a kind. Keyed by the set [0036](./0036-media-application-profiles.md) declares, so a third member fails to compile here until it is placed, and the module refuses to load when an application's downloads are placed under a kind another application serves.
- **Several kinds on one application.** Wherever a tool holds a kind, it reaches the instance through the kind's own declaration rather than its application's primary record: titles are read and created on the kind's `record` route (`readRecordTitles`, `readRecordTitleByExternalId`, `createRecord`), a search runs the kind's `lookup` reader (`runLookupQuery`), and the module refuses to load when a kind names a record or lookup its application does not own. A kind's record is a title record — each application's own top-level record, derived from the profiles — so a record nested in a title, such as a season that shares its series' route, cannot be declared, read, or created as one. Queue and history rows are filed under one kind's records, so only the kind `downloadKindFor` names has its titles matched to them by identifier, in a title's status and fix as in the overview, and a calendar entry is filed under a movie only when it names one. The overview groups kinds by application, probes and reads each application's queue once, and reports its downloads only as the kind `downloadKindFor` names, while imports and what is due stay per kind. `media_add` reads for, chooses, and checks exactly the settings the kind declares, through a table keyed by the whole setting set — so a setting declared later fails to compile there until an add chooses it, and a default a kind does not declare can never refuse its add. What stays per application is what the application itself owns: its queue, history, calendar, commands, import machinery, quality profiles and root folders, and the add payload and deletion query its adapter profile describes.
- **Schema variants.** In `src/tools/media/schemas.ts`, build `addInputSchema`'s and `searchAgainInputSchema`'s members from `Record<TitleKind, …>` tables of variant shapes, in `titleKinds` order, and assert at the type level that each table has every kind. The emitted zod unions, and so the published schemas and their generated variant documentation, are the same objects in the same order as today.
- **Tools.** `downloads.ts` reads `units` and `claimKey` from the profile in its five places; `fix.ts` builds its target list from `units`; `status.ts` reads `units`, `label`, `qualityAxis`, `dueDates`, and `recordOf`; `find.ts` reads `identity`; `search-again.ts` and `add.ts` read `scope`, `units.search`, `addOptions`, and `qualityAxis`. A kind profile reads an application's own fields only through a guard that narrows a value to its declared application's shape, never by comparing to a name. `titles.ts`'s `mapTitle` in the library adapter already reads the per-application facts from the profile [0036](./0036-media-application-profiles.md) introduced.
- **Guard.** Extend `test/application-generality.test.ts` to scan `src/tools/media/` as well, with no new allow-list entry: nothing in the toolset may compare applications.

### Decisions

- **Decision:** Keep the published schemas byte-identical, and generalize beneath them.
  - **Why:** The user prioritizes a small, general surface, and the listing has 134 bytes of headroom under the specification's 12,000-byte cap. A kind-neutral identity (`id` accepting a string), a kind-neutral monitoring word in place of `episodes`, or a quality choice not named `resolution` would each change published bytes and break every caller holding today's shape, for a kind that does not exist yet. The generalization that matters now is that a kind's declaration decides each of these, so when a kind that needs a different answer arrives, the change that adds it changes the declaration and weighs the bytes it costs against the cap in one place.
  - **Alternatives considered:** Widening `id` to `number | string` now, rejected because it costs roughly 300 bytes across the five inputs and a dozen result fields, exceeds the headroom, and serves no caller today. Renaming `episodes` to a kind-neutral word, rejected as a breaking change with no present benefit.
- **Decision:** Units as a per-kind reader rather than a per-kind data description.
  - **Why:** "What a series lacks" is a read of its episodes, filtered by monitoring, release, and file; "what a movie lacks" is a read of the movie. One function per kind that returns the same unit shape lets `media_status`, `media_fix`, and `media_search_again` count, search, and claim through one path, which is what [Media Toolset](../specs/media-toolset/) already requires of them, and lets a kind whose units are at a third depth be added without touching the tools.
  - **Alternatives considered:** A `hasChildren` flag on the profile with the tools branching on it, rejected because a flag is a two-way condition with a new name.
- **Decision:** The kinds and their settings live in configuration, not in the toolset.
  - **Why:** The environment parser cannot import from the tool layer without inverting the dependency the project keeps, and it has to know the kinds to accept their variables. Declaring the list and each kind's settings in `src/config/` lets both read one declaration, and derives the variable names the specification states instead of writing four strings.
  - **Alternatives considered:** Keeping both lists with the `satisfies` that ties them, rejected because it holds the kinds together without holding the settings together.
- **Decision:** One table from application to kind, in the toolset.
  - **Why:** A queue, history, or calendar row names an application, and the toolset must say which kind to report it as. That is a toolset decision — a future application may serve two kinds and report its downloads under one of them — so it lives beside the kind declarations, keyed by the application set so it is exhaustive.
  - **Alternatives considered:** Deriving it by searching `kindRoutes` for the kind whose application matches, rejected because with two kinds on one application the search would pick silently.

### Non-Goals

- Any change to a published `media` schema, description, or listing byte, or to the request sequence any tool sends.
- Declaring any kind beyond `movie` and `series`, or any identity other than a positive integer.
- Any change to the `arr` toolset or to `scripts/identifying-content.mjs`.

### Follow-on changes

What this change exists to make possible, in the order it can land after the arr-layer changes [0036](./0036-media-application-profiles.md#follow-on-changes) lists. None is specified here; each will be its own change document when it is written.

1. **Music kinds in the media toolset.** Declaring the kinds music is served as — the user has decided titles are added both by artist and by album — with their application, lookup, records, units, labels, monitoring choice, quality axis, settings (including a metadata profile), and words; a name search and a metadata-identifier search through `media_find`; an add whose monitoring payload cannot unmonitor what it added; status, fix, and search-again over the album as the unit; and the listing re-measured against the 12,000-byte cap, with every byte the kinds add accounted for.
2. **Identity beyond integers.** The published `id` admitting a kind whose metadata identifier is a string, decided with the music change and weighed against the cap there.

## Tasks

- [x] Declare the kinds and their settings once, and complete the kind declaration
  - [x] Add `src/config/media-kinds.ts` with `titleKinds` and `kindSettings`, derive `mediaDefaultVariables` and `mediaDefaultVariableNames` in `src/config/environment.ts` from them, and hold the derived names to the four written out today in `test/environment.test.ts`
  - [x] Rename `KindRoute` to `KindProfile` in `src/tools/media/kinds.ts`, add `identity`, `units`, `scope`, `addOptions`, `qualityAxis`, `settings`, `dueDates`, and `recordOf`, and add `downloadKindFor` keyed by the declared application set
  - [x] Unit-test each kind's `units`, `label`, `scope`, `addOptions`, `dueDates`, and `recordOf` over the recorded fixtures, asserting the same values the tools report today
- [x] Move every `media` tool onto the declaration
  - [x] Replace the conditions in `src/tools/media/downloads.ts`, `fix.ts`, `status.ts`, `find.ts`, `search-again.ts`, and `add.ts` with profile reads
  - [x] Build the `media_add` and `media_search_again` variants in `src/tools/media/schemas.ts` from `Record<TitleKind, …>` tables, with the type-level assertion that each has every kind and a test that every input's published `kind` enumeration equals the kinds its variants accept
  - [x] Extend `test/application-generality.test.ts` to `src/tools/media/` with no new allow-list entry, and add the type-level test that `downloadKindFor` does not compile with a member missing
  - [x] Diff the complete `media` `tools/list` response, with `media_remove` published, against the previous commit and record in the PR that it is byte-identical and that the recorded 11,866-byte measurement is unchanged

## Open Questions

Each is a decision for the change that declares a kind needing a different answer; the default is what this change leaves in place.

- **Identity for a kind whose metadata identifier is a string.** Default: `id` stays a positive integer for `movie` and `series`; the music change widens the published `id` to admit a string as well, keeps integers for the existing kinds, and pays the bytes from the cap's headroom or from descriptions, measured there.
- **Quality for a kind with no pixel axis.** Default: `resolution` is refused with `invalid_input` for such a kind, as a value no accepted variant admits, and the kind's `qualityAxis` yields no resolution for any profile, so adds use the deployment default. A kind-neutral quality vocabulary is not introduced until a kind needs one.
- **Monitoring vocabulary for a kind whose parts are not episodes.** Default: `episodes` stays the series' option; a new kind declares its own option in its `addOptions` and the variant table, rather than renaming the existing one.
- **Several kinds on one application.** `downloadKindFor` reports every download of an application as one kind. Default: the music change places the application's downloads under the kind that is the download unit, and `media_find` searches each of that application's kinds separately.
- **Sanitizer keying.** Enumerations in `scripts/identifying-content.mjs` are keyed by field name across applications. Default: leave global keying; admitting another application's state word for a field does not pass identifying content, and per-application keying is a decision for the change that adds an application's fixtures.

## References

- Spec: [Media Toolset](../specs/media-toolset/)
- Spec: [Architecture — Media Application Generality](../specs/architecture/#media-application-generality)
- Related changes: [0036-media-application-profiles](./0036-media-application-profiles.md), [0031-media-toolset-library](./0031-media-toolset-library.md), [0032-media-toolset-activity](./0032-media-toolset-activity.md)
