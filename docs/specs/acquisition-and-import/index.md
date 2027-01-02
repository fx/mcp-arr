# Acquisition and Import

## Overview

This specification defines interactive release search and grab across Sonarr, Radarr, Lidarr, and Prowlarr, plus guarded manual import for Sonarr, Radarr, and Lidarr. Search results and import candidates are carried through opaque, expiring references. Its requirements govern the `arr` toolset. The `media` toolset acts on the same upstream records under [Media Toolset](../media-toolset/) alone, and none of the requirements here binds a `media` tool.

## Background

Search and grab are stateful upstream workflows: each application caches search results for a limited period, and a later grab relies on that cache. Manual import has separate discovery, reprocessing, and command-execution stages; the reprocessing endpoint does not import files. Lidarr judges an import by album: its reprocessing validates a whole album group and ignores the track mapping it is sent, its import command re-validates nothing, and an import may switch the album's selected release and rewrite the files' tags.

Shared tool behavior is owned by [Tool Contracts](../tool-contracts/).

## Requirements

### Release Search

- `arr_release_search` MUST support Sonarr episode and season search, Radarr movie search, Lidarr album and artist search, and Prowlarr aggregate search.
- A release search MUST always name its target; a request an application would answer as a feed of recent releases MUST NOT be sent.
- Search results MUST include normalized quality, languages, protocol, indexer, custom-format information where available, approval/rejection state, and safe rejection reasons.
- Prowlarr search results MUST report per-indexer success, failure, timeout, or blocked state and overall completeness.
- Search results MUST replace protected download URLs and cache keys with opaque process-local release references.
- Release references MUST expire no later than the corresponding upstream search cache.

#### Scenario: Partial Prowlarr search

- **GIVEN** one Prowlarr indexer succeeds and another fails
- **WHEN** a release search completes
- **THEN** successful releases and the failed indexer's outcome are returned with incomplete status

### Release Grab

- `arr_release_grab` MUST accept only a valid release reference returned by search.
- `arr_release_grab` MUST NOT accept an arbitrary download URL, GUID, magnet URL, or raw release payload.
- Apply MUST recheck reference expiry and relevant upstream cache state immediately before grab.
- Bulk Prowlarr grabs MUST report an outcome for each selected release.
- Grab results MUST expose the created queue or job reference when available.
- Whichever selection names it, a release MUST NOT be sent while another grab of it is still being sent, or where the outcome of an earlier grab is unknown and its reference is older than that loss. The other selected releases MUST still be sent.
- A selection that names one release through several references MUST send it once at most, and MUST report the references it did not send.
- What is held back when a grab is validated MUST stay so for that whole call. A release that has to be held back only after that, while the call is sending, MUST be reported on its own item.
- The outcome of a release held back for an unknown earlier grab MUST say that the earlier answer was lost, that nothing was sent, what to check, and how to grab the release again on purpose. A plan MUST leave a held-back release out of its predicted effects and say why, and applying it MUST fail as stale, with nothing sent, when the releases held back at validation differ from the plan's.
- A release search made after the loss MUST return a reference that can grab the release again, and MUST warn that it may already have been grabbed.
- A release whose earlier grab was refused or never sent MUST stay grabbable, and a grab that accepted nothing and lost no answer MUST settle as failed, whatever the reasons.

#### Scenario: Grab a fresh release

- **GIVEN** a caller selects a non-expired release reference
- **WHEN** direct apply succeeds
- **THEN** the result identifies the accepted download/job without exposing its protected download URL

#### Scenario: Name a lost release again

- **GIVEN** a grab of two releases lost the answer for one of them
- **WHEN** a later grab names that release alone or beside others
- **THEN** it is not sent and its outcome says what to check first, the other releases are sent, and a reference from a new release search can grab it again

### Automatic Search

- `arr_search_start` MUST expose supported automatic searches as typed episode, season, series, movie, album, artist, missing, or cutoff-unmet intents.
- A search option an application's command cannot honor, such as searching unmonitored media through a Lidarr missing or cutoff-unmet search, MUST be refused as invalid input rather than ignored, with a remediation that names the option to change, and a plan MUST disclose whether a search covers unmonitored media.
- Automatic search MUST return a job reference when the upstream application queues work.
- Wanted-list reads MUST remain separate from starting searches.

