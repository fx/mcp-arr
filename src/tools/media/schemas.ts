import { z } from "zod";
import { isRecord } from "../schemas/json-schema.js";
import { objectInput, type Refusal, variantUnion } from "../schemas/publish.js";
import { mediaErrorSchema } from "./errors.js";
import {
  kindProfiles,
  musicBrainzIdSchema,
  type TitleKind,
  titleIdSchema,
  titleKinds,
} from "./kinds.js";
import { resolutions } from "./resolution.js";

/**
 * The `media` tools' input and result schemas.
 *
 * Every property here is one the Media Toolset specification names for its
 * tool, and nothing else: no detail level, paging, projection, or reference.
 * Each result is validated against its internal schema before it leaves the
 * process, and published through a copy built from plainer leaves — see
 * {@link Leaves}. Among them, an error's code is published as a string: the
 * enum would cost every listing its whole vocabulary, and its members name
 * the concepts this toolset keeps out of its published surface.
 */

export const titleKindSchema = z.enum(titleKinds);

export { titleIdSchema };

export const resolutionSchema = z.enum(resolutions);

/** The most entries any list in a status or fix result holds. */
export const maxListedEntries = 10;

/** A season number, zero for specials. */
const seasonSchema = z.number().int().min(0);

/** An episode number within its season. */
const episodeSchema = z.number().int().min(1);

const countSchema = z.number().int().min(0);

/**
 * The leaves a result shape is built from.
 *
 * Every tool validates its results against the exact leaves and publishes a
 * copy built from plain ones: every bound an exact leaf adds is
 * restated in each property the listing carries, and the Media Toolset
 * specification caps that listing, so the published copy keeps every field
 * and every closed vocabulary a caller branches on — a state, a remedy, an
 * outcome — and leaves the numeric and length bounds, and the kind a result
 * echoes back from its input, to validation, which still applies them. Every
 * input still publishes the kinds in full.
 */
interface Leaves<TError extends z.ZodType, TKind extends z.ZodType> {
  /** A title's kind, which a caller passes back as it came. */
  readonly kind: TKind;
  /** The metadata id: an integer or a UUID, which every input accepts as it came. */
  readonly id: z.ZodType<number | string>;
  readonly positive: z.ZodNumber;
  readonly count: z.ZodNumber;
  readonly season: z.ZodNumber;
  readonly episode: z.ZodNumber;
  readonly progress: z.ZodNumber;
  readonly text: z.ZodString;
  readonly error: TError;
  /** A list a result bounds to {@link maxListedEntries}. */
  list<TItem extends z.ZodType>(item: TItem): z.ZodArray<TItem>;
}

const exactLeaves: Leaves<typeof mediaErrorSchema, typeof titleKindSchema> = {
  kind: titleKindSchema,
  id: z.union([titleIdSchema, musicBrainzIdSchema]),
  positive: titleIdSchema,
  count: countSchema,
  season: seasonSchema,
  episode: episodeSchema,
  progress: z.number().int().min(0).max(100),
  text: z.string().min(1),
  error: mediaErrorSchema,
  list: (item) => z.array(item).max(maxListedEntries),
};

const publishedErrorLeaf = z.strictObject({
  code: z.string(),
  message: z.string(),
  recoverable: z.boolean(),
  remediation: z.string(),
});

const publishedLeaves: Leaves<typeof publishedErrorLeaf, z.ZodString> = {
  kind: z.string(),
  // A JSON Schema type list is enough for the output. Discard the equivalent
  // anyOf that Zod would repeat on every occurrence of an id.
  id: z
    .union([z.number().int(), z.string()])
    .meta({ type: ["integer", "string"], anyOf: undefined }),
  positive: z.number(),
  count: z.number(),
  season: z.number(),
  episode: z.number(),
  progress: z.number(),
  text: z.string(),
  error: publishedErrorLeaf,
  list: (item) => z.array(item),
};

/** The longest search text `media_find` accepts, in characters. */
export const maxFindTextLength = 200;

/**
 * A search text: at least one character that is not whitespace, published as a
 * pattern so a caller sees the rule, and searched for with its surrounding
 * whitespace removed. Text that is only whitespace names nothing to search for,
 * and sending it upstream would turn a caller's mistake into a failure of the
 * source.
 */
