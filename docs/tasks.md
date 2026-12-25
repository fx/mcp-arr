# Tasks

Catch-all task list for work not tracked in a specific [change document](changes/).

## Backlog

The first two entries come from change [0021](changes/0021-live-verified-fixtures.md)'s
sweep, which recorded them in its [Findings](changes/0021-live-verified-fixtures.md#findings)
and left them alone: correcting a fixture is that change's work, and changing an
adapter because a corrected fixture revealed something is not. Each of the
two needs its own change document before it is implemented.

- [ ] Report an already-held file from what the instance actually says — `src/adapters/import/candidates.ts` decides `existingLibraryFile` from `episodeFileId`/`movieFileId` on a manual-import row, and neither Sonarr 4.0.19.2979 nor Radarr 6.3.0.10514 sends either field, so the `existing_file` refusal is unreachable against a real instance. Sonarr says it in a rejection instead — "Episode file already imported at this quality". Both tests covering the refusal supply the identifier themselves, so the guard is held to its behavior while the fixtures stay truthful.
- [ ] Give a Prowlarr history record a title and a download identity, or stop declaring them — `src/adapters/activity/prowlarr.ts` maps `title` from `sourceTitle` and `downloadIdentity` from `downloadId`, and a Prowlarr 2.5.2.5491 history row carries neither, so both are absent from every mapped record. Whether the answer is another source for them or a narrower model is the change's to decide.
- [ ] Close the known gaps of the mutation case matrix — `test/support/mutation-matrix/known-gaps.ts` lists every case of an `arr` mutation the matrix does not run, per operation and application, with the nearest existing test to start from, if any. Closing one gives its row in `rows.ts` the case and deletes its entry; one operation or one application at a time is a fair size for a change.

## Completed

- [x] Settle a library change the application refused as `failed` — `set_monitoring`, `edit_media`, and `update_file_metadata` settled `succeeded` when every write was refused, so an identical retry was answered from the receipt and never sent. Every `arr_library_change` intent now follows the one rule in [Library Management](specs/library-management/index.md#monitoring-and-bulk-editing): no accepted write, at least one failed item, and no unknown outcome settles `failed`.
- [x] Account for the six test cases of every `arr` mutation per application — `test/mutation-case-matrix.test.ts` derives the served pairs from the operation registry and fails for a pair with no row, a row nothing serves, and a gap list that disagrees with the rows. Each row in `test/support/mutation-matrix/rows.ts` gives direct apply, planned apply, stale plan, retry, partial failure, and redaction as a test the matrix runs, a reason the case cannot apply, or a listed known gap. Every case that can apply started as a listed gap; the two activity changes are the first the matrix runs, in every case for Lidarr and in those the recorded records can show for Sonarr and Radarr.
- [x] Observe a provider field whose `value` key is absent — `providerFieldSchema` in `src/adapters/configuration/parse.ts` declared `value: z.unknown()`, which zod 4 treats as a required key where zod 3 treated it as optional, so any record carrying an unset field was refused as `unexpected_response`. That broke `arr_config_observe` for every provider domain against real instances — confirmed live on Prowlarr `applications` and `indexers` and on Sonarr `download_clients`. The key is now optional, an inline regression case pins the shape, and the two recorded provider fixtures now carry the absent-`value` shape on the fields an instance genuinely omits — Prowlarr's `authUsername` and `authPassword`, Sonarr's `additionalParameters` — while keeping the masked and empty-string `apiKey` values those instances always send.
- [x] Report the package version in `serverInfo` instead of a frozen literal — `src/server.ts` hardcoded `version: "0.1.0"`, which release-please never bumps, so the published `0.1.1` advertised `0.1.0`. The version now comes from the shipped `package.json` at runtime, and both the unit test and `scripts/verify-package.mjs` assert the advertised version against the manifest read independently.
