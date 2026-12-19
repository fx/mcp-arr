import { z } from "zod";
import { toolResultSchema } from "../results.js";
import {
  calendarWindowMessage,
  configurationReferenceSchema,
  isoDateSchema,
  isUsableCalendarWindow,
  maxBulkItems,
  mediaApplicationSchema,
  mediaFileReferenceSchema,
  mediaReferenceSchema,
  mutationBaseShape,
  planApplySchema,
  queryBaseShape,
  searchTermSchema,
} from "./common.js";
import { libraryViewResultSchema } from "./library-results.js";
import { variantUnion } from "./publish.js";

const monitoredFilter = z.boolean().optional();

const mediaSelection = z.array(mediaReferenceSchema).min(1).max(maxBulkItems);

const seasonNumberSchema = z.int().min(0).max(1000);

/**
 * The typed library views. A view names a normalized concept rather than an
 * upstream route, and a view that the selected application does not model is
 * reported as an unsupported capability rather than silently skipped.
 *
 * Later library changes add per-view filters and result payloads; the view set
 * itself is fixed by the Library Management specification.
 */
export const libraryQueryInputSchema = variantUnion(
  z.discriminatedUnion("view", [
    z.strictObject({
      view: z.literal("series"),
      ...queryBaseShape,
      monitored: monitoredFilter,
      media: mediaSelection.optional(),
    }),
    z.strictObject({
      view: z.literal("seasons"),
      ...queryBaseShape,
      series: mediaReferenceSchema,
      monitored: monitoredFilter,
    }),
    z.strictObject({
      view: z.literal("episodes"),
      ...queryBaseShape,
      series: mediaReferenceSchema,
      seasonNumber: seasonNumberSchema.optional(),
      monitored: monitoredFilter,
    }),
    z.strictObject({
      view: z.literal("episode_files"),
      ...queryBaseShape,
      series: mediaReferenceSchema,
      seasonNumber: seasonNumberSchema.optional(),
    }),
    z.strictObject({
      view: z.literal("missing_episodes"),
      ...queryBaseShape,
      monitored: monitoredFilter,
    }),
    z.strictObject({
      view: z.literal("cutoff_unmet_episodes"),
      ...queryBaseShape,
      monitored: monitoredFilter,
    }),
    z.strictObject({
      view: z.literal("movies"),
      ...queryBaseShape,
      monitored: monitoredFilter,
      media: mediaSelection.optional(),
    }),
    z.strictObject({
      view: z.literal("collections"),
      ...queryBaseShape,
      monitored: monitoredFilter,
    }),
    z.strictObject({
      view: z.literal("movie_files"),
      ...queryBaseShape,
      movie: mediaReferenceSchema,
    }),
    z.strictObject({
      view: z.literal("missing_movies"),
      ...queryBaseShape,
      monitored: monitoredFilter,
    }),
    z.strictObject({
      view: z.literal("cutoff_unmet_movies"),
      ...queryBaseShape,
      monitored: monitoredFilter,
    }),
    z.strictObject({
      view: z.literal("artists"),
      ...queryBaseShape,
      monitored: monitoredFilter,
      media: mediaSelection.optional(),
    }),
    z.strictObject({
      view: z.literal("albums"),
      ...queryBaseShape,
      artist: mediaReferenceSchema,
      /** Albums of the artist to read, rather than all of them. */
      media: mediaSelection.optional(),
      monitored: monitoredFilter,
    }),
    z.strictObject({
      /** The tracks of the album's selected release. */
      view: z.literal("tracks"),
      ...queryBaseShape,
      album: mediaReferenceSchema,
    }),
    z.strictObject({
      view: z.literal("track_files"),
      ...queryBaseShape,
      artist: mediaReferenceSchema,
      album: mediaReferenceSchema.optional(),
    }),
    z.strictObject({
      view: z.literal("missing_albums"),
      ...queryBaseShape,
      monitored: monitoredFilter,
    }),
    z.strictObject({
      view: z.literal("cutoff_unmet_albums"),
      ...queryBaseShape,
      monitored: monitoredFilter,
    }),
    z
      .strictObject({
        view: z.literal("calendar"),
        ...queryBaseShape,
        /** An inclusive date window, bounded by {@link maxCalendarWindowDays}. */
        start: isoDateSchema,
        end: isoDateSchema,
        monitored: monitoredFilter,
      })
      .refine((value) => isUsableCalendarWindow(value.start, value.end), {
        error: calendarWindowMessage,
      }),
    z.strictObject({
      /** Metadata lookup. Reading a lookup result never adds it to a library. */
      view: z.literal("lookup"),
      ...queryBaseShape,
      term: searchTermSchema,
    }),
  ]),
);

/**
 * How much of a newly added record is monitored. Each application's profile
 * names the selections it models: `latest` and `first` are Lidarr's alone, and
 * naming one for another application is refused rather than approximated.
 */
export const monitorSelectionSchema = z
  .enum(["none", "all", "future", "missing", "existing", "latest", "first"])
  .describe("latest and first are accepted only for Lidarr.");

/** One normalized monitor selection; each application's profile names the ones it models. */
export type MonitorSelection = z.infer<typeof monitorSelectionSchema>;

/**
 * Whether a title monitors the records its metadata source reports for it
 * later: a Lidarr artist's new albums. No other application is offered it.
 */
export const newItemMonitorSelectionSchema = z
  .enum(["all", "none", "new"])
  .describe("Accepted only for Lidarr.");

export type NewItemMonitorSelection = z.infer<typeof newItemMonitorSelectionSchema>;

/**
 * A metadata profile, which decides the album types and release statuses a
 * Lidarr artist's library holds. No other application has one.
 */
