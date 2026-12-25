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
import { findArtist } from "./lidarr-writes.js";
import type { MediaApplication } from "./model.js";
import {
  count,
  flag,
  optionalUpstreamId,
  parseUpstream,
  text,
  upstreamFlag,
  upstreamId,
  upstreamNumber,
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
 * library list, a series' episodes, a series' episode files, and an artist's
 * or one album's albums.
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
  // An artist names itself here rather than by `title`.
  artistName: upstreamText,
  path: z.unknown().optional(),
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

/** The title a record below one is filed under, as the record's own answer nests it. */
export interface LibraryParent {
  /** The parent's own library identifier. */
  readonly id: number;
  /** Its metadata identifier, in {@link metadataIdOf}'s form, where the answer carries one. */
  readonly externalId?: string | undefined;
  readonly monitored?: boolean | undefined;
}

/** One series, movie, artist, or album in the library, as the decisions over it read it. */
export interface LibraryTitle {
  readonly application: MediaApplication;
  /** The library record's own identifier. */
  readonly id: number;
  /**
   * The TVDB id of a series, the TMDB id of a movie, or the MusicBrainz id of
   * an artist or an album in {@link metadataIdOf}'s form, where the record
   * carries one.
   */
  readonly externalId?: number | string | undefined;
  /** Upstream text, unsanitized; see the module note. */
  readonly title?: string | undefined;
  /** Raw path for deletion guards. Never publish it. */
  readonly path?: string | undefined;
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
  /** Albums only: the artist the album is filed under. */
  readonly parent?: LibraryParent | undefined;
}

function positiveId(value: number | null | undefined): number | undefined {
  const id = count(value);
  return id !== undefined && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/**
 * A metadata identifier in the one form every match of it uses: an integer as
 * it is, and a MusicBrainz id trimmed and lower-cased, since a source or a
 * caller may write one in either case or with stray spacing.
 */
export function metadataIdOf(
  value: number | string | null | undefined,
): number | string | undefined {
  if (typeof value === "number") {
    return positiveId(value);
  }
  const written = text(value)?.trim().toLowerCase();
  return written === "" ? undefined : written;
}

function mapTitle(
  application: MediaApplication,
  kind: TitleRecordKind,
  record: TitleUpstream,
): LibraryTitle {
  const profile = mediaApplicationProfiles[application];
  const ownFile = profile.title.ownFile;
  const lookup = lookupOf(profile, kind);
  return {
    application,
    id: record.id,
    externalId: lookup === undefined ? undefined : metadataIdOf(record[lookup.metadataIdField]),
    title: text(record.title) ?? text(record.artistName),
    path: typeof record.path === "string" ? record.path : undefined,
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
 *
 * `previousId` is the library id a caller already knows the title by. A record
 * still listed under it is returned even where it no longer names a readable
 * metadata identifier, since that does not show the title is gone. For the
 * same reason a record with a library id below 1 fails the read where nothing
 * matched: whatever it names, it could be that title.
 */
export async function readRecordTitleByExternalId(
  client: UpstreamClient,
  kind: TitleRecordKind,
  externalId: number | string,
  previousId?: number,
): Promise<LibraryTitle | undefined> {
  const wanted = metadataIdOf(externalId);
  const titles = await readRecordTitles(client, kind);
  const match =
    titles.find((title) => wanted !== undefined && title.externalId === wanted) ??
    titles.find((title) => title.id === previousId);
  if (match === undefined && previousId !== undefined && titles.some((title) => title.id < 1)) {
    throw new UpstreamError("unexpected-response", {
      application: recordApplications[kind],
      operation: recordRoutes[kind],
    });
  }
  return match;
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

/** The application whose titles have albums below them, which the readers below serve. */
const albumProfile = mediaApplicationProfiles.lidarr;

/** A bounded artist lookup also recognizes a MusicBrainz id merged into the current id. */
export async function readArtistIncludingMerged(
  client: UpstreamClient,
  id: string,
): Promise<LibraryTitle | undefined> {
  const { application } = albumProfile;
  const artist = await findArtist(client, application, id);
  if (artist === undefined) {
    return undefined;
  }
  const kind = titleRecordOf[application];
  const record = parseUpstream(titleRecordSchema, artist, application, recordRoutes[kind]);
  return mapTitle(application, kind, record);
}

function levelRoute(kind: "album" | "track"): string {
  const level = albumProfile.children.find((child) => child.kind === kind);
  if (level === undefined) {
    throw new Error(`${albumProfile.application} describes no ${kind} to read`);
  }
  return level.route;
}

const albumRoute = levelRoute("album");

const trackRoute = levelRoute("track");

const trackStateSchema = z.object({ id: upstreamId, hasFile: upstreamFlag });

/**
 * Whether the library holds a file for each of these tracks, read from the
 * tracks themselves by id in one request and matched to them here as well; a
 * track the answer leaves out, or that does not say, is absent from the map.
 */
export async function readTrackStates(
  client: UpstreamClient,
  trackIds: readonly number[],
): Promise<ReadonlyMap<number, boolean | undefined>> {
  if (trackIds.length === 0) {
    return new Map();
  }
  const wanted = new Set(trackIds);
  const records = parseUpstream(
    z.array(trackStateSchema),
    await client.get(trackRoute, { trackIds: [...wanted] }),
    albumProfile.application,
    trackRoute,
  );
  return new Map(
    records
      .filter((record) => wanted.has(record.id))
      .map((record) => [record.id, flag(record.hasFile)]),
  );
}

/**
 * An album, held to naming its artist and its MusicBrainz id: an album is
 * matched to a title and to its artist through them, so one that names neither
 * fails the read rather than being left out of it as if the library did not
 * hold it.
 */
const albumTitleSchema = z.object({
  id: upstreamId,
  artistId: upstreamId.min(1),
  title: upstreamText,
  foreignAlbumId: z.string().regex(/\S/u),
  monitored: upstreamFlag,
  releaseDate: upstreamText,
  statistics: z.object({ trackFileCount: upstreamNumber, trackCount: upstreamNumber }).nullish(),
  artist: z
    .object({ artistName: upstreamText, foreignArtistId: upstreamText, monitored: upstreamFlag })
    .nullish(),
});

type AlbumUpstream = z.infer<typeof albumTitleSchema>;

/**
 * How a result names an album: its artist and itself, so two albums of one
 * name can be told apart without another field. An album whose artist the
 * answer did not name is named by itself.
 */
export function albumTitle(
  artist: string | undefined,
  album: string | undefined,
): string | undefined {
  if (album === undefined) {
    return undefined;
  }
  return artist === undefined ? album : `${artist} \u2013 ${album}`;
}

/**
 * Whether every track the album counts has a file, read from the counts the
 * album reports over its selected release. An album that counts no tracks, or
 * does not say, cannot say.
 */
function albumHasFile(album: AlbumUpstream): boolean | undefined {
  const tracks = count(album.statistics?.trackCount);
  const files = count(album.statistics?.trackFileCount);
  if (tracks === undefined || files === undefined || tracks <= 0) {
    return undefined;
  }
  return files >= tracks;
}

function mapAlbum(album: AlbumUpstream): LibraryTitle {
  const artist = album.artist ?? undefined;
  const releaseDate = text(album.releaseDate);
  const artistId = metadataIdOf(artist?.foreignArtistId);
  return {
    application: albumProfile.application,
    id: album.id,
    externalId: metadataIdOf(album.foreignAlbumId),
    title: albumTitle(text(artist?.artistName), text(album.title)),
    monitored: flag(album.monitored),
    hasFile: albumHasFile(album),
    releaseDates: releaseDate === undefined ? [] : [releaseDate],
    parent: {
      id: album.artistId,
      externalId: typeof artistId === "string" ? artistId : undefined,
      monitored: flag(artist?.monitored),
    },
  };
}

/** What bounds one read of albums: one album by its MusicBrainz id, an artist's, or some by id. */
export type AlbumQuery =
  | { readonly foreignAlbumId: string }
  | { readonly artistId: number }
  | { readonly albumIds: readonly number[] };

/**
 * The albums one query names, each with the artist it is filed under.
 *
 * The album route answers an unfiltered read with the whole library, so every
 * read here names what bounds it, and what the instance returns is matched to
 * that bound here as well. Lidarr matches a MusicBrainz id exactly, so an album
 * by its id is read under {@link metadataIdOf}'s form and, when it differs, the
 * caller's trimmed spelling, and matched in that form. Lidarr stores the ids its
 * metadata service returns, which are already in that form; a stored id spelled
 * some third way is not found, because finding it would mean reading the whole
 * library.
 *
 * So one row or none names a MusicBrainz id, whichever spelling it is asked
 * under. Several that do, even of one record, or another row that gives the
 * record a different one, do not say what the library holds, and the read is
 * refused before any of them is dropped.
 */
export async function readAlbumTitles(
  client: UpstreamClient,
  query: AlbumQuery,
): Promise<readonly LibraryTitle[]> {
  const wanted = "foreignAlbumId" in query ? metadataIdOf(query.foreignAlbumId) : undefined;
  if (
    ("foreignAlbumId" in query && wanted === undefined) ||
    ("albumIds" in query && query.albumIds.length === 0)
  ) {
    return [];
  }
  const sent =
    "albumIds" in query
      ? [{ albumIds: [...query.albumIds] }]
      : "artistId" in query
        ? [{ artistId: query.artistId }]
        : [...new Set([String(wanted), query.foreignAlbumId.trim()])].map((foreignAlbumId) => ({
            foreignAlbumId,
          }));
  const { application } = albumProfile;
  const rows: AlbumUpstream[] = [];
  for (const filter of sent) {
    const body = await client.get(albumRoute, filter);
    rows.push(...parseUpstream(z.array(albumTitleSchema), body, application, albumRoute));
  }
  if ("foreignAlbumId" in query) {
    const named = rows.find((row) => metadataIdOf(row.foreignAlbumId) === wanted);
    if (
      named !== undefined &&
      rows.some(
        (row) =>
          row !== named && (row.id === named.id || metadataIdOf(row.foreignAlbumId) === wanted),
      )
    ) {
      throw new UpstreamError("unexpected-response", { application, operation: albumRoute });
    }
  }
  const records = new Map(rows.map((row) => [row.id, row]));
  return [...records.values()]
    .map(mapAlbum)
    .filter((album) =>
      "albumIds" in query
        ? query.albumIds.includes(album.id)
        : "artistId" in query
          ? album.parent?.id === query.artistId
          : album.externalId === wanted,
    );
}

/**
 * Resolve only albums named by the overview. Each id is a repeated query
 * parameter, so split large queues into bounded requests. Unlike a lookup for
 * a mutation, one absent or unverifiable album must not hide its neighbours.
 * A duplicate id cannot establish which album the activity belongs to.
 */
export async function readOverviewAlbums(
  client: UpstreamClient,
  ids: readonly number[],
): Promise<readonly LibraryTitle[]> {
  const titles: LibraryTitle[] = [];
  const batchSize = 100;
  const byId = albumTitleSchema.pick({ id: true });
  for (let start = 0; start < ids.length; start += batchSize) {
    const albumIds = ids.slice(start, start + batchSize);
    const records = parseUpstream(
      z.array(z.unknown()),
      await client.get(albumRoute, { albumIds }),
      albumProfile.application,
      albumRoute,
    );
    const found = new Map<number, LibraryTitle | undefined>();
    for (const record of records) {
      const key = byId.safeParse(record);
      if (!key.success || !albumIds.includes(key.data.id)) continue;
      const { id } = key.data;
      const parsed = albumTitleSchema.safeParse(record);
      found.set(id, found.has(id) || !parsed.success ? undefined : mapAlbum(parsed.data));
    }
    for (const title of found.values()) {
      if (title?.monitored !== undefined) titles.push(title);
    }
  }
  return titles;
}
