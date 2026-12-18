# 0036: Media Application Profiles

## Summary

Replace every place the adapters and the `arr` tool handlers choose between Sonarr and Radarr with one declaration of the media application set and one exhaustive profile per member. Nothing a caller can observe changes: every published tool is byte-identical, every fixture stays where it is, and every existing test passes unchanged. What changes is that a third media application cannot be routed down another's path. Today about forty-five two-way conditions — `application === "sonarr" ? seriesThing : movieThing` — would hand a third application Radarr's routes and field names and still compile. After this change, adding a member to the set fails the build at every table that has not described it. [Architecture — Media Application Generality](../specs/architecture/#media-application-generality) owns the contract.

**Spec:** [Architecture](../specs/architecture/)
**Status:** complete
**Depends On:** —

## Motivation

The arr layer has one clean single source already: `applicationIds` and `applicationDescriptors` in `src/applications.ts` name the three applications, their API versions, and their minimum versions, and `test/applications.test.ts` holds the descriptors to the fixture inventory. Below that, the media model is shaped like two applications rather than like a set:

- The set itself is written out by hand in four places: `MediaApplication` and `mediaApplications` in `src/adapters/library/model.ts`, `mediaApplicationSchema` in `src/tools/schemas/common.ts`, and local `media` arrays in `src/adapters/activity/requests.ts` and `src/tools/operations.ts`.
- Forty-five conditions compare an application to `"sonarr"` or `"radarr"` and take the other branch for anything else: in `src/adapters/library/service.ts`, `titles.ts`, `files.ts`, and `changes.ts`; in `src/adapters/activity/media.ts`; ten in `src/adapters/import/candidates.ts` and one in `src/adapters/import/corrections.ts`; and in `src/tools/activity.ts`, `tools/library.ts`, `tools/library-change.ts`, and `tools/import-references.ts`. `src/adapters/import/execute.ts` does the same implicitly with `entry.seriesId ?? entry.movieId`. Ten more sit in `src/tools/media/`, which [0037](./0037-media-toolset-kind-profiles.md) owns.
- The good pattern exists beside the bad one. `MediaProfile` in `src/adapters/activity/media.ts` describes each application's include flags and history route and the readers consult it; `Record<MediaApplication, …>` tables in `files.ts` (`allowedCommands`), `changes.ts` (`monitorSelections`), `titles.ts` (`titleRoutes`), `requests.ts`, and `transitions.ts` fail to compile when a member is missing. But `profileFor` itself is a ternary, and the readers that consult the profile still branch on `profile.application`.

A refactor that makes the good pattern the only pattern is the prerequisite for serving a third kind of media. Doing it first, with no behavior change, means the later change that adds an application can be reviewed for what it adds, and every place it must describe is named by the compiler rather than found by a sweep.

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

Additionally, because this change claims to preserve behavior:

- No existing test file's assertions may change, except to import a renamed symbol. A test that has to assert something different is evidence that behavior changed, and the PR MUST explain which behavior and why before it lands.
- No fixture file may be added, changed, or removed.
- The `arr` listing measurement recorded in `test/tool-stdio.test.ts` (54,865 bytes) and the `media` listing measurement recorded in `test/media-stdio.test.ts` (11,866 bytes) MUST be unchanged, and the implementer MUST diff each toolset's complete `tools/list` response against the one the previous commit produces and record in the PR that both are byte-identical.
- A test MUST hold every derived enumeration of the media application set — the published `mediaApplicationSchema` and `mediaApplications` — equal to the one declaration, and MUST hold the `media` support lists in `src/adapters/activity/requests.ts` and `src/tools/operations.ts`, which stay written out, to name only members of it.
- A test MUST scan every source file under `src/adapters/` and `src/tools/`, excluding `src/tools/media/`, for a comparison of an application to the literal `"sonarr"` or `"radarr"` with `===` or `!==`, and MUST fail naming the file and line for any outside the modules that declare the set and the profiles. Its allow-list MUST be written out in the test. [0037](./0037-media-toolset-kind-profiles.md) extends the scan to `src/tools/media/`.
- A test MUST prove the exhaustiveness helper rejects a value at the type level: a `switch` over the application discriminant that omits a member MUST NOT compile. This is a type-level test, written as a type assertion the type check runs, not a runtime one.

### Functional requirements

[Architecture — Media Application Generality](../specs/architecture/#media-application-generality) owns the contract: one declaration of the set, exhaustive per-application description, no comparison outside it, and no published change. Its scenarios are this change's acceptance criteria and are not restated here. What implementing them requires of this change:

- **One declaration.** The media application set MUST be declared beside `applicationIds` in `src/applications.ts`, and `MediaApplication`, `mediaApplications`, `isMediaApplication`, and `mediaApplicationSchema` MUST be derived from it.
- **Support lists stay written out.** The two local `media` arrays in `src/adapters/activity/requests.ts` and `src/tools/operations.ts` are support lists, not enumerations of the set: they MUST stay written out, typed as lists of `MediaApplication`, so that declaring a further application does not make any operation claim to serve it ([Architecture — Media Application Generality](../specs/architecture/#media-application-generality)).
- **One profile per member.** Everything an adapter or an `arr` tool handler does differently per media application MUST be read from one `Record<MediaApplication, …>` table of profiles, apart from the exhaustive narrowing below, and the existing activity `MediaProfile` MUST become a view of that profile rather than a second table.
- **Shapes as functions.** Where a difference is not a name but a payload shape — the add payload's `addOptions`, the deletion query's exclusion flag, the rename query, the bulk-file body, the move body, a manual-import row's record field — the profile MUST carry the function that builds the shape, so the table stays exhaustive and no builder branches.
- **Exhaustive narrowing.** Where code must narrow a discriminated union by application — publishing a `MediaItem`, `MediaFile`, or `LookupResult` — it MUST do so with a `switch` whose default passes the value to an exhaustiveness helper typed `never`, so a member added to the union fails to compile there. This is the narrowing the Architecture contract excepts from its rule against comparing applications: each branch only publishes its member's own namespaced fields, and none chooses a behavior.
- **No `arr` change.** The `arr` toolset's published names, schemas, descriptions, listing size, and behavior MUST NOT change. No fixture, route, or request this server sends MUST change.
- **No `media` change.** `src/tools/media/` MUST be touched only as far as a renamed import requires. Its own conditions are [0037](./0037-media-toolset-kind-profiles.md)'s.

## Design

### Approach

- **Declaration.** Add `mediaApplicationIds = ["sonarr", "radarr"] as const` to `src/applications.ts` beside `applicationIds`, with `MediaApplication` derived from it. `src/adapters/library/model.ts` re-exports the type and builds `mediaApplications` and `isMediaApplication` from the list. `mediaApplicationSchema` becomes `z.enum(mediaApplicationIds)`. The `media` arrays in `requests.ts` and `operations.ts` stay written out as `["sonarr", "radarr"]`, typed `readonly MediaApplication[]`. A test in `test/applications.test.ts` holds the derived enumerations equal to the declaration, the support lists to members of it, and the declaration to a subset of `applicationIds`.
- **Profile.** Add `src/adapters/media-application.ts` holding `MediaApplicationProfile` and `mediaApplicationProfiles: Readonly<Record<MediaApplication, MediaApplicationProfile>>`. The profile gathers what the conditions choose today:
  - the record kind (`series` / `movie`) and whether the record has children (`episode` / none), and the file kind (`episode_file` / `movie_file`);
  - the lookup kind and the lookup term prefix (`tvdb:` / `tmdb:`) and the metadata identifier field (`tvdbId` / `tmdbId`);
  - the record route and the record's child routes, and the field that files a queue, history, blocklist, rename, or import row under a record (`seriesId` / `movieId`), under a child (`episodeId` / none), and under a file (`episodeFileId` / `movieFileId`);
  - the activity view that is today's `MediaProfile`: queue include flags, the history route and parameter, the detail parameter;
  - the command names (`MoveSeries` / `MoveMovie`), today's `allowedCommands`;
  - the monitor selections, today's `monitorSelections`;
  - the builders: `addOptions(request)`, `deletionQuery(choices)`, `renameQuery(target)`, `bulkFileBody(parentId, fileIds)`, `moveBody(request)`, `importRowRecord(mediaId)`;
  - what a title record carries per application, today's `mapTitle` differences: whether the record itself reports `hasFile`, availability, release dates, and a file quality, or its children do.
  
  `profileFor` in `src/adapters/activity/media.ts` returns `mediaApplicationProfiles[application].activity`, and `mediaIdOf`, `mediaAssociation`, and `episodeAssociation` read the record field and kinds from the profile instead of comparing.
- **Adapters.** `service.ts`'s `calendar` and `lookup` cases dispatch through the profile's reader functions. `titles.ts` reads the external-id field and the per-record flags from the profile. `files.ts` and `changes.ts` call the builders. `candidates.ts` reads the record and file fields and the record route from the profile in all ten places, `corrections.ts` admits an episode correction only where the profile says the record has children, with the same refusal it gives today, and `execute.ts` reads the record field rather than coalescing two.
- **Tool handlers.** `tools/activity.ts`'s `mediaFilterKind` and `tools/import-references.ts`'s `mediaKindFor` return the profile's record kind. `tools/library-change.ts`'s season hint asks the profile whether the record has children. `tools/library.ts`'s three publishers switch over the discriminant with an exhaustive default.
- **Helper.** Add `assertNever(value: never): never` in `src/adapters/exhaustive.ts` (or beside an existing shared helper if one fits) and use it in every `switch` over the application discriminant.
- **Guard.** Add `test/application-generality.test.ts`: it reads every `.ts` file under `src/adapters/` and `src/tools/` except `src/tools/media/`, finds `=== "sonarr"`, `!== "sonarr"`, `=== "radarr"`, and `!== "radarr"`, and fails naming each hit outside the allow-list, which is `src/adapters/media-application.ts` alone: the declaration in `src/applications.ts` lies outside the scanned directories, and the library model derives its list and guard without naming a member. It also contains a type-level assertion that a `switch` omitting a member does not satisfy `assertNever`.

### Decisions

- **Decision:** Declare the media application set in `src/applications.ts`, not in the library model.
  - **Why:** `applications.ts` is already the one place the arr layer names its applications, and the test that holds the descriptors to the fixture inventory lives beside it. A subset declared there is held by the same test. Declaring it in `model.ts` would leave the published schema module importing an adapter model for one enum.
  - **Alternatives considered:** A `library: boolean` flag on `ApplicationDescriptor`, rejected because a derived filter gives a wider type than a declared tuple and every `Record<MediaApplication, …>` table needs the tuple's literal members.
- **Decision:** One profile table for the whole arr layer rather than one table per module.
  - **Why:** The same two facts — which field files a row under a record and which route names the record — are chosen in library, activity, and import modules alike. Stated once, they agree; stated per module, the import adapter can name `seriesId` while the activity adapter names something else for a new member. The existing per-module `Record` tables (`allowedCommands`, `monitorSelections`, `titleRoutes`) fold into it.
  - **Alternatives considered:** Keeping per-module tables and adding a test that they share keys, rejected because shared keys do not make shared facts.
- **Decision:** Carry shapes as functions in the profile rather than as data the builders interpret.
  - **Why:** Sonarr's add payload nests `addOptions` with episode search flags; Radarr's nests different ones. A data description general enough to render both is a template language nobody asked for. A function per application is exhaustive and plain.
  - **Alternatives considered:** Data with a generic builder, rejected as above; leaving builders as ternaries with a comment, rejected because that is the defect.
- **Decision:** Guard with a source scan in the test suite rather than a lint rule.
  - **Why:** The rule is specific to two literals and an allow-list of files, and the test can say exactly why a hit is a defect. A linter rule that could express it was not confirmed for the pinned linter; if one can, it may replace the test, and the allow-list moves with it.
  - **Alternatives considered:** A lint rule, deferred as above; relying on the compiler alone, rejected because a ternary over a two-member union compiles whatever the union becomes.
- **Decision:** Exclude `src/tools/media/` from this change's scan and changes.
  - **Why:** The media toolset's conditions are organized by kind, not by application, and replacing them is a design of its own: which kind a download is reported as, how a title's units are read, how parts are labelled. Mixing it into this change would make one PR of two reviews.
  - **Alternatives considered:** One change for both layers, rejected for size; the media toolset first, rejected because its declaration depends on the application profile below it.

### Non-Goals

- Any change to `src/tools/media/`, beyond a renamed import. That is [0037](./0037-media-toolset-kind-profiles.md).
- Adding any application, fixture, route, or minimum version.
- Changing `scripts/identifying-content.mjs` or the fixture contract.
- Any change to the Library Management, Activity Management, or Acquisition and Import specifications, which describe `arr` behavior this change preserves.

### Follow-on changes

The changes this one exists to make reviewable, in the order they can land. None is specified here; each will be its own change document when it is written.

1. **A third media application in the arr layer.** Its descriptor and minimum version, its fixtures at that minimum (which `test/applications.test.ts` requires before the descriptor compiles), its profile, and the library, activity, acquisition, and import adapters it needs — including a record hierarchy deeper than two levels, string metadata identifiers, a second configuration pointer for a metadata profile, an open protocol set, and a retryable error class for a degraded metadata source.
2. **Its manual import and acquisition.** Per-group import, an explicit non-destructive replace flag, and a target-identity guard before an import is sent.
3. **The sanitizer's vocabulary.** Stand-ins for string identifiers and the identifying fields a music library carries, and the decision whether enumerations stay keyed by field name across applications.

## Tasks

- [x] Declare the media application set once
  - [x] Add `mediaApplicationIds` to `src/applications.ts` and derive `MediaApplication`, `mediaApplications`, and `isMediaApplication` in `src/adapters/library/model.ts` from it
  - [x] Derive `mediaApplicationSchema` in `src/tools/schemas/common.ts` from the declaration, and type the written-out `media` support lists in `src/adapters/activity/requests.ts` and `src/tools/operations.ts` as lists of `MediaApplication`
  - [x] Hold each derived enumeration equal to the declaration, each support list to members of it, and the declaration to a subset of `applicationIds`, in `test/applications.test.ts`
- [x] Describe each application once and move the library adapters onto it
  - [x] Add `src/adapters/media-application.ts` with `MediaApplicationProfile`, `mediaApplicationProfiles`, and `assertNever`, folding in `titleRoutes`, `allowedCommands`, `monitorSelections`, and the activity `MediaProfile` as a view
  - [x] Replace the conditions in `src/adapters/library/service.ts`, `titles.ts`, `files.ts`, and `changes.ts` with profile reads and builders
  - [x] Run the full suite unchanged and record the unchanged `arr` and `media` listing measurements
- [x] Move the activity and import adapters and the `arr` tool handlers onto it, and guard the result
  - [x] Replace the conditions in `src/adapters/activity/media.ts`, `src/adapters/import/candidates.ts`, `src/adapters/import/corrections.ts`, and `src/adapters/import/execute.ts` with profile reads
  - [x] Replace the conditions in `src/tools/activity.ts`, `src/tools/import-references.ts`, and `src/tools/library-change.ts` with profile reads, and the publishers in `src/tools/library.ts` with exhaustive switches
  - [x] Add `test/application-generality.test.ts` with the source scan over `src/adapters/` and `src/tools/` excluding `src/tools/media/`, the written-out allow-list, and the type-level exhaustiveness assertion
  - [x] Diff both toolsets' complete `tools/list` responses against the previous commit and record in the PR that they are byte-identical

## Open Questions

- **Does the per-application scan belong in the linter instead?** Default: the test, as decided above. If the pinned linter can forbid a comparison against two literals outside an allow-list, the test may be replaced by that rule in the same PR and the allow-list carried over.
- **Should `mediaApplicationSchema` widen automatically when the declaration does?** Default: yes. It is derived, so a third application's name is admitted by the `arr` input schemas as soon as it is declared, and the capability report and the operation registry's support lists — which stay written out, so the later change extends each one deliberately — decide what is served. An admitted application the registry does not support is refused as `unsupported_capability`, which is the existing contract for naming an application an operation does not cover.

## References

- Spec: [Architecture — Media Application Generality](../specs/architecture/#media-application-generality)
- Spec: [Media Toolset — Kinds](../specs/media-toolset/#kinds)
- Related changes: [0037-media-toolset-kind-profiles](./0037-media-toolset-kind-profiles.md), [0003-library-queries](./0003-library-queries.md), [0004-activity-diagnostics](./0004-activity-diagnostics.md), [0007-manual-import](./0007-manual-import.md), [0009-library-mutations](./0009-library-mutations.md)
