# Architecture

## Overview

This specification defines the project-level contract for a TypeScript MCP server that manages Sonarr, Radarr, Lidarr, and Prowlarr through their HTTP APIs. It runs either as a local process a host launches over stdio, or as a long-lived remote service over Streamable HTTP that holds the instance credentials so its clients never see them.

## Background

The design replaces a prior-art pattern in which every upstream endpoint becomes a separate MCP tool and all behavior accumulates in one source file.

The feature contracts are split across:

- [Tool Contracts](../tool-contracts/)
- [Media Toolset](../media-toolset/)
- [HTTP Transport](../http-transport/)
- [Library Management](../library-management/)
- [Activity Management](../activity-management/)
- [Acquisition and Import](../acquisition-and-import/)
- [Configuration Reconciliation](../configuration-reconciliation/)

## Requirements

### Runtime and Language

- The server MUST be implemented in TypeScript and run on Node.js 20 or newer.
- The server SHOULD use a Tier 1 official MCP SDK and strict TypeScript compilation.

#### Scenario: Start the packaged server

- **GIVEN** a supported Node.js runtime and valid environment configuration with no transport selected
- **WHEN** the configured MCP command is launched
- **THEN** the process starts an MCP server over stdio without requiring any other local service

### Transports

- The server MUST expose MCP through exactly one transport per process, selected at startup by `ARR_MCP_TRANSPORT`, whose accepted values are `stdio` and `http`.
- When `ARR_MCP_TRANSPORT` is absent the server MUST use stdio.
- Over stdio the server MUST NOT open any network listener, and MUST reserve stdout for MCP protocol messages.
- Over HTTP the server MUST behave as [HTTP Transport](../http-transport/) specifies, and MUST NOT open any listener other than the one that specification defines.
- The server MUST NOT open an SSE-only, WebSocket, or other network listener on either transport.
- Diagnostics MAY be written to stderr.

#### Scenario: Diagnostic output

- **GIVEN** an upstream request fails
- **WHEN** the server emits a diagnostic
- **THEN** the diagnostic is written without corrupting stdout protocol framing

#### Scenario: Unknown transport

- **GIVEN** `ARR_MCP_TRANSPORT` is `websocket`
- **WHEN** the server starts
- **THEN** startup fails naming `ARR_MCP_TRANSPORT`, and no MCP session or listener is opened

### Environment-Only Instance Configuration

- The server MUST read instance connection settings exclusively from `SONARR_URL`, `SONARR_API_KEY`, `RADARR_URL`, `RADARR_API_KEY`, `LIDARR_URL`, `LIDARR_API_KEY`, `PROWLARR_URL`, and `PROWLARR_API_KEY`.
- Each application MUST support at most one configured instance.
- Each application MAY be omitted by leaving both of its environment variables unset.
- The server MUST reject startup when only one member of an application's URL/API-key pair is set.
- The server MUST reject startup when no application is configured.
- Environment configuration MUST be read at process startup and MUST NOT require a configuration file, database, setup UI, or runtime configuration endpoint.
- Tool inputs MUST NOT select arbitrary upstream base URLs.
- Settings that are not instance connection settings — the transport, the toolset, the HTTP listener and its bearer token, and the `media` toolset's defaults — MUST likewise be read only from the environment at startup. The specification that owns each one owns its name, accepted values, and default: [Transports](#transports), [Tool Contracts — Toolset Selection](../tool-contracts/#toolset-selection), [HTTP Transport — Listener Configuration](../http-transport/#listener-configuration), and [Media Toolset — Deployment Defaults](../media-toolset/#deployment-defaults).
- A required setting that is absent, or any setting whose value is empty or not one the owning specification accepts, MUST reject startup with a problem that names the setting and MUST NOT include its value.
- A setting that applies only to a transport or toolset the process has not selected MUST reject startup in the same way, so a deployment that forgot a selection fails with a diagnostic instead of starting in a mode nobody intended.

#### Scenario: Configure only Sonarr

- **GIVEN** `SONARR_URL` and `SONARR_API_KEY` are set and both variable pairs for the other applications are absent
- **WHEN** the server starts
- **THEN** Sonarr capabilities are available and Radarr/Prowlarr capabilities are reported as unconfigured

