import { z } from "zod";
import type { UpstreamBody, UpstreamClient } from "../../http/client.js";
import type { ChildAddParent } from "../media-application.js";
import type { AddMediaRequest, LookupCandidate, UpstreamResource } from "./changes.js";
import { lidarrRoutes } from "./lidarr.js";
import { canonicalMetadataId, type MediaApplication, type MetadataId } from "./model.js";
import { parseUpstream, upstreamId, verbatim } from "./parse.js";

/**
 * The Lidarr library writes that have no Sonarr or Radarr shape to share: the
 * monitoring of several albums, bulk track-file deletion, and an album added
 * on its own, with its artist nested in the request.
 *
 * Nothing here decides whether a write may run. The tool layer has already
 * read every album, decided whether an album's artist is in the library, and
 * refused an artist whose own add is still being applied; this module only
 * builds what that decision sends and reads back what the request did.
 */

export const lidarrWriteRoutes = {
  /** Sets the monitoring of several albums in one request. */
  albumMonitor: "album/monitor",
  trackFileBulk: "trackfile/bulk",
} as const;

const albumRecordSchema = z.looseObject({ id: upstreamId, monitored: z.boolean() });

/**
 * Re-reads the named albums in one request, bounded by naming them, so a
 * monitoring change that names several reports each one's own outcome.
 *
 * The answer has to account for every album named, each with its monitored
 * flag: one that leaves an album out, or does not say whether it is
 * monitored, establishes nothing about it, and is refused as an answer this
 * server cannot read rather than taken as the album being unchanged.
 */
export async function readAlbums(
  client: UpstreamClient,
  application: MediaApplication,
  ids: readonly number[],
): Promise<readonly UpstreamResource[]> {
  if (ids.length === 0) {
    return [];
  }
  const route = lidarrRoutes.album;
  const body = await client.get(route, { albumIds: [...ids] });
  const complete = z
    .array(albumRecordSchema)
    .refine((records) => ids.every((id) => records.some((record) => record.id === id)));
  return parseUpstream(complete, body, application, route);
}

/**
 * The create payload for one album.
 *
 * The album lookup's own resource is the base, so the add sends back the
 * metadata Lidarr itself produced, and the album is always sent monitored.
 *
 * Where the artist is new, it is nested with the caller's profiles, root
 * folder, and tags, monitored, and with add options that name exactly this
 * album: Lidarr applies them after the artist's first scan, and a non-empty
 * `albumsToMonitor` then monitors exactly the albums whose stored ids it names,
 * compared exactly, and unmonitors every other album the artist has; so it
 * names the album in the canonical form Lidarr stores. `monitor` is `all`
 * rather than `none` because `AddArtistService` creates the artist unmonitored
 * whenever it is `none`; the list overrides it for every album, so `all`
 * monitors nothing beyond the list. Neither is a caller input.
 *
 * Where the artist is already in the library, it is nested exactly as its own
 * record reads, without add options — it carries none, or the add would have
 * been refused — so Lidarr finds it by its MusicBrainz id, adds the album under
 * it, and changes nothing about it: the caller's root folder, profiles, and
 * new-album monitoring are not applied.
 */
export function albumAddPayload(
  candidate: LookupCandidate,
  parent: ChildAddParent,
  request: AddMediaRequest,
): UpstreamBody {
  const { addOptions: _options, ...stored } = parent.resource;
  return {
    ...candidate.resource,
    id: 0,
    monitored: true,
    addOptions: { searchForNewAlbum: request.searchOnAdd },
    artist:
      parent.status === "existing"
        ? stored
        : {
            ...stored,
            ...(request.rootFolderPath === undefined
              ? {}
              : { rootFolderPath: request.rootFolderPath }),
            ...(request.qualityProfileId === undefined
              ? {}
              : { qualityProfileId: request.qualityProfileId }),
            ...(request.metadataProfileId === undefined
              ? {}
              : { metadataProfileId: request.metadataProfileId }),
            ...(request.tagIds === undefined ? {} : { tags: [...request.tagIds] }),
            monitored: true,
            monitorNewItems: request.monitorNewItems ?? "none",
            addOptions: {
              monitor: "all",
              albumsToMonitor: [canonicalMetadataId(candidate.metadataId)],
              monitored: true,
              searchForMissingAlbums: false,
            },
          },
  };
}

const heldArtistSchema = z.looseObject({ id: upstreamId });

/**
 * The artist the library holds under a MusicBrainz id, or `undefined`.
 *
 * Read bounded, with `artist?mbId=`: Lidarr 3.1.6.5079 parses the id as a
 * GUID, which it writes back lower-cased, and answers with the artist
 * `ArtistRepository.FindById` matches exactly, or under an id the artist was
 * merged from, or none. Lidarr stores the ids its metadata service returns,
 * which are already in that form; an artist stored under another spelling is
 * not found, because finding it would mean reading the whole library.
 */