#### Scenario: Read wanted without searching

- **GIVEN** monitored episodes are missing
- **WHEN** wanted media is queried
- **THEN** no search command starts

### Manual Import Discovery

- `arr_import_inspect` MUST discover candidates from either an opaque tracked queue reference or an application-qualified media reference that identifies a library context: a Sonarr series, which `seasonNumber` MAY narrow to one season, a Radarr movie, or a Lidarr artist. Such a reference MAY come from `arr_library_query` or from a row of `arr_activity_query` that names the record.
- A media reference of any other kind MUST be refused before any request for a record or a scan is sent, and, unless the call is refused for another reason first, with the remediation the [Error Contract](../tool-contracts/#error-contract) requires.
- The default tool surface MUST NOT accept arbitrary filesystem paths.
- Candidate results MUST include proposed media mapping, episode mapping where applicable, file size/fingerprint, quality, languages, release group/type, custom formats, indexer flags, and structured rejections.
- Canonical server filesystem paths and raw download IDs MUST remain internal.
- Where a rejection from a scan or a reprocessing answer repeats the scan's folder path, folder name, or download identifier as the application reported it, a value of at least eight characters, not counting spaces around it, MUST be hidden whole, a name with a space in it included, also where a general rule takes only part of it. Occurrences of one value that overlap each other are taken from the left.
- A rejection or a label a scan reports MUST be shortened to its length limit only after every value to be hidden in it has been hidden, so an identifier that crosses the limit MUST be hidden whole.

#### Scenario: Scan a tracked download

- **GIVEN** a completed queue item has a tracked download identity
- **WHEN** import candidates are inspected
- **THEN** candidate references and safe mappings are returned without exposing the canonical output path

#### Scenario: Rejection names a folder with a space in it

- **GIVEN** a download's folder is `/downloads/Example Series`
- **WHEN** its scan rejects a file with `Not found in /downloads/Example Series today`
- **THEN** the rejection reads `Not found in [redacted] today`

### Candidate Reprocessing

- `arr_import_inspect` MUST support reprocessing explicit mapping corrections through the upstream manual-import validation endpoint.
- A media correction MUST name a record of the kind the application imports to — a Sonarr series, a Radarr movie, or a Lidarr artist — and an episode correction, which only a Sonarr candidate takes, MUST name episodes. A media reference of any other kind in either MUST be refused before any request for a record or a scan is sent, and, unless the call is refused for another reason first, with the remediation the [Error Contract](../tool-contracts/#error-contract) requires.
- Reprocessing MUST return new candidate references bound to the corrected mapping and current rejection set.
- Reprocessing MUST NOT be reported as completed import.
- Candidates with blocking rejections MUST NOT be eligible for execution.
- A row an application adds to a scan only as context for validating a group, as Lidarr adds an album's tracks already in the library, MUST be shown as context and MUST NOT be selected, reprocessed, imported, or counted as an omitted candidate or as a source, while still informing whether the group is complete.
- Where an application validates and executes an import by group, as Lidarr does by album, reprocessing and execution MUST group a submission the way the application does, across every inspection its candidates came from, MUST NOT send a reprocessing or an execution in which the application would identify a group against only one of several mappings — for Lidarr, one album's rows naming different releases — MUST NOT send a reprocessing or an execution of a group whose rows come from more than one source — more than one tracked download, or a tracked download together with library context — since Lidarr applies one download's transfer policy and history to every file of the group; and MUST validate each complete group exactly as it will be sent before executing it; inspection MUST present candidates in those same groups and MUST mark such a group as not executable until a corrective reprocessing that maps every row of the group to the one mapping the caller chose, which MUST be allowed, clears it.
- A correction the application would discard, such as a Lidarr track-mapping correction, MUST be refused before any request: as invalid input that names what to leave out where another correction remains, and as unsupported where none does. An album group that could not be read whole MUST be refused before either, as not recoverable.

#### Scenario: Inspect a library context

- **GIVEN** `arr_library_query` returned a Sonarr series reference or Radarr movie reference
- **WHEN** import candidates are inspected for that reference
- **THEN** existing and unmapped media candidates under the application's known library path are returned without accepting a caller-supplied path

#### Scenario: Correct a season-pack mapping

- **GIVEN** a candidate has incomplete episode mapping
- **WHEN** the caller reprocesses it with explicit episode selections
- **THEN** the updated mapping and any remaining rejections are returned without importing the file

### Manual Import Execution

- `arr_import_execute` MUST accept only validated candidate references and an explicit import mode.
- Immediately before execution, the server MUST rerun upstream candidate reprocessing with the exact selected mapping.
- Execution MUST stop when any blocking rejection remains or file/media/queue fingerprints changed.
- Rejections a scan or a reprocessing answer does not state are not known, never none: the candidate read from it MUST be shown as not importable, and a reprocessing answer that leaves them out MUST NOT fall back to the scan's. Execution rests on the reprocessing it reruns for the exact mapping, and MUST stop unless that answer states an empty list; what the scan it re-reads to find the file says about rejections, stated or not, does not replace that decision. An import no caller selected file by file, as `media_fix` starts, additionally needs a scan that states an empty list.
- Where a file's episodes are taken from a scan or reprocessing row, and that row names one without a usable identifier, the file MUST NOT be imported for the episodes the row does identify. A mapping the caller already selected — a candidate reference whose episodes were all identified, or episodes named explicitly — is what reprocessing validates and the import carries, whatever a later scan maps the file to. A row that names no episodes at all matched none.
- Free space MUST be read from the mount the destination sits on. Where that mount states no figure, or any listed mount states no usable path, the space is not known and execution MUST stop, whatever the mounts above it report; a figure of zero is a full mount.
- Matching, staleness checks, plan read sets, and requests MUST use the quality, language, and release-group values the application reported; a blank value names none and MAY compare equal to an absent one. Sanitization MUST apply only to text a result shows.
- Execution MUST submit the allowlisted `ManualImport` workflow rather than expose arbitrary command names.
- A failure of the scan that execution reads right before submitting that workflow MUST settle the import as failed, because nothing was sent, so the same call can import again.
- Every tracked-download import MUST be presented as potentially source-consuming unless the adapter can prove otherwise from current state.
- A message the application writes about an import's command MUST NOT show the scan's folder path, folder name, or download identifier, neither in the import's answer nor in a later read of its job. Values shorter than eight characters are not hidden, exactly as in scan results, nor are words folders are commonly called, such as `complete` or `downloads`, which name nothing private; a message that repeats none of the values MUST be unchanged. The values MUST be kept in memory only, until the job ends, and MUST NOT be published or logged.
- Import results MUST preserve per-file success, failure, and outcome-unknown state.
- A request MUST NOT ask an application to replace every existing file of the record it imports into; where the application defaults to that, the server MUST send the non-destructive value explicitly on every scan, reprocessing, and import.
- Where an application's import command does not re-validate the mapping it is given, execution MUST refuse unless the mapping a fresh reprocessing returned for the rows the command will carry is, element for element, the mapping the command will send; context rows the reprocessing returns are not part of that comparison.
- A plan MUST disclose every effect an import may have that its request does not name: a switch of the album's selected release, a rewrite of the files' tags, and the replacement of any file the library already holds for a mapped track.

#### Scenario: Import the missing tracks of a partly held album

- **GIVEN** a Lidarr download holds tracks 3 to 5 of an album whose tracks 1 and 2 are already in the library
- **WHEN** the caller inspects the download and imports its candidates
- **THEN** tracks 1 and 2 are shown as context only, and the import of tracks 3 to 5 is validated and sent without them

#### Scenario: Import an album whose reprocessing changed its tracks

- **GIVEN** a Lidarr album group was validated with one track mapping
- **WHEN** the reprocessing run immediately before execution returns a different mapping for any row
- **THEN** the server refuses the import without sending the command

#### Scenario: The scan before the command fails

- **GIVEN** an import of "Example Movie" was validated
- **WHEN** the application does not answer the scan read right before the import command
- **THEN** no command is sent, the import is reported as failed, and the same call imports the file once the application answers again

#### Scenario: Application repeats a folder name about its command

- **GIVEN** an import was started from a download whose folder name has a space in it
- **WHEN** the application's message about the command, read at once or when the job has failed, repeats that name
- **THEN** the message is returned with a redaction marker in place of the name

#### Scenario: Candidate becomes stale

- **GIVEN** a candidate was validated and its source file changes before apply
- **WHEN** import execution begins
- **THEN** the server returns `stale_plan` or `stale_reference` without starting the import command

### Existing Library Files

- Candidates representing existing library files MUST be distinguished from new download imports.
- Existing-file metadata changes MUST use the applicable library-file workflow rather than pretending to import the file again.

#### Scenario: Existing file selected

- **GIVEN** manual-import discovery identifies a file already registered in the library
- **WHEN** the caller attempts import execution
- **THEN** the tool directs the caller to the typed library-file change workflow

## Design

### Architecture

An acquisition service wraps app-specific release caches and manual-import stages. Opaque references retain the minimum server-side data required to re-establish exact upstream context during the process lifetime.

### Data Models

Models include release candidate, rejection, search completeness, import candidate, selected mapping, source fingerprint, import mode, and per-file outcome.

### API Surface

Interactive search uses `arr_release_search`; automatic search commands use `arr_search_start`; grab uses `arr_release_grab`; manual-import discovery and reprocessing use `arr_import_inspect`; execution uses `arr_import_execute`.

### Business Logic

Search then grab is a short-lived transaction. Manual import is a guarded saga: discover, optionally correct/reprocess, revalidate immediately, execute, and poll the resulting job.

## Constraints

- Release push by arbitrary URL is outside the default surface.
- Raw download URLs, magnet URLs, canonical paths, and download IDs are not model-facing contracts.
- Import references and search references do not survive process restart.

## Open Questions

None.

## References

- [Tool Contracts](../tool-contracts/)
- [Activity Management](../activity-management/)
- [Library Management](../library-management/)

## Changelog

| Date | Change | Document |
|------|--------|----------|
| 2026-08-25 | Initial desired-state specification created | [0005-release-search-and-grab](../../changes/0005-release-search-and-grab.md) |
| 2026-08-25 | Guarded manual-import implementation planned | [0007-manual-import](../../changes/0007-manual-import.md) |
| 2026-11-07 | Requirements scoped to the `arr` toolset | [0031-media-toolset-library](../../changes/0031-media-toolset-library.md) |
| 2026-12-18 | Lidarr album and artist search, monitored-only search refusal, album-group import grouped by album across inspections with one source per group, the explicit non-destructive replace value, the mapping equality guard, and the import side-effect disclosures added | [0041-lidarr-acquisition-and-import](../../changes/0041-lidarr-acquisition-and-import.md) |
| 2026-12-25 | A release that another grab is still sending, or whose earlier grab lost its answer, held back whichever selection names it; after a loss, a new search returns a reference that can grab it, with a warning | [Tasks](../../tasks.md) |
| 2026-12-25 | The folder path, folder name, and download identifier of an import's scan hidden in the application's messages about its command, in the import's answer and in later job reads | [Tasks](../../tasks.md) |
| 2026-12-25 | An import refused when a row does not state its rejections or identify an episode it names, or when its destination's mount states no free space | [Tasks](../../tasks.md) |
| 2026-12-25 | The folder path, folder name, and download identifier of a scan hidden whole in its rejections, a name with a space in it included | [Tasks](../../tasks.md) |
| 2026-12-25 | An identifier that crosses the length limit of a scan's rejection or label hidden whole | [Tasks](../../tasks.md) |
| 2026-12-27 | An import whose last scan before the command fails settled as failed rather than unknown | [0046-no-second-write](../../changes/0046-no-second-write.md) |
| 2026-12-27 | A search option or correction the application does not take refused as invalid input that names the argument to change, where the call can go ahead without it, rather than as unsupported | [Tasks](../../tasks.md) |
| 2027-01-02 | A media reference of the wrong kind in a library scan or media correction of Sonarr or Radarr, or in an episode correction of Sonarr, refused before the record or scan is requested | [Tasks](../../tasks.md) |
