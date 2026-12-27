# Documentation

## Specs

| Spec | Description | Status |
|------|-------------|--------|
| [Acquisition and Import](specs/acquisition-and-import/) | Release search, grab, automatic search, and guarded manual import workflows | active |
| [Activity Management](specs/activity-management/) | Queue, history, blocklist, health, command, and job behavior | active |
| [Architecture](specs/architecture/) | Stdio and HTTP runtime, environment configuration, compatibility, and testing contracts | active |
| [Configuration Reconciliation](specs/configuration-reconciliation/) | Safe observation and reconciliation of upstream application configuration | active |
| [HTTP Transport](specs/http-transport/) | Remote Streamable HTTP endpoint with a static bearer token, origin validation, and shared process state | active |
| [Library Management](specs/library-management/) | Sonarr and Radarr library discovery, query, monitoring, files, and mutations | active |
| [Media Toolset](specs/media-toolset/) | Minimal application-neutral tools to find, add, track, fix, and remove movies and series | active |
| [Tool Contracts](specs/tool-contracts/) | Stable typed MCP tools, plan/apply, references, errors, receipts, and jobs | active |

## Changes

Changes 0011 through 0014 were scheduled ahead of the lower-numbered domain changes that were still outstanding at the time. 0011 establishes distribution; 0012 through 0014 correct defects found testing the merged server against live Sonarr, Radarr, and Prowlarr instances. 0012 in particular was worth landing before any further domain change, because every one of them adds tools onto the same broken publication path. Which changes are still outstanding is the table's answer rather than this note's.

Changes 0021 through 0028 come from sweeping all fourteen tools against live instances at the recorded minimum versions, which found seven defects the full green test suite did not. 0022 through 0028 are those defects, and each is independent of the others. 0021 is the reason they were invisible: several recorded fixtures describe responses their named instances do not produce, so fixture-backed tests confirmed each adapter against its own assumption.

A corrected fixture is the failing test for the defect it exposes, so each change corrects the fixtures it needs and lands green on its own: 0022 corrects the Sonarr `release` fixture, 0023 both exclusion fixtures, 0028 the Prowlarr `indexerstatus` fixture. 0021 owns the capture procedure, the fixtures no point fix needs, and a sweep across the rest — which is why it is the one change here with prerequisites, landing after every change that corrects a fixture of its own so that sweep can reach each one once it is correct. No change lands with a failing gate.

Changes 0030 through 0033 make the server deployable as a remote service and give it a second, minimal toolset. 0030 is independent of the other three: either toolset runs over either transport. 0031 and 0032 build the `media` toolset as an opt-in. 0033 is the only breaking change of the four: after a live sweep, it makes `media` the default.

Changes 0036 and 0037 are a behavior-preserving refactor: no published byte, fixture, or request changes. They replace the conditions that choose between Sonarr and Radarr with one declaration of the media application set and one exhaustive description per application (0036, the adapters and `arr` handlers) and per kind of title (0037, the `media` toolset), so that a third media application cannot be routed down another's path and compile. They come before any change that adds one.

