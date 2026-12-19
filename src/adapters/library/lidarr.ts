import { z } from "zod";
import type { UpstreamClient, UpstreamQuery } from "../../http/client.js";
import { isUpstreamError } from "../../http/errors.js";
import type {
  CalendarEvent,
  LidarrSelectedRelease,
  LookupResult,
  MediaDetail,
  MediaFile,
  MediaItem,
  WantedItem,
} from "./model.js";
import { configurationPointer, mediaRef } from "./model.js";
import {
  type AdapterPage,
  type PageWindow,
  pageNumberFor,
  projectPage,
  upstreamPage,
} from "./paging.js";
import {
  count,
  customFormatList,
  flag,
  mediaInfo,
  mediaInfoSchema,
  optionalUpstreamId,
  pagedEnvelope,
  parseUpstream,
  present,
  qualityWrapper,
  text,
  textList,
  upstreamFlag,
  upstreamId,
  upstreamNumber,
  upstreamText,
  verbatim,
} from "./parse.js";
import type { DetailLevel, LibraryRequestFor } from "./requests.js";

/**
 * The Lidarr library read adapters.
 *
 * Each function owns one view, names its own upstream route, maps the response
 * into the normalized model, and returns a bounded page. Every route here is a
 * GET; no add, edit, monitor, or delete path is reachable from this module.
 *
 * Lidarr's child routes answer an unfiltered request with the whole library —
 * `album` lists every album with every release — or refuse it, as `track`
 * does. So every read below a record sends the filter that bounds it: an album
 * read names an artist or albums, a track read names an album, and a
 * track-file read names an artist or an album. The artist collection has no
 * paged or filtered form and is read whole and windowed here, as every other
 * unpaged top-level collection is.
 */

const application = "lidarr" as const;

/**
 * The metadata profile Lidarr 3.1.6.5079 reserves and keeps empty, named by
 * `MetadataProfileService.NONE_PROFILE_NAME`: it admits no album types, so an
 * artist created with it holds only the albums added to it.
 */
export const lidarrEmptyMetadataProfile = "None";

export const lidarrRoutes = {
  artist: "artist",
  artistLookup: "artist/lookup",
  album: "album",
  albumLookup: "album/lookup",
  track: "track",
  trackFile: "trackfile",
  wantedMissing: "wanted/missing",
  wantedCutoff: "wanted/cutoff",
  calendar: "calendar",
} as const;

const statisticsSchema = z
  .object({
    albumCount: upstreamNumber,
    trackFileCount: upstreamNumber,
    trackCount: upstreamNumber,
    totalTrackCount: upstreamNumber,
    sizeOnDisk: upstreamNumber,
  })
  .nullish();

const artistSchema = z.object({
  id: upstreamId,
  artistName: z.string(),
  sortName: upstreamText,
  foreignArtistId: upstreamText,
  status: upstreamText,
  ended: upstreamFlag,
  artistType: upstreamText,
  disambiguation: upstreamText,
  overview: upstreamText,
  path: upstreamText,
  rootFolderPath: upstreamText,
  qualityProfileId: upstreamNumber,
  metadataProfileId: upstreamNumber,
  monitored: upstreamFlag,
  monitorNewItems: upstreamText,
  genres: z.array(z.string()).nullish(),
  tags: z.array(upstreamId).nullish(),
  added: upstreamText,
  statistics: statisticsSchema,
});

type LidarrArtist = z.infer<typeof artistSchema>;

/** A lookup result is an artist resource whose `id` is absent until it is added. */
const artistLookupSchema = artistSchema.extend({ id: optionalUpstreamId });

const releaseSchema = z.object({
  foreignReleaseId: upstreamText,
  trackCount: upstreamNumber,
  mediumCount: upstreamNumber,
  monitored: upstreamFlag,
});

