# 0045: Advice Fits the Reported State

## Summary

Require that a next step a result names is safe, and can change the outcome or settle an unknown one, in the state that result reports. The [Tool Contracts spec](../specs/tool-contracts/#error-contract) now states the rule, and the [Architecture spec](../specs/architecture/#testing-contract) says how to test such advice. This change is documentation only.

**Spec:** [Tool Contracts](../specs/tool-contracts/)
**Status:** complete
**Depends On:** —

## Motivation

Callers often see only a result's advice, and follow it. The Error Contract asked that an error's remediation is available to the caller, and that a recoverable error's hint is safe. It did not tie either to the state the result reports, and it did not cover warnings. A step could be available and still do nothing, be refused, or be unsafe in that state. Nothing required testing the advice.

## Requirements

### Testing Requirements

This change MUST satisfy the project's standing testing rules (see [Architecture — Testing Contract](../specs/architecture/#testing-contract)). CI enforces these as merge gates:

- Exported behavior MUST have automated tests at the narrowest practical level.
- Committed tests MUST NOT be focused, skipped, or dependent on live personal *arr instances.
- Build, type check, lint, tests, and package verification MUST pass in CI.

Skipping or weakening any of these rules to land the PR MUST be treated as a bug in the PR, not in the rule.

This change adds no behavior, so it adds no test.

### Functional requirements

- [Error Contract](../specs/tool-contracts/#error-contract) owns the rule, what a result must not advise, when waiting is valid advice, the case only the operator can change, and the scenario.
- [Testing Contract](../specs/architecture/#testing-contract) owns how advice specific to a state is tested, and the exception for shared hints.

## Design

### Approach

Add the rule beside the requirement that a remediation is available to the caller, and its tests beside the cases for a read that decides a write.

### Decisions

- **Decision:** Require that the step can help, not that it succeeds.
  - **Why:** The state can change between the result and the next call, so no result can promise success.
- **Decision:** Allow advice to repeat a write whose outcome is unknown, once the caller has checked that it did not happen.
  - **Why:** [Acquisition and Import](../specs/acquisition-and-import/) and [Library Management](../specs/library-management/) require such advice, for a release held back after a lost answer and for an album add answered with a conflict.
  - **Alternatives considered:** Barring the advice outright, rejected because it leaves the caller no way forward.
- **Decision:** Count a check that settles an unknown outcome as a useful step.
  - **Why:** After a lost answer it is often the only safe one.
- **Decision:** Require no test of a shared hint at each call site.
  - **Why:** The hint belongs to an error code, not to one state.

### Non-Goals

- Changing any result, hint, or test.
- Claiming that existing advice already conforms. Advice that does not is a defect, fixed in its own change.

## Tasks

- [x] State the rule
  - [x] Add the requirements, the scenario, and a changelog row to [Tool Contracts](../specs/tool-contracts/)
  - [x] Add the test requirements and a changelog row to [Architecture](../specs/architecture/)
  - [x] Add this change to `docs/index.yml` and `docs/index.md`

## Open Questions

None.

## References

- Spec: [Tool Contracts — Error Contract](../specs/tool-contracts/#error-contract)
- Spec: [Architecture — Testing Contract](../specs/architecture/#testing-contract)
- Related changes: [0023-radarr-exclusion-route](./0023-radarr-exclusion-route.md), [0044-unknown-is-not-no](./0044-unknown-is-not-no.md)
