import { z } from "zod";
import {
  configurationPointerKinds,
  mediaRecordKinds,
  radarrReleaseDateTypes,
  type WantedReason,
} from "../../adapters/library/model.js";
import {
  configurationReferenceSchema,
  mediaApplicationSchema,
  mediaFileReferenceSchema,
  mediaReferenceSchema,
} from "./common.js";

/**
 * The published shapes `arr_library_query` returns.
 *
 * These mirror the normalized adapter model rather than any upstream payload,
 * with one deliberate difference: an upstream identity becomes an opaque
 * process-local reference plus the application's own identifier. The reference
 * is what other tools accept; the identifier is carried only so a caller can
 * line a result up against what the application's own interface shows.
 *
 * Structure is strict — every object rejects unknown properties and every union
 * is discriminated — while individual values are deliberately unconstrained.
 * The envelope is validated against this schema before it leaves the process,
 * so a needlessly narrow bound on a value an instance reports would replace a
 * real result with a generic failure.
 */

const monitoringSchema = z.strictObject({
  monitored: z.boolean(),
  monitoredChildren: z.number().optional(),
  totalChildren: z.number().optional(),
});

const mediaStatisticsSchema = z.strictObject({
  fileCount: z.number().optional(),
  sizeOnDiskBytes: z.number().optional(),
});

/**
 * A pointer at a configuration object a library record uses.
 *
 * It carries both forms of identity for the same reason a record does: the
 * application's own identifier so a caller can line the value up against what
 * the application's interface shows, and an opaque process-local reference,
 * which is the only form the library mutations accept. Reading the
 * configuration objects themselves still belongs to change 0008; this names
 * one without describing it.
 */
const configurationPointerSchema = z.strictObject({
  reference: configurationReferenceSchema,
  application: mediaApplicationSchema,
  kind: z.enum(configurationPointerKinds),
  id: z.string(),
});

/** The larger fields the `full` detail level adds; absent at `summary`. */
const mediaDetailSchema = z.strictObject({
  overview: z.string().optional(),
  genres: z.array(z.string()).optional(),
  runtimeMinutes: z.number().optional(),
  certification: z.string().optional(),
  path: z.string().optional(),
  alternateTitles: z.array(z.string()).optional(),
});

/**
 * One record's identity, as a nested value.
 *
 * A record publishes these two fields at its own top level, alongside the
 * `kind` and `application` its variant already fixes; this object is the form
 * used where an identity is referred to from elsewhere — a file's parent, or
 * the library record a lookup result already matches. Both of those are library
 * records, so the kind is drawn from the record kinds and a file kind cannot
 * appear here at all.
 *
 * Exported because `arr_activity_query` publishes the same thing: the series or
 * movie a queue row is associated with is the identity a library query would
 * return for it, and two definitions of one shape could drift apart.
 */
export const mediaIdentitySchema = z.strictObject({
  reference: mediaReferenceSchema,
  application: mediaApplicationSchema,
  kind: z.enum(mediaRecordKinds),
  id: z.string(),
});

const mediaRecordShape = {
  /** The opaque reference other tool inputs accept for this record. */
  reference: mediaReferenceSchema,
  /** The application's own identifier, for correlating with its interface. */
  id: z.string(),
  title: z.string(),
  sortTitle: z.string().optional(),
  year: z.number().optional(),
  monitoring: monitoringSchema,
  status: z.string().optional(),
  added: z.string().optional(),
  statistics: mediaStatisticsSchema.optional(),
  qualityProfile: configurationPointerSchema.optional(),
  rootFolder: configurationPointerSchema.optional(),
  tags: z.array(configurationPointerSchema).optional(),
  detail: mediaDetailSchema.optional(),
} as const;

const seriesRecordSchema = z.strictObject({
  kind: z.literal("series"),
  application: z.literal("sonarr"),
  ...mediaRecordShape,
  sonarr: z.strictObject({
    seriesType: z.string().optional(),
    network: z.string().optional(),
    tvdbId: z.number().optional(),
    ended: z.boolean().optional(),
    seasonCount: z.number().optional(),
  }),
});

const seasonRecordSchema = z.strictObject({
  kind: z.literal("season"),
  application: z.literal("sonarr"),
  ...mediaRecordShape,
  sonarr: z.strictObject({
    seriesId: z.number(),
    seasonNumber: z.number(),
    episodeCount: z.number().optional(),
    episodeFileCount: z.number().optional(),
  }),
});