const albumSchema = z.object({
  id: upstreamId,
  artistId: upstreamId,
  title: z.string(),
  foreignAlbumId: upstreamText,
  overview: upstreamText,
  monitored: upstreamFlag,
  duration: upstreamNumber,
  albumType: upstreamText,
  secondaryTypes: z.array(z.string()).nullish(),
  releaseDate: upstreamText,
  genres: z.array(z.string()).nullish(),
  releases: z.array(releaseSchema).nullish(),
  statistics: statisticsSchema,
});

type LidarrAlbum = z.infer<typeof albumSchema>;

/**
 * An album lookup result. It carries the artist it belongs to, and both its own
 * `id` and its `artistId` are absent or zero for an album the library holds no
 * record of.
 */
const albumLookupSchema = albumSchema.extend({
  id: optionalUpstreamId,
  artistId: optionalUpstreamId,
  artist: z.object({ artistName: upstreamText }).nullish(),
});

const trackSchema = z.object({
  id: upstreamId,
  artistId: upstreamId,
  albumId: upstreamId,
  trackFileId: optionalUpstreamId,
  title: upstreamText,
  trackNumber: upstreamText,
  absoluteTrackNumber: upstreamNumber,
  mediumNumber: upstreamNumber,
  duration: upstreamNumber,
  hasFile: upstreamFlag,
});

type LidarrTrack = z.infer<typeof trackSchema>;

const trackFileSchema = z.object({
  id: upstreamId,
  artistId: upstreamId,
  albumId: upstreamId,
  path: upstreamText,
  size: upstreamNumber,
  dateAdded: upstreamText,
  releaseGroup: upstreamText,
  quality: qualityWrapper.nullish(),
  mediaInfo: mediaInfoSchema,
  customFormats: customFormatList,
  customFormatScore: upstreamNumber,
  qualityCutoffNotMet: upstreamFlag,
});

type LidarrTrackFile = z.infer<typeof trackFileSchema>;

/** A Lidarr duration is in milliseconds; a whole minute is what the model reports. */
function minutesOf(durationMs: number | null | undefined): number | undefined {
  const duration = count(durationMs);
  return duration === undefined || duration <= 0 ? undefined : Math.round(duration / 60_000);
}

/** The year a release date falls in, where it names one. */
function yearOf(date: string | null | undefined): number | undefined {
  const match = /^(\d{4})-/u.exec(text(date) ?? "");
  const year = match?.[1] === undefined ? undefined : Number(match[1]);
  // Lidarr's stand-in for no date at all is the year 1.
  return year === undefined || year <= 1 ? undefined : year;
}

/**
 * The release Lidarr has selected for an album. An album knows several
 * releases and exactly one of them is monitored, which is the one its tracks
 * and files are counted against.
 */
function selectedRelease(album: LidarrAlbum): LidarrSelectedRelease | undefined {
  const release = (album.releases ?? []).find((candidate) => flag(candidate.monitored) === true);
  return release === undefined
    ? undefined
    : present({
        musicBrainzId: text(release.foreignReleaseId),
        trackCount: count(release.trackCount),
        mediumCount: count(release.mediumCount),
      });
}

/**
 * Whether every track the album counts has a file. Lidarr reports the counts
 * rather than a flag, and an album that counts no tracks has nothing to hold.
 */
function albumHasFile(album: LidarrAlbum): boolean {
  const tracks = count(album.statistics?.trackCount);
  const files = count(album.statistics?.trackFileCount);
  return tracks !== undefined && files !== undefined && tracks > 0 && files >= tracks;
}

function artistDetail(artist: Pick<LidarrArtist, "overview" | "genres" | "path">): MediaDetail {
  return {
    overview: text(artist.overview),
    genres: textList(artist.genres),
    path: text(artist.path),
  };
}

