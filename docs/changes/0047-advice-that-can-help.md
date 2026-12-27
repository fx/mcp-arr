# 0047: Advice That Can Help

## Summary

Several `media` errors and reasons named a step that could not change the state they reported. Each now names one that can, or sends the caller to the operator and is not recoverable. Only texts and flags change.

**Spec:** [Media Toolset](../specs/media-toolset/)
**Status:** complete
**Depends On:** 0045, 0046

## Motivation

- A retry was advised where it meets the same refusal or the same hold, or starts nothing: after a refused request, during a change still running, after a lost answer to a fix, after an album was monitored but not searched for, and after a removal the source stopped halfway.
- A search again was advised for an album whose artist is not monitored, after a search that may still be running, and after a refusal that would refuse the next search too; and a search by id where that very lookup had failed.
- An album search was to be started in the application, which the caller cannot reach.
- An artist merged into another was reported as missing, with the advice to add it.
- A missing default quality profile was sent to the operator alone, although the same add works with, or without, a resolution.
- A full set of fixes said to try again later although only a restart frees it, and ambiguous file paths were explained with steps no `media` tool offers.

## Requirements

### Testing Requirements

This change MUST satisfy the project's standing testing rules (see [Architecture — Testing Contract](../specs/architecture/#testing-contract)). CI enforces these as merge gates:

- Exported behavior MUST have automated tests at the narrowest practical level.
- Advice specific to a state MUST be tested in that state: a call it names is made against the same stub state, a wait is tested by clearing the condition first, and advice for the operator by its text and `recoverable: false`.
- Committed tests MUST NOT be focused, skipped, or dependent on live personal *arr instances.
- Build, type check, lint, tests, and package verification MUST pass in CI.

Skipping or weakening any of these rules to land the PR MUST be treated as a bug in the PR, not in the rule.

### Functional requirements

- [Published Tools](../specs/media-toolset/#published-tools) owns the advice after a refused request and during a running change.
- [Deployment Defaults](../specs/media-toolset/#deployment-defaults) owns when another form of an add is offered, and [Error Contract](../specs/tool-contracts/#error-contract) the general rule.
- [Find](../specs/media-toolset/#find), [Add](../specs/media-toolset/#add), [Fix](../specs/media-toolset/#fix), and [Remove](../specs/media-toolset/#remove) own the advice for their own states.

#### Scenario: A removal stops after the files are deleted

- **GIVEN** the files of "Example Album" were deleted, and the source then refuses this server's credentials
- **WHEN** the removal reports its result
- **THEN** the error is not recoverable, and says to ask the operator to correct the credentials and to remove the album again afterwards

## Design

### Approach

A hint shared by an error code changes only where it is wrong in every state that reports it. Otherwise the advice is set where the state is known, from what the call has already read.

### Decisions

- **Decision:** Treat a refused request as the operator's to resolve, except a search.
  - **Why:** The server composes the request from the title's id, so the caller has nothing to correct. Only `media_find` sends text the caller chose.
- **Decision:** Offer an add with a resolution only where every accepted resolution would find a profile.
  - **Why:** The caller may name any of them.
- **Decision:** Keep the hint to find the title again for a conflict where the record changed or moved.
  - **Why:** There the new state is what the caller has to see. A running change does not show in a search.

### Non-Goals

- Changing what is sent to an application, an input, an outcome, or how long a download is held.
- Changing the advice of the `arr` tools.

## Tasks

- [x] Change the advice
  - [x] Refused requests, running changes, and a failing metadata service
  - [x] Adds with a missing profile, and albums monitored but not searched for
  - [x] Fixes with a lost answer, no free slot, ambiguous paths, or a merged artist
  - [x] Removals of a merged artist, and removals stopped halfway, also where the remaining files cannot be listed
- [x] Test each in the state it reports
- [x] Add the requirements and a changelog row to [Media Toolset](../specs/media-toolset/) and [Tool Contracts](../specs/tool-contracts/), and this change to `docs/index.yml` and `docs/index.md`

## Open Questions

None.

## References

- Spec: [Media Toolset](../specs/media-toolset/)
- Spec: [Tool Contracts — Error Contract](../specs/tool-contracts/#error-contract)
- Related changes: [0045-advice-fits-the-reported-state](./0045-advice-fits-the-reported-state.md), [0046-advice-after-an-unknown-outcome](./0046-advice-after-an-unknown-outcome.md)
