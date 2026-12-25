import { z } from "zod";
import type { ApplicationId } from "../../applications.js";
import type { UpstreamBody, UpstreamClient } from "../../http/client.js";
import { type ConfiguredKeyCheck, publishableText } from "../../http/secrets.js";
import {
  isTerminalJobStatus,
  type MessageRedaction,
  normalizeJobStatus,
  type UpstreamCommandObservation,
} from "../../state/jobs.js";
import { safeText } from "../activity/parse.js";
import { recordRoutes } from "../library/changes.js";
import { isMediaApplication } from "../library/model.js";
import {
  flag,
  parseUpstream,
  text,
  upstreamFlag,
  upstreamId,
  upstreamText,
} from "../library/parse.js";
import { mediaApplicationProfiles } from "../media-application.js";
import { safeReason } from "./parse.js";
import type { SearchStartRequest, SearchStartTarget } from "./requests.js";

/**
 * The automatic-search command adapter.
 *
 * Sonarr and Radarr start background work by accepting a named command on one
 * shared endpoint, which is exactly the generic command dispatcher the tool
 * contract forbids exposing. So the name never comes from a caller: this module
 * holds a closed table from the published search targets to the command names
 * this server is willing to send, and the payload beside each name is built
 * from identifiers the tool layer already resolved out of opaque references.
 * A target with no entry for the selected application cannot be sent at all.
 */

export const searchCommandRoutes = { command: "command" } as const;

/**
 * The upstream command each target compiles to, per application.
 *
 * This table is the allowlist. `missing` and `cutoff_unmet` are the two targets
 * every media application models, and they compile to a different name on
 * each, which is the whole reason the table is keyed by application.
 */
const commandNames: Readonly<
  Record<SearchStartTarget, Readonly<Partial<Record<ApplicationId, string>>>>
> = {
  sonarr_episode: { sonarr: "EpisodeSearch" },
  sonarr_season: { sonarr: "SeasonSearch" },
  sonarr_series: { sonarr: "SeriesSearch" },
  radarr_movie: { radarr: "MoviesSearch" },
  lidarr_album: { lidarr: "AlbumSearch" },
  lidarr_artist: { lidarr: "ArtistSearch" },
  missing: {
    sonarr: "MissingEpisodeSearch",
    radarr: "MissingMoviesSearch",
    lidarr: "MissingAlbumSearch",
  },
  cutoff_unmet: {
    sonarr: "CutoffUnmetEpisodeSearch",
    radarr: "CutoffUnmetMoviesSearch",
    lidarr: "CutoffUnmetAlbumSearch",
  },
};

/** The command one target would send to one application, if it may send one. */
export function searchCommandName(
  application: ApplicationId,
  target: SearchStartTarget,
): string | undefined {
  return commandNames[target][application];
}

/**
 * Narrows a wanted-list search to the monitored items, or leaves its scope
 * alone.
 *
 * The filter is only ever added, never inverted. `filterKey`/`filterValue` is a
 * selection rather than a switch, so `monitored`/`false` would ask for the
 * strictly *unmonitored* wanted items — the opposite of relaxing the
 * restriction, and a search of media the caller never asked about. So
 * `monitoredOnly: false` sends no filter at all and the command runs at the
 * application's own default wanted scope, which the handler discloses as a
 * warning rather than describing as something wider than it is.
 *
 * The remaining asymmetry is deliberate too: an instance that ignores the
 * filter runs the broader default rather than a search this server narrowed to
 * something unintended.
 */
function monitoredFilter(monitoredOnly: boolean): UpstreamBody {
  return monitoredOnly ? { filterKey: "monitored", filterValue: "true" } : {};
}

/**
 * Builds the body one search command carries.
 *
 * The switch is exhaustive over the closed target set, so a target added to the
 * published schema without a payload here fails to compile rather than being
 * sent as a bare command name that would search something else.
 */
function commandBody(
  application: ApplicationId,
  name: string,
  request: SearchStartRequest,
): UpstreamBody {
  switch (request.target) {
    case "sonarr_episode":
      return { name, episodeIds: [...request.episodeIds] };
    case "sonarr_season":
      return { name, seriesId: request.seriesId, seasonNumber: request.seasonNumber };
    case "sonarr_series":
      return { name, seriesId: request.seriesId };
    case "radarr_movie":
      return { name, movieIds: [...request.movieIds] };
    case "lidarr_album":
      return { name, albumIds: [...request.albumIds] };
    case "lidarr_artist":
      return { name, artistId: request.artistId };
    case "missing":
    case "cutoff_unmet":
      // An application whose command searches monitored media only reads no
      // filter, and the tool layer has already refused asking it for more.
      return wantedSearchOf(application) === "monitored_only"
        ? { name }
        : { name, ...monitoredFilter(request.monitoredOnly) };
  }
}

/** What one application's wanted-list searches can be asked to cover. */
export function wantedSearchOf(application: ApplicationId): "filterable" | "monitored_only" {
  return isMediaApplication(application)
    ? mediaApplicationProfiles[application].wantedSearch
    : "filterable";
}