export const findInputSchema = objectInput(
  z.strictObject({
    text: z
      .string()
      .min(1)
      .max(maxFindTextLength)
      .regex(/\S/u)
      .transform((text) => text.trim()),
    kind: titleKindSchema.optional(),
  }),
);

export const monitoringChoices = ["all", "future"] as const;

export type MonitoringChoice = (typeof monitoringChoices)[number];

/**
 * The forms an input accepts for each kind, keyed by kind so a kind declared
 * later fails to compile in every such table until its forms are written, and a
 * kind can never be published in an input's `kind` while no form accepts it.
 */
export type KindVariants = Readonly<Record<TitleKind, readonly [z.ZodObject, ...z.ZodObject[]]>>;

/** Every form a kind table holds, in {@link titleKinds} order, as the tuple a union takes. */
export function variantsOf<TTable extends KindVariants>(
  table: TTable,
): [TTable[TitleKind][number], ...TTable[TitleKind][number][]] {
  return titleKinds.flatMap((kind) => table[kind]) as [
    TTable[TitleKind][number],
    ...TTable[TitleKind][number][],
  ];
}

export const addVariants = {
  movie: [
    z.strictObject({
      kind: z.literal("movie"),
      id: kindProfiles.movie.identity.input.schema,
      resolution: resolutionSchema.optional(),
    }),
  ],
  series: [
    z.strictObject({
      kind: z.literal("series"),
      id: kindProfiles.series.identity.input.schema,
      resolution: resolutionSchema.optional(),
      episodes: z.enum(monitoringChoices).default("all"),
    }),
  ],
  artist: [
    z.strictObject({
      kind: z.literal("artist"),
      id: kindProfiles.artist.identity.input.schema,
      albums: z.enum(monitoringChoices).default("all"),
    }),
  ],
  album: [
    z.strictObject({ kind: z.literal("album"), id: kindProfiles.album.identity.input.schema }),
  ],
} as const satisfies KindVariants;

/**
 * What a call whose id does not fit its declared kind is told about the id, in
 * place of the union's own wording, which names no kind and at worst says only
 * that the input is invalid. Never the value itself.
 */
function idRefusal(input: unknown): Refusal | undefined {
  if (!isRecord(input)) return undefined;
  const kind = titleKindSchema.safeParse(input.kind);
  if (!kind.success) return undefined;
  const { schema, form, example } = kindProfiles[kind.data].identity.input;
  if (schema.safeParse(input.id).success) return undefined;
  return {
    message: `kind=${kind.data} needs id (${form})`,
    corrected: { ...input, id: example },
  };
}

// Each line states one complete input. Keep that instruction short in the
// five tools that publish it alongside their kind-specific id forms.
const forms = {
  header: "Supply one complete form. Do not combine forms.",
  describeTypes: true,
  refusal: idRefusal,
};

export const addInputSchema = variantUnion(
  z.discriminatedUnion("kind", variantsOf(addVariants)),
  forms,
);

/** A validated `media_add` input: one kind's form, with its own options. */
export type AddInput = z.output<typeof addInputSchema>;

function foundTitleShape<TError extends z.ZodType, TKind extends z.ZodType>(
  leaves: Leaves<TError, TKind>,
) {
  return z.strictObject({
    kind: leaves.kind,
    id: leaves.id,
    title: leaves.text,
    year: leaves.positive.optional(),
    in_library: z.boolean(),
  });
}

export type FoundTitle = z.infer<
  ReturnType<typeof foundTitleShape<typeof mediaErrorSchema, typeof titleKindSchema>>
>;

function findResultShape<TError extends z.ZodType, TKind extends z.ZodType>(
  leaves: Leaves<TError, TKind>,
) {
  return z.strictObject({
    titles: z.array(foundTitleShape(leaves)),
    unavailable: z.array(z.strictObject({ kind: leaves.kind, error: leaves.error })),
    warnings: z.array(leaves.text),
    errors: z.array(leaves.error),
  });
}

export const addOutcomes = ["added", "already_in_library"] as const;

export type AddOutcome = (typeof addOutcomes)[number];

