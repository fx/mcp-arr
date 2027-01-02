# Tool Contracts

## Overview

This specification defines the stable MCP tool surface, how a deployment selects one of its two toolsets, shared request/result conventions, plan/apply behavior, opaque references, and error semantics. Domain behavior is owned by the linked feature specifications.

## Background

Mirroring upstream HTTP operations produces a large, brittle tool catalog. Conversely, one generic dispatcher hides the same catalog inside an untyped argument object. The desired surface uses a small set of explicitly typed domain tools.

The server offers two such surfaces. The `arr` toolset exposes the applications' own model — fourteen tools with application selection, configuration references, and plan/apply — for operators who know Sonarr, Radarr, Lidarr, and Prowlarr. The `media` toolset, owned by [Media Toolset](../media-toolset/), talks about movies, series, artists, albums, and downloads and makes those choices itself. A process publishes either of them, or both side by side. Unless a requirement here names the `arr` toolset, it applies to every published tool in both. The domain specifications — Library Management, Activity Management, Acquisition and Import, and Configuration Reconciliation — govern the `arr` toolset only.

Related behavior:

- [Architecture](../architecture/)
- [Media Toolset](../media-toolset/)
- [Library Management](../library-management/)
- [Activity Management](../activity-management/)
- [Acquisition and Import](../acquisition-and-import/)
- [Configuration Reconciliation](../configuration-reconciliation/)

## Requirements

### Toolset Selection

- The server MUST publish the toolsets selected at startup by `ARR_MCP_TOOLSET`: `media`, `arr`, or both, written as the comma-separated list `media,arr` in either order or as the alias `all`.
- `all` MUST stand alone; a list that combines it with a toolset name MUST reject startup.
- A list that names an unknown toolset, names one twice, or is empty MUST reject startup.
- When `ARR_MCP_TOOLSET` is absent the server MUST publish the `media` toolset.
- The published tool list MUST be fixed for the lifetime of the process, and MUST be the same on every transport.
- Tool names MUST carry their toolset's prefix, `arr_` or `media_`, so no name is published by both toolsets.

#### Scenario: Default toolset

- **GIVEN** `ARR_MCP_TOOLSET` is absent
- **WHEN** a caller lists tools
- **THEN** the `media` tools are published and no `arr_` tool is

#### Scenario: Keep the arr toolset

- **GIVEN** `ARR_MCP_TOOLSET` is `arr`
- **WHEN** a caller lists tools
- **THEN** exactly the fourteen `arr` tools are published, as they were before the `media` toolset existed

#### Scenario: Both toolsets

- **GIVEN** `ARR_MCP_TOOLSET` is `arr,media`
- **WHEN** a caller lists tools
- **THEN** the fourteen `arr` tools and the `media` tools are published together, each exactly as it is when its toolset is selected alone

#### Scenario: Misspelled toolset

- **GIVEN** `ARR_MCP_TOOLSET` is `medai`
- **WHEN** the server starts
- **THEN** startup fails naming `ARR_MCP_TOOLSET`, and the value does not appear in the diagnostic

### Stable Typed Surface

