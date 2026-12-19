import { lookupProfiles } from "../../adapters/library/changes.js";
import type { LookupResult } from "../../adapters/library/model.js";
import { runLookupQuery } from "../../adapters/library/service.js";
import { metadataIdOf } from "../../adapters/library/titles.js";
import { maxPageSize } from "../schemas/common.js";
import type { MediaContext } from "./context.js";
import { type MediaError, mediaError, mediaErrorFor, mediaErrorForCode } from "./errors.js";
import { type DeclaredKind, declaredKindProfiles, type TitleKind, titleKinds } from "./kinds.js";
import { configuredKinds, kindAdapter } from "./probe.js";
import { publishedText } from "./published-text.js";
import type { FindResult, FoundTitle } from "./schemas.js";
import type { TitleId } from "./units.js";

/** The most titles `media_find` returns for one kind. */
export const maxFoundTitlesPerKind = 5;

export interface FindRequest {
  readonly text: string;
  readonly kind?: DeclaredKind | undefined;
}

/** A found title of a kind that may not be published yet. */
export type DeclaredFoundTitle = Omit<FoundTitle, "kind" | "id"> & {
  readonly kind: DeclaredKind;
  readonly id: TitleId;
};

/** A result for a kind that may not be published yet. */
export type DeclaredFindResult = Omit<FindResult, "titles" | "unavailable"> & {
  readonly titles: readonly DeclaredFoundTitle[];
  readonly unavailable: readonly { readonly kind: DeclaredKind; readonly error: MediaError }[];
};

type KindSearch =
  | { readonly ok: true; readonly titles: readonly DeclaredFoundTitle[] }
  | { readonly ok: false; readonly error: MediaError };

/** The metadata identifier a lookup result carries for its kind, where it is a usable one. */
function metadataId(kind: DeclaredKind, result: LookupResult): TitleId | undefined {
  const id = declaredKindProfiles[kind].identity.of(result);
  return typeof id === "string" || (id !== undefined && Number.isSafeInteger(id) && id > 0)
    ? id
    : undefined;
}

/**
 * The term a kind searches its lookup with: the text, or, where the text is
 * an id the kind's own identity admits, the term that asks for exactly that
 * id. An integer-identified kind admits no text, so it searches by name.
 */
function searchTerm(kind: DeclaredKind, text: string): string {
  const { identity, lookup } = declaredKindProfiles[kind];
  const id = identity.schema.safeParse(metadataIdOf(text));
  return id.success ? lookupProfiles[lookup].term(id.data) : text;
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
  kind: DeclaredKind,
  result: LookupResult,
  held: ReadonlySet<number>,
): DeclaredFoundTitle | undefined {
  const id = metadataId(kind, result);
  const title = publishedText(context, declaredKindProfiles[kind].identity.titleOf(result));
  if (id === undefined || title === undefined) {
    return undefined;
  }
  return {
    kind,
    id,
    title,
    ...(result.year !== undefined && Number.isSafeInteger(result.year) && result.year > 0
      ? { year: result.year }
      : {}),
    in_library: result.existing !== undefined && held.has(Number(result.existing.id)),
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
  kind: DeclaredKind,
  text: string,
): Promise<KindSearch> {
  const served = await kindAdapter(context, kind);
  if (!served.ok) {
    return served;
  }
  const declared = declaredKindProfiles[kind];
  const outcome = await runLookupQuery(declared.lookup, served.adapter.client, {
    view: "lookup",
    term: searchTerm(kind, text),
    detail: "summary",
    paging: { pageSize: maxPageSize },
  });
  if (outcome.status === "error") {
    return { ok: false, error: mediaErrorForCode(kind, outcome.error.code) };
  }
  if (outcome.data.view !== "lookup") {
    return { ok: false, error: mediaError(kind, "unexpected_response") };
  }
  // A result the library already has a record of is in it only where the kind
  // counts that record as held.
  const existing = outcome.data.items.flatMap((result) =>
    result.existing === undefined ? [] : [Number(result.existing.id)],
  );
  // The membership read fails this kind alone, as its lookup would.
  let held: ReadonlySet<number>;
  try {
    held = await declared.library.heldOf(served.adapter.client, existing);
  } catch (error) {
    return { ok: false, error: mediaErrorFor(kind, error) };
  }
  const titles = outcome.data.items
    .map((result) => foundTitle(context, kind, result, held))
    .filter((title): title is DeclaredFoundTitle => title !== undefined)
    .slice(0, maxFoundTitlesPerKind);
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
export function findTitles(
  context: MediaContext,
  request: FindRequest & { readonly kind?: TitleKind | undefined },
): Promise<FindResult>;
export function findTitles(
  context: MediaContext,
  request: FindRequest,
): Promise<DeclaredFindResult>;
export async function findTitles(
  context: MediaContext,
  request: FindRequest,
): Promise<DeclaredFindResult> {
  // Only the published kinds are searched when none is named.
  const kinds: readonly DeclaredKind[] =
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