function mapArtist(artist: LidarrArtist, detail: DetailLevel): MediaItem {
  // Kept as written: the root folder is named by its path, so a trailing space
  // names a different folder.
  const rootFolderPath = verbatim(artist.rootFolderPath);
  const qualityProfileId = count(artist.qualityProfileId);
  const metadataProfileId = count(artist.metadataProfileId);
  return {
    application,
    ref: mediaRef(application, "artist", artist.id),
    title: artist.artistName,
    sortTitle: text(artist.sortName),
    monitoring: { monitored: flag(artist.monitored) ?? false },
    status: text(artist.status),
    added: text(artist.added),
    statistics: present({
      fileCount: count(artist.statistics?.trackFileCount),
      sizeOnDiskBytes: count(artist.statistics?.sizeOnDisk),
    }),
    qualityProfile:
      qualityProfileId === undefined
        ? undefined
        : configurationPointer(application, "quality_profile", qualityProfileId),
    rootFolder:
      detail === "full" && rootFolderPath !== undefined
        ? configurationPointer(application, "root_folder", rootFolderPath)
        : undefined,
    tags: (artist.tags ?? undefined)?.map((tag) => configurationPointer(application, "tag", tag)),
    detail: detail === "full" ? present(artistDetail(artist)) : undefined,
    lidarr: {
      kind: "artist",
      musicBrainzId: text(artist.foreignArtistId),
      artistType: text(artist.artistType),
      disambiguation: text(artist.disambiguation),
      ended: flag(artist.ended),
      monitorNewItems: text(artist.monitorNewItems),
      metadataProfile:
        metadataProfileId === undefined
          ? undefined
          : configurationPointer(application, "metadata_profile", metadataProfileId),
      albumCount: count(artist.statistics?.albumCount),
    },
  };
}

function mapAlbum(album: LidarrAlbum, detail: DetailLevel): MediaItem {
  return {
    application,
    ref: mediaRef(application, "album", album.id),
    title: album.title,
    year: yearOf(album.releaseDate),
    monitoring: { monitored: flag(album.monitored) ?? false },
    statistics: present({
      fileCount: count(album.statistics?.trackFileCount),
      sizeOnDiskBytes: count(album.statistics?.sizeOnDisk),
    }),
    detail:
      detail === "full"
        ? present({
            overview: text(album.overview),
            genres: textList(album.genres),
            runtimeMinutes: minutesOf(album.duration),
          })
        : undefined,
    lidarr: {
      kind: "album",
      artistId: album.artistId,
      musicBrainzId: text(album.foreignAlbumId),
      albumType: text(album.albumType),
      secondaryTypes: textList(album.secondaryTypes),
      releaseDate: text(album.releaseDate),
      selectedRelease: selectedRelease(album),
      trackCount: count(album.statistics?.trackCount),
    },
  };
}

/**
 * A track is read-only detail of its album's selected release. Lidarr monitors
 * artists and albums and nothing finer, so a track carries no monitoring state
 * of its own rather than one this server would have to invent.
 */
function mapTrack(track: LidarrTrack): MediaItem {
  const trackFileId = count(track.trackFileId);
  return {
    application,
    ref: mediaRef(application, "track", track.id),
    title: text(track.title) ?? `Track ${text(track.trackNumber) ?? track.id}`,
    lidarr: {
      kind: "track",
      artistId: track.artistId,
      albumId: track.albumId,
      mediumNumber: count(track.mediumNumber),
      trackNumber: text(track.trackNumber),
      absoluteTrackNumber: count(track.absoluteTrackNumber),
      durationMs: count(track.duration),
      hasFile: flag(track.hasFile) ?? false,
      trackFileId: trackFileId === undefined || trackFileId <= 0 ? undefined : trackFileId,
    },
  };
}

