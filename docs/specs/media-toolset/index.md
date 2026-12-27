# Media Toolset

## Overview

This specification defines the `media` toolset: the smallest set of tools that manages a media library across the supported applications, talking about movies, TV series, artists, albums, and downloads rather than about Sonarr, Radarr, Lidarr, and Prowlarr. Inputs and results carry only what a caller needs for its next step. A caller finds a title, adds it, asks how it is going, and asks for a stuck download to be fixed. The server decides which application handles the request, which quality profile and root folder to use, and which upstream steps to run. Which toolset a process publishes, and the conventions every published tool shares, are owned by [Tool Contracts](../tool-contracts/).

## Background

The `arr` toolset exposes the applications' own model: application names, quality profile and root folder references, queue item kinds, plan and apply, and fourteen tools whose inputs presuppose knowing how the three applications divide the work. That suits an operator who knows them. It costs everyone else several calls and several decisions before anything happens: to add a show, a caller looks it up, observes quality profiles, observes root folders, plans the add, and applies the plan.

Most requests are simpler than that model: get this movie, follow this artist, how is that show doing, why is this album stuck. The `media` toolset serves those requests and leaves the full model to the `arr` toolset.

The toolset is built on the same adapters, upstream client, and error contract as the `arr` toolset. It changes what a caller has to know, not how the server talks to the applications.

Related behavior:

- [Tool Contracts](../tool-contracts/) owns toolset selection, published schema rules, bounded results, and the error contract.
- [Library Management](../library-management/), [Activity Management](../activity-management/), and [Acquisition and Import](../acquisition-and-import/) own the `arr` toolset's behavior over the same upstream records.
- [Architecture](../architecture/) owns environment-only configuration and the testing contract.

## Requirements

### Published Tools

