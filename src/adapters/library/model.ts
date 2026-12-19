import {
  type ApplicationId,
  type MediaApplication,
  mediaApplicationIds,
} from "../../applications.js";

/**
 * The normalized library model.
 *
 * Two rules hold everywhere in this file. Every media identity is
 * application-qualified, because Sonarr series 12 and Radarr movie 12 are
 * different objects behind the same number. And every application-specific
 * field lives inside a namespaced property that a discriminant selects, so a
 * consumer can always tell a shared normalized field from a Sonarr-only or
 * Radarr-only one without knowing which application answered.
 *
 * Optional properties are declared as `?: T | undefined` rather than omitted,
 * because a mapping reads an upstream field that may legitimately be absent and
 * saying so once is clearer than conditionally spreading every property. An
 * absent value disappears when the envelope is serialized.
 */

/**
 * The applications that own a media library, derived from the one declaration
 * in `src/applications.ts`. Prowlarr has none.
 */
export type { MediaApplication };

export const mediaApplications: readonly MediaApplication[] = mediaApplicationIds;

export function isMediaApplication(application: ApplicationId): application is MediaApplication {
  return mediaApplications.some((member) => member === application);
}

/**
 * The library records, as distinct from the files under them.
 *
 * The split is not decoration: a file's parent, a lookup match, and every
 * published media view can only ever name a record, so the two sets are
 * declared separately and `mediaKinds` is built from them. A kind added later
 * has to be placed in one set or the other, which is what keeps it from
 * silently widening a contract that was written against the whole list.
 */
export const mediaRecordKinds = [
  "series",
  "season",
  "episode",
  "movie",
  "collection",
  "artist",
  "album",
  "track",
] as const;

export const mediaFileKinds = ["episode_file", "movie_file", "track_file"] as const;

/**
 * The metadata candidates a lookup answers with.
 *
 * A candidate is not a library record: it is a result the application matched
 * in its metadata source, identified by that source's own identifier rather
 * than by a library id. It is its own kind so an add intent can only ever be
 * given something a lookup produced, and so a candidate reference can never be
 * supplied where a record reference is required.
 */
export const mediaLookupKinds = [
  "series_lookup",
  "movie_lookup",
  "artist_lookup",
  "album_lookup",
] as const;

export const mediaKinds = [...mediaRecordKinds, ...mediaFileKinds, ...mediaLookupKinds] as const;

export type MediaRecordKind = (typeof mediaRecordKinds)[number];

export type MediaFileKind = (typeof mediaFileKinds)[number];

export type MediaLookupKind = (typeof mediaLookupKinds)[number];

export type MediaKind = (typeof mediaKinds)[number];

/** Whether a kind is one of the file kinds, read from their one declaration. */
export function isMediaFileKind(kind: unknown): kind is MediaFileKind {
  return mediaFileKinds.some((member) => member === kind);
}

/** Whether a kind is one of the lookup kinds, read from their one declaration. */
export function isMediaLookupKind(kind: unknown): kind is MediaLookupKind {
  return mediaLookupKinds.some((member) => member === kind);
}

/**
 * A metadata source's identifier for a title, in the form the source writes
 * it: an integer TVDB or TMDB id, or a MusicBrainz id written as a UUID.
 */
export type MetadataId = number | string;

/**
 * A metadata identifier in the one form two spellings of it are compared and
 * keyed in: trimmed and lower-cased. A MusicBrainz id is a UUID, which a
 * metadata source may write in either case and an operator's library may
 * store padded; an integer id is unchanged.
 */
export function canonicalMetadataId(id: MetadataId): string {
  return String(id).trim().toLowerCase();
}

/**
 * An application-qualified upstream identity.
 *
 * The identifier is kept as a string so a composite identity — a season, which
 * upstream has no id of its own — fits the same shape as a plain integer id.
 */
export interface MediaRef {
  readonly application: MediaApplication;
  readonly kind: MediaKind;
  readonly id: string;
}

/** An identity that names a library record rather than a file under one. */
export interface MediaRecordRef extends MediaRef {
  readonly kind: MediaRecordKind;
}

/**
 * An identity that names a metadata candidate. Its `id` is the metadata
 * source's identifier — a TVDB id for Sonarr, a TMDB id for Radarr, a
 * MusicBrainz id for Lidarr — because a candidate that is not in the library
 * has no library id to be named by.
 */
export interface MediaLookupRef extends MediaRef {
  readonly kind: MediaLookupKind;
}

/**
 * Builds an identity, keeping the kind the caller named.
 *
 * The kind is carried through as its own literal rather than widened to
 * {@link MediaKind}, so a mapper that names a file where a record belongs — a
 * parent, or the library record a lookup result matches — is a compile error
 * instead of something the published schema has to catch at the boundary.
 */