function mapTrackFile(file: LidarrTrackFile, detail: DetailLevel): MediaFile {
  return {
    application,
    ref: mediaRef(application, "track_file", file.id),
    parent: mediaRef(application, "artist", file.artistId),
    sizeBytes: count(file.size),
    dateAdded: text(file.dateAdded),
    quality: text(file.quality?.quality?.name),
    releaseGroup: text(file.releaseGroup),
    detail:
      detail === "full"
        ? present({
            path: text(file.path),
            customFormats: textList((file.customFormats ?? []).map((format) => format.name)),
            customFormatScore: count(file.customFormatScore),
            mediaInfo: mediaInfo(file.mediaInfo),
          })
        : undefined,
    lidarr: {
      artistId: file.artistId,
      albumId: file.albumId,
      qualityCutoffNotMet: flag(file.qualityCutoffNotMet),
    },
  };
}

async function readList<TSchema extends z.ZodType>(
  client: UpstreamClient,
  route: string,
  query: UpstreamQuery | undefined,
  schema: TSchema,
): Promise<z.infer<TSchema>[]> {
  const body = await client.get(route, query);
  return parseUpstream(z.array(schema), body, application, route);
}

/** Every artist, filtered and bounded here because `artist` has no paging. */
export async function listArtists(
  client: UpstreamClient,
  window: PageWindow,
  request: LibraryRequestFor<"artists">,
): Promise<AdapterPage<MediaItem>> {
  const artists = await readList(client, lidarrRoutes.artist, undefined, artistSchema);
  const wanted = request.ids === undefined ? undefined : new Set(request.ids);

  return projectPage({
    source: artists,
    window,
    include: (record) =>
      (wanted === undefined || wanted.has(record.id)) &&
      (request.monitored === undefined || (flag(record.monitored) ?? false) === request.monitored),
    map: (record) => mapArtist(record, request.detail),
  });
}

/**
 * One artist's albums. Where the caller named albums, only those are read, by
 * `albumIds`; otherwise the artist's albums are read by `artistId`. Either way
 * the request names what bounds it, and an album the instance returns that is
 * not the artist's is not reported as one.
 */
export async function listAlbums(
  client: UpstreamClient,
  window: PageWindow,
  request: LibraryRequestFor<"albums">,
): Promise<AdapterPage<MediaItem>> {
  const albums = await readList(
    client,
    lidarrRoutes.album,
    request.albumIds === undefined
      ? { artistId: request.artistId }
      : { albumIds: [...request.albumIds] },
    albumSchema,
  );

  return projectPage({
    source: albums,
    window,
    include: (album) =>
      album.artistId === request.artistId &&
      (request.monitored === undefined || (flag(album.monitored) ?? false) === request.monitored),
    map: (album) => mapAlbum(album, request.detail),
  });
}

/** The tracks of one album's selected release, read by the album that bounds them. */
export async function listTracks(
  client: UpstreamClient,
  window: PageWindow,
  request: LibraryRequestFor<"tracks">,
): Promise<AdapterPage<MediaItem>> {
  const tracks = await readList(
    client,
    lidarrRoutes.track,
    { albumId: request.albumId },
    trackSchema,
  );

  return projectPage({
    source: tracks,
    window,
    include: (track) => track.albumId === request.albumId,
    map: mapTrack,
  });
}

/**
 * An artist's track files, or one of its albums'. Naming the album reads only
 * that album's files, and a file of another artist is not reported as this
 * one's.
 */
export async function listTrackFiles(
  client: UpstreamClient,
  window: PageWindow,
  request: LibraryRequestFor<"track_files">,
): Promise<AdapterPage<MediaFile>> {
  const files = await readList(
    client,
    lidarrRoutes.trackFile,
    request.albumId === undefined ? { artistId: request.artistId } : { albumId: request.albumId },
    trackFileSchema,
  );

  return projectPage({
    source: files,
    window,
    include: (file) =>
      file.artistId === request.artistId &&
      (request.albumId === undefined || file.albumId === request.albumId),
    map: (file) => mapTrackFile(file, request.detail),
  });
}

/**
 * Missing and cutoff-unmet albums, both served by an upstream-paged endpoint,
 * so the window is applied by the instance. Omitting the monitored filter
 * leaves the instance's own default in force, which returns monitored albums
 * only; ask for it explicitly to widen that.
 */