const episodeRecordSchema = z.strictObject({
  kind: z.literal("episode"),
  application: z.literal("sonarr"),
  ...mediaRecordShape,
  sonarr: z.strictObject({
    seriesId: z.number(),
    seriesTitle: z.string().optional(),
    seasonNumber: z.number(),
    episodeNumber: z.number(),
    /** Kept alongside the aired numbering, never collapsed into it. */
    absoluteEpisodeNumber: z.number().optional(),
    airDate: z.string().optional(),
    airDateUtc: z.string().optional(),
    hasFile: z.boolean(),
    finaleType: z.string().optional(),
  }),
});

const movieRecordSchema = z.strictObject({
  kind: z.literal("movie"),
  application: z.literal("radarr"),
  ...mediaRecordShape,
  radarr: z.strictObject({
    tmdbId: z.number().optional(),
    imdbId: z.string().optional(),
    minimumAvailability: z.string().optional(),
    hasFile: z.boolean(),
    studio: z.string().optional(),
    collection: z
      .strictObject({ tmdbId: z.number().optional(), title: z.string().optional() })
      .optional(),
    releaseDates: z
      .strictObject({
        inCinemas: z.string().optional(),
        physicalRelease: z.string().optional(),
        digitalRelease: z.string().optional(),
      })
      .optional(),
  }),
});

const artistRecordSchema = z.strictObject({
  kind: z.literal("artist"),
  application: z.literal("lidarr"),
  ...mediaRecordShape,
  lidarr: z.strictObject({
    /** The MusicBrainz artist id, as the metadata source writes it. */
    musicBrainzId: z.string().optional(),
    artistType: z.string().optional(),
    disambiguation: z.string().optional(),
    ended: z.boolean().optional(),
    monitorNewItems: z.string().optional(),
    metadataProfile: configurationPointerSchema.optional(),
    albumCount: z.number().optional(),
  }),
});

const albumRecordSchema = z.strictObject({
  kind: z.literal("album"),
  application: z.literal("lidarr"),
  ...mediaRecordShape,
  lidarr: z.strictObject({
    artistId: z.number(),
    /** The MusicBrainz release-group id, as the metadata source writes it. */
    musicBrainzId: z.string().optional(),
    albumType: z.string().optional(),
    secondaryTypes: z.array(z.string()).optional(),
    releaseDate: z.string().optional(),
    /** The one release of the album its tracks and files are counted against. */
    selectedRelease: z
      .strictObject({
        musicBrainzId: z.string().optional(),
        trackCount: z.number().optional(),
        mediumCount: z.number().optional(),
      })
      .optional(),
    trackCount: z.number().optional(),
  }),
});

const trackRecordSchema = z.strictObject({
  kind: z.literal("track"),
  application: z.literal("lidarr"),
  ...mediaRecordShape,
  /** A track is monitored through its album, so it reports no monitoring of its own. */
  monitoring: monitoringSchema.optional(),
  lidarr: z.strictObject({
    artistId: z.number(),
    albumId: z.number(),
    mediumNumber: z.number().optional(),
    /** Written as text, as Lidarr writes it: it may carry a side letter. */
    trackNumber: z.string().optional(),
    absoluteTrackNumber: z.number().optional(),
    durationMs: z.number().optional(),
    hasFile: z.boolean(),
    trackFileId: z.number().optional(),
  }),
});

const collectionRecordSchema = z.strictObject({
  kind: z.literal("collection"),
  application: z.literal("radarr"),
  ...mediaRecordShape,
  radarr: z.strictObject({
    tmdbId: z.number().optional(),
    movieCount: z.number().optional(),
    searchOnAdd: z.boolean().optional(),
  }),
});

/**
 * One library record, discriminated by the concept it describes. The `kind`
 * alone separates a Sonarr episode from a Radarr movie, and the namespaced
 * `sonarr` or `radarr` property carries only that application's own fields.
 */
export const libraryMediaRecordSchema = z.discriminatedUnion("kind", [
  seriesRecordSchema,
  seasonRecordSchema,
  episodeRecordSchema,
  movieRecordSchema,
  collectionRecordSchema,
  artistRecordSchema,
  albumRecordSchema,
  trackRecordSchema,
]);

export type LibraryMediaRecord = z.infer<typeof libraryMediaRecordSchema>;

export type LibraryRecordOfKind<TKind extends LibraryMediaRecord["kind"]> = Extract<
  LibraryMediaRecord,
  { kind: TKind }
>;