const metadataProfileSchema = configurationReferenceSchema.describe("Accepted only for Lidarr.");

/** The metadata profile an add names, which every Lidarr add has to. */
const addMetadataProfileSchema = configurationReferenceSchema.describe(
  "Accepted only for Lidarr, which requires it.",
);

const tagSelection = z.array(configurationReferenceSchema).max(maxBulkItems);

/**
 * Typed metadata edits. Every field names a normalized concept and is
 * optional; an omitted field is left as the application currently has it.
 */
const mediaChangesSchema = z.strictObject({
  qualityProfile: configurationReferenceSchema.optional(),
  metadataProfile: metadataProfileSchema.optional(),
  rootFolder: configurationReferenceSchema.optional(),
  monitored: z.boolean().optional(),
  monitorNewItems: newItemMonitorSelectionSchema.optional(),
  seriesType: z.enum(["standard", "daily", "anime"]).optional(),
  minimumAvailability: z.enum(["tba", "announced", "in_cinemas", "released"]).optional(),
  tags: z
    .strictObject({
      add: tagSelection.optional(),
      remove: tagSelection.optional(),
    })
    .optional(),
});

/**
 * Typed file-metadata edits. Each field names the value in the instance's own
 * vocabulary — a quality it defines, languages it knows — and a name it does
 * not offer is refused rather than resolved to something adjacent. Supplying
 * none of them asks for no change at all, so at least one is required.
 */
const fileChangesSchema = z
  .strictObject({
    quality: z.string().min(1).max(120).optional(),
    languages: z.array(z.string().min(1).max(60)).min(1).max(20).optional(),
    releaseGroup: z.string().min(1).max(120).optional(),
  })
  .refine(
    (value) =>
      value.quality !== undefined ||
      value.languages !== undefined ||
      value.releaseGroup !== undefined,
    { error: "at least one file metadata field must be supplied" },
  );

const fileSelection = z.array(mediaFileReferenceSchema).min(1).max(maxBulkItems);

/**
 * The typed library mutations.
 *
 * `delete_media` removes a library record, which is a separate question from
 * removing the media itself, so it requires an explicit `deleteFiles` and
 * `addImportListExclusion` — neither has a default, and removing a record can
 * therefore never remove files by omission. `delete_file` is itself the
 * physical-deletion intent, so it has nothing left to decide and carries no
 * such field. `rename` in plan mode is the rename preview — it returns the
 * proposed paths without starting a rename command.
 */
export const libraryChangeIntentSchema = z.discriminatedUnion("intent", [
  z.strictObject({
    intent: z.literal("add_media"),
    ...mutationBaseShape,
    application: mediaApplicationSchema,
    /** A reference returned by the `lookup` view, never a raw upstream payload. */
    lookup: mediaReferenceSchema,
    rootFolder: configurationReferenceSchema,
    qualityProfile: configurationReferenceSchema,
    metadataProfile: addMetadataProfileSchema.optional(),
    monitor: monitorSelectionSchema,
    monitorNewItems: newItemMonitorSelectionSchema.optional(),
    /** Explicit: adding a record never launches an acquisition search by default. */
    searchOnAdd: z.boolean(),
    tags: tagSelection.optional(),
  }),
  z.strictObject({
    intent: z.literal("set_monitoring"),
    ...mutationBaseShape,
    items: mediaSelection,
    monitored: z.boolean(),
  }),
  z.strictObject({
    intent: z.literal("edit_media"),
    ...mutationBaseShape,
    items: mediaSelection,
    changes: mediaChangesSchema,
  }),
  z.strictObject({
    intent: z.literal("delete_media"),
    ...mutationBaseShape,
    items: mediaSelection,
    deleteFiles: z.boolean(),
    addImportListExclusion: z.boolean(),
  }),
  z.strictObject({
    intent: z.literal("update_file_metadata"),
    ...mutationBaseShape,
    /** Every file must belong to the same series or movie; see `rename`. */
    files: fileSelection,
    changes: fileChangesSchema,
  }),
  z.strictObject({
    intent: z.literal("delete_file"),
    ...mutationBaseShape,
    files: fileSelection,
  }),
  z.strictObject({
    /**
     * Renames the files of one series, season, or movie. It names a single
     * record rather than a bulk selection because a rename is one upstream
     * command per record, and the preview an apply acts on is read for that one
     * record: every file the command is given comes from that preview, so a
     * rename can never reach a file the plan did not disclose.
     */
    intent: z.literal("rename"),
    ...mutationBaseShape,
    media: mediaReferenceSchema,
  }),
  z.strictObject({
    /**
     * Moves one record's files to another root folder. Distinct from
     * `edit_media`'s `rootFolder`, which re-points a record without touching
     * the data on disk; this one asks the application to move it.
     */
    intent: z.literal("move_media"),
    ...mutationBaseShape,
    media: mediaReferenceSchema,
    rootFolder: configurationReferenceSchema,
  }),
]);

export const libraryChangeInputSchema = variantUnion(
  z.union([libraryChangeIntentSchema, planApplySchema]),
);

export type LibraryQueryInput = z.infer<typeof libraryQueryInputSchema>;

/**
 * One direct mutation intent, as opposed to the plan-reference form the public
 * input also accepts. A handler works on this: applying a recorded plan replays
 * the intent it retained, so both apply forms reach a handler as the same shape.
 */
export type LibraryChangeIntent = z.infer<typeof libraryChangeIntentSchema>;

export const libraryQueryOutputSchema = toolResultSchema({ data: libraryViewResultSchema });
export const libraryChangeOutputSchema = toolResultSchema({ mutation: true });