/**
 * The half of an accepted command this server reads back.
 *
 * Only the identity and the state are declared. Everything else an instance
 * echoes — the command's own body, its trigger, the client that sent it — is
 * not asked for, so zod drops it and no later layer has to remember to.
 */
const acceptedCommandSchema = z.object({
  id: upstreamId,
  status: upstreamText,
  result: upstreamText,
  message: upstreamText,
});

/**
 * Sanitizes the sentence an instance writes about a command it accepted.
 *
 * Both existing redactors run, because each closes a class the other leaves
 * open. `safeText` owns hidden-character normalization, whitespace collapsing,
 * URLs, paths, and long opaque identifiers; `safeReason` owns the `key=value`
 * credential shape a command message can carry and that a run of fewer than
 * thirty-two characters would otherwise slip through. Composing two audited
 * redactors is deliberate — neither is widened here, and no third denylist is
 * invented. A message quoting a configured API key, which need not look like
 * either, is withheld whole — and where no marker is left to stand for it, is
 * no message at all, since a message is never empty. `redact` hides the literal
 * values the command's own import knew, and runs before both: see
 * `literalRedaction`.
 */
function commandMessage(
  value: string | null | undefined,
  withhold: ConfiguredKeyCheck,
  redact: MessageRedaction = (text) => text,
): string | undefined {
  const message = publishableText(value, withhold, (text) => safeReason(safeText(redact(text))));
  return message === "" ? undefined : message;
}

/** The record kinds an automatic search can name. */
type SearchedKind = "series" | "episode" | "movie" | "album" | "artist";

/** The half of a searched record whose change or disappearance matters. */
const searchedRecordSchema = z.object({
  id: upstreamId,
  monitored: upstreamFlag,
});

/**
 * How many record reads one precondition check runs at once. The published
 * schema already bounds the selection; this bounds how hard checking it hits an
 * instance at a moment, matching the grab adapter's own ceiling.
 */
export const recordReadConcurrency = 4;

/** One record's current state, as a string the read set can compare. */
function recordState(kind: string, record: z.infer<typeof searchedRecordSchema>): string {
  return `${kind}:${record.id}:monitored=${String(flag(record.monitored) ?? "unknown")}`;
}

/**
 * Reads one searched record on the route the application that owns its kind
 * names for it.
 *
 * These are the reads the precondition check makes, and they exist for exactly
 * that: the command endpoint accepts a search for a record that no longer
 * exists without complaint, so the record itself has to be looked at before the
 * command is sent.
 */
async function readRecord(
  client: UpstreamClient,
  application: ApplicationId,
  kind: SearchedKind,
  id: number,
): Promise<string> {
  const route = `${recordRoutes[kind]}/${id}`;
  const record = parseUpstream(
    searchedRecordSchema,
    await client.get(route),
    application,
    recordRoutes[kind],
  );
  return recordState(kind, record);
}

/** The records one request names, and the kind each of them is. */
function searchedRecords(
  request: SearchStartRequest,
): readonly { readonly kind: SearchedKind; readonly id: number }[] {
  switch (request.target) {
    case "sonarr_episode":
      return request.episodeIds.map((id) => ({ kind: "episode" as const, id }));
    case "sonarr_season":
    case "sonarr_series":
      return [{ kind: "series", id: request.seriesId }];
    case "radarr_movie":
      return request.movieIds.map((id) => ({ kind: "movie" as const, id }));
    case "lidarr_album":
      return request.albumIds.map((id) => ({ kind: "album" as const, id }));
    case "lidarr_artist":
      return [{ kind: "artist", id: request.artistId }];
    case "missing":
    case "cutoff_unmet":
      // A wanted-list search names no record. Its scope is the whole library,
      // which no read of this shape could fingerprint, so there is nothing here
      // to validate and the command's own filter is the entire contract.
      return [];
  }
}

/**
 * Reads the current state of every record an automatic search would search for.
 *
 * This is the immediate current-state validation a mutation owes: a record that
 * has been deleted since its reference was minted answers `404`, which the
 * shared boundary normalizes into the `stale_reference` a caller recovers from
 * by re-reading the library, and a record whose monitoring changed produces a
 * different read set so a plan built against the old one is stale. Neither is
 * knowable from the process-local reference alone.
 */
export async function readSearchTargets(
  client: UpstreamClient,
  application: ApplicationId,
  request: SearchStartRequest,
): Promise<readonly string[]> {
  const records = searchedRecords(request);
  const states: string[] = [];
  for (let index = 0; index < records.length; index += recordReadConcurrency) {
    const batch = records.slice(index, index + recordReadConcurrency);
    states.push(
      ...(await Promise.all(
        batch.map((record) => readRecord(client, application, record.kind, record.id)),
      )),
    );
  }
  return states;
}

