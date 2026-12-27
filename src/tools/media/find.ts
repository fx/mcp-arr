import { lookupProfiles } from "../../adapters/library/changes.js";
import type { LookupResult } from "../../adapters/library/model.js";
import { runLookupQuery } from "../../adapters/library/service.js";
import { metadataIdOf } from "../../adapters/library/titles.js";
import { maxPageSize } from "../schemas/common.js";
import type { MediaContext } from "./context.js";
import { type MediaError, mediaError, mediaErrorFor, searchError } from "./errors.js";
import { profileForKind, type TitleKind, titleKinds } from "./kinds.js";
import { configuredKinds, kindAdapter } from "./probe.js";
import { publishedText } from "./published-text.js";
import type { FindResult, FoundTitle } from "./schemas.js";
import { canPublishTitleId } from "./titles.js";
import type { TitleId } from "./units.js";

/** The most titles `media_find` returns for one kind. */
export const maxFoundTitlesPerKind = 5;

export interface FindRequest {
  readonly text: string;
  readonly kind?: TitleKind | undefined;
}

type KindSearch =
  | { readonly ok: true; readonly titles: readonly FoundTitle[] }
  | { readonly ok: false; readonly error: MediaError };

/**
 * The metadata identifier a lookup result carries for its kind, where the
 * kind's own identity admits it: anything else — a value that is no id, or
 * text that is not one, a credential among them — is never published.
 */
function metadataId(kind: TitleKind, result: LookupResult): TitleId | undefined {
  const { identity } = profileForKind(kind);
  const id = identity.schema.safeParse(identity.of(result));
  return id.success ? id.data : undefined;
}

/**
 * The term a kind searches its lookup with: the text, or, where the text is
 * an id the kind's own identity admits, the term that asks for exactly that
 * id, and which of the two it is. An integer-identified kind admits no text,
 * so it searches by name.
 */
function searchTerm(
  kind: TitleKind,
  text: string,
): { readonly term: string; readonly byId: boolean } {
  const { identity, lookup } = profileForKind(kind);
  const id = identity.schema.safeParse(metadataIdOf(text));
  if (id.success) return { term: lookupProfiles[lookup].term(id.data), byId: true };
  // A caller may write the prefix of that term itself, in either case, which is a lookup by id too.
  const prefix = lookupProfiles[lookup].term("");
  const byId =
    text.toLowerCase().startsWith(prefix) &&
    identity.schema.safeParse(metadataIdOf(text.slice(prefix.length))).success;
  return { term: text, byId };
}

/**
 * One lookup result as a found title, or `undefined` for one nothing could be
 * done with.
 *
 * The title is upstream text, so it is published only through
 * {@link publishedText}: a metadata source can put a URL with credentials, a
 * path, or a configured key in a title as readily as in a status message. A
 * title with nothing publishable left is dropped with the result, like a result
 * with no metadata identifier.
 */
function foundTitle(
  context: MediaContext,
  kind: TitleKind,
  result: LookupResult,
): { readonly result: LookupResult; readonly found: Omit<FoundTitle, "in_library"> } | undefined {
  const id = metadataId(kind, result);
  if (id === undefined || !canPublishTitleId(context, id)) {
    return undefined;
  }
  const title = publishedText(context, profileForKind(kind).identity.titleOf(result));
  if (title === undefined) {
    return undefined;
  }
  return {
    result,
    found: {
      kind,
      id,
      title,
      ...(result.year !== undefined && Number.isSafeInteger(result.year) && result.year > 0
        ? { year: result.year }
        : {}),
    },
  };
}

/**
 * Searches one kind through the existing lookup view.
 *
 * A result with no metadata identifier is dropped before the bound is applied,
 * because nothing could be done with it: every other tool names a title by
 * exactly that id. What is left keeps the order the metadata source ranked it
 * in.
 */
async function searchKind(
  context: MediaContext,
  kind: TitleKind,
  text: string,
): Promise<KindSearch> {
  const served = await kindAdapter(context, kind);
  if (!served.ok) {
    return served;
  }
  const declared = profileForKind(kind);
  const { term, byId } = searchTerm(kind, text);
  const outcome = await runLookupQuery(declared.lookup, served.adapter.client, {
    view: "lookup",
    term,
    detail: "summary",
    paging: { pageSize: maxPageSize },
  });
  if (outcome.status === "error") {
    return { ok: false, error: searchError(kind, outcome.error.code, byId) };
  }
  if (outcome.data.view !== "lookup") {
    return { ok: false, error: mediaError(kind, "unexpected_response") };
  }
  const found = outcome.data.items
    .map((result) => foundTitle(context, kind, result))
    .filter((entry) => entry !== undefined)
    .slice(0, maxFoundTitlesPerKind);
  // A result the library already has a record of is in it only where the kind
  // counts that record as held; one the lookup left unmarked is asked for by
  // its id, where the kind's lookup can leave a held one so. Either read fails
  // this kind alone, as its lookup would.
  const existing = found.flatMap(({ result }) =>
    result.existing === undefined ? [] : [Number(result.existing.id)],
  );
  const unmarked = found.flatMap(({ result, found }) =>
    result.existing === undefined ? [found.id] : [],
  );
  let held: ReadonlySet<number>;
  let heldUnmarked: ReadonlySet<TitleId>;
  try {
    [held, heldUnmarked] = await Promise.all([
      declared.library.heldOf(served.adapter.client, existing),
      declared.library.heldUnmarked === undefined || unmarked.length === 0
        ? new Set<TitleId>()
        : declared.library.heldUnmarked(served.adapter.client, unmarked),
    ]);
  } catch (error) {
    return { ok: false, error: mediaErrorFor(kind, error) };
  }
  const titles = found.map(({ result, found }) => ({
    ...found,
    in_library:
      result.existing === undefined
        ? heldUnmarked.has(found.id)
        : held.has(Number(result.existing.id)),
  }));
  return { ok: true, titles };
}

/**
 * Finds titles of the requested kind, or of every kind this deployment serves.
 *
 * Each kind is searched in parallel and fails on its own: a kind that could
 * not be searched is named as unavailable beside the titles the others found,
 * and the call fails only when no kind could be searched at all. Nothing here
 * writes anything upstream.
 */
export async function findTitles(context: MediaContext, request: FindRequest): Promise<FindResult> {
  const kinds: readonly TitleKind[] =
    request.kind === undefined ? configuredKinds(context, titleKinds) : [request.kind];
  if (kinds.length === 0) {
    // Nothing this toolset serves is configured; each kind says so for itself.
    return {
      titles: [],
      unavailable: [],
      warnings: [],
      errors: titleKinds.map((kind) => mediaError(kind, "unconfigured_application")),
    };
  }

  const searches = await Promise.all(
    kinds.map(async (kind) => ({ kind, search: await searchKind(context, kind, request.text) })),
  );
  const failed = searches.flatMap(({ kind, search }) =>
    search.ok ? [] : [{ kind, error: search.error }],
  );
  if (failed.length === searches.length) {
    return { titles: [], unavailable: [], warnings: [], errors: failed.map(({ error }) => error) };
  }
  return {
    titles: searches.flatMap(({ search }) => (search.ok ? search.titles : [])),
    unavailable: failed,
    warnings: [],
    errors: [],
  };
}