const mediaFileDetailSchema = z.strictObject({
  path: z.string().optional(),
  customFormats: z.array(z.string()).optional(),
  customFormatScore: z.number().optional(),
  mediaInfo: z
    .strictObject({
      videoCodec: z.string().optional(),
      audioCodec: z.string().optional(),
      audioChannels: z.number().optional(),
      resolution: z.string().optional(),
      runTime: z.string().optional(),
    })
    .optional(),
});

const mediaFileShape = {
  /** A media-file reference; the file mutations of change 0009 accept this kind. */
  reference: mediaFileReferenceSchema,
  id: z.string(),
  /** The series or movie the file belongs to, as its own referenced identity. */
  parent: mediaIdentitySchema,
  relativePath: z.string().optional(),
  sizeBytes: z.number().optional(),
  dateAdded: z.string().optional(),
  quality: z.string().optional(),
  languages: z.array(z.string()).optional(),
  releaseGroup: z.string().optional(),
  detail: mediaFileDetailSchema.optional(),
} as const;

const episodeFileSchema = z.strictObject({
  kind: z.literal("episode_file"),
  application: z.literal("sonarr"),
  ...mediaFileShape,
  sonarr: z.strictObject({
    seriesId: z.number(),
    seasonNumber: z.number().optional(),
    episodeIds: z.array(z.number()),
  }),
});

const movieFileSchema = z.strictObject({
  kind: z.literal("movie_file"),
  application: z.literal("radarr"),
  ...mediaFileShape,
  radarr: z.strictObject({ movieId: z.number(), edition: z.string().optional() }),
});

const trackFileSchema = z.strictObject({
  kind: z.literal("track_file"),
  application: z.literal("lidarr"),
  ...mediaFileShape,
  lidarr: z.strictObject({
    artistId: z.number(),
    albumId: z.number(),
    qualityCutoffNotMet: z.boolean().optional(),
  }),
});

export const libraryMediaFileSchema = z.discriminatedUnion("kind", [
  episodeFileSchema,
  movieFileSchema,
  trackFileSchema,
]);

export type LibraryMediaFile = z.infer<typeof libraryMediaFileSchema>;

export type LibraryFileOfKind<TKind extends LibraryMediaFile["kind"]> = Extract<
  LibraryMediaFile,
  { kind: TKind }
>;

/**
 * One wanted record, for the media a given view actually reports.
 *
 * Both the media variant and the reason are fixed by the view: the Sonarr
 * wanted views report episodes and the Radarr ones movies, and each endpoint
 * answers exactly one reason. Parameterizing rather than declaring the widest
 * shape once is what keeps the published contract from claiming a
 * missing-movies page might contain a cutoff-unmet episode.
 */
function wantedRecordSchema<TMedia extends z.ZodType, TReason extends WantedReason>(
  media: TMedia,
  reason: TReason,
) {
  return z.strictObject({
    media,
    wanted: z.strictObject({
      reason: z.literal(reason),
      /** When the record aired or released, where the application reports it. */
      expectedAt: z.string().optional(),
    }),
  });
}

export type LibraryWantedRecord<
  TMedia extends LibraryMediaRecord = LibraryMediaRecord,
  TReason extends WantedReason = WantedReason,
> = {
  media: TMedia;
  wanted: { reason: TReason; expectedAt?: string | undefined };
};

/** The calendar reports a dated Sonarr episode, Radarr movie, or Lidarr album. */
const calendarMediaSchema = z.discriminatedUnion("kind", [
  episodeRecordSchema,
  movieRecordSchema,
  albumRecordSchema,
]);

const calendarEventSchema = z.strictObject({
  media: calendarMediaSchema,
  /**
   * The date the entry is anchored to: the one that placed it inside the
   * requested window, or — where the application returned a record none of
   * whose candidate dates falls inside that window — its earliest candidate,
   * which lies outside it. `radarr.anchor` names which date this is, so the
   * two cases stay distinguishable.
   */
  start: z.string().optional(),
  end: z.string().optional(),
  hasFile: z.boolean(),
  /**
   * Present only on a Radarr entry, which is the only one whose record has
   * several candidate dates to choose the anchor from.
   */
  radarr: z.strictObject({ anchor: z.enum(radarrReleaseDateTypes) }).optional(),
});

export type LibraryCalendarEvent = z.infer<typeof calendarEventSchema>;

