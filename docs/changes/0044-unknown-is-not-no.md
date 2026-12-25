# 0044: Unknown Is Not No

## Summary

State what a write does when the read that decides it leaves the answer out: it is refused, because silence is not a "no". The [Architecture spec](../specs/architecture/#upstream-connection-handling) now states the rule. This change is documentation only.

**Spec:** [Architecture](../specs/architecture/)
**Status:** complete
**Depends On:** —

## Motivation

The tolerance rules, stated by [0022](./0022-upstream-field-shape-tolerance.md), are right for values a result reports: an unusable one is omitted and the rest is returned. Nothing says what a decision does with the same silence. Read as "no", it lets a write go ahead on a fact nobody established, such as a missing file flag taken to mean there is no file, or reports a lost write as done.

## Requirements

### Testing Requirements

This change MUST satisfy the project's standing testing rules (see [Architecture — Testing Contract](../specs/architecture/#testing-contract)). CI enforces these as merge gates:

- Exported behavior MUST have automated tests at the narrowest practical level.
- A recorded upstream fixture MUST correspond to a response the application it names genuinely produces at the version and route it names, and MUST NOT be authored from documentation or inferred from another application's shape.
- Committed tests MUST NOT be focused, skipped, or dependent on live personal *arr instances.
- Build, type check, lint, tests, and package verification MUST pass in CI.

Skipping or weakening any of these rules to land the PR MUST be treated as a bug in the PR, not in the rule.

This change adds no behavior, so it adds no test. The Testing Contract now lists the cases to test for a read that decides a write or settles a lost one.

### Functional requirements

- [Upstream Connection Handling](../specs/architecture/#upstream-connection-handling) owns the rule, its exception, the outcome of a lost write, and the scenario.
- [Testing Contract](../specs/architecture/#testing-contract) owns the cases to test.

## Design

### Approach

Add the rule beside the tolerance rules it complements, and its test cases beside the mutation test rules.

### Decisions

- **Decision:** The refusal covers the write that depended on the read, not the whole call.
  - **Why:** Several tools report an outcome per item, and one unknown answer says nothing about the other items. The owning spec sets the unit: an album import is one unit.
- **Decision:** Name no error code.
  - **Why:** The [Error Contract](../specs/tool-contracts/#error-contract) owns codes. For a `media` tool, reporting the remedy `none` with its reason is a refusal.
- **Decision:** A row found on a cut page is known; only what the page leaves out is not.
  - **Why:** The cut hides rows. It does not cast doubt on the ones that were returned.
- **Decision:** Govern what is reported as the outcome of a lost write, not how long a guard against repeating it is held.
  - **Why:** Releasing a guard after a time limit does not claim the write succeeded or failed. The `media` toolset's guard is documented separately in [0032](./0032-media-toolset-activity.md).
- **Decision:** Require no strict parser.
  - **Why:** The shared flag reader, `flag()` in `src/adapters/library/parse.ts`, already keeps null and missing apart from `false`. The decision is made where the value is used.
  - **Alternatives considered:** Refusing the payload at parse time, rejected because a query that only reports the value would then fail too.
- **Decision:** Test a missing or null field by altering a fixture body inside the test, never by committing an altered fixture.
  - **Why:** A recorded fixture must be a genuine response.

### Non-Goals

- Changing any read, parser, or test.
- Claiming that existing reads already conform. One that does not is a defect, fixed in its own change.
- A matrix of mutation test cases.

## Tasks

- [x] State the rule
  - [x] Add the requirements, the scenario, the test cases, and a changelog row to [Architecture](../specs/architecture/)
  - [x] Add this change to `docs/index.yml` and `docs/index.md`

## Open Questions

None.

## References

- Spec: [Architecture — Upstream Connection Handling](../specs/architecture/#upstream-connection-handling)
- Spec: [Architecture — Testing Contract](../specs/architecture/#testing-contract)
- Related changes: [0022-upstream-field-shape-tolerance](./0022-upstream-field-shape-tolerance.md), [0032-media-toolset-activity](./0032-media-toolset-activity.md)
