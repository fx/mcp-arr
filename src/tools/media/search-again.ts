import { searchCommandName, startSearchCommand } from "../../adapters/acquisition/commands.js";
import type { MediaContext } from "./context.js";
import { mediaError, mediaErrorFor, notInLibraryError } from "./errors.js";
import { type DeclaredKind, type DeclaredSearchAgainInput, declaredKindProfiles } from "./kinds.js";
import type { SearchAgainInput, SearchAgainResult } from "./schemas.js";
import { namedTitle, resolveTitle } from "./titles.js";
import type { TitleId } from "./units.js";

/** One kind's validated form, whose scope only its kind reads. */
export type SearchAgainRequest = DeclaredSearchAgainInput;

/** A result for a kind that may not be published yet, naming it as the call did. */
export type DeclaredSearchAgainResult = Omit<SearchAgainResult, "kind" | "id"> & {
  readonly kind?: DeclaredKind | undefined;
  readonly id?: TitleId | undefined;
};

const nothingInScopeWarning =
  "this series has no such season or episode, so nothing was searched for";

/**
 * Searches again for exactly the released media in scope that the library
 * has no file for and monitors, and for nothing else.
 *
 * A whole-title search is never sent, because it also searches media the
 * library already has and can replace a file with an upgrade; the search is
 * for the movie, or for an explicit list of episodes, chosen here. A record
 * counts as missing only when it says `hasFile: false` — one that does not say
 * is not searched for — and when nothing qualifies, nothing is sent. A movie,
 * a series, or a season searches only what the library monitors — an episode
 * only where its series is monitored too — so a search never reaches media
 * the user stopped wanting; one episode named by its number is asked for
 * explicitly, and is searched for monitored or not. The search's own progress
 * is not returned: it is observed through `media_status`.
 */
export function searchAgain(
  context: MediaContext,
  request: SearchAgainInput,
): Promise<SearchAgainResult>;
export function searchAgain(
  context: MediaContext,
  request: SearchAgainRequest,
): Promise<DeclaredSearchAgainResult>;
export async function searchAgain(
  context: MediaContext,
  request: SearchAgainRequest,
): Promise<DeclaredSearchAgainResult> {
  const { kind, id } = request;
  const declared = declaredKindProfiles[kind];
  const scope = declared.scope(request);
  const resolved = await resolveTitle(context, kind, id, "include_merged");
  if (!resolved.ok) {
    return { warnings: [], errors: [resolved.error] };
  }
  const named = {
    ...namedTitle(kind, id, resolved.title),
    ...scope.fields,
  };
  const record = resolved.record;
  // A record the kind does not count as held — an album its application
  // keeps unmonitored — is not in the library either; one that does not say
  // whether it is held is an answer this server cannot read.
  let held: boolean;
  try {
    held = record !== undefined && declared.library.held(record);
  } catch (error) {
    return { ...named, warnings: [], errors: [mediaErrorFor(kind, error)] };
  }
  if (record === undefined || !held) {
    return { ...named, warnings: [], errors: [notInLibraryError(kind)] };
  }
  const now = context.clock.now();
  const client = resolved.adapter.client;

  try {
    const scoped = (await declared.units.read(client, record)).filter(scope.includes);
    if (scoped.length === 0 && scope.narrowed) {
      return { ...named, searched: 0, warnings: [nothingInScopeWarning], errors: [] };
    }
    const unitIds = scoped
      .filter(
        (unit) => unit.hasFile === false && unit.released(now) && (scope.named || unit.monitored),
      )
      .map((unit) => unit.id);
    if (unitIds.length === 0) {
      return { ...named, searched: 0, warnings: [], errors: [] };
    }
    const search = declared.units.search(unitIds);
    const name = searchCommandName(declared.application, search.target);
    if (name === undefined) {
      return { ...named, warnings: [], errors: [mediaError(kind, "unsupported_capability")] };
    }
    await startSearchCommand(client, declared.application, search, name);
    return { ...named, searched: unitIds.length, warnings: [], errors: [] };
  } catch (error) {
    return { ...named, warnings: [], errors: [mediaErrorFor(kind, error)] };
  }
}
