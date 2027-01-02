import { lookupProfiles } from "../adapters/library/changes.js";
import { isMediaLookupKind, type MediaRecordKind } from "../adapters/library/model.js";
import type { LibraryQueryInput } from "./schemas/library.js";

/**
 * What to do about a media reference that names the wrong kind of thing.
 *
 * A metadata lookup result carries two references: its own, which only an add
 * takes, and `existing.reference`, which names the library record where the
 * library holds the title. Passing the first where a record is required is the
 * mistake a caller makes most easily, and the schema cannot show it.
 */

/** The view that returns each record kind, and the record it is read under. */
const recordViews: Readonly<
  Record<
    MediaRecordKind,
    { readonly view: LibraryQueryInput["view"]; readonly under?: MediaRecordKind }
  >
> = {
  series: { view: "series" },
  season: { view: "seasons", under: "series" },
  episode: { view: "episodes", under: "series" },
  movie: { view: "movies" },
  collection: { view: "collections" },
  artist: { view: "artists" },
  album: { view: "albums", under: "artist" },
  track: { view: "tracks", under: "album" },
};

/** What the view of this record kind is read under, as a sentence to follow its name. */
function parentAdvice(kind: MediaRecordKind): string {
  const { under } = recordViews[kind];
  return under === undefined
    ? ""
    : ` That view needs the ${under}'s library reference, not a lookup result's.`;
}

/** The record a lookup result of this kind can be, or `undefined` for any other kind. */
export function recordOfLookup(kind: unknown): MediaRecordKind | undefined {
  return isMediaLookupKind(kind) ? lookupProfiles[kind].record : undefined;
}

/**
 * The advice for a lookup result's own reference, where a record it can be is
 * accepted; `undefined` for any other kind. A call that only acts on what the
 * library already holds is not advised to add the title first, but to look in
 * the library: a lookup marks a held title only for the spelling it matched.
 */
export function lookupAdvice(
  accepted: readonly MediaRecordKind[],
  given: unknown,
  addFirst: boolean,
): string | undefined {
  if (!isMediaLookupKind(given)) {
    return undefined;
  }
  const { record, term } = lookupProfiles[given];
  if (!accepted.includes(record)) {
    return undefined;
  }
  const absent = addFirst
    ? `add the title first with arr_library_change, intent add_media, then look it up again by its metadata id (${term("<id>")}) and pass the existing.reference of that result.`
    : `look for the title in arr_library_query, view ${recordViews[record].view}; if it is not listed there either, there is nothing to change.${parentAdvice(record)}`;
  return `This is the lookup result's own reference. In a new call, pass that result's existing.reference instead. If it has no existing, ${absent}`;
}

/**
 * The advice for a reference that had to name one kind of record and names
 * something else, or `undefined` where it does not say what it names.
 */
export function wrongKindAdvice(required: MediaRecordKind, given: unknown): string | undefined {
  if (typeof given !== "string") {
    return undefined;
  }
  return (
    lookupAdvice([required], given, true) ??
    `Pass a record's reference from arr_library_query, view ${recordViews[required].view}.${parentAdvice(required)}`
  );
}