export function mediaRef<TKind extends MediaKind>(
  application: MediaApplication,
  kind: TKind,
  id: number | string,
): MediaRef & { readonly kind: TKind } {
  return { application, kind, id: String(id) };
}

/** The identity of one season, which upstream models only as a child number. */
export function seasonRef(
  application: MediaApplication,
  seriesId: number,
  season: number,
): MediaRef {
  return mediaRef(application, "season", `${seriesId}/${season}`);
}

/**
 * A stable string form of a media identity.
 *
 * The three parts are concatenated in a fixed order defined here, never in the
 * order a caller supplied anything, so the same object always produces the same
 * key and no caller can influence what two identities collapse to.
 */
export function mediaRefKey(ref: MediaRef): string {
  return `${ref.application}:${ref.kind}:${ref.id}`;
}

export const configurationPointerKinds = [
  "quality_profile",
  "root_folder",
  "tag",
  "metadata_profile",
] as const;

export type ConfigurationPointerKind = (typeof configurationPointerKinds)[number];

/**
 * A pointer at a configuration object by its upstream identifier.
 *
 * This is not an opaque process-local reference: the tool layer mints those,
 * and reading the configuration objects themselves belongs to change 0008. It
 * exists so a library result can say which profile, root folder, or tag a
 * record uses without embedding the configuration record itself.
 */
export interface ConfigurationPointer {
  readonly application: MediaApplication;
  readonly kind: ConfigurationPointerKind;
  readonly id: string;
}

export function configurationPointer(
  application: MediaApplication,
  kind: ConfigurationPointerKind,
  id: number | string,
): ConfigurationPointer {
  return { application, kind, id: String(id) };
}

/**
 * Whether a record is monitored, and how much of it is.
 *
 * The child counts are populated only where the application reports them — a
 * Sonarr series counts its seasons — and are absent rather than zero when it
 * does not, so "no children" and "not reported" stay distinguishable.
 */
export interface MonitoringState {
  readonly monitored: boolean;
  readonly monitoredChildren?: number | undefined;
  readonly totalChildren?: number | undefined;
}

export interface MediaStatistics {
  readonly fileCount?: number | undefined;
  readonly sizeOnDiskBytes?: number | undefined;
}

/**
 * The larger fields a `full` detail level adds.
 *
 * Everything here is omitted by default: an overview, a genre list, or a full
 * alternate-title list is exactly the kind of nested payload a summary result
 * must not carry.
 */
export interface MediaDetail {
  readonly overview?: string | undefined;
  readonly genres?: readonly string[] | undefined;
  readonly runtimeMinutes?: number | undefined;
  readonly certification?: string | undefined;
  readonly path?: string | undefined;
  readonly alternateTitles?: readonly string[] | undefined;
}

interface MediaItemBase {
  readonly ref: MediaRef;
  readonly title: string;
  readonly sortTitle?: string | undefined;
  readonly year?: number | undefined;
  /**
   * Absent only for a record the application does not monitor at all, such as
   * a Lidarr track, which is monitored through its album.
   */
  readonly monitoring?: MonitoringState | undefined;
  /** The application's own status word, passed through rather than remapped. */
  readonly status?: string | undefined;
  readonly added?: string | undefined;
  readonly statistics?: MediaStatistics | undefined;
  readonly qualityProfile?: ConfigurationPointer | undefined;
  /** Populated only at `full` detail, where the record's path is also returned. */
  readonly rootFolder?: ConfigurationPointer | undefined;
  readonly tags?: readonly ConfigurationPointer[] | undefined;
  readonly detail?: MediaDetail | undefined;
}

/** Sonarr's own fields, discriminated by which library record they describe. */
export type SonarrMediaFields =
  | {
      readonly kind: "series";
      readonly seriesType?: string | undefined;
      readonly network?: string | undefined;
      readonly tvdbId?: number | undefined;
      readonly ended?: boolean | undefined;
      readonly seasonCount?: number | undefined;
    }
  | {
      readonly kind: "season";
      readonly seriesId: number;
      readonly seasonNumber: number;
      readonly episodeCount?: number | undefined;
      readonly episodeFileCount?: number | undefined;
    }
  | {
      /**
       * Aired numbering and absolute numbering are separate fields, and both
       * are kept when the application reports both: an anime episode is
       * identified by its season and episode number *and* by its absolute
       * number, and collapsing them would lose an identity a caller needs.
       */
      readonly kind: "episode";
      readonly seriesId: number;
      readonly seriesTitle?: string | undefined;
      readonly seasonNumber: number;
      readonly episodeNumber: number;
      readonly absoluteEpisodeNumber?: number | undefined;
      readonly airDate?: string | undefined;
      readonly airDateUtc?: string | undefined;
      readonly hasFile: boolean;
      readonly finaleType?: string | undefined;
    };