/**
 * Whether a command reading is the one that should carry the instance's own
 * sentence into a job projection.
 *
 * Only a reading that ends the job badly keeps it. On a `failed`, `aborted`, or
 * `cancelled` command the sentence is the only account of *why* it ended that
 * way, and a job that has ended is never read from upstream again, so that
 * reading is the one chance to record it.
 *
 * Every other reading drops it. A job is refreshed on every read, so a command
 * that narrates itself — "Processing file 1 of 4", then 2, then 3 — would
 * otherwise file one line of prose per poll into a channel that means something
 * needs attention, walk the projection's warning cap, and evict the warnings
 * that do. A successful ending drops it too, and that is not an oversight: live
 * Radarr ends `RssSync` at `completed / successful` with "RSS Sync Completed.
 * Reports found: 100, Reports grabbed: 0", and a caller told a job succeeded
 * needs no warning attached to it.
 */
function explainsAnEnding(observation: UpstreamCommandObservation): boolean {
  const status = normalizeJobStatus(observation.state, observation.result);
  return isTerminalJobStatus(status) && status !== "completed";
}

/**
 * The reading a job projection keeps, with the command's narration left behind
 * unless this is the reading that explains an ending.
 *
 * Every reading a job is built or refreshed from goes through here, so the two
 * paths cannot disagree about the same sentence: what a job republishes on
 * every later read is decided once. The call that reads a command still has the
 * message in hand and may report it for itself — saying it once, now, is not
 * the same as a projection carrying it for the life of the process.
 *
 * The message is removed by value rather than by dropping the `warnings`
 * channel it travels in. That channel is shared, so anything the reader above
 * gains later — a truncation notice, a redaction notice — has to keep reaching
 * the caller; only this one sentence is ours to discard.
 */
export function observationForJob(
  observation: UpstreamCommandObservation,
  message: string | undefined,
): UpstreamCommandObservation {
  if (message === undefined || explainsAnEnding(observation)) {
    return observation;
  }
  return {
    ...observation,
    warnings: (observation.warnings ?? []).filter((warning) => warning !== message),
  };
}

export interface StartedCommand {
  /** The upstream command id, as a string so the job store can hold it as-is. */
  readonly upstreamId: string;
  /**
   * The command name this server sent, not the instance's echo of it. The name
   * is one of this module's own constants, so the published job identity can
   * never carry text an instance composed.
   */
  readonly name: string;
  readonly observation: UpstreamCommandObservation;
  /**
   * The instance's own sanitized sentence about this command, named separately
   * from the observation that also carries it so a caller can decide about the
   * sentence specifically. {@link observationForJob} is that decision.
   */
  readonly message: string | undefined;
  /**
   * Hides the values the command's import knew in any later message about it,
   * for the job that will read one. Unset for a search, which knows none.
   */
  readonly redact?: MessageRedaction | undefined;
}

/**
 * Starts one allowlisted search command.
 *
 * The answer is the command record upstream created, which is what makes the
 * job projectable: its identity comes back on the same response that accepted
 * the request, so nothing has to be polled to learn what was started. A
 * response this server cannot read is a failure rather than a silent success,
 * because a command whose id was lost is one no caller could ever follow.
 */
/**
 * Reads the record an accepted command answers with.
 *
 * Shared by every command this server starts, so the identity a job is built
 * from and the sanitization applied to the instance's own message are decided
 * once. What comes back is the upstream id and an observation; the command
 * *name* is deliberately not among them, because the name a job publishes is
 * the constant this project sent rather than the instance's echo of it.
 *
 * The sanitized message is handed back beside the observation as well as
 * inside it. A caller that reads one command once wants it; a caller that
 * re-reads the same command on every poll does not want all of them, and
 * naming it here is what lets that caller drop the sentence *specifically*
 * rather than discarding the whole warning channel it happens to travel in.
 */
export function readAcceptedCommand(
  body: unknown,
  application: ApplicationId,
  route: string,
  withhold: ConfiguredKeyCheck,
  redact?: MessageRedaction,
): {
  readonly upstreamId: string;
  readonly observation: UpstreamCommandObservation;
  readonly message: string | undefined;
} {
  const accepted = parseUpstream(acceptedCommandSchema, body, application, route);
  // Sanitized rather than passed through: the message is the one field on this
  // response an instance composes for itself, so it is the one place the values
  // kept off the model-facing contract can still appear.
  const message = commandMessage(accepted.message, withhold, redact);
  return {
    upstreamId: String(accepted.id),
    observation: {
      state: text(accepted.status),
      result: text(accepted.result),
      warnings: message === undefined ? [] : [message],
    },
    message,
  };
}

export async function startSearchCommand(
  client: UpstreamClient,
  application: ApplicationId,
  request: SearchStartRequest,
  name: string,
): Promise<StartedCommand> {
  const route = searchCommandRoutes.command;
  const accepted = readAcceptedCommand(
    await client.post(route, commandBody(application, name, request)),
    application,
    route,
    client.carriesConfiguredKey,
  );
  return {
    upstreamId: accepted.upstreamId,
    name,
    observation: accepted.observation,
    message: accepted.message,
  };
}