function addResultShape<TError extends z.ZodType, TKind extends z.ZodType>(
  leaves: Leaves<TError, TKind>,
) {
  return z.strictObject({
    kind: leaves.kind.optional(),
    id: leaves.id.optional(),
    title: leaves.text.optional(),
    outcome: z.enum(addOutcomes).optional(),
    resolution: resolutionSchema.optional(),
    warnings: z.array(leaves.text),
    errors: z.array(leaves.error),
  });
}

export const downloadStates = ["queued", "downloading", "waiting", "importing", "stuck"] as const;

export type DownloadState = (typeof downloadStates)[number];

export const remedies = ["replace", "import", "none"] as const;

export type Remedy = (typeof remedies)[number];

/** Each kind validates its own form of id, even on tools with no other options. */
function titleForms<T extends z.core.$ZodLooseShape>(extra: T) {
  return titleKinds.map((kind) =>
    z.strictObject({
      kind: z.literal(kind),
      id: kindProfiles[kind].identity.input.schema,
      ...extra,
    }),
  );
}

export const statusVariants = [z.strictObject({}), ...titleForms({})] as const;
export const statusInputSchema = variantUnion(z.union(statusVariants), forms);

/** One download, named by the title it is for rather than by any of its rows. */
function downloadShape<TError extends z.ZodType, TKind extends z.ZodType>(
  leaves: Leaves<TError, TKind>,
) {
  return z.strictObject({
    kind: leaves.kind,
    id: leaves.id,
    title: leaves.text.optional(),
    episodes: leaves.text.optional(),
    state: z.enum(downloadStates),
    resolution: resolutionSchema.optional(),
    progress: leaves.progress.optional(),
    reason: leaves.text.optional(),
    remedy: z.enum(remedies).optional(),
  });
}

/** A title, or some of its episodes, beside the date something happened or is due. */
function datedShape<TError extends z.ZodType, TKind extends z.ZodType>(
  leaves: Leaves<TError, TKind>,
) {
  return z.strictObject({
    kind: leaves.kind,
    id: leaves.id,
    title: leaves.text.optional(),
    episodes: leaves.text.optional(),
    date: leaves.text,
  });
}

function statusResultShape<TError extends z.ZodType, TKind extends z.ZodType>(
  leaves: Leaves<TError, TKind>,
) {
  const list = <TItem extends z.ZodType>(item: TItem) => leaves.list(item).optional();
  return z.strictObject({
    kinds: z.array(leaves.kind).optional(),
    kind: leaves.kind.optional(),
    id: leaves.id.optional(),
    title: leaves.text.optional(),
    in_library: z.boolean().optional(),
    monitored: z.boolean().optional(),
    resolution: resolutionSchema.optional(),
    file_resolutions: z.array(resolutionSchema).optional(),
    have: leaves.count.optional(),
    missing: leaves.count.optional(),
    next_due: leaves.text.optional(),
    downloads: list(downloadShape(leaves)),
    downloads_total: leaves.count.optional(),
    imported: list(datedShape(leaves)),
    imported_total: leaves.count.optional(),
    upcoming: list(datedShape(leaves)),
    upcoming_total: leaves.count.optional(),
    warnings: z.array(leaves.text),
    errors: z.array(leaves.error),
  });
}

export type ReportedDownload = z.infer<
  ReturnType<typeof downloadShape<typeof mediaErrorSchema, typeof titleKindSchema>>
>;
export type DatedTitle = z.infer<
  ReturnType<typeof datedShape<typeof mediaErrorSchema, typeof titleKindSchema>>
>;

export const fixVariants = titleForms({});
export const fixInputSchema = variantUnion(z.union(fixVariants), forms);

export const fixActions = ["replaced", "import_started", "none"] as const;

export type FixAction = (typeof fixActions)[number];

function fixedDownloadShape<TError extends z.ZodType, TKind extends z.ZodType>(
  leaves: Leaves<TError, TKind>,
) {
  return z.strictObject({
    title: leaves.text.optional(),
    episodes: leaves.text.optional(),
    action: z.enum(fixActions),
    reason: leaves.text.optional(),
  });
}

export type FixedDownload = z.infer<
  ReturnType<typeof fixedDownloadShape<typeof mediaErrorSchema, typeof titleKindSchema>>