export async function findArtist(
  client: UpstreamClient,
  application: MediaApplication,
  metadataId: MetadataId,
): Promise<UpstreamResource | undefined> {
  const route = lidarrRoutes.artist;
  const body = await client.get(route, { mbId: canonicalMetadataId(metadataId) });
  return parseUpstream(z.array(heldArtistSchema).max(1), body, application, route)[0];
}

const heldAlbumSchema = z.looseObject({
  id: upstreamId,
  foreignAlbumId: z.string().refine((id) => id.trim() !== ""),
});

/**
 * The albums the library holds under one artist, read bounded by naming the
 * artist: what an album add compares its candidate against, so an album held
 * under another spelling of its MusicBrainz id is never added again.
 *
 * Every album has to name its MusicBrainz id. One that names none, or a blank
 * one, cannot be shown to differ from the candidate, so the answer is refused
 * as one this server cannot read rather than the album passed over.
 */
export async function readArtistAlbums(
  client: UpstreamClient,
  application: MediaApplication,
  artistId: number,
): Promise<readonly UpstreamResource[]> {
  const route = lidarrRoutes.album;
  const body = await client.get(route, { artistId });
  return parseUpstream(z.array(heldAlbumSchema), body, application, route);
}

/**
 * The album the library holds under a MusicBrainz id, wherever it is filed,
 * or `undefined`.
 *
 * Lidarr 3.1.6.5079 answers `album?foreignAlbumId=` with the album
 * `AlbumRepository.FindById` matches exactly, or none. So the id is asked for
 * in its canonical form and, when it differs, as the lookup spelled it, and an
 * album stored under either is found whichever artist it is filed under.
 * Lidarr stores the ids its metadata service returns, which are canonical; an
 * album stored under a third spelling is not found, because finding it would
 * mean reading the whole library.
 */
export async function findAlbum(
  client: UpstreamClient,
  application: MediaApplication,
  metadataId: MetadataId,
): Promise<UpstreamResource | undefined> {
  const route = lidarrRoutes.album;
  const wanted = canonicalMetadataId(metadataId);
  for (const spelling of new Set([wanted, String(metadataId).trim()])) {
    const body = await client.get(route, { foreignAlbumId: spelling });
    const found = parseUpstream(z.array(heldAlbumSchema), body, application, route).find(
      (album) => canonicalMetadataId(String(album.foreignAlbumId)) === wanted,
    );
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

const positiveId = upstreamId.positive();
const uniqueIds = (ids: readonly number[]) => new Set(ids).size === ids.length;
const deletionFile = z.object({
  id: positiveId,
  albumId: positiveId,
  artistId: positiveId,
  path: z.string().refine((path) => verbatim(path) !== undefined),
});

/**
 * An instance may return files of other albums despite the filter. Check ids
 * across the entire response before narrowing it, since a repeated id could
 * otherwise name both a selected file and one we must never delete. A file of
 * the requested album credited to another artist invalidates the whole read.
 */
export async function readAlbumTrackFiles(
  client: UpstreamClient,
  application: MediaApplication,
  albumId: number,
  artistId: number,
): Promise<readonly { readonly id: number; readonly path: string }[]> {
  const route = lidarrRoutes.trackFile;
  if (!positiveId.safeParse(albumId).success || !positiveId.safeParse(artistId).success) {
    throw new RangeError("Album and artist ids must be positive safe integers");
  }
  const body = await client.get(route, { albumId });
  const listing = z
    .array(deletionFile)
    .refine((files) => uniqueIds(files.map((file) => file.id)))
    .refine((files) =>
      files.every((file) => file.albumId !== albumId || file.artistId === artistId),
    );
  const files = parseUpstream(listing, body, application, route);
  return files.filter((file) => file.albumId === albumId).map(({ id, path }) => ({ id, path }));
}

/** A moved file no longer appears under the album but a late DELETE still names its id. */
export async function trackFilesGone(
  client: UpstreamClient,
  ids: readonly number[],
): Promise<boolean> {
  if (ids.length === 0) return false;
  // Bound the URL even for an album containing many tracks.
  const batch = 50;
  for (let offset = 0; offset < ids.length; offset += batch) {
    const body = await client.get(lidarrRoutes.trackFile, {
      trackFileIds: ids.slice(offset, offset + batch),
    });
    if (!Array.isArray(body) || body.length !== 0) return false;
  }
  return true;
}

/** Lidarr deletes the selected files synchronously before answering. */
export async function deleteTrackFiles(
  client: UpstreamClient,
  ids: readonly number[],
): Promise<void> {
  const selected = z.array(positiveId).refine(uniqueIds).safeParse(ids);
  if (!selected.success) {
    throw new RangeError("Track file ids must be distinct positive safe integers");
  }
  if (selected.data.length > 0) {
    await client.delete(lidarrWriteRoutes.trackFileBulk, undefined, {
      trackFileIds: selected.data,
    });
  }
}
