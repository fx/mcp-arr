# 0046: Advice After an Unknown Outcome

## Summary

Three `media` failures leave open whether the call took effect. Each now names a step that is safe in that state, and its `recoverable` flag agrees with the step. Only texts and flags change.

**Spec:** [Media Toolset](../specs/media-toolset/)
**Status:** complete
**Depends On:** 0045

## Motivation

- `media_search_again` answered a lost reply to the search with the hint its error code shares, such as to retry once. The search may already have been running.
- An artist file deletion whose outcome is unknown sent the caller to the operator, and still called a timeout or a lost connection recoverable.
- A tool that writes and then failed unexpectedly said to retry the call, although it may have taken effect. A tool that only reads gave the same advice, where it is safe, and called the error unrecoverable.

## Requirements

### Testing Requirements

This change MUST satisfy the project's standing testing rules (see [Architecture — Testing Contract](../specs/architecture/#testing-contract)). CI enforces these as merge gates:

- Exported behavior MUST have automated tests at the narrowest practical level.
- Advice specific to a state MUST be tested in that state: a call it names is made against the same stub state, a wait is tested by clearing the condition first, and advice for the operator by its text and `recoverable: false`.
- Committed tests MUST NOT be focused, skipped, or dependent on live personal *arr instances.
- Build, type check, lint, tests, and package verification MUST pass in CI.

Skipping or weakening any of these rules to land the PR MUST be treated as a bug in the PR, not in the rule.

Additionally:

- After a lost answer to a search, `media_status` MUST be shown to report the download the search started with one search sent, and, where the search never arrived, a second call MUST be shown to send one.
- The unexpected failure MUST be tested for every `media` tool, with a handler that throws and with a result its schema refuses.

### Functional requirements

- [Search Again](../specs/media-toolset/#search-again) owns the advice after a search that may have started.
- [Remove](../specs/media-toolset/#remove) owns the advice after an artist file deletion that may be running.
- [Published Tools](../specs/media-toolset/#published-tools) owns the advice after an unexpected failure.

#### Scenario: The answer to a search is lost

- **GIVEN** "Example Movie" is in the library, released, monitored, and without a file
- **WHEN** a caller searches it again and the connection drops before the answer arrives
- **THEN** the error says that the search may have started and to check `media_status` before searching again

## Design

### Approach

The advice is set where the outcome is known to be open: around the request that starts the search, in the branch that reports an unconfirmed artist file deletion, and in the fallback every `media` call runs through. The hint each error code shares stays as it is.

### Decisions

- **Decision:** Make the search error recoverable for every code that does not prove the search did not start.
  - **Why:** The caller can settle the outcome with `media_status`, whatever the code.
- **Decision:** Tell a tool that writes from one that reads by its own `readOnlyHint` annotation.
  - **Why:** Each tool already declares it, so no second list can disagree with it.
- **Decision:** Do not make an unexpected failure of a tool that writes recoverable.
  - **Why:** The failure does not say how far the call got, and the operator has to look into it.

### Non-Goals

- Changing what is sent to an application, an input, or a tool name.
- Changing any other advice.

## Tasks

- [x] Change the advice
  - [x] `media_search_again` after a search that may have started
  - [x] Artist file deletion with an unknown outcome
  - [x] Unexpected failure of a `media` tool
- [x] Test each in the state it reports
- [x] Add the requirements and a changelog row to [Media Toolset](../specs/media-toolset/), and this change to `docs/index.yml` and `docs/index.md`

## Open Questions

None.

## References

- Spec: [Media Toolset](../specs/media-toolset/)
- Spec: [Tool Contracts — Error Contract](../specs/tool-contracts/#error-contract)
- Related changes: [0045-advice-fits-the-reported-state](./0045-advice-fits-the-reported-state.md)
