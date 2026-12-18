import { z } from "zod";
import type { UpstreamClient } from "../../http/client.js";
import { UpstreamError } from "../../http/errors.js";
import { qualityResolution, qualitySchema } from "../activity/parse.js";
import {
  episodesOf,
  lookupOf,
  type MediaApplicationProfile,
  mediaApplicationProfiles,
  type TitleRecordKind,
  titleRecordOf,
} from "../media-application.js";
import { recordApplications, recordRoutes } from "./changes.js";
import type { MediaApplication } from "./model.js";
import {
  count,
  flag,
  optionalUpstreamId,
  parseUpstream,
  text,
  upstreamFlag,
  upstreamId,
  upstreamText,
} from "./parse.js";

/**
 * Narrow reads of library records, for the `media` toolset.
 *
 * The library views the `arr` toolset publishes map a record into a model
 * whose flags default — a record that does not say whether it has a file is
 * mapped as having none — and that is the one answer a decision about
 * importing or searching must not be given on a record's silence. So these
 * readers keep exactly the fields those decisions read, and keep an absent
 * flag absent: `hasFile` is `true`, `false`, or `undefined`, and only `false`
 * means the library has no file.
 *
 * Titles are returned as the instance wrote them. They are upstream text, and
 * the tool layer publishes them only through its own sanitizer, which knows
 * the configured keys this layer does not.
 *
 * Every route here is a GET, and each is one a recorded fixture covers: the
 * library list, a series' episodes, and a series' episode files.
 */

/**
 * The profile of the application the episode readers below serve: the one
 * whose records are series with episodes under them. Every route they read is
 * the one this profile names, as the library list's is the one each
 * application's own profile names.
 */
const seriesProfile = mediaApplicationProfiles.sonarr;

const episodeRoute = episodesRoute(seriesProfile);

const episodeFileRoute = seriesProfile.file.route;

/** The route a record's episodes are read on; a profile without them has none. */
function episodesRoute(profile: MediaApplicationProfile): string {
  const episodes = episodesOf(profile);
  if (episodes === undefined) {
    throw new Error(`${profile.application} describes no episodes to read`);
  }
  return episodes.route;
}

const titleRecordSchema = z.object({
  id: upstreamId,
  title: upstreamText,
  tvdbId: optionalUpstreamId,
  tmdbId: optionalUpstreamId,
  foreignArtistId: upstreamText,
  foreignAlbumId: upstreamText,
  monitored: upstreamFlag,
  qualityProfileId: optionalUpstreamId,
  hasFile: upstreamFlag,
  isAvailable: upstreamFlag,
  inCinemas: upstreamText,
  physicalRelease: upstreamText,
  digitalRelease: upstreamText,
  movieFile: z.object({ quality: qualitySchema }).nullish(),
});

type TitleUpstream = z.infer<typeof titleRecordSchema>;

/** One series or movie in the library, as the decisions over it read it. */
export interface LibraryTitle {
  readonly application: MediaApplication;
  /** The library record's own identifier. */
  readonly id: number;
  /** The TVDB id of a series or the TMDB id of a movie, where the record carries one. */
  readonly externalId?: number | undefined;
  /** Upstream text, unsanitized; see the module note. */
  readonly title?: string | undefined;
  readonly monitored?: boolean | undefined;
  readonly qualityProfileId?: number | undefined;
  /** Movies only. Absent where the record does not say. */
  readonly hasFile?: boolean | undefined;
  /** Movies only: whether the movie counts as released. */
  readonly isAvailable?: boolean | undefined;
  /** Movies only: every release date the record states, as reported. */
  readonly releaseDates: readonly string[];
  /** Movies only: the vertical resolution of the file the record holds, where it names one. */
  readonly fileResolution?: number | undefined;
}