export async function listWantedAlbums(
  client: UpstreamClient,
  window: PageWindow,
  request: LibraryRequestFor<"missing_albums"> | LibraryRequestFor<"cutoff_unmet_albums">,
): Promise<AdapterPage<WantedItem>> {
  const route =
    request.view === "missing_albums" ? lidarrRoutes.wantedMissing : lidarrRoutes.wantedCutoff;
  const reason = request.view === "missing_albums" ? "missing" : "cutoff_unmet";
  const body = await client.get(route, {
    page: pageNumberFor(window),
    pageSize: window.pageSize,
    includeArtist: true,
    monitored: request.monitored,
  });
  const envelope = parseUpstream(pagedEnvelope(albumSchema), body, application, route);

  return upstreamPage(
    envelope.records.map(
      (album): WantedItem => ({
        media: mapAlbum(album, request.detail),
        wanted: { reason, expectedAt: text(album.releaseDate) },
      }),
    ),
    window,
    count(envelope.totalRecords),
  );
}

/**
 * The dated album window. An album has one date, its release date, which is
 * what places it in the window and what its entry is anchored to. Lidarr
 * returns only monitored albums unless `unmonitored` is set, so an unfiltered
 * query asks for both and a monitored-state filter is applied on top.
 */
export async function listCalendar(
  client: UpstreamClient,
  window: PageWindow,
  request: LibraryRequestFor<"calendar">,
): Promise<AdapterPage<CalendarEvent>> {
  const albums = await readList(
    client,
    lidarrRoutes.calendar,
    {
      start: request.start,
      end: request.end,
      includeArtist: true,
      unmonitored: request.monitored !== true,
    },
    albumSchema,
  );

  return projectPage({
    source: albums,
    window,
    include: (album) =>
      request.monitored === undefined || (flag(album.monitored) ?? false) === request.monitored,
    map: (album): CalendarEvent => ({
      media: mapAlbum(album, request.detail),
      start: text(album.releaseDate),
      hasFile: albumHasFile(album),
    }),
  });
}

/** The term that asks either lookup for exactly one MusicBrainz id. */
export function lidarrLookupTerm(musicBrainzId: number | string): string {
  return `lidarr:${musicBrainzId}`;
}

function existingId(value: number | null | undefined): number | undefined {
  const id = count(value);
  return id === undefined || id <= 0 ? undefined : id;
}

async function readArtistCandidates(
  client: UpstreamClient,
  request: LibraryRequestFor<"lookup">,
): Promise<LookupResult[]> {
  const results = await readList(
    client,
    lidarrRoutes.artistLookup,
    { term: request.term },
    artistLookupSchema,
  );
  return results.map((result): LookupResult => {
    const musicBrainzId = text(result.foreignArtistId);
    const existing = existingId(result.id);
    return {
      application,
      ref:
        musicBrainzId === undefined
          ? undefined
          : mediaRef(application, "artist_lookup", musicBrainzId),
      title: result.artistName,
      sortTitle: text(result.sortName),
      status: text(result.status),
      existing: existing === undefined ? undefined : mediaRef(application, "artist", existing),
      detail: request.detail === "full" ? present(artistDetail(result)) : undefined,
      lidarr: {
        kind: "artist",
        musicBrainzId,
        artistType: text(result.artistType),
        disambiguation: text(result.disambiguation),
      },
    };
  });
}