>;

function fixResultShape<TError extends z.ZodType, TKind extends z.ZodType>(
  leaves: Leaves<TError, TKind>,
) {
  return z.strictObject({
    kind: leaves.kind.optional(),
    id: leaves.id.optional(),
    title: leaves.text.optional(),
    downloads: leaves.list(fixedDownloadShape(leaves)).optional(),
    remaining: leaves.count.optional(),
    warnings: z.array(leaves.text),
    errors: z.array(leaves.error),
  });
}

/** Only a series can be narrowed to a season or an episode. */
export const searchAgainVariants = {
  movie: [
    z.strictObject({ kind: z.literal("movie"), id: kindProfiles.movie.identity.input.schema }),
  ],
  series: [
    z.strictObject({
      kind: z.literal("series"),
      id: kindProfiles.series.identity.input.schema,
      season: seasonSchema.optional(),
    }),
    z.strictObject({
      kind: z.literal("series"),
      id: kindProfiles.series.identity.input.schema,
      season: seasonSchema,
      episode: episodeSchema,
    }),
  ],
  artist: [
    z.strictObject({ kind: z.literal("artist"), id: kindProfiles.artist.identity.input.schema }),
  ],
  album: [
    z.strictObject({ kind: z.literal("album"), id: kindProfiles.album.identity.input.schema }),
  ],
} as const satisfies KindVariants;

export const searchAgainInputSchema = variantUnion(z.union(variantsOf(searchAgainVariants)), forms);

/** A validated `media_search_again` input: one kind's form, with its own scope. */
export type SearchAgainInput = z.output<typeof searchAgainInputSchema>;

function searchAgainResultShape<TError extends z.ZodType, TKind extends z.ZodType>(
  leaves: Leaves<TError, TKind>,
) {
  return z.strictObject({
    kind: leaves.kind.optional(),
    id: leaves.id.optional(),
    title: leaves.text.optional(),
    season: leaves.season.optional(),
    episode: leaves.episode.optional(),
    searched: leaves.count.optional(),
    warnings: z.array(leaves.text),
    errors: z.array(leaves.error),
  });
}

export const removeVariants = titleForms({ delete_files: z.boolean().default(false) });
export const removeInputSchema = variantUnion(z.union(removeVariants), forms);

export const removeOutcomes = ["removed", "not_in_library"] as const;

export type RemoveOutcome = (typeof removeOutcomes)[number];

function removeResultShape<TError extends z.ZodType, TKind extends z.ZodType>(
  leaves: Leaves<TError, TKind>,
) {
  return z.strictObject({
    kind: leaves.kind.optional(),
    id: leaves.id.optional(),
    title: leaves.text.optional(),
    outcome: z.enum(removeOutcomes).optional(),
    files_deleted: z.boolean().optional(),
    warnings: z.array(leaves.text),
    errors: z.array(leaves.error),
  });
}

export const findOutputSchema = findResultShape(exactLeaves);
export const findPublishedOutputSchema = findResultShape(publishedLeaves);
export const addOutputSchema = addResultShape(exactLeaves);
export const addPublishedOutputSchema = addResultShape(publishedLeaves);

export type FindResult = z.infer<typeof findOutputSchema>;
export type AddResult = z.infer<typeof addOutputSchema>;

export const statusOutputSchema = statusResultShape(exactLeaves);
export const statusPublishedOutputSchema = statusResultShape(publishedLeaves);
export const fixOutputSchema = fixResultShape(exactLeaves);
export const fixPublishedOutputSchema = fixResultShape(publishedLeaves);
export const searchAgainOutputSchema = searchAgainResultShape(exactLeaves);
export const searchAgainPublishedOutputSchema = searchAgainResultShape(publishedLeaves);
export const removeOutputSchema = removeResultShape(exactLeaves);
export const removePublishedOutputSchema = removeResultShape(publishedLeaves);

export type StatusResult = z.infer<typeof statusOutputSchema>;
export type FixResult = z.infer<typeof fixOutputSchema>;
export type SearchAgainResult = z.infer<typeof searchAgainOutputSchema>;
export type RemoveResult = z.infer<typeof removeOutputSchema>;