function positiveId(value: number | null | undefined): number | undefined {
  const id = count(value);
  return id !== undefined && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function mapTitle(
  application: MediaApplication,
  kind: TitleRecordKind,
  record: TitleUpstream,
): LibraryTitle {
  const profile = mediaApplicationProfiles[application];
  const ownFile = profile.title.ownFile;
  const lookup = lookupOf(profile, kind);
  const metadataId = lookup === undefined ? undefined : record[lookup.metadataIdField];
  return {
    application,
    id: record.id,
    // Only an integer metadata identifier is read here; a text one is the
    // `media` toolset's to read once a kind identified by one is served.
    externalId: typeof metadataId === "number" ? positiveId(metadataId) : undefined,
    title: text(record.title),
    monitored: flag(record.monitored),
    qualityProfileId: positiveId(record.qualityProfileId),
    hasFile: ownFile === undefined ? undefined : flag(record.hasFile),
    isAvailable: ownFile === undefined ? undefined : flag(record.isAvailable),
    releaseDates: [record.inCinemas, record.physicalRelease, record.digitalRelease]
      .map((date) => text(date))
      .filter((date): date is string => date !== undefined),
    fileResolution:
      ownFile === undefined ? undefined : qualityResolution(record[ownFile.resource]?.quality),
  };
}

/**
 * Every title of one record kind, in the order the instance listed them, read
 * from that kind's own route through the application that owns it. Only a
 * title's own record kind is accepted: a season shares its series' route and
 * would be answered with series.
 */
export async function readRecordTitles(
  client: UpstreamClient,
  kind: TitleRecordKind,
): Promise<readonly LibraryTitle[]> {
  const application = recordApplications[kind];
  const route = recordRoutes[kind];
  const records = parseUpstream(
    z.array(titleRecordSchema),
    await client.get(route),
    application,
    route,
  );
  return records.map((record) => mapTitle(application, kind, record));
}

/** Every series or movie in the library: the application's own top-level records. */
export function readLibraryTitles(
  client: UpstreamClient,
  application: MediaApplication,
): Promise<readonly LibraryTitle[]> {
  return readRecordTitles(client, titleRecordOf[application]);
}

/**
 * The library record filed under one metadata identifier, or `undefined` for
 * a title that is not in the library.
 *
 * The whole library is read and the identifier matched here. Both supported
 * versions document a filter by metadata identifier on the same route, but
 * which of them honours it has not been established against a live instance,
 * and the unfiltered list is the answer a recorded fixture covers; whether the
 * filtered route is ever adopted waits on that capture.
 */
export async function readRecordTitleByExternalId(
  client: UpstreamClient,
  kind: TitleRecordKind,
  externalId: number,
): Promise<LibraryTitle | undefined> {
  return (await readRecordTitles(client, kind)).find((title) => title.externalId === externalId);
}

/** The same, among the application's own top-level records. */
export function readLibraryTitleByExternalId(
  client: UpstreamClient,
  application: MediaApplication,
  externalId: number,
): Promise<LibraryTitle | undefined> {
  return readRecordTitleByExternalId(client, titleRecordOf[application], externalId);
}

/** The library record of one kind with one library identifier, read the same way. */
export async function readRecordTitleById(
  client: UpstreamClient,
  kind: TitleRecordKind,
  id: number,
): Promise<LibraryTitle | undefined> {
  return (await readRecordTitles(client, kind)).find((title) => title.id === id);
}

/** The same, among the application's own top-level records. */
export function readLibraryTitleById(
  client: UpstreamClient,
  application: MediaApplication,
  id: number,
): Promise<LibraryTitle | undefined> {
  return readRecordTitleById(client, titleRecordOf[application], id);
}

const episodeStateSchema = z.object({
  id: upstreamId,
  seriesId: optionalUpstreamId,
  seasonNumber: optionalUpstreamId,
  episodeNumber: optionalUpstreamId,
  hasFile: upstreamFlag,
  monitored: upstreamFlag,
  airDateUtc: upstreamText,
});

/** One episode of a series, as the decisions over it read it. */
export interface EpisodeState {
  readonly id: number;
  readonly seasonNumber?: number | undefined;
  readonly episodeNumber?: number | undefined;
  /** Absent where the record does not say; only `false` means no file. */
  readonly hasFile?: boolean | undefined;
  readonly monitored?: boolean | undefined;
  readonly airDateUtc?: string | undefined;
}

function ordinal(value: number | null | undefined): number | undefined {
  const number = count(value);
  return number !== undefined && Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}

/**
 * Every episode of one series, or of one season of it.
 *
 * Asked of the instance by series, and matched to that series here as well;
 * see {@link ownRecords}. A season is
 * selected here rather than upstream, so both scopes are answered by the one
 * request a recorded fixture covers.
 */
export async function readEpisodeStates(
  client: UpstreamClient,
  seriesId: number,
  seasonNumber?: number | undefined,
): Promise<readonly EpisodeState[]> {
  const route = episodeRoute;
  const records = parseUpstream(
    z.array(episodeStateSchema),
    await client.get(route, { seriesId }),
    "sonarr",
    route,
  );
  return ownRecords(records, seriesId, route)
    .map(
      (record): EpisodeState => ({
        id: record.id,
        seasonNumber: ordinal(record.seasonNumber),
        episodeNumber: ordinal(record.episodeNumber),
        hasFile: flag(record.hasFile),
        monitored: flag(record.monitored),
        airDateUtc: text(record.airDateUtc),
      }),
    )
    .filter((episode) => seasonNumber === undefined || episode.seasonNumber === seasonNumber);
}

/**
 * One series' records out of an answer to a series-scoped read.
 *
 * The scope is matched here as well as asked for, because an instance that
 * ignored it answers with every series' records. A record that names another
 * series is left out; one that names none fails the read, since it could be
 * any series' and counting it in or leaving it out would both be a guess.
 */
function ownRecords<TRecord extends { readonly seriesId?: number | null | undefined }>(
  records: readonly TRecord[],
  seriesId: number,
  route: string,
): TRecord[] {
  if (records.some((record) => record.seriesId === undefined || record.seriesId === null)) {
    throw new UpstreamError("unexpected-response", { application: "sonarr", operation: route });
  }
  return records.filter((record) => record.seriesId === seriesId);
}

const fileQualitySchema = z.object({
  seriesId: optionalUpstreamId,
  quality: qualitySchema,
});

/**
 * The vertical resolution of every episode file the library holds for one
 * series, one entry per file that names one, in the order the instance listed
 * them. A movie's single file is described by its own library record instead.
 */
export async function readEpisodeFileResolutions(
  client: UpstreamClient,
  seriesId: number,
): Promise<readonly number[]> {
  const route = episodeFileRoute;
  const records = parseUpstream(
    z.array(fileQualitySchema),
    await client.get(route, { seriesId }),
    "sonarr",
    route,
  );
  return ownRecords(records, seriesId, route)
    .map((record) => qualityResolution(record.quality))
    .filter((pixels): pixels is number => pixels !== undefined);
}
