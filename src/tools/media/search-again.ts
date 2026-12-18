import { searchCommandName, startSearchCommand } from "../../adapters/acquisition/commands.js";
import type { MediaContext } from "./context.js";
import { mediaError, mediaErrorFor, notInLibraryError } from "./errors.js";
import { kindProfiles, type TitleKind } from "./kinds.js";
import type { SearchAgainResult } from "./schemas.js";
import { namedTitle, resolveTitle } from "./titles.js";

export interface SearchAgainRequest {
  readonly kind: TitleKind;
  readonly id: number;
  /** Series only. */
  readonly season?: number | undefined;
  /** Series only, and only within a season. */
  readonly episode?: number | undefined;
}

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
export async function searchAgain(
  context: MediaContext,
  request: SearchAgainRequest,
): Promise<SearchAgainResult> {
  const { kind, id } = request;
  const declared = kindProfiles[kind];
  const resolved = await resolveTitle(context, kind, id);
  if (!resolved.ok) {
    return { warnings: [], errors: [resolved.error] };
  }
  const named = {
    ...namedTitle(kind, id, resolved.title),
    ...(request.season === undefined ? {} : { season: request.season }),
    ...(request.episode === undefined ? {} : { episode: request.episode }),
  };
  const record = resolved.record;
  if (record === undefined) {
    return { ...named, warnings: [], errors: [notInLibraryError(kind)] };
  }
  const now = context.clock.now();
  const client = resolved.adapter.client;

  try {
    const scope = declared.scope(request);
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
