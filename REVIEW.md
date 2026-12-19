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

The configuration adapter draws the line at values, not at names of credentials. `ConfiguredSecret.name` in `src/adapters/configuration/model.ts` carries the upstream field name — including one a Prowlarr Cardigann definition chose — and `serializeProvider` reports those names for every provider, dynamically defined ones included. `SecretDisposition.name` in `src/adapters/configuration/write.ts` does the same for a diff, because saying which credentials a full-resource write preserved is the promise that write has to make.

What is deliberately withheld is different and is enforced elsewhere: a secret's **value** never leaves, and the names of **withheld** fields are reported only as `WithheldFields.count`. Asking for a secret field's name to be redacted, counted, or restricted to a static list is a false positive — it would make the diff disagree with an observation of the same record, and it closes nothing, since any caller that can plan a reconciliation can already call `arr_config_observe`.

## A Configured Key Is an Operator's Token, Not Text This Server Writes

The configured API keys `carriesSecret` in `src/http/secrets.ts` withholds are tokens an operator copies from each instance, and every supported application generates them as 32-character hexadecimal strings. Withholding exists so that a key an instance echoes, or a caller can make appear, never reaches published text. The check deliberately handles other shapes too — a short or hand-written key, one carrying whitespace or hidden characters — so a finding that such a key can still appear in published text remains in scope.

A finding that needs a configured key to equal or contain text this server composes itself — `withheldTextMarker` or its fallback, a fixed prefix such as `mapped: `, a sanitizer's replacement marker, or any other fixed message fragment — is a false positive: no operator configures such a key, and guarding against one only grows the matcher. A key an instance or a caller could make appear in published text remains in scope.

A performance finding that needs a configured key far longer than the applications generate — more than 64 characters — or one built as an adversarial pattern, such as a long run of one character around a near-match, is a false positive too. With keys of the length the applications generate, every check stays linear in practice.

## A Rename Preview Discloses the Operator's Own Names and Paths

A rename preview's record names and file paths are the operator's own library metadata and filesystem paths, returned to that operator. They are disclosed verbatim apart from configured-key withholding. A finding that needs those names or paths to contain URLs, credentials, control characters, or ambiguous separators is tracked as one follow-up for every application (rename-disclosure hardening) and is not a finding on a single PR.

## Planning Builds the Same Request an Apply Sends

`runConfigurationReconciliation` runs one sequence for both modes: it compiles the desired state, reads the record, builds the complete upstream resource, and then either returns the plan or sends it. Planning a credential change therefore requires the credential, and the writer assigns it into a payload the plan mode discards.

That is deliberate. A plan is worth reading only if it describes the request the apply will send, and a plan mode that built a different payload — one with the credential left out — would describe something else. The value is used inside one call and is gone when it returns: the bundle is erased in an outer `finally` on every path, the payload is a local that is never returned, and neither the plan, the receipt, the diff, nor the read set has a field a credential could travel in. Asking for the planning path to skip the write, or to build a payload without the secret, is a false positive — it trades the one guarantee that makes a plan meaningful for the removal of a short-lived local object.

## One Operation Declares One Side Effect, and the Effects Carry the Rest

`OperationSideEffect` in `src/tools/operations.ts` is a single value per operation, and `arr_capabilities` reports it. An intent that does two consequential things therefore cannot say both there: `config.reconcile.force_provider_save` writes configuration *and*, on every apply, tests the provider first, which contacts whatever that provider is configured against. It is declared `mutate`, because the save is what it is for, and the contact is disclosed where a caller actually reads it — the tool's own annotation already declares `openWorldHint`, and the intent's *requested* effects name the contact in both plan and apply, unconditionally rather than as a prediction.

Asking for the declaration to become `external` instead is a false positive: that trades one omission for a worse one, since a client would then read a configuration write as a read-only probe. Asking for a second declaration field is a change to change 0002's published capability contract, not a fix to this intent.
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
