# 0046: No Second Write

## Summary

One process does not send a `mark_history_failed` again while the first is still in progress, or once its answer was lost and the history did not show the failure before the call settled. An import whose last scan fails before its command settles as failed, and a call that overlaps its own twin no longer reads as already applied.

**Spec:** [Tool Contracts](../specs/tool-contracts/)
**Status:** complete
**Depends On:** [0045-advice-fits-the-reported-state](./0045-advice-fits-the-reported-state.md)

## Motivation

A receipt answers a repeat of the same call only, and some receipts said more or less than was known.

- `mark_history_failed` could be sent twice through a fresh reference to the same grab, or by naming one grab of an earlier bulk call. The application may then start a second replacement search.
- An import whose scan failed before the command was reported as unknown, although nothing was sent, so repeating the call could not import.
- A call that arrived while the same call was still in progress was told that the mutation was already applied.

## Requirements

### Testing Requirements

This change MUST satisfy the project's standing testing rules (see [Architecture — Testing Contract](../specs/architecture/#testing-contract)). CI enforces these as merge gates:

- Exported behavior MUST have automated tests at the narrowest practical level.
- Committed tests MUST NOT be focused, skipped, or dependent on live personal *arr instances.
- Build, type check, lint, tests, and package verification MUST pass in CI.

Skipping or weakening any of these rules to land the PR MUST be treated as a bug in the PR, not in the rule.

### Functional requirements

- [Mutation Receipts and Retry](../specs/tool-contracts/#mutation-receipts-and-retry) owns what a result says about a call that overlaps the same one, and how a call settles that fails before its first write.
- [History and Blocklist](../specs/activity-management/#history-and-blocklist) owns when a grab is held back from being marked failed.
- [Manual Import Execution](../specs/acquisition-and-import/#manual-import-execution) owns how an import settles whose last scan fails.

## Design

### Approach

A process-local store records each grab being marked failed, by its history record and its download, and is asked while the call is validated and again right before the request. The history reference keeps the salted digest of the download, for a later read that fails or names none. The dispatcher looks for the receipt of an identical call again once validation has read the instance, and queue resolution does the same for each item.

### Decisions

- **Decision:** Hold a grab by its history record and by its download.
  - **Why:** An application can fail the whole download, so another grab of it may be the same write. It is held where the history names the download when the request is made. The record holds a grab whose download is not known.
- **Decision:** Let nothing in this process release a grab whose loss was not settled by its own call.
  - **Why:** A history without a failure does not show that the request never arrived. The application itself can still mark the grab failed.
  - **Alternatives considered:** Allowing it again once the history shows no failure, rejected because the request may still be in progress.
- **Decision:** Settle a queue call as failed where every item failed, counting one still in progress in another call as failed, and no item's outcome is unknown after a lost answer.
  - **Why:** Nothing it sent took effect, and only a failed receipt lets a repeat send a refused item again and read the other call's receipt once that call has ended. That receipt keeps the other item from being sent twice.

### Non-Goals

- Holding back a grab that was marked failed successfully, or whose failure the history already showed when the call settled.
- Changing what a lost search, grab, import, queue action, or library change advises.
- Changing the `media` toolset.

## Tasks

- [x] Settle an import as failed whose last scan fails before its command
- [x] Hold back a grab whose mark-failed request is unfinished, or lost its answer without the history settling it in that call
- [x] Tell a repeated call apart by the state of its receipt
- [x] Update the specs, `docs/index.yml`, and `docs/index.md`

## Open Questions

None.

## References

- Spec: [Tool Contracts — Mutation Receipts and Retry](../specs/tool-contracts/#mutation-receipts-and-retry)
- Spec: [Activity Management — History and Blocklist](../specs/activity-management/#history-and-blocklist)
- Spec: [Acquisition and Import — Manual Import Execution](../specs/acquisition-and-import/#manual-import-execution)
- Related changes: [0044-unknown-is-not-no](./0044-unknown-is-not-no.md), [0045-advice-fits-the-reported-state](./0045-advice-fits-the-reported-state.md)
