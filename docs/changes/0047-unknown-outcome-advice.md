# 0047: Unknown Outcome Advice

## Summary

When the answer to a write is lost, say what to check and that a repeat sends nothing while this server runs, instead of advising a retry.

**Spec:** [Tool Contracts](../specs/tool-contracts/)
**Status:** complete
**Depends On:** [0046-no-second-write](./0046-no-second-write.md)

## Motivation

A write whose answer was lost carried the shared hint of its error code, such as "retry once". That hint fits a read. For the write it was wrong: the same call is answered from its receipt, and a new reference can send the write again.

## Requirements

### Testing Requirements

This change MUST satisfy the project's standing testing rules (see [Architecture — Testing Contract](../specs/architecture/#testing-contract)). CI enforces these as merge gates:

- Exported behavior MUST have automated tests at the narrowest practical level.
- Committed tests MUST NOT be focused, skipped, or dependent on live personal *arr instances.
- Build, type check, lint, tests, and package verification MUST pass in CI.

Skipping or weakening any of these rules to land the PR MUST be treated as a bug in the PR, not in the rule.

### Functional requirements

- [Mutation Receipts and Retry](../specs/tool-contracts/#mutation-receipts-and-retry) owns what a result says about an unknown outcome.

## Design

### Approach

One table holds the advice for each operation that writes. The dispatcher applies it wherever it settles a receipt as unknown, and the handlers that report single items apply it to those.

### Decisions

- **Decision:** Replace only the hint of the error's code.
  - **Why:** Advice a handler wrote for one failure, as for a held release, is more specific.
- **Decision:** Keep a `metadata_unavailable` error with the operator, whichever operation it ended.
  - **Why:** The Error Contract bars a retry and a lookup there, and the operation's own advice can name one.
- **Decision:** Report an unknown outcome as recoverable unless a person has to settle it or only the operator can correct the failure, whose hint then comes first.
  - **Why:** The caller can check the rest itself. That only the folder shows what is left on disk is said as a fact, since the library decides whether a new request is needed.
- **Decision:** Leave a queue item that is still listed to a person.
  - **Why:** An item can stay listed after the request worked, so nothing the caller can read makes a second request safe.
- **Decision:** Name an error code twice in a summary where its hints differ, each with its items.
  - **Why:** A failed read's "retry once" could hide what to check for a lost write beside it.

### Non-Goals

- Changing the shared hints of the error codes.
- Changing the `media` toolset.

## Tasks

- [x] Give each operation that writes its own advice
- [x] Report a lost queue action as one a person has to check
- [x] Keep hints of one code that differ in a summary
- [x] Update the spec, `docs/index.yml`, and `docs/index.md`

## Open Questions

None.

## References

- Spec: [Tool Contracts — Mutation Receipts and Retry](../specs/tool-contracts/#mutation-receipts-and-retry)
- Related changes: [0045-advice-fits-the-reported-state](./0045-advice-fits-the-reported-state.md), [0046-no-second-write](./0046-no-second-write.md)