#### Scenario: A setting for a transport that is not selected

- **GIVEN** `ARR_MCP_AUTH_TOKEN` is set and `ARR_MCP_TRANSPORT` is absent
- **WHEN** the server starts
- **THEN** startup fails naming `ARR_MCP_AUTH_TOKEN` as a setting that requires the HTTP transport, and its value does not appear

#### Scenario: Reject an incomplete pair

- **GIVEN** `RADARR_URL` is set and `RADARR_API_KEY` is absent
- **WHEN** the server starts
- **THEN** startup fails with the missing variable name and without exposing any configured value

### Upstream Connection Handling

- A configured base URL MUST be an absolute HTTP or HTTPS URL and MUST be normalized without changing its path prefix.
- Every upstream request MUST send the configured API key in the `X-Api-Key` header.
- API keys MUST NOT appear in tool results, diagnostics, or upstream error messages returned to the caller.
- Upstream requests MUST use finite timeouts and MUST distinguish unavailable instances, authentication failures, validation failures, rate limits, and unexpected responses.
- The upstream request timeout MUST be configurable through a single environment variable, `ARR_UPSTREAM_TIMEOUT_MS`, that applies to every outbound request.
- The upstream request timeout MUST default to 30 000 milliseconds when that variable is absent.
- An unusable timeout value MUST reject startup with a problem that names the variable and MUST NOT include the configured value.
- The accepted timeout range MUST be bounded so that the configured delay is one a single `setTimeout` can honor without being clamped.
- A result MUST NOT be refused because a value the answer does not depend on arrived in a shape this server does not model; the unusable value MUST be omitted and the rest of the result returned.
- An upstream payload MUST NOT be required to carry a member the result does not read.
- A read of an application that decides a write MUST distinguish "no" from "not known". A missing or null field, a row left out of the answer, a failed read, and whatever a page cut at the server's scan bound leaves out are not known, and the write MUST then be refused with nothing sent for it. An unusable value the decision does not depend on MUST NOT refuse the write; how a result reports it stays with the rules above.
- Absence, null, or zero is a "no" only where the application's contract makes it the answer for that field or row, as an absent `id`, or one of `0`, on a Sonarr or Radarr lookup result says the title is not in the library, where a null `id` does not. The code or its test MUST show that contract, by a recorded fixture or the application's source.
- The outcome of a write whose answer was lost MUST stay unknown, as `outcome_unknown` where an apply record carries it, until a read settles it; a read that is itself not known settles nothing.

#### Scenario: An advisory field changes shape

- **GIVEN** a supported application sends an advisory field in a shape this server does not model
- **WHEN** a query that does not depend on that field runs
- **THEN** the query succeeds, the unusable value is absent from the result, and no other record is lost

#### Scenario: An unread member is absent

- **GIVEN** a supported application omits a member no mapped result reads
- **WHEN** a query over that payload runs
- **THEN** the query succeeds and every record is returned

#### Scenario: A read that decides a write leaves out its answer

- **GIVEN** a write is allowed only when a library record has no file, and the application's answer omits the field that says so
- **WHEN** the write is requested
- **THEN** it is refused with nothing sent for it, rather than the missing field being read as "no file"

#### Scenario: Configure a longer upstream timeout

- **GIVEN** the upstream timeout variable is set to a whole number of milliseconds in the accepted range
- **WHEN** an upstream request takes longer than the default deadline but less than the configured one
- **THEN** the request completes rather than being aborted, and a value outside the accepted range would have rejected startup without appearing in the diagnostic

#### Scenario: Upstream authentication failure

- **GIVEN** a configured instance rejects its API key
- **WHEN** a tool calls that instance
- **THEN** the result identifies an authentication failure without returning the key or raw response body

### Version Compatibility