- The `arr` toolset MUST expose `arr_capabilities`, `arr_library_query`, `arr_activity_query`, `arr_release_search`, `arr_import_inspect`, `arr_config_observe`, `arr_job_get`, `arr_search_start`, `arr_release_grab`, `arr_queue_resolve`, `arr_activity_change`, `arr_import_execute`, `arr_library_change`, and `arr_job_cancel`.
- Each tool MUST publish a closed input schema and a declared output schema.
- Tool inputs MUST reject unknown properties.
- When a call is refused only because the form it supplies does not take a top-level argument that another form of the same tool does, the refusal MUST say so, MUST name the discriminator values that take the argument where those identify the form, MUST say to leave the argument out otherwise, and MUST NOT repeat any argument's value. A call that combines two complete forms, such as an `apply` intent with a plan reference, supplies no single form, so its refusal MAY say only that the input is invalid.
- When a call identifies its form by a discriminator value and is refused for leaving out top-level arguments that form requires, the refusal MUST name the missing arguments and the form by that value, and MUST NOT repeat any other value supplied. Where several forms share the value, only the arguments all of them require are named. Where the form cannot be told from the call, including one that supplies a plan reference beside an intent, the refusal MAY say only what else is wrong with the input, or only that it is invalid.
- Domain variants MUST use typed discriminated unions rather than arbitrary operation names or argument objects.
- A published input schema MUST be an object schema that describes every argument the tool accepts, and a tool that accepts arguments MUST NOT publish a schema declaring none.
- Domain variants MUST be discoverable from the published input schema without invoking the tool: the discriminator MUST publish the complete set of accepted values, every variant's arguments MUST appear as properties of that object schema, and each variant's required and optional arguments — including any value set narrower than the published property allows — MUST be described in documentation generated from the same union that validates the input, so the description cannot drift from what is accepted. A published schema MUST NOT rely on a root-level `anyOf`, `oneOf`, or `allOf`, which hosts drop.
- Every value the published input schema admits for a single property MUST be a value some accepted variant admits, and every argument a tool accepts MUST be admitted by its published schema, except the `id` of a title in the `media` toolset, which is published as a plain string while validation is both narrower, by kind, and wider, by the integer [Media Identity](../media-toolset/#media-identity) still accepts; the form each kind takes MUST then be stated in the generated variant documentation. Where a constraint holds only between properties — a variant's required arguments, a value set scoped by the discriminator, or two forms that may not be combined — the published schema MAY be broader than validation, and the constraint MUST then be described in the generated variant documentation rather than left discoverable only by triggering a validation error.

This parity is about the argument schema only. Cross-property correlations disclosed as documentation, and rejections a schema cannot express — an expired or wrong-kind reference, an unsupported application or version, a bulk combination the upstream handler cannot process, or any current-state precondition — remain governed by the specification that owns them.
- A published input schema MUST NOT declare a maximum length for a string value. The bound MUST remain in validation and MUST be stated, naming the property it bounds and the length it allows, in documentation generated into the published root's own description — every published root, including one whose input is a plain object and therefore carries no variant documentation for it to join. A host that compiles a published schema into a constrained-decoding grammar expands a length bound once per admissible character, and a schema it cannot compile costs the caller the whole tool rather than the bound. A minimum length, a pattern, and item counts MUST still be published, except the pattern of a `media` title's `id`, whose forms the generated variant documentation states instead: a pattern constrains the admissible alphabet far more usefully than a length, and an item count is the bound a caller acts on.
- A published input schema MUST NOT admit an intent the server refuses unconditionally. An operation that is declared but not yet implemented MUST remain visible in the capability report as unimplemented rather than being advertised as callable.
- The server MUST NOT expose a generic HTTP, upstream endpoint, provider action, command-name, or filesystem-path dispatcher.

#### Scenario: Reject an unknown operation

- **GIVEN** a caller supplies an input variant not declared by a tool schema
- **WHEN** the tool is invoked
- **THEN** validation fails before any upstream request is sent

#### Scenario: Supply an argument that belongs to another intent

- **GIVEN** a caller asks `arr_library_change` for `edit_media` and also supplies `application`, which only `add_media` takes
- **WHEN** the tool is invoked
- **THEN** the call is refused before any upstream request is sent, and the message says that only `intent=add_media` takes `application` and to leave it out otherwise, without repeating the value supplied

#### Scenario: Leave out an argument the intent requires

- **GIVEN** a caller asks `arr_library_change` for `delete_media` and supplies everything it requires except `addImportListExclusion`
- **WHEN** the tool is invoked
- **THEN** the call is refused before any upstream request is sent, and the message says that `intent=delete_media` needs `addImportListExclusion`, without repeating any other value supplied

#### Scenario: Discover a tool's variants without calling it

- **GIVEN** a caller has listed the available tools and has never invoked them
- **WHEN** it reads the published input schema of a tool that accepts typed variants
- **THEN** the published schema names every accepted variant in its discriminator, publishes every argument any variant accepts, and describes each variant's own required and optional arguments in generated documentation, so no variant and no per-variant requirement is discoverable only by triggering a validation error

#### Scenario: A host compiles a published schema into a decoding grammar

- **GIVEN** a host that constrains its model's output by compiling a tool's published input schema into a decoding grammar
- **WHEN** it lists this server's tools and compiles each one
- **THEN** every tool compiles, and a value whose accepted length the schema no longer states is still refused by validation with the bound named

#### Scenario: An unimplemented operation is not advertised as callable

- **GIVEN** the server declares an operation it refuses unconditionally
- **WHEN** a caller reads the published input schema of the tool that would host it
- **THEN** the operation is absent from the schema, and the capability report is where the caller learns it is planned but unimplemented

### Capabilities

- `arr_capabilities` MUST report configured applications, detected versions, API versions, supported domain operations, and degraded or unavailable status.
- `arr_capabilities` MUST report unconfigured applications without requiring dummy credentials.
- Capability results MUST distinguish unconfigured, unavailable, unsupported, and available states.
- A capability result MUST be bounded by default, summarizing rather than enumerating operations an instance cannot currently perform, and MUST enumerate them only when the caller asks for that detail.

#### Scenario: One application is unavailable

- **GIVEN** Sonarr and Radarr are configured and Radarr is unreachable
- **WHEN** capabilities are queried
- **THEN** Sonarr is reported available and Radarr is reported unavailable without failing the entire result

### Bounded Structured Results

- Every successful tool call MUST return schema-conforming structured content and a concise text summary.
- Collection queries in the `arr` toolset MUST support bounded page size and continuation metadata.
- `arr` toolset results MUST omit large nested payloads by default unless the caller requests a supported detail level. `media` results are bounded by the fixed limits [Media Toolset](../media-toolset/#minimal-footprint) sets instead.
- Bulk and cross-application results MUST report per-item or per-application outcomes and MUST NOT conceal partial failure.
- A collection query in the `arr` toolset MUST accept an optional caller-supplied projection naming which parts of a per-application payload to return, and a projected result MUST carry only the named parts and only values the same call would have returned unprojected.
- A projection MUST NOT remove the result envelope, a per-application outcome's own fields, or the field that discriminates the payload, and a projection path matching nothing MUST produce a warning naming the paths that were available rather than failing the call.
- A projection MUST be bounded in the number of paths it may name and in the length of one path, and both bounds MUST be at least what the tool's own generated path inventory publishes — the largest number of leaf paths any single payload names, and the longest path in any inventory — so no bound can refuse a projection naming exactly what the tool advertises. The path-length bound is a string length and MUST therefore not be published; the count of paths is an item count and MUST be.
- A projection MUST NOT change the record counts a result reports. Those describe what the query matched, which is what a caller pages on, not what the projection kept.
- A published output schema MUST admit every envelope its tool returns, including one a projection reduced, and MAY therefore be broader than the envelope any single call produces.
- Where a published output schema is broader than the envelope returned, each payload's selectable paths MUST be described in documentation generated from the same schemas the envelope is validated against, so the description cannot drift from what is returned.
- That documentation MUST name each path down to a leaf of the payload, and MUST group the paths of a payload that is discriminated by the value that selects it rather than merging every payload's paths into one list, so no path is offered that resolves for no single call. A tool that returns no payload MUST publish no path inventory.

#### Scenario: Partial cross-application result

- **GIVEN** a query targets all relevant configured applications and one application fails
- **WHEN** the query completes
- **THEN** successful results and the failed application's normalized error are returned together

#### Scenario: Return only the fields a caller asked for

- **GIVEN** a caller queries a collection and names a projection covering part of each record
- **WHEN** the query completes
- **THEN** each record carries the named parts and the payload's discriminating field, the envelope and per-application outcome are unchanged, and no value appears that the same call would not have returned unprojected

#### Scenario: A projection names a path that does not exist

- **GIVEN** a caller names a projection path no part of the payload matches
- **WHEN** the query completes
- **THEN** the call succeeds and warns, naming the paths that were available, so the caller can correct the path without a failed request

#### Scenario: Discover selectable paths without calling the tool

- **GIVEN** a caller has listed the available tools and has never invoked them
- **WHEN** it reads a collection query's published output schema and its generated documentation
- **THEN** the selectable paths of every payload the tool can return are named, so a projection can be written without first making an unprojected call

### Error Contract

- Tool execution errors MUST use stable error codes for invalid input, unconfigured application, unsupported capability, unavailable application, upstream authentication, upstream rejection, rate limit, timeout, stale reference, stale plan, conflict, partial failure, unexpected response, not found, deployment configuration, and metadata unavailable.
- A response that an application's own description identifies as the failure of a metadata service it depends on, from an instance that is reachable and authenticated the request, MUST be reported as `metadata_unavailable`:
  - Where the failed request was a read, or a write that is known to have done nothing, the error MUST be recoverable, and its remediation MUST say to retry later. In the `arr` toolset it MUST also name any title lookup that application can still answer without that service, and no title lookup where it has none; what a `media` tool names instead is stated in [Published Tools](../media-toolset/#published-tools) and [Find](../media-toolset/#find).
  - Where it was a write whose outcome is unknown, the error MUST NOT be recoverable, and its remediation MUST send the caller to the operator and MUST NOT advise a retry or a lookup.
  - In a `media_fix` result in which the outcome of a write the same call sent is unknown, or a `media_add` result in which the outcome of an album's monitoring change is unknown, the advice for that write MUST govern this error as well, as [Fix](../media-toolset/#fix) and [Add](../media-toolset/#add) state, instead of the rule for a read.
- A response with the same status that the application's description does not identify as a metadata-service failure MUST keep the code it would otherwise have, so no other failure is reported as `metadata_unavailable`.
- Any other answer of 502, 503, or 504 MUST be classified as an unavailable application where it answers a `GET` request, and otherwise as an unexpected response, since the request may still have been carried out; each tool's own result contract decides how it reports that failure.
- A failure that only the operator can correct, because the deployment's configuration does not determine a choice the call needs, MUST be reported as `deployment_configuration`, and its remediation MUST say that the operator has to act and name what to change: the environment variable, or the setting on the instance.
- Where the server knows that another form of the same call can go ahead without that choice, the remediation MUST also name that form, and the error MUST be recoverable. In every other case a `deployment_configuration` error MUST NOT be recoverable.
- Recoverable tool errors MUST include a safe remediation hint.
- An error result's text summary MUST carry the stable error code and the remediation hint, because a caller may see only the summary when a call reports failure. Where errors of one code carry different hints, the summary MUST name the items each hint belongs to, or the application where it belongs to no item. The same holds for every hint where an error points to each failure's own remediation.
- A text summary MUST NOT describe an outcome more favorably than the structured result it accompanies.
- Raw upstream bodies, headers, URLs containing credentials, stack traces, and API keys MUST NOT be returned.
- An error's remediation MUST describe an action available to the caller that made the request, so a failure no caller-supplied value caused MUST NOT be reported as a stale reference or a stale plan.
- A next step a result names or implies, in a remediation, a warning, or `recoverable`, MUST be safe, and MUST be able to change the outcome or settle an unknown one, in the state that result reports. This does not promise that the step succeeds.
- A result MUST NOT advise a step that only replays a stored receipt, searches nothing, or meets the same hold. It MUST NOT advise one that could repeat a write whose outcome is unknown, unless it tells the caller to check first that the write did not happen.
- Waiting and retrying later is valid advice where the condition can clear by itself.
- Where only the operator can change the outcome, whatever the error code, the result MUST say so, and an error that reports it MUST NOT be recoverable.
- In the `arr` toolset, an error that only sums up the failures of several applications or items MUST point to their own remediations, MUST say that a new call names only what failed, and MUST be recoverable only where at least one of them is.
- In the `arr` toolset, the refusal of a media reference that names the wrong kind of thing MUST carry a remediation that fits the reference:
  - Where it is a metadata lookup result's own reference and a record of that lookup's kind is accepted, the remediation MUST say so and name that result's `existing.reference` instead. For a result without `existing`, which does not show that the library lacks the title, it MUST name the `arr_library_query` view to look for the title in and, except for an intent that only deletes, renames, or moves, say to add the title first where the library does not hold it and then look it up again by its metadata id.
  - Otherwise it MUST NOT send the caller to the `existing.reference` of a result whose record would not be accepted. It MUST name what is accepted: the `arr_library_query` view that returns the required record, the kinds the `arr_library_change` intent accepts, or what an activity filter takes.
- Where an upstream failure is attributable to a request this server composed, rather than to a value the caller supplied or to a condition with its own stable code, it MUST be reported as an unexpected response.

#### Scenario: A request the server composed is refused

- **GIVEN** an upstream request this server composed reaches a route the target application does not serve
- **WHEN** the application refuses it and the caller supplied no reference
- **THEN** the result reports an unexpected response, and its remediation does not advise refreshing a reference the caller never supplied

#### Scenario: Read an error from the summary alone

- **GIVEN** a caller invokes a tool whose selected variant the target application does not support
- **WHEN** the caller reads only the result's text summary
- **THEN** the summary names the error code and the remediation hint rather than reporting an unqualified failure

#### Scenario: A metadata service is failing

- **GIVEN** a configured application that answers a title lookup by metadata id from its own library for a title it holds is reachable, and its metadata service is failing
- **WHEN** a caller looks a title up by name with `arr_library_query`, and the application answers with the response its own description identifies as a failure of that service
- **THEN** the result reports `metadata_unavailable`, carries none of the application's error text or trace, and its remediation says to retry later or look the title up by its metadata id

#### Scenario: A metadata service every title lookup needs is failing

- **GIVEN** a configured application that asks its metadata service for every title lookup is reachable, and that service is failing
- **WHEN** a caller looks a title up by name with `arr_library_query`, and the application answers with the response its own description identifies as a failure of that service
- **THEN** the result reports `metadata_unavailable`, and its remediation says to retry later and names no title lookup

#### Scenario: Recover from an expired release reference

- **GIVEN** a release reference has expired
- **WHEN** the caller attempts to grab it
- **THEN** the tool returns `stale_reference` and directs the caller to repeat release search

#### Scenario: Pass a lookup result's own reference as a library record

- **GIVEN** the library holds the series "Example Series", and a caller looked it up with `arr_library_query`
- **WHEN** the caller asks for its seasons with the lookup result's own `reference`
- **THEN** the call is refused as `invalid_input` without a request for the series, and its remediation says to pass the result's `existing.reference`, which the same call then accepts

#### Scenario: Repeating the call would only replay its receipt

- **GIVEN** a caller added the movie "Example Movie", the answer was lost, and repeating the same call only returns the stored receipt
- **WHEN** the result reports the outcome as unknown
- **THEN** it tells the caller to look that movie up in the library by the metadata id it was added with, and does not advise repeating the call

### Plan and Apply

The requirements in this section, and in [Opaque References](#opaque-references), [Mutation Receipts and Retry](#mutation-receipts-and-retry), and [Job Projection](#job-projection), govern the `arr` toolset. The `media` toolset acts on each call directly and identifies titles by stable ids; its safety rules are owned by [Media Toolset](../media-toolset/#safety-without-plan-and-apply).

- Every mutation tool in the `arr` toolset MUST accept `mode: "plan"` and `mode: "apply"`.
- The calling agent MAY choose either mode without an MCP-owned confirmation workflow.
- Plan mode MUST perform all non-mutating validation available at that time and return requested effects, conditional effects, warnings, read-set fingerprints, and an opaque process-local plan reference.
- Apply mode MAY accept either a complete direct intent or a compatible plan reference.
- Applying a plan reference MUST re-read every effect-relevant precondition and MUST fail with `stale_plan` when material state changed.
- Direct apply MUST validate current state immediately before sending the mutation upstream.
- Where an apply reports per-item outcomes, its requested effects MUST NOT list a change to an item it sent nothing for, or whose request was refused without effect. A change whose answer was lost MUST stay listed.
- Where an apply sent a change whose outcome it reports as unknown, and its result reports no per-item outcomes, that result MUST list the effects a plan names for that change. An apply whose receipt settles as `failed` MUST list none. A repeat answered from a receipt sends nothing and MUST list none.
- The server MUST NOT interpret plan mode as authorization or require a user-interface confirmation.
- A mutation MUST target exactly one application, because the mutation envelope carries one plan reference, one job reference, and one receipt.
- Where a mutation tool's input names the applications it targets, its published schema MUST NOT admit a selection the server refuses for naming more than one, and a schema whose default resolves to more than one MUST NOT publish that default as accepted.
- A mutation tool's published output schema MUST admit the envelope its own plan mode returns, so planning a mutation cannot fail against the tool's own declared output.

No tool currently accepts a transient secret. The requirements governing one — resupply on apply, and a plan that retains names and presence fingerprints rather than values — are owned by [Transient Secret Inputs](../configuration-reconciliation/#transient-secret-inputs) in the withdrawn write surface, and bind again if any tool reintroduces one.

#### Scenario: Direct apply

- **GIVEN** the calling agent chooses apply and supplies a valid mutation intent
- **WHEN** current upstream state passes validation
- **THEN** the mutation executes without requiring a prior plan call

#### Scenario: The answer to a rename is lost

- **GIVEN** a plan to rename the files of "Example Movie" names that rename as its requested effect
- **WHEN** the caller applies it and the connection breaks after the command was sent
- **THEN** the receipt is `outcome_unknown` and the result still lists the rename as a requested effect, while a repeat answered from that receipt lists none

#### Scenario: Planned apply becomes stale

- **GIVEN** a caller creates a plan and an effect-relevant upstream resource changes
- **WHEN** the caller applies the plan reference
- **THEN** no mutation is sent and `stale_plan` is returned

#### Scenario: Plan a mutation whose apply result carries more

- **GIVEN** a mutation tool whose applied result carries a field its planned result cannot yet have
- **WHEN** the caller plans that mutation
- **THEN** the planned result validates against the tool's published output schema and is returned

#### Scenario: Discover that a mutation targets one application

- **GIVEN** a mutation variant whose input names the applications it targets
- **WHEN** a caller reads that tool's published schema and its generated documentation
- **THEN** the single-application constraint is stated there, and no admitted value or published default resolves to a selection the server refuses

### Opaque References

- Queue items, releases, import candidates, plans, and jobs MUST be represented by opaque process-local references when later mutation depends on server-held context.
- Every reference MUST be bound to its application, object kind, creation state, and expiration.
- References MUST NOT expose API keys or canonical filesystem paths.
- A reference from a previous process lifetime MUST be rejected.
- The descriptions of `arr_library_query` and `arr_release_search` MUST say how long a library reference works, that a restart of the server ends it too, and that the records are then to be read again, parents first.

#### Scenario: Cross-kind reference misuse

- **GIVEN** a release reference is supplied where an import candidate reference is required
- **WHEN** the tool validates the input
- **THEN** validation fails without an upstream request

### Mutation Receipts and Retry

- The server MUST create an in-memory apply record before sending a mutation upstream.
- Apply records MUST distinguish applying, succeeded, failed, and outcome-unknown states.
- Repeating the same process-local apply reference MUST return its existing record rather than blindly duplicate a non-idempotent mutation.
- An apply call whose references are still valid, made when an identical earlier call already has a receipt that is not `failed`, MUST be answered from that receipt without any request to the application, the version check included. A `failed` receipt MUST NOT answer a call.
- A call that already has its apply record and fails before its first mutating request is sent MUST settle as failed, so the same call can be sent again. A call refused by validation before that has no receipt and can simply be made again. A queue call settles by its items instead. It MUST stay unknown where the answer to a write of any item, sent by this call or an earlier one, was lost and its outcome is not established, or where an item succeeded beside one still in progress in another call. Otherwise it MUST settle as failed where every item failed, and an item left alone because it is still in progress in another call counts as failed. Otherwise it MUST also settle as failed where it sent nothing and an item failed beside one that an earlier call resolved, or that it only routed to an import.
- A result that reports an unknown outcome MUST say what to check to learn what the write did, and that repeating the call sends nothing while this server runs, since a receipt ends with the process. Where this process holds back the write, or what the write acts on, until it ends, the result MUST instead say so and what someone has to verify or do outside this server. Where nothing the caller can read shows that the write did not happen, as for a queue item that is still listed, the result MUST NOT advise a new call and MUST say that a person has to check. An error with this advice MUST be recoverable unless the advice leaves the outcome to a person or only the operator can correct the failure its code names, whose own hint then MUST come first. A `metadata_unavailable` error keeps the advice the [Error Contract](#error-contract) gives it for such a write instead, and adds that a repeat sends nothing and, where this process holds something until it ends, what it holds.
- A call that overlaps the same call while that one is still in progress MUST send nothing, MUST NOT report the mutation as applied, and MUST say, in the hint of its error too, that it sent nothing and that the outcome of the other is not known yet.
- Outcome-unknown records SHOULD be reconciled against authoritative upstream queue, history, command, library, or configuration state.

#### Scenario: Connection drops after upstream acceptance

- **GIVEN** an upstream request may have been accepted and the response is lost
- **WHEN** the caller retries the same apply reference
- **THEN** the server reconciles or reports outcome unknown instead of resending blindly

#### Scenario: The answer to a series edit is lost

- **GIVEN** a caller edits the series "Example Series" and the answer is lost
- **WHEN** the result reports the outcome as unknown
- **THEN** it tells the caller to read the series again, says that repeating the call sends nothing while this server runs, and allows a new edit only once it is clear that this one had no effect

#### Scenario: Two identical calls overlap

- **GIVEN** a call that searches for "Example Movie" is still in progress
- **WHEN** the same call arrives a second time
- **THEN** the second sends nothing and says that the outcome is not known yet, and repeating it once the first has finished returns what the first established, or sends the search if the first is shown to have had no effect

### Job Projection

- `arr_job_get` MUST expose normalized status, progress when known, upstream command identity, terminal result, and per-item outcomes.
- `arr_job_cancel` MUST distinguish cancelled, cancellation requested, uncancellable, completed, and unknown outcomes.
- Job state MUST be process-local and MUST degrade safely when the upstream command record expires or the server restarts.
- The error for a job reference from a previous process lifetime, or one the server no longer holds, MUST tell the caller not to start the work again. For `arr_job_get` it MUST name the reads that can show what the work did, and MUST say that a match is only a candidate and that someone has to check in the application if they do not settle it. For `arr_job_cancel` it MUST say that a person has to identify the job in the application and cancel it there, if the application allows that, and MUST NOT be recoverable.
- Reading a job that has not reached a terminal state MUST refresh its projection from the upstream command record, so a projection never reports a state the command has already left.
- A terminal status and result, once observed, MUST NOT be replaced by a later, less definite reading of the same command.

#### Scenario: Started command cannot be cancelled

- **GIVEN** an upstream command has started and does not permit cancellation
- **WHEN** `arr_job_cancel` is invoked
- **THEN** the job is reported uncancellable without pretending cancellation succeeded

#### Scenario: A command finishes after the job was started

- **GIVEN** a job reference was returned while its upstream command was queued, and the command has since finished
- **WHEN** the caller reads that job
- **THEN** the terminal status and result are reported rather than the state the command held when the reference was minted

#### Scenario: The instance stops reporting a finished command's result

- **GIVEN** a job's terminal result was observed and the instance later answers for that same command without one
- **WHEN** the caller reads the job again
- **THEN** the previously observed result is still reported rather than degraded to unknown

## Design

### Architecture

Each public tool delegates to a domain service. An internal operation registry maps the `arr` toolset's typed variants to application adapters, version support, side-effect classification, and tests. The registry does not accept model-defined operations. The `media` tools call the same adapters without going through an `arr` tool.

### Data Models

`arr` result envelopes carry application, status, data, warnings, continuation, and normalized errors. Mutation results additionally carry requested effects, predicted effects, plan or job references, and receipts. `media` results carry the same normalized errors and warnings, keyed by kind rather than by application.

### API Surface

Each toolset's tool names are stable public contracts: the fourteen `arr` names here, and the `media` names in [Media Toolset](../media-toolset/#published-tools). The details of upstream HTTP calls remain adapter-private.

### Business Logic

The calling agent chooses plan or apply. The server enforces schema validation, current-state validation, and safe retry behavior but provides no UI or independent approval system.

## Constraints

- Tool count is not a goal by itself; a domain tool is split when its schema or side-effect contract becomes ambiguous.
- MCP annotations are descriptive hints and do not replace runtime validation.
- References and jobs do not survive process restart.

## Open Questions

None.

## References

- [MCP Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)
- [Architecture](../architecture/)

## Changelog

| Date | Change | Document |
|------|--------|----------|
| 2026-08-25 | Initial desired-state specification created | [0002-tool-runtime](../../changes/0002-tool-runtime.md) |
| 2026-08-26 | Published input schemas required to describe every accepted variant | [0012-published-tool-schemas](../../changes/0012-published-tool-schemas.md) |
| 2026-08-26 | Error summaries required to carry code and remediation; capability results bounded | [0013-result-summary-fidelity](../../changes/0013-result-summary-fidelity.md) |
| 2026-08-27 | Published input schemas flattened to one object root; variant detail moved to generated documentation | [0015-flat-tool-input-schemas](../../changes/0015-flat-tool-input-schemas.md) |
| 2026-08-28 | Published output schemas permitted to be broader than the returned envelope; selectable paths required as generated documentation | [0018-bounded-tool-listing](../../changes/0018-bounded-tool-listing.md) |
| 2026-08-28 | Collection queries required to accept a caller-supplied result projection | [0019-selected-result-fields](../../changes/0019-selected-result-fields.md) |
| 2026-08-28 | Published input schemas barred from declaring string length bounds and unconditionally refused intents | [0017-grammar-compilable-input-schemas](../../changes/0017-grammar-compilable-input-schemas.md) |
| 2026-08-28 | `arr_config_reconcile` withdrawn; transient-secret requirements relocated to the withdrawn surface | [0020-withdraw-configuration-writes](../../changes/0020-withdraw-configuration-writes.md) |
| 2026-08-28 | Job projections required to refresh from the upstream command and to keep an observed terminal result | [0025-job-projection-refresh](../../changes/0025-job-projection-refresh.md) |
| 2026-08-28 | Mutation output schemas required to admit their own plan-mode envelope | [0026-plan-mode-mutation-envelopes](../../changes/0026-plan-mode-mutation-envelopes.md) |
| 2026-08-28 | Single-application mutation scope stated and required to be discoverable from the published schema | [0027-single-application-mutation-scope](../../changes/0027-single-application-mutation-scope.md) |
| 2026-08-28 | Remediation required to be actionable by the caller; a failure in a request the server composed classified as an unexpected response | [0023-radarr-exclusion-route](../../changes/0023-radarr-exclusion-route.md) |
| 2026-11-07 | Toolset selection added; plan/apply, references, receipts, jobs, and projection scoped to the `arr` toolset; `not_found` and `deployment_configuration` error codes added | [0031-media-toolset-library](../../changes/0031-media-toolset-library.md) |
| 2026-11-07 | `media` made the default toolset | [0033-media-default-toolset](../../changes/0033-media-default-toolset.md) |
| 2026-12-18 | `metadata_unavailable` error code added for a failing metadata service behind a reachable application | [0039-lidarr-library-and-activity-reads](../../changes/0039-lidarr-library-and-activity-reads.md) |
| 2026-12-23 | One exception to schema parity: a `media` title's `id` is published as a plain string, its forms stated in the generated variant documentation | [0043-string-title-ids](../../changes/0043-string-title-ids.md) |
| 2026-12-27 | A next step a result names required to be safe and able to change the outcome, or settle an unknown one, in the state reported; an outcome only the operator can change barred from being recoverable | [0045-advice-fits-the-reported-state](../../changes/0045-advice-fits-the-reported-state.md) |
| 2026-12-27 | A `metadata_unavailable` answer to a write whose outcome is unknown sends the caller to the operator, advises no retry or lookup, and is not recoverable | [Tasks](../../tasks.md) |
| 2026-12-27 | A `deployment_configuration` error names another form of the call that avoids the missing choice, and is then recoverable | [Tasks](../../tasks.md) |
| 2026-12-27 | A failure between the apply record and the first mutating request settled as failed, and so a queue call whose items all failed, also beside one still in progress in another call; a call overlapping its own twin barred from reporting it as applied | [0046-no-second-write](../../changes/0046-no-second-write.md) |
| 2026-12-27 | An unknown outcome required to say what to check, that a repeat sends nothing, and when a new call may follow or a person has to check | [0047-unknown-outcome-advice](../../changes/0047-unknown-outcome-advice.md) |
| 2026-12-27 | A job reference that no longer resolves required to advise looking for the work instead of starting it again, and its cancellation left to a person | [Tasks](../../tasks.md) |
| 2026-12-27 | An error that only sums up several failures points to their own remediations, says that a new call names only what failed, and is recoverable only where one of them is; the text summary then names what each hint belongs to | [Tasks](../../tasks.md) |
| 2026-12-27 | An apply's requested effects required to leave out a change to an item it sent nothing for, or whose request was refused without effect | [Tasks](../../tasks.md) |
| 2026-12-27 | A repeat that a receipt answers required to send no request to the application, the version check included | [Tasks](../../tasks.md) |
| 2026-12-27 | An answer of 502, 503, or 504 to a `GET` request classified as an unavailable application instead of an unexpected response | [Tasks](../../tasks.md) |
| 2026-12-27 | An apply that reports no per-item outcomes also required to list the effects of a change whose outcome it reports as unknown, and none where its receipt settles as failed | [Tasks](../../tasks.md) |
| 2026-12-27 | A queue call that sent nothing settled as failed where an item failed beside one an earlier call resolved or one it only routed to an import, unless an earlier write is unresolved or an item is still in progress in another call | [Tasks](../../tasks.md) |
| 2026-12-27 | The remediation of a `metadata_unavailable` read names no title lookup where the application has none that works without its metadata service | [Tasks](../../tasks.md) |
| 2027-01-02 | The refusal of a media reference of the wrong kind names what is accepted instead, for a lookup result's own reference its `existing.reference`; two tool descriptions state how long a library reference works | [Tasks](../../tasks.md) |