export interface RadarrCollectionIdentity {
  readonly tmdbId?: number | undefined;
  readonly title?: string | undefined;
}

export interface RadarrReleaseDates {
  readonly inCinemas?: string | undefined;
  readonly physicalRelease?: string | undefined;
  readonly digitalRelease?: string | undefined;
}

/**
 * Which of a movie's release dates something was taken from.
 *
 * The members are the property names of {@link RadarrReleaseDates}, so naming
 * one points at the field it was read from rather than at a separate vocabulary
 * a consumer would have to map back. The declared order is also the tie-break
 * between two candidates that fall on the same instant.
 */
export const radarrReleaseDateTypes = [
  "digitalRelease",
  "physicalRelease",
  "inCinemas",
] as const satisfies readonly (keyof RadarrReleaseDates)[];

export type RadarrReleaseDateType = (typeof radarrReleaseDateTypes)[number];

/** Radarr's own fields, discriminated by which library record they describe. */
export type RadarrMediaFields =
  | {
      readonly kind: "movie";
      readonly tmdbId?: number | undefined;
      readonly imdbId?: string | undefined;
      readonly minimumAvailability?: string | undefined;
      readonly hasFile: boolean;
      readonly studio?: string | undefined;
      readonly collection?: RadarrCollectionIdentity | undefined;
      readonly releaseDates?: RadarrReleaseDates | undefined;
    }
  | {
      readonly kind: "collection";
      readonly tmdbId?: number | undefined;
      readonly movieCount?: number | undefined;
      readonly searchOnAdd?: boolean | undefined;
    };

/** The release of an album Lidarr has selected, of the several it knows. */
export interface LidarrSelectedRelease {
  /** The MusicBrainz release id, as the metadata source writes it. */
  readonly musicBrainzId?: string | undefined;
  readonly trackCount?: number | undefined;
  readonly mediumCount?: number | undefined;
}

/**
 * Lidarr's own fields, discriminated by which library record they describe.
 *
 * Every MusicBrainz id is text, published in the form the metadata source
 * writes it; the record's own reference names the library id Lidarr assigned,
 * which is what every Lidarr route takes.
 */
export type LidarrMediaFields =
  | {
      readonly kind: "artist";
      readonly musicBrainzId?: string | undefined;
      readonly artistType?: string | undefined;
      readonly disambiguation?: string | undefined;
      readonly ended?: boolean | undefined;
      readonly monitorNewItems?: string | undefined;
      readonly metadataProfile?: ConfigurationPointer | undefined;
      readonly albumCount?: number | undefined;
    }
  | {
      readonly kind: "album";
      readonly artistId: number;
      readonly musicBrainzId?: string | undefined;
      readonly albumType?: string | undefined;
      readonly secondaryTypes?: readonly string[] | undefined;
      readonly releaseDate?: string | undefined;
      readonly selectedRelease?: LidarrSelectedRelease | undefined;
      readonly trackCount?: number | undefined;
    }
  | {
      readonly kind: "track";
      readonly artistId: number;
      readonly albumId: number;
      readonly mediumNumber?: number | undefined;
      /** Lidarr writes a track number as text, and it may carry a side letter. */
      readonly trackNumber?: string | undefined;
      readonly absoluteTrackNumber?: number | undefined;
      readonly durationMs?: number | undefined;
      readonly hasFile: boolean;
      readonly trackFileId?: number | undefined;
    };

/**
 * One library record. The `application` discriminant selects which namespaced
 * extension property is present, so `item.sonarr` is reachable exactly when the
 * record came from Sonarr.
 */
export type MediaItem =
  | (MediaItemBase & { readonly application: "sonarr"; readonly sonarr: SonarrMediaFields })
  | (MediaItemBase & { readonly application: "radarr"; readonly radarr: RadarrMediaFields })
  | (MediaItemBase & { readonly application: "lidarr"; readonly lidarr: LidarrMediaFields });

export interface MediaFileInfo {
  readonly videoCodec?: string | undefined;
  readonly audioCodec?: string | undefined;
  readonly audioChannels?: number | undefined;
  readonly resolution?: string | undefined;
  readonly runTime?: string | undefined;
}