- The initial minimum supported versions MUST be Sonarr 4.0.19.2979 using API v3, Radarr 6.3.0.10514 using API v3, and Prowlarr 2.5.2.5491 using API v1.
- The minimum supported version of Lidarr MUST be 3.1.6.5079 using API v1.
- The server MUST allow connection to versions newer than the recorded minimum.
- A newer version MUST NOT be rejected solely because it has not been previously observed.
- The recorded minimum MUST be raised only when the implementation knowingly depends on behavior unavailable in an older supported version.
- Capabilities unavailable on an instance MUST be reported as unsupported rather than emulated through an arbitrary API escape hatch.

#### Scenario: Connect a newer patch release

- **GIVEN** a configured application reports a version newer than its recorded minimum and retains the required API behavior
- **WHEN** capabilities are detected
- **THEN** the application remains usable

### Media Application Generality

The applications that own a media library — Sonarr, Radarr, and Lidarr — differ in their routes, the depth of their record hierarchy, the form of their metadata identifiers, the fields that associate a row with a record, their commands, their monitoring vocabularies, and the record a download is filed under. Those differences are a description of each application, stated once, rather than conditions scattered through the code that choose between two of them.

- The set of applications that own a media library MUST be declared once, and every other enumeration of that set, published in a schema or held internally, MUST be derived from that declaration.
- A list of the applications one operation supports is not an enumeration of the set. It MUST be written out for that operation, MUST name only members of the set, and MUST NOT be derived from the set, so that an application added to the set is refused as unsupported by every operation that has not been extended to serve it, rather than served by it.
- Every behavior that differs between media applications MUST be stated per application in a form that is exhaustive over the declared set, so that an application added to the set and not yet described is refused when the project is built rather than served with another application's routes, fields, commands, or vocabulary.
- Outside those per-application descriptions, behavior MUST NOT be decided by comparing which media application answered. The one exception is narrowing a value whose type is already discriminated by application, with one branch per member and a default that fails to compile when a member has no branch; such a branch MUST only select the member's own shape, not choose between applications' behaviors.
- The `media` toolset MUST select the application, the library record, the unit it counts and searches, and the words a result uses through one declaration per kind of title, owned by [Media Toolset — Kinds](../media-toolset/#kinds), and MUST NOT otherwise consult which application a record came from.
- Describing a further media application MUST NOT change the published schema or listing of any existing tool except where a change document says so and re-measures the listing bounds the toolsets record.

#### Scenario: Add an application that is not yet described

- **GIVEN** a new application is added to the declared set of media applications and no description of it is written
- **WHEN** the project is built
- **THEN** the build fails at every place that is exhaustive over the set, and no tool can route the new application to another application's routes, fields, or vocabulary

#### Scenario: Declare an application no operation supports yet

- **GIVEN** an application is added to the declared set of media applications and fully described, and no operation's support list names it
- **WHEN** a caller names that application for any operation
- **THEN** the operation refuses it as unsupported rather than serving it

#### Scenario: A behavior-preserving refactor

- **GIVEN** the two described applications and the published toolsets
- **WHEN** the per-application and per-kind descriptions replace the conditions that chose between Sonarr and Radarr
- **THEN** every published tool's name, schema, and description is byte-identical, every recorded fixture is unchanged, and every existing test passes unchanged

### Ephemeral Local State

- MCP-owned plans, opaque references, job projections, and receipts MUST be held in process memory only.
- The server MUST NOT require a database or write runtime state to configuration files.
- A process MUST hold exactly one set of this state, shared by every client the process serves on its transport.
- Process-local references MUST become invalid after server restart.
- Upstream application state MUST remain the authority for reconciliation after local state loss.

#### Scenario: Restart invalidates a plan

- **GIVEN** a caller received a plan reference
- **WHEN** the server process restarts before apply
- **THEN** applying that reference fails as expired and the caller can request a new plan

### Testing Contract

- Every exported behavior MUST have automated tests at the narrowest practical level.
- Adapter behavior MUST be covered by sanitized, version-labelled upstream fixtures.
- MCP tools MUST have protocol-level stdio integration tests for schemas, results, errors, and stdout cleanliness, for each toolset.
- The HTTP transport MUST have protocol-level integration tests against a real listener for authentication, origin validation, statelessness, and the absence of every credential from responses and diagnostics.
- `arr` toolset mutations MUST have tests for direct apply, planned apply, stale plans, retries, partial failure, and redaction.
- Every pair of an implemented `arr` toolset mutation and an application it serves MUST have a row in the mutation case matrix that gives each of those six cases as an executable test, a concrete reason the case cannot apply, or a listed known gap. The known-gap list MUST only shrink: a change that adds a pair MUST NOT add an entry to it. The test compares only the current rows and list, so review enforces this.
- `media` toolset mutations MUST have tests for repeated and concurrent calls, partial failure, and redaction.
- Each read that decides a write, or settles one whose answer was lost, MUST have a test for every one of these cases it can meet: field missing, field null, row missing, read failed, and page cut at the scan bound. A case the application's contract makes a "no" MUST be tested as that "no".
- Where a change adds or alters advice that is specific to a state, as the [Error Contract](../tool-contracts/#error-contract) governs it, a test MUST show that the advice holds in that state:
  - Advice for the caller to make a call now MUST be tested by making that call against the same stub state and asserting its effect.
  - Advice to wait, also where it names the call to make afterwards, MUST be tested by clearing the condition in the stub, then making the call.
  - Advice for the operator, also where it names a call, MUST be tested by asserting its text and, on an error, `recoverable: false`. Where the Error Contract has the remediation also name another form of the same call, the test MUST make that call and assert `recoverable: true` instead.
- The shared hint of an error code in `src/tools/errors.ts` needs no test at each call site that returns it.
- A new or changed test of a refusal or failure MUST assert the specific outcome of the step it names — its exact error code, or the exact receipt or item state where the result is not an error — and that outcome MUST be one no earlier refusal in the test could also produce. It MUST show that the step was reached: where an upstream answer decides it, that the injected answer was served to the request it is meant for; where the step refuses before any upstream request, that no write was sent. A stand-in method that installs a failure for a route MUST fail the test when that failure answers no request, unless the test states that it must never be served.
- A new or changed test that a mutation changes a value MUST start from a value that differs from the requested one, and MUST take its expected value from a literal or from a snapshot taken before the call, never from the result, the request the code sent, or the stand-in's state after the call.
- The full build, type check, lint, and test suite MUST run in CI and failures MUST block merge.
- Committed tests MUST NOT be focused, skipped, or dependent on live personal *arr instances.
- A recorded upstream fixture MUST correspond to a response the application it names genuinely produces at the version and route it names, and MUST NOT be authored from documentation or inferred from another application's shape.
- Refreshing the recorded fixtures against a live instance MUST be a repeatable procedure that sanitizes what it captures, and MUST remain outside the test suite so that running the tests never requires an instance.
- A recorded fixture MUST NOT carry what identifies the library it was captured from or the services behind it — titles, overviews, artwork, metadata ids, ratings, file and folder paths and names, release names, groups, and guids, application messages, tag, disk, profile, and format labels, the names of indexers, download clients, and other providers, and download ids. Every string a recorded body holds, at any depth, MUST be treated as identifying unless an explicit structural rule lists its exact value in a closed set, never a pattern — an enumeration word, a product or contract name, a built-in quality name, a settings-schema descriptor, or a closed vocabulary the application ships — so a field an upstream adds later fails closed; a shape such as a date is structural only when it is the whole string. The capture MUST replace each identifying value with a stand-in of the same type, the same for every recurrence within one capture, and the fixture contract MUST refuse any value there that is not in the exact form the capture writes, except for the legacy values listed against the one minimum-version fixture each was recorded in.
- A metadata identifier a source writes as text, such as a MusicBrainz id, MUST be replaced by a stand-in of the same form, and one value MUST take one stand-in wherever it recurs within a capture, under any key, since such an id names the same entity in every field that carries it.
- An enumeration word MUST be listed against the applications that ship it, as each application's own source, built-in definitions, or vocabulary routes show rather than as the recorded fixtures happen to show, and MUST be treated as structural only in a body recorded from one of them, so a fixture cannot carry a state, event, or type word its application never produces, and a word an application ships is not neutralized because no fixture has shown it yet.
- A capture MUST also replace the facts that place a title — its year, air time, runtime, and language, with every byte count scaled by one factor — and MUST move every date it records by one offset of whole days, chosen afresh for each capture and recorded nowhere, so that order and spacing survive and the real calendar does not. A fact's context MUST pass to every descendant of a fact field at any depth, and the capture MUST normalize every leaf under it to the fact's neutral form — a number, a number written as text, a language by name, record, or id, at any nesting — keeping the original's type. Leniency MUST be limited to the fixtures recorded before captures neutralized anything, each listed by file, and to validation that uses that list; every other fixture, at any version, and every capture's validation of its own output, MUST hold every fact in its neutral form where that form is checkable — shifted dates and years, the stand-in runtime and air time, example languages, and zeroed ratings and popularity — and MUST carry the provenance mark the capture writes into its metadata, since a scaled byte count cannot be told from a real one.
- Fixtures MAY be recorded at more than one version of an application. Each fixture MUST be labelled with the exact version it was captured from, and one fixture MUST exist for at most one combination of application, version, and route.
- The fixtures recorded at an application's minimum supported version MUST remain the evidence for that minimum. Recording a fixture at a newer version MUST NOT replace or remove a minimum-version fixture, and MUST NOT by itself raise the minimum supported version.
- A fixture recorded at a newer version MUST be treated as evidence only for the version it names; a test that relies on it MUST name that version rather than reading it as the application's recorded contract.

#### Scenario: A recorded fixture contradicts the instance it names

- **GIVEN** a recorded fixture declares an application, a version, and a route
- **WHEN** that route is read from a real instance of that application at that version
- **THEN** the recorded body carries the same field shapes the instance returns, so a shape the instance never sends cannot stand as the recorded contract

#### Scenario: Another application's state word

- **GIVEN** a state word only Lidarr ships
- **WHEN** a body labelled Sonarr carries it
- **THEN** the fixture contract refuses the body and a capture would have replaced the word as text, while the same word in a body labelled Lidarr passes

#### Scenario: Record a route at a newer version

- **GIVEN** an application's fixtures are recorded at its minimum supported version, and a route is approved at a newer version
- **WHEN** that route is captured from an instance reporting the newer version
- **THEN** the fixture is written under and labelled with the newer version, every minimum-version fixture is left unchanged, and the minimum supported version is unchanged

#### Scenario: Protocol output remains clean

- **GIVEN** integration tests invoke the server over stdio while diagnostics are produced
- **WHEN** the test parses stdout
- **THEN** every stdout message is valid MCP protocol output

### Packaging and Release

- The server MUST be distributed as a public package on the npm registry that a host can install and launch without cloning the repository.
- The published package MUST contain the executable build output and the documents required to configure it, and MUST NOT contain sources, tests, or fixtures.
- The project documentation MUST present running the published package as the default path, so a reader can configure a host without cloning or building the project.
- The published package MUST declare its license and the repository it was built from.
- Release versions MUST be derived from the merged commit history rather than edited by hand, and the version, changelog, and git tag MUST agree.
- A release MUST NOT be published from a commit whose standing quality gates have not passed.
- Publishing a release MUST require an explicit human action; automation MUST NOT publish a release on its own.
- Publishing MUST NOT depend on a long-lived registry credential stored in the repository.
- The server MUST also be distributed as a container image in the project's container registry, built by installing the same packed package the npm registry receives, so the image runs the published artifact and contains no sources, tests, or fixtures.
- An image tagged with a release version or as the latest release MUST be published only for a release a maintainer merged, and only after that release's standing quality gates have passed.
- Images built from the default branch MAY be published automatically as development images; a development image is not a release, and MUST NOT carry a release version tag or the latest tag.
- An image MUST NOT be published unless those exact image bytes, for every platform it is published for, first passed a smoke test of the running container; publication MUST NOT rebuild the image it tested. A pull request MUST NOT publish an image.
- The image MUST run the server as a non-root user and MUST default to the HTTP transport listening on every interface of the container.
- The image MUST NOT contain a bearer token, an instance URL, an API key, or any other credential; the operator supplies them when the container starts, and the server's startup rejections apply unchanged.

#### Scenario: Install and run without the repository

- **GIVEN** a host with a supported Node.js runtime and no checkout of this project
- **WHEN** the host installs the published package and launches its command with instance environment variables
- **THEN** the MCP server starts over stdio exactly as it does from a local build

#### Scenario: Run the published package as a remote service

- **GIVEN** a host with a supported Node.js runtime and no checkout of this project
- **WHEN** an operator launches the published package's command with instance variables, the HTTP transport, and a bearer token
- **THEN** the server listens for MCP over HTTP exactly as it does from a local build

#### Scenario: Release awaits a human

- **GIVEN** the automated release process has prepared a pending release for the accumulated commits
- **WHEN** no maintainer has approved it
- **THEN** nothing is published to the registry and the pending release remains available for review

#### Scenario: A merged release publishes its image

- **GIVEN** a maintainer merges the pending release and its package is published to the npm registry
- **WHEN** the release's container image passes its smoke test
- **THEN** the image is published tagged with the release version and as the latest release, and reports the same version as the npm package

#### Scenario: A development image is never a release

- **GIVEN** a commit lands on the default branch without a release
- **WHEN** its container image passes its smoke test and is published
- **THEN** it is tagged with the branch and the commit only, and no release version tag or latest tag moves

#### Scenario: A pull request builds but never publishes

- **GIVEN** a pull request changes the image or the package
- **WHEN** its image is built and smoke-tested
- **THEN** nothing is pushed to the container registry and no registry credential is used

#### Scenario: The image starts only with operator credentials

- **GIVEN** the container image is started without a bearer token
- **WHEN** the server starts inside it
- **THEN** startup fails naming the missing variable without echoing any configured value, and no listener is opened

## Design

### Architecture

The server is organized around transport, typed tool handlers, workflow services, an internal semantic operation registry, application adapters, and an upstream HTTP boundary. The semantic registry is an implementation inventory and policy source; it is not exposed as a generic dispatcher tool.

Transport and toolset are independent choices made at startup. Either toolset, or both together, runs over either transport, and every tool sits over the same adapters, upstream client, and workflow state.

All local state is ephemeral. Long-running upstream commands are projected into process-local job records while the upstream application remains authoritative.

The media applications are described, not special-cased. One declaration names the set, and one profile per member states everything the adapters and the `arr` tool handlers do differently for it: its record, the levels of records beneath it, and its file routes, the form of its metadata identifier, the fields that file a queue, history, blocklist, or import row under a record, the identifier its metadata source gives a title, its include flags, its commands, its monitoring selections, and the shape of its add payload. Where a difference is a name, the profile carries the name; where it is a shape, the profile carries the function that builds it. The adapters read the profile of the application they were given and compare nothing. Above them, the `media` toolset is organized by kind of title rather than by application; a kind's declaration names its application and everything else the toolset decides from the kind. Both tables are keyed by a closed set, so a member added to the set without a description fails to compile wherever the description is read.

### Data Models

The cross-cutting model includes configured application identity, application version, opaque process-local references, normalized errors, plan snapshots, and job status. Domain-specific models are owned by the linked feature specifications.

### API Surface

The inbound runtime surface is MCP over stdio, or MCP over the HTTP endpoint plus its health path defined by [HTTP Transport](../http-transport/#api-surface). Outbound calls target the configured Sonarr API v3, Radarr API v3, Lidarr API v1, or Prowlarr API v1 base path.

### Business Logic

Startup validates environment pairs, probes each configured instance, and registers a stable tool set. Tool handlers select only configured instances and delegate to typed workflows rather than accepting endpoints or command names.

## Constraints

- Every deployment serves a single operator. Over HTTP, every client holding the bearer token acts with the same authority.
- A deployment runs as one process, because runtime state is process memory; see [HTTP Transport — Constraints](../http-transport/#constraints).
- Multi-instance applications, OAuth, multiple users, RBAC, databases, local configuration files, and configuration UI are outside scope.
- Runtime state does not survive process restart.
- Upstream APIs contain dynamic and occasionally incomplete contracts, so OpenAPI alone is not authoritative.

## Open Questions

None.

## References

- [MCP SDKs](https://modelcontextprotocol.io/docs/2026-07-28/sdk)
- [Build an MCP Server](https://modelcontextprotocol.io/docs/2026-07-28/develop/build-server)
- [MCP Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)
- [Tool Contracts](../tool-contracts/)

## Changelog

| Date | Change | Document |
|------|--------|----------|
| 2026-08-25 | Initial desired-state specification created | [0001-project-foundation](../../changes/0001-project-foundation.md) |
| 2026-08-26 | Packaging and release contract added for npm distribution | [0011-npm-publishing](../../changes/0011-npm-publishing.md) |
| 2026-08-28 | Recorded fixtures required to match the instance they name, with a repeatable capture procedure | [0021-live-verified-fixtures](../../changes/0021-live-verified-fixtures.md) |
| 2026-08-28 | Unmodelled shapes in fields a result does not depend on required to be dropped rather than fail the result | [0022-upstream-field-shape-tolerance](../../changes/0022-upstream-field-shape-tolerance.md) |
| 2026-08-28 | Upstream payloads barred from being required to carry a member no result reads | [0028-prowlarr-indexer-status-shape](../../changes/0028-prowlarr-indexer-status-shape.md) |
| 2026-08-29 | Upstream request timeout required to be configurable, defaulted to 30 000 ms, and bounded | [0029-configurable-upstream-timeout](../../changes/0029-configurable-upstream-timeout.md) |
| 2026-11-07 | Stdio-only transport replaced by a startup transport selection with Streamable HTTP; state shared across a process's clients; single-operator and single-process constraints stated | [0030-streamable-http-transport](../../changes/0030-streamable-http-transport.md) |
| 2026-11-07 | Non-instance settings, including the toolset and its defaults, required to come from the environment | [0031-media-toolset-library](../../changes/0031-media-toolset-library.md) |
| 2026-11-07 | Container image distribution added: built from the packed package, published only as the exact bytes that were smoke-tested, release images only from a merged release, development images never tagged as a release, non-root, and no credentials baked in | [0034-container-image](../../changes/0034-container-image.md) |
| 2026-11-08 | Fixtures allowed at more than one version per application, each labelled with the version it was captured from; minimum-version fixtures kept as the evidence for the minimum, and a newer-version fixture made evidence only for the version it names | [0035-fixtures-at-newer-versions](../../changes/0035-fixtures-at-newer-versions.md) |
| 2026-11-08 | Recorded fixtures barred from carrying what identifies a library or the services behind it; the capture replaces it with consistent stand-ins, replaces the facts that place a title, and moves every date by one secret per-capture offset, and the fixture contract refuses anything else | [0032-media-toolset-activity](../../changes/0032-media-toolset-activity.md) |
| 2026-12-18 | Media applications required to be declared once and described per application exhaustively, with no behavior decided by comparing applications outside those descriptions, and the `media` toolset organized by one declaration per kind | [0036-media-application-profiles](../../changes/0036-media-application-profiles.md) |
| 2026-12-18 | Text metadata identifiers given consistent same-form stand-ins, and enumeration words keyed to the applications that ship them | [0038-music-fixture-vocabulary](../../changes/0038-music-fixture-vocabulary.md) |
| 2026-12-18 | Lidarr added as a media application: its instance variables, its 3.1.6.5079 minimum on API v1, and its outbound base path | [0039-lidarr-library-and-activity-reads](../../changes/0039-lidarr-library-and-activity-reads.md) |
| 2026-12-25 | A read that decides a write required to tell "no" from "not known", with the write refused when the answer is not known and a lost write left unknown until a read settles it | [0044-unknown-is-not-no](../../changes/0044-unknown-is-not-no.md) |
| 2026-12-25 | An absent `id` on a Sonarr or Radarr lookup result named as the "not in the library" answer, as zero is, since both applications leave a zero id out; a null one says nothing | [Tasks](../../tasks.md) |
| 2026-12-27 | State-specific advice a change adds or alters required to be tested in the state it is given in | [0045-advice-fits-the-reported-state](../../changes/0045-advice-fits-the-reported-state.md) |
| 2026-12-27 | Operator advice that also names another form of the same call tested by making that call, on a recoverable error | [Tasks](../../tasks.md) |