| # | Change | Spec | Status | Depends On |
|---|--------|------|--------|------------|
| 0001 | [Project Foundation](changes/0001-project-foundation.md) | [Architecture](specs/architecture/) | complete | — |
| 0002 | [Typed Tool Runtime](changes/0002-tool-runtime.md) | [Tool Contracts](specs/tool-contracts/) | complete | 0001 |
| 0003 | [Library Queries](changes/0003-library-queries.md) | [Library Management](specs/library-management/) | complete | 0001, 0002 |
| 0004 | [Activity Diagnostics](changes/0004-activity-diagnostics.md) | [Activity Management](specs/activity-management/) | complete | 0001, 0002 |
| 0005 | [Release Search and Grab](changes/0005-release-search-and-grab.md) | [Acquisition and Import](specs/acquisition-and-import/) | complete | 0002, 0003 |
| 0006 | [Queue Resolution](changes/0006-queue-resolution.md) | [Activity Management](specs/activity-management/) | complete | 0002, 0004 |
| 0007 | [Guarded Manual Import](changes/0007-manual-import.md) | [Acquisition and Import](specs/acquisition-and-import/) | complete | 0002, 0003, 0004, 0006 |
| 0008 | [Configuration Reconciliation](changes/0008-configuration-reconciliation.md) | [Configuration Reconciliation](specs/configuration-reconciliation/) | complete | 0001, 0002 |
| 0009 | [Library Mutations](changes/0009-library-mutations.md) | [Library Management](specs/library-management/) | complete | 0002, 0003 |
| 0010 | [History and Blocklist Mutations](changes/0010-history-and-blocklist-mutations.md) | [Activity Management](specs/activity-management/) | complete | 0002, 0004 |
| 0011 | [npm Publishing](changes/0011-npm-publishing.md) | [Architecture](specs/architecture/) | complete | — |
| 0012 | [Published Tool Schemas](changes/0012-published-tool-schemas.md) | [Tool Contracts](specs/tool-contracts/) | complete | — |
| 0013 | [Result Summary Fidelity](changes/0013-result-summary-fidelity.md) | [Tool Contracts](specs/tool-contracts/) | complete | — |
| 0014 | [Calendar Anchoring](changes/0014-calendar-anchoring.md) | [Library Management](specs/library-management/) | complete | — |
| 0015 | [Flat Tool Input Schemas](changes/0015-flat-tool-input-schemas.md) | [Tool Contracts](specs/tool-contracts/) | complete | 0012 |
| 0016 | [Bounded Provider Schema Observation](changes/0016-bounded-provider-schema-observation.md) | [Configuration Reconciliation](specs/configuration-reconciliation/) | complete | — |
| 0017 | [Grammar-Compilable Input Schemas](changes/0017-grammar-compilable-input-schemas.md) | [Tool Contracts](specs/tool-contracts/) | complete | 0015, 0020 |
| 0018 | [Bounded Tool Listing](changes/0018-bounded-tool-listing.md) | [Tool Contracts](specs/tool-contracts/) | complete | 0015 |
| 0019 | [Selected Result Fields](changes/0019-selected-result-fields.md) | [Tool Contracts](specs/tool-contracts/) | complete | 0017, 0018 |
| 0020 | [Withdraw the Configuration Write Surface](changes/0020-withdraw-configuration-writes.md) | [Configuration Reconciliation](specs/configuration-reconciliation/) | complete | — |
| 0021 | [Live-Verified Fixtures](changes/0021-live-verified-fixtures.md) | [Architecture](specs/architecture/) | complete | 0022, 0023, 0028 |
| 0022 | [Upstream Field Shape Tolerance](changes/0022-upstream-field-shape-tolerance.md) | [Architecture](specs/architecture/) | complete | — |
| 0023 | [Radarr Exclusion Route](changes/0023-radarr-exclusion-route.md) | [Configuration Reconciliation](specs/configuration-reconciliation/) | complete | — |
| 0024 | [Manual Import Request Shape](changes/0024-manual-import-request-shape.md) | [Acquisition and Import](specs/acquisition-and-import/) | complete | — |
| 0025 | [Job Projection Refresh](changes/0025-job-projection-refresh.md) | [Tool Contracts](specs/tool-contracts/) | complete | — |
| 0026 | [Plan-Mode Mutation Envelopes](changes/0026-plan-mode-mutation-envelopes.md) | [Tool Contracts](specs/tool-contracts/) | complete | — |
| 0027 | [Single-Application Mutation Scope](changes/0027-single-application-mutation-scope.md) | [Tool Contracts](specs/tool-contracts/) | complete | — |
| 0028 | [Prowlarr Indexer Status Shape](changes/0028-prowlarr-indexer-status-shape.md) | [Architecture](specs/architecture/) | complete | — |
| 0029 | [Configurable Upstream Timeout](changes/0029-configurable-upstream-timeout.md) | [Architecture](specs/architecture/) | complete | — |
| 0030 | [Streamable HTTP Transport](changes/0030-streamable-http-transport.md) | [HTTP Transport](specs/http-transport/) | complete | — |
| 0031 | [Media Toolset — Selection, Find, and Add](changes/0031-media-toolset-library.md) | [Media Toolset](specs/media-toolset/) | complete | — |
| 0032 | [Media Toolset — Status, Fix, Search Again, and Remove](changes/0032-media-toolset-activity.md) | [Media Toolset](specs/media-toolset/) | complete | 0031 |
| 0033 | [Media as the Default Toolset](changes/0033-media-default-toolset.md) | [Tool Contracts](specs/tool-contracts/) | complete | 0031, 0032 |
| 0034 | [Container Image](changes/0034-container-image.md) | [Architecture](specs/architecture/) | complete | 0030 |
| 0035 | [Fixtures at Newer Versions](changes/0035-fixtures-at-newer-versions.md) | [Architecture](specs/architecture/) | complete | — |
| 0036 | [Media Application Profiles](changes/0036-media-application-profiles.md) | [Architecture](specs/architecture/) | complete | — |
| 0037 | [Media Toolset Kind Profiles](changes/0037-media-toolset-kind-profiles.md) | [Media Toolset](specs/media-toolset/) | complete | 0036 |
| 0038 | [Music Fixture Vocabulary](changes/0038-music-fixture-vocabulary.md) | [Architecture](specs/architecture/) | complete | — |
| 0039 | [Lidarr Library and Activity Reads](changes/0039-lidarr-library-and-activity-reads.md) | [Library Management](specs/library-management/) | complete | 0036, 0037, 0038 |
| 0040 | [Lidarr Library Mutations](changes/0040-lidarr-library-mutations.md) | [Library Management](specs/library-management/) | complete | 0036, 0039 |
| 0041 | [Lidarr Acquisition and Guarded Import](changes/0041-lidarr-acquisition-and-import.md) | [Acquisition and Import](specs/acquisition-and-import/) | complete | 0036, 0039 |
| 0042 | [Music Media Kinds](changes/0042-music-media-kinds.md) | [Media Toolset](specs/media-toolset/) | complete | 0037, 0039, 0040, 0041 |
| 0043 | [String Title Ids](changes/0043-string-title-ids.md) | [Media Toolset](specs/media-toolset/) | complete | 0017, 0042 |
| 0044 | [Unknown Is Not No](changes/0044-unknown-is-not-no.md) | [Architecture](specs/architecture/) | complete | — |
| 0045 | [Advice Fits the Reported State](changes/0045-advice-fits-the-reported-state.md) | [Tool Contracts](specs/tool-contracts/) | complete | — |
| 0046 | [Advice After an Unknown Outcome](changes/0046-advice-after-an-unknown-outcome.md) | [Media Toolset](specs/media-toolset/) | complete | 0045 |
| 0047 | [Advice That Can Help](changes/0047-advice-that-can-help.md) | [Media Toolset](specs/media-toolset/) | complete | 0045, 0046 |
