# PR Review

## Task Cross-Reference

Cross-reference every PR against task lists in `docs/changes/` and `docs/tasks.md`. If the PR completes work tracked in those files, the task checkboxes MUST be updated in this same PR. Request changes if missing.

## Fixtures Are Referenced By Route, Never By File Name

A test never names a fixture file. It calls `activityFixture(application, route)` or `fixtureBody(application, route)` with the **upstream route** — `"config/downloadclient"`, `"history/series"` — and `fixturePathFor` in `test/support/fixtures.ts` resolves that to the recorded path. The file name therefore appears in exactly two places for every fixture in the repository: the approved inventory in `test/fixture-contract.test.ts` and the file itself.

Grepping for a fixture's **file name** and finding only the inventory is therefore not evidence that the fixture is unused, and reporting one as dead scaffolding on that basis is a false positive. To check whether a fixture is read, grep for its **route string**, or delete it and run the suite: a fixture that is genuinely read fails its `beforeAll` with `ENOENT`.

## Retained Reference Fields: Null and Undefined Are Both Absent

`storedWord` and `storedId` in `src/tools/activity-references.ts` deliberately classify both `undefined` and `null` as **absent** rather than as corrupt, and every resolver that reads a retained field relies on that. Absence is a legitimate answer for an optional retained field — a pending release has no tracked state, a Prowlarr history record has no media association — while a value of the wrong type or range is `invalid` and is refused. Asking for `null` to be rejected as corruption is a false positive: references live only in process memory and are never serialized, so `null` cannot arrive from outside, and the two helpers must keep answering alike or the queue and history resolvers drift apart.
## Queue Delete Flags Are Sent Explicitly

`src/adapters/activity/transitions.ts` sends all four queue-delete query flags — `removeFromClient`, `blocklist`, `skipRedownload`, `changeCategory` — on every compiled transition, including the ones whose value is `false`. This is deliberate and MUST NOT be "fixed" by omitting the false ones.

`removeFromClient` defaults to **true** upstream on both Sonarr and Radarr, so a request that omitted it would ask the download client to delete the download and its payload. For `ignore_tracking`, whose whole promise is that the download and its data stay where they are, that would be the opposite of the requested effect and a false disclosure.

The Activity Management spec's requirement that `ignore_tracking` be "compiled without removal, blocklist, or category-change flags" is a requirement about the effects requested, not about which query parameters appear in the URL. Reporting an explicit `flag=false` as a violation of it is a false positive.

## Read-Set Fingerprints Cover What a Plan Discloses

A mutation's read set observes what its plan **disclosed**, which is not the same as what its request **sends**. A plan that names a record in a disclosed effect — "add “X” to the library", "move the files of “X”" — fingerprints that name, so applying the plan cannot act on a record that has since become a different one than the plan described, even though the name is not part of the payload. Reporting such an observation as unrelated to the mutation, on the grounds that the value is not sent upstream, is a false positive.

The converse is a real finding and is worth reporting: a read set that observes something the plan neither disclosed nor depends on makes a valid plan expire for an unrelated reason, and that is a defect.

## Record-Change Plans Fingerprint the Whole Editable Record

A record-change observation — `recordState` in `src/adapters/library/changes.ts`, which `set_monitoring` and `edit_media` fingerprint each selected record with — covers every field this tool can edit on that record, whatever the change itself touches: for Sonarr and Radarr the monitored flag, quality profile, path, root folder, series type, minimum availability, and tags, and for Lidarr also the metadata profile and new-album monitoring. A plan made before any of those fields changed is therefore refused as stale at apply, even when the change does not touch that field. This is deliberate and conservative — a record write sends the whole record back — and it predates Lidarr.

Reporting a monitoring-only plan going stale on an untouched editable field as a defect is a false positive. A field the change sends that is missing from the observation is a real finding.

## A Secret Field's Name Is Published; Its Value and a Withheld Field's Name Are Not

The configuration adapter draws the line at values, not at names of credentials. `ConfiguredSecret.name` in `src/adapters/configuration/model.ts` carries the upstream field name — including one a Prowlarr Cardigann definition chose — and `serializeProvider` reports those names for every provider, dynamically defined ones included.

What is deliberately withheld is different and is enforced elsewhere: a secret's **value** never leaves, and the names of **withheld** fields are reported only as `WithheldFields.count`. Asking for a secret field's name to be redacted, counted, or restricted to a static list is a false positive: a record's `secrets` list exists to say which credentials are configured, and it carries no value.