- The `media` toolset MUST publish `media_find`, `media_add`, `media_status`, `media_fix`, and `media_search_again`.
- The `media` toolset MUST publish `media_remove` if and only if `ARR_MCP_MEDIA_ALLOW_REMOVE` is `true`.
- A `media` tool's name, title, description, input properties, and result fields MUST NOT name Sonarr, Radarr, Lidarr, Prowlarr, or any of their concepts that a caller would have to understand to use the tool: application, quality profile, metadata profile, root folder, indexer, download client, tag, command, plan, or opaque reference.
- Text an upstream application wrote MAY be carried in a result only as explanatory detail, never as a value a caller must interpret to choose its next call.
- When a `media` tool fails in a way it does not report itself, or produces a result its own schema refuses, a tool that changes nothing MUST advise retrying and be recoverable. Any other tool MUST NOT be recoverable, and MUST say that the outcome is unknown, not to repeat the call, and to ask the operator to check what it did.
- When a source refuses a request, the `upstream_rejection` error MUST send the caller to the operator and MUST NOT be recoverable, because the same call sends the same request again. The one exception is a `media_find` lookup, whose error MUST say to search with different text.
- When the metadata service fails a read, the remediation MUST say to retry later, and MUST name `media_status`, which can still check a title by its id if the library holds it. A `media_find` by a name instead follows [Find](#find).
- When a call is stopped because an earlier change may not have finished, the error MUST say to retry later and, if that persists, to ask the operator to check it. Where only a restart ends the hold, it MUST name the operator instead and MUST NOT be recoverable.
- A `media` tool MUST NOT accept a plan reference, a mode, or any other two-step confirmation input; every call acts on its own and its result MUST state what it did.

#### Scenario: List the media toolset

- **GIVEN** the `media` toolset is selected and `ARR_MCP_MEDIA_ALLOW_REMOVE` is absent
- **WHEN** a caller lists tools
- **THEN** exactly `media_find`, `media_add`, `media_status`, `media_fix`, and `media_search_again` are published, and none of their schemas or descriptions names an *arr application

### Minimal Footprint

The toolset exists to be the smallest surface that manages a library across the supported applications. Every input and result field below is there because a caller needs it to take the next step; anything a caller could do without is left out.

- A `media` tool MUST accept only the inputs this specification names for it, and its result MUST carry only the fields this specification names for it plus the shared errors and warnings.
- A `media` tool MUST NOT offer detail levels, projections, paging, or continuation; every list it returns is bounded by this specification instead.
- A `media` tool's text summary MUST be a single line.
- The complete `tools/list` response for the `media` toolset, with `media_remove` published, MUST be at most 13 500 bytes.

#### Scenario: The whole toolset is cheap to list

- **GIVEN** the `media` toolset is selected and removal is enabled
- **WHEN** a caller lists tools
- **THEN** the response is at most 13 500 bytes, and every input property it publishes is one this specification names

### Kinds

A kind of title is the `media` toolset's unit of vocabulary: `movie`, `series`, `artist`, and `album`. Everything a `media` tool decides about a title, it decides from the kind.

- The kinds MUST be `movie`, `series`, `artist`, and `album`, and every `media` tool that accepts or returns a kind MUST accept or return exactly the declared kinds.
- Each kind MUST be declared once, and that declaration MUST name the one application that serves it, the library record a title of it becomes, the metadata lookup that answers for it, the unit the library counts and searches for it, how a download's parts are labelled, the deployment-default settings a new title of it needs, and the words a result uses for it.
- Several kinds MAY be served by one application; a kind MUST NOT be served by more than one.
- A `media` tool MUST decide what to do with a title from its kind's declaration alone, never from which application answered, so a kind added later is served by its own declaration or not at all.
- A kind whose application is not configured MUST be refused with `unconfigured_application` and a remediation naming the kind rather than the application.
- Whether a title is in the library MUST be decided by its kind's declaration: a movie, a series, or an artist is in the library when its application holds its record, and an album is in the library when its application holds it monitored, since the application keeps an unmonitored record for every album its metadata profile admits for an artist it holds.

#### Scenario: Ask for a kind the deployment does not serve

- **GIVEN** only movies are served by this deployment
- **WHEN** a caller adds a series
- **THEN** the call fails with `unconfigured_application`, and the remediation says TV series are not available here without naming an application

### Media Identity

- Each kind MUST be identified by `kind` and the identifier its metadata source gives a title: a movie by `kind: "movie"` and its TMDB id, a series by `kind: "series"` and its TVDB id, an artist by `kind: "artist"` and its MusicBrainz artist id, and an album by `kind: "album"` and its MusicBrainz release-group id.
- An `id` a caller passes MUST be, for a movie or a series, a positive integer of at most 9007199254740991 (2^53 − 1, the largest safe integer) or the same number as a string of digits with no leading zero, both naming the same title, and for an artist or an album a lowercase MusicBrainz UUID. The published form and a refusal name only the digits, since no id either source issues comes near that bound.
- An `id` in any other form MUST be refused with `invalid_input` before any upstream request, and the message MUST name the kind and the form its `id` needs.
- Every `media` tool that takes an `id` MUST publish it as a plain string, with no integer alternative, and its generated documentation MUST state which form each kind takes. An integer is accepted without being published, as [Tool Contracts](../tool-contracts/#stable-typed-surface) allows for this input alone.
- Every `media` tool that acts on a title MUST accept that pair as its only identification of the title.
- Every title a `media` tool returns MUST carry its kind and id, so any result can be passed to any other `media` tool without translation. A result carries a movie's or a series' id as an integer, which the server accepts as it came; a host that holds a call to the published schema sends the same digits as a string.
- A `media` tool MUST NOT require a value that an earlier call minted, and an id MUST remain valid across server restarts.

#### Scenario: Identity survives a restart

- **GIVEN** a caller found a series and received its kind and id
- **WHEN** the server restarts and the caller passes that pair to `media_status`
- **THEN** the series' status is returned, with no stale-reference error

#### Scenario: A host that can only send strings

- **GIVEN** a host that holds every call to the published input schema, and a series `media_find` returned with an integer id
- **WHEN** the caller passes that id's digits as a string to any `media` tool
- **THEN** the call acts on the same title the integer names

#### Scenario: An id of another kind's form

- **GIVEN** a caller passes an integer id for an album
- **WHEN** any `media` tool that takes an `id` is called
- **THEN** the call is refused saying an album needs a lowercase MusicBrainz UUID, and no instance is asked anything

### Deployment Defaults

- Each kind's declaration names the settings a new title of it needs — a quality profile and a root folder for every kind, and a metadata profile for an artist or an album — and each setting MUST be read from the variable `ARR_MCP_MEDIA_<KIND>_<SETTING>`, with the kind and the setting written in upper case as the table shows, and from nothing else.
- The quality profile, root folder, and metadata profile used for a new title MUST come from these environment variables, read once at startup:

  | Variable | Meaning |
  |---|---|
  | `ARR_MCP_MEDIA_MOVIE_QUALITY_PROFILE` | Quality profile name for new movies |
  | `ARR_MCP_MEDIA_MOVIE_ROOT_FOLDER` | Root folder path for new movies |
  | `ARR_MCP_MEDIA_SERIES_QUALITY_PROFILE` | Quality profile name for new series |
  | `ARR_MCP_MEDIA_SERIES_ROOT_FOLDER` | Root folder path for new series |
  | `ARR_MCP_MEDIA_ARTIST_QUALITY_PROFILE` | Quality profile name for new artists |
  | `ARR_MCP_MEDIA_ARTIST_ROOT_FOLDER` | Root folder path for new artists |
  | `ARR_MCP_MEDIA_ARTIST_METADATA_PROFILE` | Metadata profile name for new artists |
  | `ARR_MCP_MEDIA_ALBUM_QUALITY_PROFILE` | Quality profile name for the artist an album add creates |
  | `ARR_MCP_MEDIA_ALBUM_ROOT_FOLDER` | Root folder path for the artist an album add creates |
  | `ARR_MCP_MEDIA_ALBUM_METADATA_PROFILE` | Metadata profile name for the artist an album add creates |
  | `ARR_MCP_MEDIA_ALLOW_REMOVE` | `true` publishes `media_remove`; absent or `false` does not |

- Where a folder variable is absent and the instance has exactly one root folder, that one MUST be used; where it is absent and the instance has several, `media_add` MUST fail with `deployment_configuration`.
- For a call that names no `resolution`, and for every add of a kind with no quality axis, the same rule MUST decide the quality profile: the configured one, else the only one, else `deployment_configuration`. A call that names a `resolution` has its profile chosen by [Resolution](#resolution) instead, and an absent profile variable is then no failure.
- An artist's metadata profile MUST be the configured one, else the only metadata profile other than the application's reserved empty one, else `deployment_configuration`. An album's MUST be the configured one, else the reserved empty profile, so the artist an album add creates holds only the albums added to it.
- A variable that names a profile or folder the instance does not have MUST fail every `media_add` that resolves that kind's defaults with `deployment_configuration`, whether or not the call names a `resolution`, so a stale setting is reported rather than silently bypassed. An add that resolves no default is not failed by a stale variable, because the variable decides nothing it sends: an add of a title already in the library consults no default and succeeds with `already_in_library` as [Add](#add) requires, and an album add whose artist is already in the library consults none either, as below.
- A `deployment_configuration` failure caused by one of these variables MUST carry a remediation naming the variable the operator has to set or correct, and every `deployment_configuration` failure MUST add nothing.
- Where the missing quality profile is the only problem, and the same add would find one with a `resolution` that a profile has, or without the one it names, the remediation MUST also name that form of the add, with each such resolution that would find one, and the error MUST be recoverable. A kind with no quality axis never has another form.
- An album add whose artist is already in the library — whether the application holds no record of the album or holds it unmonitored — MUST neither read nor validate the album kind's variables; they matter only to an add that creates the album's artist, so a stale one fails only such an add.
- These defaults MUST be resolved against the instance when a title is added, not at startup, so an instance that is unreachable when the server starts does not prevent it from starting.
- `ARR_MCP_MEDIA_ALLOW_REMOVE` MUST accept exactly `true` and `false`.

Setting any of these variables while the `media` toolset is not selected, or setting one to an unusable value, rejects startup as [Architecture — Environment-Only Instance Configuration](../architecture/#environment-only-instance-configuration) requires.

#### Scenario: One root folder needs no configuration

- **GIVEN** the movie instance has exactly one root folder and `ARR_MCP_MEDIA_MOVIE_ROOT_FOLDER` is absent
- **WHEN** a caller adds a movie
- **THEN** the movie is added under that root folder

#### Scenario: One album needs no metadata profile setting

- **GIVEN** `ARR_MCP_MEDIA_ALBUM_METADATA_PROFILE` is absent and the album's artist is not in the library
- **WHEN** a caller adds the album
- **THEN** the artist is added with the application's reserved empty metadata profile, so no other album of the artist joins the library

#### Scenario: Ambiguous defaults

- **GIVEN** the series instance has one root folder and two usable quality profiles whose cutoffs are 720p and 1080p, and both `ARR_MCP_MEDIA_SERIES_QUALITY_PROFILE` and `ARR_MCP_MEDIA_SERIES_ROOT_FOLDER` are absent
- **WHEN** a caller adds a series that is not in the library without a `resolution`
- **THEN** nothing is added, and the call fails with `deployment_configuration` naming `ARR_MCP_MEDIA_SERIES_QUALITY_PROFILE` and offering an add with resolution 720p or 1080p; the same add with either succeeds with the profile [Resolution](#resolution) chooses

### Resolution

A caller asks for a resolution, never for a quality profile. The server turns one into the other. Resolution is the axis on which movies and series measure quality; artists and albums have no such axis. A kind's declaration names the axis its profiles are chosen on, or that it has none.

- The accepted resolutions MUST be `480p`, `576p`, `720p`, `1080p`, and `2160p`.
- A quality profile's resolution MUST be the resolution of its cutoff quality, or of the highest-resolution quality in its cutoff group. A profile whose cutoff has no known resolution has no resolution, and MUST NOT be chosen by resolution.
- Asked for a resolution, the server MUST choose among the profiles of the title's kind whose resolution equals it. Where none does, it MUST choose among those whose resolution is nearest to it, and the lower of two equally near resolutions wins.
- Among several candidates, the server MUST prefer the configured [deployment default](#deployment-defaults) profile when one is configured and it is one of them, then the profile allowing the fewest qualities, then the profile whose name sorts first.
- A call that names a `resolution` for a kind with no quality axis MUST be refused with `invalid_input` before any upstream request, and that kind's profile MUST be chosen by [Deployment Defaults](#deployment-defaults) alone.
- Where no profile of the kind has a resolution, a request for one MUST fail with `deployment_configuration`, with a remediation saying the operator has to give a quality profile a cutoff with a known resolution, and with the add without a `resolution` where [Deployment Defaults](#deployment-defaults) says so.

#### Scenario: Ask for 4K

- **GIVEN** the movie instance has profiles whose cutoffs are 720p, 1080p, and 2160p
- **WHEN** a caller adds a movie with `resolution: "2160p"`
- **THEN** the 2160p profile is used, and the result reports `2160p`

#### Scenario: Nearest available

- **GIVEN** the series instance's profiles have cutoffs of 720p and 1080p only
- **WHEN** a caller adds a series with `resolution: "2160p"`
- **THEN** the 1080p profile is used, and the result reports `1080p`, so the caller can see the request was not met exactly

### Find

- `media_find` MUST accept `text`, a search text of 1 to 200 characters containing at least one character that is not whitespace, and an optional `kind`, and MUST search every configured kind when `kind` is absent.
- Whitespace surrounding `text` MUST be ignored: the search MUST be for the text without it.
- A `text` that is only whitespace MUST be refused with `invalid_input` before any upstream request, since it names nothing to search for.
- Where `text` is a MusicBrainz UUID, the artist and album kinds MUST look that id up rather than search for it by name; every other kind searches the text as it would any other.
- Each returned title MUST carry exactly its kind, id, title, year when known, and `in_library`. An album's title MUST name its artist and the album, so two albums of one name can be told apart.
- `media_find` MUST return at most 5 titles per kind, in the order the metadata source ranked them.
- A kind that could not be searched MUST be named in the result as unavailable, with its normalized error, beside the titles of the kinds that could, rather than failing the call.
- When the metadata service fails the lookup of a text that is not a MusicBrainz id, with or without the prefix that makes the lookup one by id, the remediation MUST say to retry later, and MUST offer a search by MusicBrainz id, as one that can still find a title already in the library.
- `media_find` MUST NOT change any upstream state.

#### Scenario: Find a title that exists as both a film and a show

- **GIVEN** both kinds are configured
- **WHEN** a caller finds "The Office" with no kind
- **THEN** movie and series matches are returned together, each with its kind, id, title, year, and whether it is already in the library

#### Scenario: Find an album by its MusicBrainz id

- **GIVEN** the music kinds are served and the metadata service's name search is failing
- **WHEN** a caller finds an album's MusicBrainz release-group id with `kind: "album"`
- **THEN** the album is returned with its kind, id, title naming its artist, year, and whether it is in the library

#### Scenario: One kind's source is down

- **GIVEN** both kinds are configured and the series instance is unreachable
- **WHEN** a caller finds a title with no kind
- **THEN** the movie matches are returned and the series kind is reported unavailable, in one successful result

#### Scenario: Search text that is only whitespace

- **GIVEN** both kinds are configured
- **WHEN** a caller finds `"   "`
- **THEN** the call fails with `invalid_input`, and no instance is asked anything

### Add

- `media_add` MUST accept a title's kind and id, an optional `resolution` for a kind whose quality axis is resolution, for a series only an optional `episodes` choice of `all` or `future`, and for an artist only an optional `albums` choice of `all` or `future`, each defaulting to `all`.
- The quality profile MUST be the one [Resolution](#resolution) chooses when the call names a `resolution`, and the one [Deployment Defaults](#deployment-defaults) decides otherwise.
- `media_add` MUST add the title with the [deployment defaults](#deployment-defaults), monitored, with every other new-record setting taken from the metadata the application's own lookup proposes, and MUST start a search for its missing media.
- Adding a title already in the library MUST succeed with the outcome `already_in_library`, MUST NOT change the existing record, and MUST NOT start a search, including when the title was added by another call between this call's check and its add.
- An add the source answers with a conflict, where the title is not found in the library afterwards, MUST fail with `conflict` and say to find the title again before retrying. For a movie, series, or artist it MUST say that the call added nothing; for an album it MUST say that the call did not add the album but may have added its artist or removed an import-list exclusion, to retry only if the album is not in the library, and to ask the operator to refresh the artist if the retry is refused as well, as [Library Management](../library-management/#lookup-and-add) explains. Where the album is found afterwards, the outcome is `already_in_library`, and the result MUST warn that the call may have added the album's artist or removed an import-list exclusion.
- An add whose create may have taken effect, where the title is not found in the library afterwards, MUST NOT be recoverable, and its remediation MUST say that what the add did is unknown, not to repeat it, and to ask the operator to check it.
- An album add MUST leave the album monitored and MUST NOT monitor any other album; where it adds the album's artist, that artist MUST monitor neither its existing albums nor albums the metadata source later reports.
- An add of an album whose artist is in the library MUST be decided by what the application holds of the album: no record, and the album is added monitored under that artist and searched for, nothing about the artist changes, and the outcome is `added`; an unmonitored record, as the next requirement states; a monitored record, and the album is already in the library, so the outcome is `already_in_library` and nothing is sent.
- Within one process, adds and removals of an artist or of its albums MUST run one at a time per artist, from before the call checks whether the artist is in the library until its write returns, so two overlapping adds of albums of one new artist cannot both find the artist absent; the later call MUST decide from what the earlier one left.
- Before an album add whose artist is in the library sends anything, and before removing an album, `media_add` and `media_remove` MUST confirm that the application has finished applying the monitoring choices it records when an artist is added; until it has, the call MUST fail with `conflict`, which is recoverable, and send nothing, because those choices set the monitoring of every album the artist has and would undo the call after it reported success.
- An add of an album the application holds unmonitored MUST monitor it and search for it, change nothing else, and report `added`; where the album's artist is not monitored, the result MUST warn that the album will not be searched for again until it is.
- When such an add got no usable answer to its monitoring request and no reading shows the same album monitored, or that request was answered but the reading after it still shows the same album unmonitored, the error MUST NOT be recoverable, and its remediation MUST say that the album may still become monitored, that no search was started, and to ask the operator to check the album. The same album is the same record with the same MusicBrainz id, whichever artist it is filed under by then.
- When a reading showed the same album monitored, or the monitoring request was answered and no reading shows the same album unmonitored, but what has to be read before the search could not be confirmed, the remediation MUST name what helps, since repeating the add of a monitored album starts no search:
  - Where only the operator can clear the cause, the error MUST NOT be recoverable and MUST name that first. Where the cause can end by itself, it MUST say to wait, and where that is the artist's unfinished setup, that this is what to wait for. Where the album or its artist changed or is gone, it MUST say so.
  - In every case it MUST then say to check `media_status`, to add the album again if it is not in the library, to use `media_search_again` if it counts as missing, and to ask the operator to check why if it does not count as missing although files are missing.
- When such an add's search is refused, the error MUST NOT be recoverable and MUST ask the operator to check the album and start a search for it if it needs one, except after a rate limit on an album that [Search Again](#search-again) would search for as last read, with its artist read as monitored both times, with the album and by itself: then it MUST be recoverable, and MUST say to wait for the rate limit to clear and then use `media_search_again`.
- When such an add's search was sent and its failure does not prove that it did not start, the error MUST NOT be recoverable, and its remediation MUST be the one [Search Again](#search-again) requires.
- When such an add's search failed, refused or not, a warning that the album's artist is not monitored MUST NOT say that the album has to be searched for again, because the error says who decides that.
- An id the metadata source does not know MUST fail with `not_found`.
- The result MUST carry the title, exactly one outcome, `added` or `already_in_library`, and the resolution of the profile the title now has when that profile has one.
- An add of a title already in the library MUST NOT change its profile, whatever `resolution` asked for; the result reports the existing profile's resolution, so the caller can see it differs.

#### Scenario: Add a movie

- **GIVEN** a movie that is not in the library and unambiguous deployment defaults
- **WHEN** a caller adds it
- **THEN** the movie is added monitored with the configured profile and folder, a search for it is started, and the outcome is `added`

#### Scenario: Add twice

- **GIVEN** a series is already in the library
- **WHEN** a caller adds it again
- **THEN** the outcome is `already_in_library`, and the existing series' monitoring and settings are unchanged

#### Scenario: Add one album

- **GIVEN** an album whose artist is not in the library
- **WHEN** a caller adds the album
- **THEN** the album and its artist are added, the artist and only that album are monitored, a search for it is started, and both are still monitored after the application's first refresh of the artist

#### Scenario: Add a second album of the same artist

- **GIVEN** an earlier add of one album created its artist, the application holds no record of another album of that artist, and `ARR_MCP_MEDIA_ALBUM_ROOT_FOLDER` now names a folder the instance does not have
- **WHEN** a caller adds the second album
- **THEN** the second album is added monitored under the existing artist and searched for, no deployment default is consulted, and the artist's folder, profiles, and monitoring are unchanged

#### Scenario: Add a second album before the first add has settled

- **GIVEN** an add of one album created its artist moments ago, and the application has not yet applied that artist's initial monitoring choices
- **WHEN** a caller adds another album of the same artist
- **THEN** the call fails with `conflict` and nothing is sent, and the same call once the application has applied them adds the album and leaves it monitored

#### Scenario: Follow an artist's new albums

- **GIVEN** an artist that is not in the library
- **WHEN** a caller adds it with `albums: "future"`
- **THEN** the artist is added with only albums released after the add monitored

#### Scenario: Add a series for new episodes only

- **GIVEN** a series that is not in the library
- **WHEN** a caller adds it with `episodes: "future"`
- **THEN** the series is added with only episodes that have not yet aired monitored

### Status

- `media_status` MUST accept either nothing, for an overview, or a title's kind and id, for that title.
- A download the applications list once per episode it covers, such as a season pack, MUST be reported as one download, identified by the download rather than by any one of its rows.
- Every download it reports MUST carry its title — a movie's, a series', or an album's — for a series download an `episodes` label naming every episode it covers as comma-separated runs (`S02E03`, `S02E01–E10`, `S01E09–E10, S02E01`), and exactly one state: `queued`, `downloading`, `waiting`, `importing`, or `stuck`.
- A download MUST carry its release's resolution when the release's quality names one.
- A `downloading` download MUST also carry its progress as a whole percentage, and a `stuck` download MUST also carry a one-sentence reason and the remedy `media_fix` would apply to it if state did not change: `replace`, `import`, or `none`.
- A download [held](#fix) for an import MUST be reported `importing`.
- The overview MUST carry the kinds this deployment serves, its downloads, the titles imported in the last 7 days with their dates, and the titles or episodes due in the next 14 days with their dates.
- A title's status MUST carry `in_library`; for a title in the library it MUST also carry whether it is monitored, the resolution its profile targets when it has one, the distinct resolutions of the files the library holds for it, how many of its units the library has and how many of its monitored, released units it lacks — a movie is its own unit, a series' units are its episodes, an artist's are its albums, and an album is its own — its downloads, and its next due date when one is known. An episode is monitored only when it and its series both are, and an album only when it and its artist both are; a unit the library does not monitor is never counted as lacking, however long it has been released. An album the library has some but not every track of is lacking.
- Every list in a status result MUST hold at most 10 entries, and a list cut short MUST carry the total it was cut from.
- `media_status` MUST NOT change any upstream state.

#### Scenario: Overview with a stuck download

- **GIVEN** one download is progressing and another failed in the download client while the application still tracked it as downloading
- **WHEN** a caller asks for the overview
- **THEN** the first is reported `downloading` with its percentage, and the second is reported `stuck` with its reason and the remedy `replace`

#### Scenario: An unmonitored season is not missing

- **GIVEN** a series in the library monitors only season 1, and seasons 1 and 2 each have released episodes with no file
- **WHEN** a caller asks for its status
- **THEN** the count of what it lacks covers season 1's episodes only

#### Scenario: Status of a title not in the library

- **GIVEN** a movie that is not in the library
- **WHEN** a caller asks for its status
- **THEN** the result carries `in_library: false` and nothing else about the title, rather than failing

### Fix

- `media_fix` MUST accept a title's kind and id and MUST act on the title's downloads that are `stuck` when the call re-reads them, at most 10 per call, in the order the queue lists them, acting once per download however many episode or album rows the applications list for it.
- Where the applications do not identify which rows belong to one download, the remedy for those rows MUST NOT be `import`.
- A `stuck` download whose remedy is `replace` MUST be blocklisted, removed from the download client together with its downloaded data, and replaced by the application's own search for another release.
- A `stuck` download whose remedy is `import` MUST have its import started, and that remedy MUST apply only when every file the download holds is importable without any correction and the library's own records show no file for any movie, episode, or track those files map to.
- Where the library's records cannot establish that a mapped movie, episode, or track has no file, the remedy MUST be `none`.
- For an album, the remedy MUST NOT be `import` unless the files map to the album's selected release and form the whole album group the application would validate — the download's own files, with the library's existing tracks of the album serving only as the context the application validates them against — and MUST be `none` for a download whose rows cover an album that is neither the title nor, for an artist, one of its albums, judged from every row of the download whatever artist it names, and `none` when the download's rows cannot all be read within the server's read bound.
- A `stuck` download whose remedy is `none` MUST be left untouched.
- A remedy `media_fix` chooses MUST NOT delete or replace any file already in the library; `media_fix` MUST NOT act on a download in any state other than `stuck`, and MUST NOT act on any other title's downloads.
- Immediately before an import is sent, `media_fix` MUST check once more that the library's records show no file for every movie, episode, or track the import is for, and MUST otherwise not send it and report the download `none` with its reason. A file that appears for one of those movies, episodes, or tracks after that final check and before the instance runs the import, for example from the instance's own automatic import of another download, is outside what this server can observe or prevent, because the applications' manual import cannot be told to refuse an existing file when it runs; that case is accepted.
- Where an application's import command does not itself re-validate the mapping it is sent, as Lidarr's does not, `media_fix` MUST have the application re-validate the exact files and mapping immediately before sending the import, and MUST NOT send it unless the mapping that re-validation returned is, element for element, the mapping the import carries; otherwise it MUST report the download `none` with its reason.
- `media_fix` MUST NOT ask an application to replace every existing file of the record it imports into, and MUST send the non-destructive value explicitly wherever the application defaults to the destructive one; it MUST NOT ask an application to change which releases of an album it will accept.
- `media_fix` MUST re-read each download immediately before acting on it, and MUST decide its remedy from that reading rather than from any earlier status result.
- The result MUST carry, for each download the call considered, its title and `episodes` label exactly as [Status](#status) reports them, and either the action taken, `replaced` or `import_started`, or `none` with a one-sentence reason, and MUST carry how many stuck downloads it left for a later call; a title with nothing stuck MUST produce an empty list.
- While one call in this process is acting on a download, or the download is held, no other `media_fix` call MUST act on that download; a call that meets such a download MUST report it `none` with a reason saying it is already being fixed.
- After the call that acted on it, a download MUST stay held for an import the source accepted, and for an import or a replacement that got no usable answer. The hold ends when a later call checks it and finds one of these:
  - For an accepted import, the source reports that it has ended or, for a movie or series, no longer has a record of it.
  - For a movie's or series' fix with no usable answer, the download has left the queue; or, for an import, everything it was for has a file, or at least 2 minutes have passed and the source lists no import that may be unfinished; or 30 minutes have passed, even if nothing shows what the fix did.
  - For an artist's or album's fix with no usable answer, where the answer showed that the request had arrived: the download has left the queue, for a replacement; or at least 2 minutes have passed since that answer and every command the source lists has ended, for an import. Where no such answer came, only a restart ends the hold.
- When an import or a replacement got no usable answer, the error MUST NOT be recoverable, and its remediation MUST send the caller to the operator: not to call `media_fix` for the title again until the operator has checked what became of it, unless a restart is needed. An error of that result that would otherwise be recoverable MUST NOT be, and MUST carry that advice too.
- Where only a restart ends a hold that a `media_fix` result reports, whichever change left it and in whichever call, the errors over such holds and over the call's own unanswered writes MUST carry one advice instead: to ask the operator to verify, before restarting, that all imports have ended and that no outstanding request can still start an import, change records or delete files. In a result with an unanswered write of its own, an error that would otherwise be recoverable MUST carry it too.
- When no more fixes can start, the reason MUST say to try again later if a slot can free itself, and MUST name the operator if only a restart frees one.
- A download whose file paths are ambiguous MUST be reported `none` with a reason saying that a person has to import its files.
- An artist id the library does not hold MUST fail with `conflict` and a remediation to find the title again and make sure it is the intended one, to add it with `media_add` first if it is not in the library, to retry with the other id if it is in the library with another one, because the artist may have been merged into another, and to ask the operator to check it if it is in the library with the id that was used. Any other title that is not in the library MUST fail with `conflict` and a remediation pointing to `media_add`.
- Calling `media_fix` again, sequentially or concurrently, MUST NOT repeat an action on a download that is held or that a replacement removed from the queue.

#### Scenario: Replace a failed download

- **GIVEN** a series episode's download failed in the download client while the application still tracked it as downloading
- **WHEN** a caller fixes that series
- **THEN** the release is blocklisted, the failed download and its data are removed from the client, a replacement search is left to the application, and the result reports `replaced`

#### Scenario: Nothing to fix

- **GIVEN** a movie whose only download is progressing normally
- **WHEN** a caller fixes it
- **THEN** no upstream change is made, and the result's list is empty

#### Scenario: An import needs a human

- **GIVEN** a completed download whose import is blocked because the application could not tell which episode a file is
- **WHEN** a caller fixes that series
- **THEN** the download is left untouched, and the result reports `none` with a reason saying a file could not be matched to an episode

### Search Again

- `media_search_again` MUST accept a title's kind and id and, for a series, an optional `season` and an optional `episode` within that season.
- For a movie, a whole series, a season, an artist, or an album, it MUST start the application's own search for exactly the released, monitored units within that scope that the library lacks, an episode being monitored only when it and its series both are and an album only when it and its artist both are; it MUST NOT search for a unit the library does not monitor.
- For one episode named by its `season` and `episode`, it MUST start the search for that episode when it is released and the library has no file for it, whether or not it is monitored: naming it is an explicit request.
- It MUST NOT search for media the library already has or choose or download a specific release itself.
- When nothing in scope is missing, it MUST start no search.
- A title that is not in the library MUST fail with `conflict` and a remediation pointing to `media_add`.
- When the search was sent and its failure does not prove that it did not start, the error MUST NOT be recoverable, and its remediation MUST say that the search may have started, not to search again, and to ask the operator to check what became of it.
- The result MUST carry only the title, the scope, and how many units were searched for. [Status](#status) shows what the title is downloading.

#### Scenario: Search one season again

- **GIVEN** a series in the library is missing episodes in season 2
- **WHEN** a caller searches season 2 again
- **THEN** a search starts for season 2's missing episodes only, and the result names the series, season 2, and how many episodes were searched for

#### Scenario: An unmonitored season is skipped

- **GIVEN** a series in the library monitors only season 1, and seasons 1 and 2 each have released episodes with no file
- **WHEN** a caller searches the whole series again
- **THEN** a search starts for season 1's missing episodes only, and searching season 2 alone starts no search

#### Scenario: Search one named episode of an unmonitored season

- **GIVEN** a series in the library does not monitor season 2, and its released episode 3 has no file
- **WHEN** a caller searches season 2, episode 3 again
- **THEN** a search starts for that episode, and the result reports one searched for

#### Scenario: Nothing is missing

- **GIVEN** a movie in the library that already has its file
- **WHEN** a caller searches it again
- **THEN** no search starts, and the result reports zero searched for

### Remove

- `media_remove` MUST accept a title's kind and id and an optional `delete_files` flag that defaults to `false`.
- It MUST remove the title from the library, MUST delete the title's files only when `delete_files` is `true`, and MUST NOT exclude the title from future additions.
- Removing an album MUST stop the library monitoring it and MUST NOT delete its record, which the application would re-create; it MUST delete the album's files only when `delete_files` is `true`.
- Where removal deletes a title's files and takes it out of the library in separate requests, the files MUST be deleted first, and a deletion that fails, wholly or in part, MUST leave the title in the library and fail the call, so a retry that is known to be safe still finds the title and finishes both.
- Removing a title that is not in the library, including one another call removed in the meantime, MUST succeed with the outcome `not_in_library` and change nothing.
- The result MUST carry the title, exactly one outcome, `removed` or `not_in_library`, and whether files were deleted, except that a `removed` result of a call with `delete_files: true`, for a kind whose declaration says its application deletes a title's files only after answering the request that removes it, as Lidarr does for an artist, MUST NOT report files deleted, and MUST instead warn that their deletion was requested and is carried out by the application, unconfirmed. A call without `delete_files: true` reports no files deleted and no such warning, and a `not_in_library` result requests no deletion and claims none.
- When the answer to an artist removal that deletes files is lost and the artist cannot be confirmed gone, the error MUST NOT be recoverable, and its remediation MUST keep the warning to wait for folder deletion to finish before re-adding the artist or reusing the folder, MUST send the caller to the operator to verify completion and check the library, and MUST NOT advise a repeat.
- When a removal stops after files were deleted and none of its writes has an unknown outcome, the `partial_failure` MUST say to find the title again, make sure it is still the intended one, and remove it again with `delete_files: true`. Where a failure stopped it that can end by itself, the `partial_failure` MUST say first to wait until that is over, and, where that is a failing metadata service, that `media_status` can still check the title by its id until then if it is in the library, and MUST be recoverable; where only the operator can end it, the `partial_failure` MUST name the operator's step first, MUST say to repeat only once the operator says the cause is cleared, and MUST NOT be recoverable. Where the result lists that failure too, it MUST carry the same remediation, so nothing in the result advises a retry before the title is confirmed.
- When a removal stops after files were deleted because the title has left the library meanwhile, the error MUST instead say that removing it again does nothing, and MUST NOT be recoverable. When it stops because the title or what it is filed under changed, the error MUST say so, and MUST say to find the title again, make sure it is still the intended one, and remove it again with `delete_files: true`.
- When a title's removal, a file deletion, or a monitoring change got no answer, or failed without proving that it did nothing, and the reading after it does not show what it did, the outcome is unknown. So it is when a monitoring change was answered and the reading after it succeeds but does not show it applied, except that a call that deleted no files and then finds the album gone from the library, by its id and by its record, reports `not_in_library`. Where the outcome is unknown, the error MUST NOT be recoverable, and its remediation MUST send the caller to the operator and MUST NOT advise a repeat.
- When a monitoring change was answered and only the reading after it failed, the outcome does not count as unknown, because a repeat reads first and sends at most the same change. The error MUST give the next step of the failed reading, or, where the call deleted files, the advice for a removal that a failure stopped after that.
- An artist id that was merged into another MUST fail with `conflict` and a remediation to find the title again and make sure it is the intended one, to retry with the other id if it is in the library with another one, and otherwise to ask the operator to check it.

#### Scenario: Remove and keep the files

- **GIVEN** removal is enabled and a movie with a file is in the library
- **WHEN** a caller removes it without `delete_files`
- **THEN** the movie leaves the library, its file stays on disk, and the result reports `removed` with no files deleted

## Design

### Architecture

The `media` tools sit beside the `arr` tools, not on top of them. Each calls the same adapters and upstream client the `arr` tools' handlers use, and resolves its targets from stable ids within the same call: a TMDB, TVDB or MusicBrainz id becomes a library record, the library record's id scopes queue and history reads, and the queue row read immediately before acting is what a remedy is decided from. No `media` tool goes through an `arr` tool or mints a reference for a caller to hold.

```mermaid
flowchart LR
  caller[MCP caller] --> media[media tools]
  caller --> arr[arr tools]
  media --> adapters[Library, activity, acquisition and import adapters]
  arr --> adapters
  adapters --> client[Upstream client]
  client --> sonarr[Sonarr]
  client --> radarr[Radarr]
  client --> lidarr[Lidarr]
  client --> prowlarr[Prowlarr]
```

Kind selects the application: movies go to Radarr, series to Sonarr, and artists and albums to Lidarr. Each kind is declared once, as [Kinds](#kinds) requires, and the declaration carries everything a tool decides from it: the application, the lookup and the library record, the identifier a title is named by, the unit the library counts and searches — a movie is its own unit, a series is counted and searched by episode, an artist by album, and an album is its own unit — how a download's parts are labelled, the monitoring choice an add accepts, the axis a quality profile is chosen on, the deployment-default settings a new title needs, and the words a result uses. Where a decision is a name, the declaration holds the name; where it is a shape, such as reading a title's units from the library, it holds the function. The tools read the declaration of the kind they were given and never ask which application answered. The one table that runs the other way — which kind a download of a given application is reported as — is exhaustive over the applications, so an application described below the toolset but not placed in a kind fails to compile rather than being reported as the wrong kind. Prowlarr is never addressed by a `media` tool directly; its indexer status may inform an explanation that search sources are failing.

### Download States

The five states are this toolset's own vocabulary over the applications' queue evidence. The first line that matches decides. Unless the client is unavailable, an import's tracked state comes before the client's status, because the applications keep it while that status goes on changing. The mapping is:

| Upstream evidence | State |
|---|---|
| It is [held](#fix) for an import | `importing` |
| It is held for a replacement | `stuck` |
| Delayed or fallback pending release | `waiting` |
| Client unavailable | `stuck` |
| Tracked as import blocked or import failed, or as pending import with a warning or error | `stuck` |
| Failed in the client, and either its tracked state is missing or unreadable, or it is tracked as pending import and its tracked status is missing or unreadable | `stuck` |
| Tracked as pending import, importing, or imported, or completed in the client with no tracked state | `importing` |
| Failed in the client, or tracked as failed or failed pending | `stuck` |
| Queued or paused in the client | `queued` |
| A warning from the client, or a warning or error on the tracked download, such as a stalled download | `stuck` |
| Downloading in the client, and tracked as downloading or with no tracked state | `downloading` |
| Anything else, such as evidence that is missing or unreadable | `stuck` |

The first two lines settle the whole download. Otherwise, a download listed in several queue rows takes the most pressing state among them: `stuck`, then `importing`, `downloading`, `queued`, and `waiting`.

The remedy for a `stuck` download is `none` while it is held for a replacement, because it is already being fixed. Otherwise the first line below that matches any of its stuck rows decides. Each line names the line of the state table that decided the row: "failed" is "Failed in the client, or tracked as failed or failed pending", and "stalled" is the warning or error line where the application tracks the download as downloading and the client's status is known.

| Stuck because | Remedy |
|---|---|
| The download client is unavailable | `none`, because no change can reach the client |
| The download failed or stalled, but the queue does not say which download it is | `none`, with the reason |
| The download failed or stalled | `replace` |
| The queue does not say enough to tell what is wrong: the warning or error line where the download is not stalled, the line for a failure in the client beside missing or unreadable evidence, or the last line | `none`, with the reason |
| Import failed | `none`, with the reason |
| Import blocked, or pending with a warning or error, but the queue does not say which download it is | `none`, with the reason |
| Import blocked, or pending with a warning or error, a scan finds every file importable with no correction, and the library's records show no file for any movie, episode, or track the files map to — for an album, into its selected release and as its whole album group | `import` |
| Import blocked, or pending with a warning or error, for any other reason, including that the library already has a file for a mapped movie, episode, or track or its records cannot say | `none`, with the reason |

What the queue leaves out is not read as a "no". Another download whose rows do not rule out an import into the same movie, episode, or album holds an `import` back, and a queue row that belongs to a download without saying which does not show that a replaced or imported download has left the queue.

### Business Logic

`media_add` reuses the `arr` toolset's lookup-by-id and duplicate detection, so an add can never create a second record for a title. Its idempotency comes from that state check rather than from an apply record: repeating an add finds the record the first call made. After a create whose answer was lost, a repeat that still does not find the title would send another create, so [Add](#add) advises against one.

`media_fix` gets the same property from a per-download claim plus its re-read. Before acting on a download, a call claims it in process memory, keyed by the download rather than by any one queue row, since a season pack is listed once per episode, and a concurrent call that finds the claim leaves the download alone; so two overlapping calls cannot both act on one download, whichever remedy applies. A confirmed replacement removes the download from the queue and releases its claim. An import's claim lasts longer, because starting one only queues work upstream and until it runs the download still looks stuck. So does the claim of a fix that got no usable answer: a Lidarr replacement without a reply, for one, can still delete files after the queue row disappears. [Fix](#fix) states when such a hold ends; until then no repeated or concurrent call acts on the download. After a restart that memory is gone. The library-file check refuses to import files into movies, episodes or tracks the library now holds. A restart while an import is still queued upstream remains a risk. The library-file check is made once more immediately before the import is sent, but it cannot close the gap after it: a file the instance imports from another download for the same movie, episode, or track, between that check and running this import, is replaced, and [Fix](#fix) accepts that case.

For Lidarr, both toolsets share reservations for overlapping writes. Before restarting to clear an unresolved write, verify that all imports have finished and no outstanding request can start another, change records or delete files. Before destructive work, wait for pending artist updates, moves and renames, including queued jobs. After requesting artist file deletion, verify that background deletion has finished before reusing the folder. [Music Media Kinds](../../changes/0042-music-media-kinds.md) details the guards and their limits.

Whether a mapped movie, episode, or track already has a file is read from the library's own movie, episode, and track records, never from the import scan. The scan's own existing-file marker depends on fields the supported versions do not send; see [tasks](../../tasks.md).

### Safety Without Plan and Apply

The `arr` toolset's plan and apply exist so a caller can inspect effects before committing to them. The `media` toolset trades that for a narrower set of effects, each of which is either additive or confined to a download that is already failing:

- Without `media_remove`, which is published only when the operator enables it, no `media` tool chooses to delete or replace a library file. `media_fix` removes only a stuck download and its incomplete data from the download client, and imports only into movies, episodes, and tracks the library's records show no file for when it checks them one last time, immediately before sending the import.
- One narrow case remains: if, in the seconds between that last check and the instance running the import, the instance itself imports another download for the same movie, episode, or track, this import replaces that file, because the applications' manual import cannot be told to refuse an existing file. That case is accepted.
- Removal from the library exists only when the operator enables it, and deletes files only when the call asks.
- Every remedy is decided from a reading taken immediately before it is applied.

[Activity Management — Diagnosis](../activity-management/#diagnosis) requires that suggested actions never execute automatically. `media_fix` does not contradict that: diagnosis is still a read that changes nothing, and a remedy runs only because a caller invoked `media_fix` for that title. `media_status` reports the remedy `media_fix` would apply and applies nothing.

## Constraints

- One instance per application, as [Architecture](../architecture/) requires; kind selects it.
- Anime, daily, and standard series types, minimum availability, season folders, and tags are taken from the lookup's proposal or the application's defaults and cannot be chosen per call.
- Choosing a specific release, manual import with corrections, history and blocklist editing, configuration observation, and library edits other than add and remove are `arr` toolset features only.
- Media results are bounded by the fixed limits above. Projections, detail levels, and paging are `arr` toolset features only.
- Adding a title always starts a search for it, and adding never chooses monitoring finer than all or future episodes or albums. A caller who needs anything else uses the `arr` toolset.
- A kind is a declaration, and the toolset has four. Serving another kind of media is a change to this specification that declares the kind, states its identity, its units, its monitoring choice, its quality axis, and its settings, and re-measures the listing against [Minimal Footprint](#minimal-footprint).

## Open Questions

- **Changing a title's resolution.** `media_add` never changes an existing title's profile, and no `media` tool can. Default: not offered. A deployment that publishes both toolsets lets a caller use `arr_library_change`; otherwise removal and re-adding, where removal is enabled, is the only route.

- **Upgrades.** `media_search_again` searches for media the title lacks. Searching for better versions of media it already has, the cutoff-unmet search, is not offered. Default: not offered until a caller asks for it.
- **Quality for music.** Artists and albums have no quality axis, so their quality profile is always the deployment default. Default: not offered until a caller asks for a choice such as lossless or lossy.
- **Stalled-download threshold.** A client warning is treated as stuck as soon as the application reports it. Some stalls recover on their own. Default: no grace period; revisit if live use shows premature replacements.

## References

- [Tool Contracts](../tool-contracts/)
- [Library Management](../library-management/)
- [Activity Management](../activity-management/)
- [Acquisition and Import](../acquisition-and-import/)
- [Architecture](../architecture/)

## Changelog

| Date | Change | Document |
|------|--------|----------|
| 2026-11-07 | Initial desired-state specification created | [0031-media-toolset-library](../../changes/0031-media-toolset-library.md) |
| 2026-11-07 | Accepted the import remedy's residual race after the final library check | [0032-media-toolset-activity](../../changes/0032-media-toolset-activity.md) |
| 2026-11-08 | `media_find` refuses search text that is only whitespace and ignores surrounding whitespace | [0031-media-toolset-library](../../changes/0031-media-toolset-library.md) |
| 2026-11-08 | What a title lacks, and what a movie, series, or season search covers, are the monitored, released media only; one named episode is searched monitored or not | [0032-media-toolset-activity](../../changes/0032-media-toolset-activity.md) |
| 2026-12-18 | Kinds made a declared contract: one declaration per kind names its application, record, lookup, unit, labels, settings, and words, tools decide from the kind alone, identity is each kind's metadata identifier, and default variables follow `ARR_MCP_MEDIA_<KIND>_<SETTING>` | [0037-media-toolset-kind-profiles](../../changes/0037-media-toolset-kind-profiles.md) |
| 2026-12-18 | Artist and album kinds served by Lidarr: MusicBrainz identity, album membership as monitoring, metadata-profile defaults, resolution refused for kinds with no quality axis, find by id, the one-album add and adds of further albums under an existing artist once its initial add has settled, the album as the unit, re-validation before an import whose command validates nothing, and the listing cap raised to 13 500 bytes | [0042-music-media-kinds](../../changes/0042-music-media-kinds.md) |
| 2026-12-23 | A title's `id` published as a plain string for every kind, with a movie's or a series' accepted as digits beside the integer, and a refusal that names the form the kind needs | [0043-string-title-ids](../../changes/0043-string-title-ids.md) |
| 2026-12-25 | `media_fix` leaves a download alone where the queue does not say what is wrong with it or which download it is, imports nothing beside a download that may be importing into the same place, and no longer takes a queue row or a command it cannot identify as proof that a lost action is over | [Tasks](../../tasks.md) |
| 2026-12-26 | `media_add` reports a conflict its source answers an add with as `conflict`, and says what the call may have added | [Tasks](../../tasks.md) |
| 2026-12-27 | After an unexpected failure of a call that can change something, or an artist file deletion whose answer was lost, the error sends the caller to the operator and is not recoverable | [Tasks](../../tasks.md) |
| 2026-12-27 | After a search whose answer was lost, `media_search_again` says not to search again and sends the caller to the operator, and is not recoverable | [Tasks](../../tasks.md) |
| 2026-12-27 | A `media_add` that fails only for want of a quality profile names the same add with the resolutions that would find one, or without a `resolution`, and is then recoverable | [Tasks](../../tasks.md) |
| 2026-12-27 | A request its source refuses sends the caller of a `media` tool to the operator, or, for a `media_find` lookup, to other text, and a failing metadata service's error names what can still be read | [Tasks](../../tasks.md) |
| 2026-12-27 | A `media` call that an earlier unfinished change, a merged artist id, ambiguous file paths, or full slots kept from acting names a step that can help, or the operator | [Tasks](../../tasks.md) |
| 2026-12-27 | After an import or a replacement whose outcome is unknown, `media_fix` sends the caller to the operator, and no error of that result is recoverable | [Tasks](../../tasks.md) |
| 2026-12-27 | A `media_add` that monitored an album, or may have, and was stopped before it sent the search says whether to wait, check `media_status`, or ask the operator, and is recoverable only where the caller can go on | [Tasks](../../tasks.md) |
| 2026-12-27 | A `media_add` whose album search was refused, or got no usable answer, sends the caller to the operator and is not recoverable, except after a rate limit that `media_search_again` can wait out | [Tasks](../../tasks.md) |
| 2026-12-27 | A `media_remove` stopped halfway names what has to clear, or be checked, before the title is removed again, and after a removal whose outcome is unknown sends the caller to the operator and is not recoverable | [Tasks](../../tasks.md) |
| 2026-12-27 | A `media_add` whose create may have taken effect, where the title is not found afterwards, sends the caller to the operator and is not recoverable | [Tasks](../../tasks.md) |