async function readAlbumCandidates(
  client: UpstreamClient,
  request: LibraryRequestFor<"lookup">,
): Promise<LookupResult[]> {
  const results = await readList(
    client,
    lidarrRoutes.albumLookup,
    { term: request.term },
    albumLookupSchema,
  );
  return results.map((result): LookupResult => {
    const musicBrainzId = text(result.foreignAlbumId);
    const existing = existingId(result.id);
    return {
      application,
      ref:
        musicBrainzId === undefined
          ? undefined
          : mediaRef(application, "album_lookup", musicBrainzId),
      title: result.title,
      year: yearOf(result.releaseDate),
      existing: existing === undefined ? undefined : mediaRef(application, "album", existing),
      detail:
        request.detail === "full"
          ? present({
              overview: text(result.overview),
              genres: textList(result.genres),
              runtimeMinutes: minutesOf(result.duration),
            })
          : undefined,
      lidarr: {
        kind: "album",
        musicBrainzId,
        artistName: text(result.artist?.artistName),
        albumType: text(result.albumType),
        releaseDate: text(result.releaseDate),
      },
    };
  });
}

/**
 * Artist candidates for a term: a name, or `lidarr:` and a MusicBrainz artist
 * id. It reads `artist/lookup` and nothing else, and adding a result is not
 * reachable from here.
 */
export async function lookupArtists(
  client: UpstreamClient,
  window: PageWindow,
  request: LibraryRequestFor<"lookup">,
): Promise<AdapterPage<LookupResult>> {
  return projectPage({
    source: await readArtistCandidates(client, request),
    window,
    map: (result) => result,
  });
}

/** Album candidates for a term, read from `album/lookup` alone. */
export async function lookupAlbums(
  client: UpstreamClient,
  window: PageWindow,
  request: LibraryRequestFor<"lookup">,
): Promise<AdapterPage<LookupResult>> {
  return projectPage({
    source: await readAlbumCandidates(client, request),
    window,
    map: (result) => result,
  });
}

/**
 * Both lookups for one term: the artists it matches, then the albums. Each
 * result says which record kind it is a candidate for, because it comes from
 * the route that answers for that kind rather than from a guess at a combined
 * entry.
 *
 * A name is answered by both lookups or not at all: a page with one kind
 * missing would read as a complete answer for a name that matched nothing of
 * that kind. A MusicBrainz id is different. It names one artist or one album,
 * so only one lookup can find it, and that lookup is the one an operator is
 * pointed to when the metadata service is failing, because Lidarr answers it
 * from its own library. So for an id, a lookup that found the record stands
 * even when the other failed, and the other's failure is reported beside it
 * as a warning; with nothing found, the failure is the answer.
 */
export async function lookupMusic(
  client: UpstreamClient,
  window: PageWindow,
  request: LibraryRequestFor<"lookup">,
): Promise<AdapterPage<LookupResult>> {
  if (!isIdTerm(request.term)) {
    const [artists, albums] = await Promise.all([
      readArtistCandidates(client, request),
      readAlbumCandidates(client, request),
    ]);
    return projectPage({ source: [...artists, ...albums], window, map: (result) => result });
  }

  const [artists, albums] = await Promise.allSettled([
    readArtistCandidates(client, request),
    readAlbumCandidates(client, request),
  ]);
  const found = [artists, albums].flatMap((settled) =>
    settled.status === "fulfilled" ? settled.value : [],
  );
  const failures = [artists, albums].flatMap((settled) =>
    settled.status === "rejected" ? [settled.reason as unknown] : [],
  );
  const [failure] = failures;
  if (failure !== undefined && (found.length === 0 || !failures.every(isUpstreamError))) {
    throw failure;
  }
  const page = projectPage({ source: found, window, map: (result) => result });
  const warnings = failures
    .filter(isUpstreamError)
    // An upstream failure's message names the route and the kind of failure,
    // built from typed parts, and never anything the instance sent.
    .map((error) => `${error.message}; only the other lookup's match is reported`);
  return warnings.length === 0
    ? page
    : { ...page, warnings: [...(page.warnings ?? []), ...warnings] };
}

/** Whether a lookup term asks for one MusicBrainz id rather than searching by name. */
function isIdTerm(term: string): boolean {
  return term.trim().toLowerCase().startsWith(lidarrLookupTerm(""));
}