## A Configured Key Is an Operator's Token, Not Text This Server Writes

The configured API keys `carriesSecret` in `src/http/secrets.ts` withholds are tokens an operator copies from each instance, and every supported application generates them as 32-character hexadecimal strings. Withholding exists so that a key an instance echoes, or a caller can make appear, never reaches published text. The check deliberately handles other shapes too — a short or hand-written key, one carrying whitespace or hidden characters — so a finding that such a key can still appear in published text remains in scope.

A finding that needs a configured key to equal or contain text this server composes itself — `withheldTextMarker` or its fallback, a fixed prefix such as `mapped: `, a sanitizer's replacement marker, or any other fixed message fragment — is a false positive: no operator configures such a key, and guarding against one only grows the matcher. A key an instance or a caller could make appear in published text remains in scope.

A performance finding that needs a configured key far longer than the applications generate — more than 64 characters — or one built as an adversarial pattern, such as a long run of one character around a near-match, is a false positive too. With keys of the length the applications generate, every check stays linear in practice.

## A Rename Preview Discloses the Operator's Own Names and Paths

A rename preview's record names and file paths are the operator's own library metadata and filesystem paths, returned to that operator. They are disclosed verbatim apart from configured-key withholding. A finding that needs those names or paths to contain URLs, credentials, control characters, or ambiguous separators is tracked as one follow-up for every application (rename-disclosure hardening) and is not a finding on a single PR.

## One Operation Declares One Side Effect, and the Effects Carry the Rest

`OperationSideEffect` in `src/tools/operations.ts` is a single value per operation, and `arr_capabilities` reports it. An intent that does two consequential things therefore cannot say both there: `queue.resolve.blocklist_and_remove` removes the download and asks the download client to delete its data, *and* blocks the release from being grabbed again. It is declared `destructive`, its most consequential part, and the block is disclosed as an effect of its own: `effectsFor` in `src/adapters/activity/transitions.ts` lists it whichever replacement-search choice the caller made. A plan carries it in both its requested and its predicted effects whenever at least one selected item can be resolved, and an apply that resolves an item reports it in its requested effects.

Asking for a second declaration, or for a weaker one that names the block, is a false positive. A consequential effect missing from the disclosed effects is a real finding.

## Zod 4 `.int()` Already Means Safe Integer

In the pinned zod 4, `z.number().int()` accepts only safe integers — `2 ** 53` and larger are refused, as are fractions and infinities; verified by parsing those values against the pinned version. So `z.number().int().positive()` already means "positive safe integer", and reporting it as missing a `Number.isSafeInteger` check is a false positive. That was true of zod 3, whose `.int()` used `Number.isInteger`.

Where a schema and an adapter must agree on such a rule, share one predicate rather than writing the constraint twice — see `isRecordIdentifier`, `isSeasonNumber` and `isFileSize` in `src/adapters/import/model.ts`.

## Zod 4 Schema Conventions

This repository pins zod 4 (see `zod` in `package.json`). In zod 4 the custom-message key for `.refine`, `.check`, and the schema factories is `error`; `message` is the legacy zod 3 alias. Both produce the custom message — verified against the pinned version — so `{ error: ... }` is correct and the message is not lost or ignored. Reporting `error` as a mistake, or asking for it to be changed to `message`, is a false positive.

## Change Documents Restate the Standing Testing Rules

