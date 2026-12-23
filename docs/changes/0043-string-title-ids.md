# 0043: String Title Ids

## Summary

Publish the `id` of a title as a plain string in every `media` tool that takes one, instead of an integer beside a patterned string. A movie or a series is named by the digits of its id, an artist or an album by its MusicBrainz UUID, and the generated documentation says which form each kind takes. An integer is still accepted for a movie or a series, so existing calls keep working. An `id` that does not fit its kind is refused with a message naming the form that kind needs.

**Spec:** [Media Toolset](../specs/media-toolset/)
**Status:** complete
**Depends On:** 0017, 0042

## Motivation

[0042](./0042-music-media-kinds.md) published `id` as a choice between an integer and a UUID string, whatever the `kind`. A host that constrains decoding to the published schema has been seen sending a bare integer for an album. Why it did is not established, and this change does not depend on the reason: the published choice admits that call, one string type does not. The refusal did not help either: `media_fix`, `media_search_again`, and `media_remove` answered only `Invalid input`, and `media_status` reported `kind` and `id` as unrecognized.

The union also cost bytes in five tools, for a distinction the variant documentation states anyway.

## Requirements

### Testing Requirements

This change MUST satisfy the project's standing testing rules (see [Architecture — Testing Contract](../specs/architecture/#testing-contract)). CI enforces these as merge gates:

- Exported behavior MUST have automated tests at the narrowest practical level.
- MCP tools MUST have protocol-level stdio integration tests for schemas, results, errors, and stdout cleanliness, for each toolset.
- `media` toolset mutations MUST have tests for repeated and concurrent calls, partial failure, and redaction.
- Committed tests MUST NOT be focused, skipped, or dependent on live personal *arr instances.
- Build, type check, lint, tests, and package verification MUST pass in CI.

Skipping or weakening any of these rules to land the PR MUST be treated as a bug in the PR, not in the rule.

Additionally:

- Over stdio, the published `id` of all five tools MUST be exactly `{"type":"string"}`, and every variant line of each MUST be asserted in full.
- Every accepted and refused form MUST be tested for every tool and kind, with an integer and its digits parsing to equal input.
- Over stdio, a wrong form MUST be refused by all five tools with the form named and no upstream request sent. A call with a second fault MUST still say that something else is wrong, in the union's own wording, and the id message MUST NOT repeat the refused value.
- An integer call and a string call for one title MUST be shown to share one claim in `media_fix`.
- Existing tests that send integer ids MUST pass with their inputs unedited.
- The `media` listing MUST be re-measured over stdio with `media_remove` published and its ceiling lowered to the measurement plus a margin smaller than the smallest `media` tool. The `arr` listing MUST be byte-identical.

### Functional requirements

[Media Identity](../specs/media-toolset/#media-identity) owns the accepted forms, their publication, and the refusal. [Tool Contracts](../specs/tool-contracts/#stable-typed-surface) owns the exception to schema parity that publication needs.

## Design

### Approach

- **Two schemas per kind.** A kind's identity keeps its strict schema, which parses ids read from upstream, and gains the schema a caller's `id` is validated with, beside the words for its form. The movie and series input parses an integer or canonical digits to the same number, so everything after validation, locks and claims included, sees what it always did.
- **One published string.** The publication generator now collapses strings that differ only by description into one, but only for a union that names each description on its variant lines. The `arr` unions do not, so nothing they publish changes.
- **A reworded refusal.** The generator takes an optional hook, asked only after the union has refused an input. The `media` hook answers when `kind` is declared and `id` is missing or does not fit it, with a message and the same input carrying a made-up id that fits. The message is raised first, followed by the issues the union raises for that corrected input, worded as they always were, so for some tools a second fault reads only `Invalid input`. The id message never repeats the refused value.

The `media` listing went from 12,682 to **12,109 bytes** over stdio with removal enabled, including the response newline: each published `id` is 157 bytes smaller, and the longer form names add 212 bytes of documentation. The ceiling is 12,150 bytes; the smallest tool is 1,554 bytes. The `arr` listing is byte-identical at 63,638 bytes.

### Decisions

- **Decision:** Publish one string rather than separate properties for the integer and the UUID.
  - **Why:** `kind` and `id` stay the one pair that names any title. Two properties would add a rule about which to send.
  - **Alternatives considered:** Keeping the union and only improving the message, rejected because the schema would still admit the wrong call.
- **Decision:** Accept integers without publishing them.
  - **Why:** [0042](./0042-music-media-kinds.md) rejected string ids for every kind as a breaking change. Keeping validation lenient removes that objection, and results still carry integers for movies and series, which a caller may pass back as they came.
  - **Alternatives considered:** Refusing integers, rejected because it breaks existing callers for no gain.
- **Decision:** Accept only canonical digits.
  - **Why:** One title has one string form, and `"0123"` or `"1e3"` is more likely a mistake than an id. As an integer, the digits name at most 9007199254740991 (2^53 − 1, the largest safe integer); the published form and the refusal leave that bound out, since it is far above any id either source issues.
  - **Alternatives considered:** General numeric coercion, rejected because it also accepts blanks, signs, and exponents.

### Non-Goals

- Establishing why a host sent an id of the wrong form.
- Renaming or splitting `id`, or changing the id a result carries.
- Any change to the `arr` tools, or to what a `media` call does to the library.
- Rewording any fault other than the id's.
- The code a schema refusal carries. The specification calls it `invalid_input`, while a refusal raised by the server SDK's own validation reads `MCP error -32602: Input validation error`. That difference predates this change and is left as it is.

## Tasks

- [x] Publish and accept string title ids
  - [x] Add each kind's input schema and form in `src/tools/media/kinds.ts` and use them in every variant in `src/tools/media/schemas.ts`
  - [x] Collapse strings that differ only by description, and add the refusal hook, in `src/tools/schemas/publish.ts`
  - [x] Test publication, accepted and refused forms, messages, and the shared claim, and lower the listing ceiling
  - [x] Amend [Media Toolset](../specs/media-toolset/) and [Tool Contracts](../specs/tool-contracts/), with changelog rows, and `README.md`

## Open Questions

None.

## References

- Spec: [Media Toolset — Media Identity](../specs/media-toolset/#media-identity)
- Spec: [Tool Contracts — Stable Typed Surface](../specs/tool-contracts/#stable-typed-surface)
- Related changes: [0015-flat-tool-input-schemas](./0015-flat-tool-input-schemas.md), [0017-grammar-compilable-input-schemas](./0017-grammar-compilable-input-schemas.md), [0042-music-media-kinds](./0042-music-media-kinds.md)
