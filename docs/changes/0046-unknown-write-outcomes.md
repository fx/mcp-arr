# 0046: Unknown Write Outcomes

## Summary

When the answer to a write is lost, say what to check instead of advising a retry, and never send a lost `mark_history_failed` a second time from the same process. An import whose last scan fails before its command settles as failed, and a call that overlaps its own twin no longer reads as already applied.

**Spec:** [Tool Contracts](../specs/tool-contracts/)
**Status:** complete
**Depends On:** [0045-advice-fits-the-reported-state](./0045-advice-fits-the-reported-state.md)

## Motivation

A write whose answer was lost carried the shared hint of its error code, such as "retry once". That hint fits a read. For the write it was wrong: the same call is answered from its receipt, and a new reference can send the write again.

- `mark_history_failed` could be sent twice through a fresh reference to the same grab, or by naming one grab of an earlier bulk call. The application may then start a second replacement search.
- An import whose scan failed before the command was reported as unknown, although nothing was sent, so repeating the call could not import.
- A call that arrived while the same call was still being sent was told that the mutation was already applied.

## Requirements

### Testing Requirements

This change MUST satisfy the project's standing testing rules (see [Architecture — Testing Contract](../specs/architecture/#testing-contract)). CI enforces these as merge gates:

- Exported behavior MUST have automated tests at the narrowest practical level.
- Committed tests MUST NOT be focused, skipped, or dependent on live personal *arr instances.
- Build, type check, lint, tests, and package verification MUST pass in CI.

Skipping or weakening any of these rules to land the PR MUST be treated as a bug in the PR, not in the rule.

### Functional requirements

- [Mutation Receipts and Retry](../specs/tool-contracts/#mutation-receipts-and-retry) owns what a result says about an unknown outcome, about a call that overlaps the same one, and how a call settles that fails before its first write.
- [History and Blocklist](../specs/activity-management/#history-and-blocklist) owns when a grab is held back from being marked failed.
- [Manual Import Execution](../specs/acquisition-and-import/#manual-import-execution) owns how an import settles whose last scan fails.

## Design

### Approach

One table holds the advice for each operation that writes. The dispatcher applies it wherever it settles a receipt as unknown, and the handlers that report single items apply it to those. A process-local store records each grab being marked failed, by its history record and its download, and is asked while the call is validated and again right before the request.

### Decisions

- **Decision:** Replace only the hint of the error's code.
  - **Why:** Advice a handler wrote for one failure, as for a held release, is more specific.
- **Decision:** Hold a grab by its history record and by its download.
  - **Why:** An application can fail the whole download, so another grab of it may be the same write. The record holds a grab whose download is not known.
- **Decision:** Let nothing in this process release a lost grab.
  - **Why:** A history without a failure does not show that the request never arrived. The application itself can still mark the grab failed.
  - **Alternatives considered:** Allowing it again once the history shows no failure, rejected because the request may still be in progress.
- **Decision:** Leave a queue item that is still listed to a person.
  - **Why:** An item can stay listed after the request worked, so nothing the caller can read makes a second request safe.
- **Decision:** Name an error code twice in a summary where its hints differ.
  - **Why:** A failed read's "retry once" could hide what to check for a lost write beside it.

### Non-Goals

- Holding back a grab that was marked failed successfully, or whose failure the history already showed when the call settled.
- Changing the shared hints of the error codes.
- Changing the `media` toolset.

## Tasks

- [x] Settle an import as failed whose last scan fails before its command
- [x] Hold back a grab whose mark-failed request is unfinished or lost its answer
- [x] Say what fits an unknown outcome
  - [x] Give each operation that writes its own advice
  - [x] Tell a repeated call apart by the state of its receipt
  - [x] Keep hints of one code that differ in a summary
- [x] Update the specs, `docs/index.yml`, and `docs/index.md`

## Open Questions

None.

## References

- Spec: [Tool Contracts — Mutation Receipts and Retry](../specs/tool-contracts/#mutation-receipts-and-retry)
- Spec: [Activity Management — History and Blocklist](../specs/activity-management/#history-and-blocklist)
- Spec: [Acquisition and Import — Manual Import Execution](../specs/acquisition-and-import/#manual-import-execution)
- Related changes: [0044-unknown-is-not-no](./0044-unknown-is-not-no.md), [0045-advice-fits-the-reported-state](./0045-advice-fits-the-reported-state.md)