Every change document in `docs/changes/` opens its `## Requirements` with a `### Testing Requirements` subsection that restates, in short bullets, the standing merge-blocking testing rules from [Architecture — Testing Contract](docs/specs/architecture/index.md#testing-contract), links that section, and then adds the change's own verification obligations. This is the project's change-document template, not duplication of a spec-owned contract: it puts the gates a PR must pass in front of the person implementing that PR. Reporting a change document's Testing Requirements bullets as a restatement of the Architecture spec that should be removed or replaced by a link is a false positive. A bullet that contradicts or narrows the Architecture rule it restates is a real finding.

The restatement is a short selection, not a copy of the whole contract: each change document restates the standing rules that bear on what it changes — 0030 through 0035 restate four to six bullets each — and the link carries the rest, which binds the change whether restated or not. Reporting a Testing Contract rule as missing from a change document's restatement — HTTP transport tests in a change that does not touch the transport, the other toolset's mutation rules, the fixture sanitization rules in a change that adds no fixture — is a false positive. A restated bullet that weakens the rule it restates, or a change that exercises a rule and states a narrower obligation in its place, is a real finding.

## Automatic-Search Plans Fingerprint the Searched Record's State

`readSearchTargets` in `src/adapters/acquisition/commands.ts` reads every record an automatic search names through `readRecord` and fingerprints it with `recordState`, monitoring included, for every application — Sonarr episodes and series, Radarr movies, and Lidarr albums and artists alike. So an automatic-search plan whose searched record changed its monitoring, or any other fingerprinted state, between plan and apply is refused as `stale_plan`. That is deliberate and conservative — a refused plan is re-planned, never silently run against a record that is no longer what the plan disclosed — and it predates Lidarr. Reporting that refusal as a defect, or asking for monitoring to be dropped from the fingerprint, is a false positive. A searched record whose existence or identity is not checked at apply is a real finding.

## Literal Redaction Covers Known Values, Not Every Path Word

`literalRedaction` in `src/adapters/acquisition/parse.ts` makes two promises about an application's message on an import's command: no value the import's scan knew is shown, and nothing the shape rules would have hidden without it becomes readable. It does not promise to recognize every word of a path with spaces in it. The shape rules stop at a space, and where a path ends inside a sentence cannot be told from its text, so a word such as a middle word of a parent folder that is no known value, or a symbol after the end of a path, may stay readable exactly as it does without the redaction. Growing a hidden run over the module's path pattern is not the remedy: that pattern can take the ordinary words between two paths.

Reporting such a leftover, where the same message without the redaction shows it too, is a false positive. A known value that is shown, or text that becomes readable only because of the redaction, is a real finding.

## Texts Longer Than `maxCheckedTextLength` Never Reach `safeReason` or `literalRedaction`

Every text an application writes that is cleaned by `safeReason` or `literalRedaction` in `src/adapters/acquisition/parse.ts` is first handed to `publishableText`. Its key check, `carriesSecret` in `src/http/secrets.ts`, counts a text of more than `maxCheckedTextLength` characters (1024 × 1024) as carrying a key, whatever keys are configured, so the text is withheld whole before any redaction pattern reads it. The one other text `safeReason` reads is an `UpstreamError` message, which this server composes itself. `shownAsWritten` makes the same check and runs no pattern. So a cost, memory use, or pattern stack overflow in those two functions that needs a longer text cannot happen, and reporting one is a false positive. One that a text within the limit causes, or a new caller that hands them an application's text without the check, is a real finding.

## The Length Limit Is Not a Redaction Rule

`scrubReason`, `scrubLabel`, and `scrubTaxonomyLabel` in `src/adapters/acquisition/parse.ts` apply every rule to the whole text and shorten it last. A rule applied to a text already shortened can hide a piece that it leaves readable in the whole text: the first 20 characters of `0123456789abcdef0123wxyzwxyz` look like an identifier, while the whole word does not, and is shown wherever it stands before the limit.

Reporting that such a word, which no rule hides in the whole text, is now also readable at the limit is a false positive. A value the rules hide in the whole text, and that is partly shown at the limit, is a real finding.

## Metadata Stored Before a Refused Add Is Not an Effect of It

A series, movie, or artist add of `arr_library_change` that the application answers with a 409 settles its receipt as `failed`, although the application may have stored or refreshed that title's metadata before its database refused the add. That metadata is the application's own cache: it refreshes it itself, and no library record comes of it, so sending the add again is harmless. [Library Management](docs/specs/library-management/index.md#lookup-and-add) states the rule.

Reporting that metadata as an effect that must leave the receipt unknown is a false positive. A library record that was added, or an import-list exclusion that was removed, and that the receipt hides is a real finding.

## A Failed Metadata Search Is Matched on the Text After the Search Term

Where Sonarr or Radarr reports that its metadata service failed a title search, it answers with a 503 whose message quotes the caller's search term. The profiles in `src/adapters/media-application.ts` match the fixed text that follows the term, from its closing quote through the service's name, such as `' failed. Unable to communicate with SkyHook.`. The two messages a profile matches are the only ones that application's title search raises as a 503.

So a finding that needs a search term containing that whole fixed text inside a different 503 is a false positive. Even then the read would only be reported as `metadata_unavailable` instead of `unavailable_application`, and both are recoverable and advise waiting. A match on the service's name alone, which a search term can carry, or on the other application's text, is a real finding.