const lookupResultShape = {
  /**
   * The opaque reference `arr_library_change` accepts as an add candidate.
   * Absent when the application reported no metadata identifier for the result,
   * which is the one case there is nothing for an add intent to name.
   */
  reference: mediaReferenceSchema.optional(),
  title: z.string(),
  sortTitle: z.string().optional(),
  year: z.number().optional(),
  status: z.string().optional(),
  /**
   * The library record this result already matches, when the application
   * reports one. Reading a lookup result still adds nothing; the link is what
   * lets an add intent refuse to create a duplicate.
   */
  existing: mediaIdentitySchema.optional(),
  detail: mediaDetailSchema.optional(),
} as const;

export const libraryLookupResultSchema = z.discriminatedUnion("application", [
  z.strictObject({
    application: z.literal("sonarr"),
    ...lookupResultShape,
    sonarr: z.strictObject({
      tvdbId: z.number().optional(),
      seriesType: z.string().optional(),
      network: z.string().optional(),
    }),
  }),
  z.strictObject({
    application: z.literal("radarr"),
    ...lookupResultShape,
    radarr: z.strictObject({
      tmdbId: z.number().optional(),
      imdbId: z.string().optional(),
      studio: z.string().optional(),
    }),
  }),
  z.strictObject({
    application: z.literal("lidarr"),
    ...lookupResultShape,
    /** Which record kind the candidate is, from the lookup that answered. */
    lidarr: z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("artist"),
        musicBrainzId: z.string().optional(),
        artistType: z.string().optional(),
        disambiguation: z.string().optional(),
      }),
      z.strictObject({
        kind: z.literal("album"),
        musicBrainzId: z.string().optional(),
        artistName: z.string().optional(),
        albumType: z.string().optional(),
        releaseDate: z.string().optional(),
      }),
    ]),
  }),
]);

export type LibraryLookupResult = z.infer<typeof libraryLookupResultSchema>;

/**
 * What one view answers with, discriminated by the view the caller asked for.
 *
 * Each view declares the item variant it can actually return, not the widest
 * one it belongs to. That is the whole point of validating the envelope against
 * this schema before it leaves the process: a contract saying `series` might
 * hold a movie could not catch an adapter that mapped one, and a mismap would
 * ship as a well-formed result. The members mirror the adapter service's own
 * view union one for one, so a view added there without a published shape here
 * fails to compile rather than being rejected at runtime.
 */
export const libraryViewResultSchema = z.discriminatedUnion("view", [
  z.strictObject({ view: z.literal("series"), items: z.array(seriesRecordSchema) }),
  z.strictObject({ view: z.literal("seasons"), items: z.array(seasonRecordSchema) }),
  z.strictObject({ view: z.literal("episodes"), items: z.array(episodeRecordSchema) }),
  z.strictObject({ view: z.literal("movies"), items: z.array(movieRecordSchema) }),
  z.strictObject({ view: z.literal("collections"), items: z.array(collectionRecordSchema) }),
  z.strictObject({ view: z.literal("episode_files"), items: z.array(episodeFileSchema) }),
  z.strictObject({ view: z.literal("movie_files"), items: z.array(movieFileSchema) }),
  z.strictObject({
    view: z.literal("missing_episodes"),
    items: z.array(wantedRecordSchema(episodeRecordSchema, "missing")),
  }),
  z.strictObject({
    view: z.literal("cutoff_unmet_episodes"),
    items: z.array(wantedRecordSchema(episodeRecordSchema, "cutoff_unmet")),
  }),
  z.strictObject({
    view: z.literal("missing_movies"),
    items: z.array(wantedRecordSchema(movieRecordSchema, "missing")),
  }),
  z.strictObject({
    view: z.literal("cutoff_unmet_movies"),
    items: z.array(wantedRecordSchema(movieRecordSchema, "cutoff_unmet")),
  }),
  z.strictObject({ view: z.literal("artists"), items: z.array(artistRecordSchema) }),
  z.strictObject({ view: z.literal("albums"), items: z.array(albumRecordSchema) }),
  z.strictObject({ view: z.literal("tracks"), items: z.array(trackRecordSchema) }),
  z.strictObject({ view: z.literal("track_files"), items: z.array(trackFileSchema) }),
  z.strictObject({
    view: z.literal("missing_albums"),
    items: z.array(wantedRecordSchema(albumRecordSchema, "missing")),
  }),
  z.strictObject({
    view: z.literal("cutoff_unmet_albums"),
    items: z.array(wantedRecordSchema(albumRecordSchema, "cutoff_unmet")),
  }),
  z.strictObject({ view: z.literal("calendar"), items: z.array(calendarEventSchema) }),
  z.strictObject({ view: z.literal("lookup"), items: z.array(libraryLookupResultSchema) }),
]);

export type LibraryViewResult = z.infer<typeof libraryViewResultSchema>;
