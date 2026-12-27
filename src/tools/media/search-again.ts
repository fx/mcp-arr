import { searchCommandName, startSearchCommand } from "../../adapters/acquisition/commands.js";
import { toolErrorProvesNoEffect } from "../errors.js";
import type { MediaContext } from "./context.js";
import { type MediaError, mediaError, mediaErrorFor, notInLibraryError } from "./errors.js";
import { kindProfiles, type TitleKind } from "./kinds.js";
import type { SearchAgainInput, SearchAgainResult } from "./schemas.js";
import { namedTitle, resolveTitle } from "./titles.js";

/** One kind's validated form, whose scope only its kind reads. */
export type SearchAgainRequest = SearchAgainInput;

const nothingInScopeWarning =
  "this series has no such season or episode, so nothing was searched for";

/**
 * Only a failure that proves the search did not start keeps its code's own
 * hint. After any other, only the operator can settle what became of it:
 * media_status shows the title's downloads, not which search they came from or
 * whether one is running.
 */
function searchFailure(kind: TitleKind, error: unknown): MediaError {
  const failure = mediaErrorFor(kind, error);
  if (toolErrorProvesNoEffect(failure.code)) {
    return failure;
  }
  return {
    ...failure,
    recoverable: false,
    remediation:
      "The search may have started. Check media_status to see what the title is downloading, " +
      "and ask this server's operator to check what became of the search before searching again.",
  };
}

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
 * is not returned; `media_status` shows only what the title downloads.
 */
export async function searchAgain(
  context: MediaContext,
  request: SearchAgainRequest,
): Promise<SearchAgainResult> {
  const { kind, id } = request;
  const declared = kindProfiles[kind];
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
    try {
      await startSearchCommand(client, declared.application, search, name);
    } catch (error) {
      return { ...named, warnings: [], errors: [searchFailure(kind, error)] };
    }
    return { ...named, searched: unitIds.length, warnings: [], errors: [] };
  } catch (error) {
    return { ...named, warnings: [], errors: [mediaErrorFor(kind, error)] };
  }
}