/** The larger media-file fields a `full` detail level adds. */
export interface MediaFileDetail {
  readonly path?: string | undefined;
  readonly customFormats?: readonly string[] | undefined;
  readonly customFormatScore?: number | undefined;
  readonly mediaInfo?: MediaFileInfo | undefined;
}

interface MediaFileBase {
  readonly ref: MediaRef;
  /** The series or movie this file belongs to, qualified the same way. */
  readonly parent: MediaRecordRef;
  readonly relativePath?: string | undefined;
  readonly sizeBytes?: number | undefined;
  readonly dateAdded?: string | undefined;
  readonly quality?: string | undefined;
  readonly languages?: readonly string[] | undefined;
  readonly releaseGroup?: string | undefined;
  readonly detail?: MediaFileDetail | undefined;
}

export interface SonarrFileFields {
  readonly seriesId: number;
  readonly seasonNumber?: number | undefined;
  readonly episodeIds: readonly number[];
}

export interface RadarrFileFields {
  readonly movieId: number;
  readonly edition?: string | undefined;
}

/**
 * A Lidarr track file's own fields. The file resource names its artist and
 * album; which of the album's tracks it holds is stated on each track, as
 * `trackFileId`, and Lidarr 3.1.6.5079's file resource does not list them.
 */
export interface LidarrFileFields {
  readonly artistId: number;
  readonly albumId: number;
  readonly qualityCutoffNotMet?: boolean | undefined;
}

export type MediaFile =
  | (MediaFileBase & { readonly application: "sonarr"; readonly sonarr: SonarrFileFields })
  | (MediaFileBase & { readonly application: "radarr"; readonly radarr: RadarrFileFields })
  | (MediaFileBase & { readonly application: "lidarr"; readonly lidarr: LidarrFileFields });

export const wantedReasons = ["missing", "cutoff_unmet"] as const;

export type WantedReason = (typeof wantedReasons)[number];

export interface WantedState {
  readonly reason: WantedReason;
  /** When the record aired or released, where the application reports it. */
  readonly expectedAt?: string | undefined;
}

export interface WantedItem {
  readonly media: MediaItem;
  readonly wanted: WantedState;
}

/** Radarr's own calendar fields, which only a Radarr entry carries. */
export interface RadarrCalendarFields {
  /**
   * Which release date `start` was taken from. A Sonarr episode has a single
   * air date and so has nothing to name here, which is why this stays inside
   * the namespaced Radarr property rather than joining the shared fields.
   */
  readonly anchor: RadarrReleaseDateType;
}

/**
 * One dated library event. `start` is absent when the application returned a
 * record with no usable date; the record keeps its media identity rather than
 * being dropped from a bounded page silently.
 */
export interface CalendarEvent {
  readonly media: MediaItem;
  readonly start?: string | undefined;
  readonly end?: string | undefined;
  readonly hasFile: boolean;
  readonly radarr?: RadarrCalendarFields | undefined;
}

interface LookupResultBase {
  /**
   * The candidate's own metadata identity, absent when the application reported
   * no metadata identifier for it. A result with no identity cannot be added,
   * because nothing would name which candidate to add.
   */
  readonly ref?: MediaLookupRef | undefined;
  readonly title: string;
  readonly sortTitle?: string | undefined;
  readonly year?: number | undefined;
  readonly status?: string | undefined;
  /**
   * The library record this result already matches, when the application
   * reports one. Reading a lookup result still adds nothing: the link is what
   * lets an add intent refuse to create a duplicate.
   */
  readonly existing?: MediaRecordRef | undefined;
  readonly detail?: MediaDetail | undefined;
}

export type LookupResult =
  | (LookupResultBase & {
      readonly application: "sonarr";
      readonly sonarr: {
        readonly tvdbId?: number | undefined;
        readonly seriesType?: string | undefined;
        readonly network?: string | undefined;
      };
    })
  | (LookupResultBase & {
      readonly application: "radarr";
      readonly radarr: {
        readonly tmdbId?: number | undefined;
        readonly imdbId?: string | undefined;
        readonly studio?: string | undefined;
      };
    })
  | (LookupResultBase & {
      readonly application: "lidarr";
      /**
       * Which lookup answered: an artist and an album are different
       * candidates, and each says which it is rather than leaving a caller to
       * guess from its fields.
       */
      readonly lidarr:
        | {
            readonly kind: "artist";
            readonly musicBrainzId?: string | undefined;
            readonly artistType?: string | undefined;
            readonly disambiguation?: string | undefined;
          }
        | {
            readonly kind: "album";
            readonly musicBrainzId?: string | undefined;
            readonly artistName?: string | undefined;
            readonly albumType?: string | undefined;
            readonly releaseDate?: string | undefined;
          };
    });
