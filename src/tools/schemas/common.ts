import { z } from "zod";
import { applicationIds, mediaApplicationIds } from "../../applications.js";
import { projectionSchema } from "./projection.js";

export const applicationIdSchema = z.enum(applicationIds);

/**
 * The applications that own a media library, derived from their one
 * declaration. Prowlarr has no library, activity queue, or media-file
 * contract, so variants that only make sense for a library instance narrow to
 * this set instead of relying on a runtime unsupported-capability error.
 */
export const mediaApplicationSchema = z.enum(mediaApplicationIds);

/**
 * Optional caller-supplied application filter. Omitting it targets every
 * application the requested operation declares support for; naming one that
 * does not support the operation yields an `unsupported_capability` outcome for
 * that application rather than a silently narrowed result.
 */
export const applicationFilterSchema = z
  .array(applicationIdSchema)
  .min(1)
  .max(applicationIds.length);

/**
 * Every mutation tool accepts both modes. The calling agent owns the
 * interaction strategy: plan performs non-mutating validation and returns the
 * predicted effects, apply performs the change. Plan is never treated as
 * authorization for a later apply.
 */
export const modeSchema = z.enum(["plan", "apply"]);

/**
 * Detail levels are a closed set so a caller cannot request an unbounded
 * payload. `summary` omits large nested upstream structures.
 */
export const detailLevelSchema = z.enum(["summary", "full"]);

/**
 * The detail level as the tool surface sees it, inferred from the schema so
 * the accepted set has one definition. The library adapters declare the same
 * pair for their own request model; this is the tool-layer name for it.
 */
export type DetailLevel = z.infer<typeof detailLevelSchema>;

export const defaultPageSize = 25;
export const maxPageSize = 100;

/**
 * The hard ceiling on how many references one bulk mutation may name. Bulk
 * mutations are not transactional, so the bound keeps a single call's
 * per-item outcome list reviewable.
 */
export const maxBulkItems = 50;

export const pageSizeSchema = z.int().min(1).max(maxPageSize).default(defaultPageSize);

/**
 * An opaque continuation token minted by a previous page of the same query.
 * It is process-local and carries no upstream URL, credential, or path.
 */
export const cursorSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[A-Za-z0-9_-]+$/u, "must be an opaque continuation token");

/**
 * Fields every bounded collection query shares. Spread into a variant rather
 * than nested so a caller supplies them alongside the variant's own filters.
 */
export const pageShape = {
  pageSize: pageSizeSchema,
  cursor: cursorSchema.optional(),
} as const;

export const continuationSchema = z.strictObject({
  pageSize: z.int().min(1).max(maxPageSize),
  returned: z.int().min(0),
  hasMore: z.boolean(),
  cursor: cursorSchema.optional(),
});

export type Continuation = z.infer<typeof continuationSchema>;

/**
 * The kinds of process-local reference the tool surface accepts. Every kind
 * has its own prefix so supplying a release reference where an import
 * candidate is required fails schema validation before any upstream request is
 * sent, and so a reference can never be confused for an upstream identifier, a
 * download URL, or a filesystem path.
 */
export const referenceKinds = [
  "media",
  "media_file",
  "queue",
  "release",
  "import_candidate",
  "history",
  "blocklist",
  "configuration",
  "plan",
  "apply",
  "job",
] as const;

export type ReferenceKind = (typeof referenceKinds)[number];

export const referencePrefixes: Readonly<Record<ReferenceKind, string>> = {
  media: "med",
  media_file: "mfl",
  queue: "que",
  release: "rel",
  import_candidate: "imp",
  history: "his",
  blocklist: "blk",
  configuration: "cfg",
  plan: "pln",
  apply: "apl",
  job: "job",
};

/**
 * The exact pattern a reference of this kind is published under.
 *
 * One definition, because the published pattern is read in both directions: the
 * schema below builds a reference from it, and the tool-documentation generator
 * reverses a pattern back to the kind it names in order to annotate a
 * reference-typed argument. A second copy of the string would let the two drift
 * apart silently — the reverse lookup would simply stop matching, and the
 * annotation it produces would vanish from the generated prose rather than
 * fail.
 */
export function referencePattern(kind: ReferenceKind): string {
  return `^${referencePrefixes[kind]}_[A-Za-z0-9_-]{8,64}$`;
}

export function referenceSchema(kind: ReferenceKind): z.ZodString {
  return z.string().regex(new RegExp(referencePattern(kind), "u"), `must be a ${kind} reference`);
}

export const mediaReferenceSchema = referenceSchema("media");
export const mediaFileReferenceSchema = referenceSchema("media_file");
export const queueReferenceSchema = referenceSchema("queue");
export const releaseReferenceSchema = referenceSchema("release");
export const importCandidateReferenceSchema = referenceSchema("import_candidate");
export const historyReferenceSchema = referenceSchema("history");
export const blocklistReferenceSchema = referenceSchema("blocklist");
export const configurationReferenceSchema = referenceSchema("configuration");
export const planReferenceSchema = referenceSchema("plan");
export const applyReferenceSchema = referenceSchema("apply");
export const jobReferenceSchema = referenceSchema("job");

/**
 * Every input property whose values are opaque references.
 *
 * The shared dispatcher resolves an input's references before it selects an
 * application, so it needs to know which properties hold one. It cannot infer
 * that from the value: a Prowlarr search term and a provider field value are
 * caller-authored text, and text that happens to look like a reference must
 * still be searched for rather than resolved. Listing the properties keeps that
 * distinction explicit, and a test derives the same list from the published
 * JSON Schemas so this cannot drift away from what the tools actually accept.
 */
export const referenceProperties = [
  "add",
  "album",
  "albums",
  "artist",
  "candidate",
  "candidates",
  "episode",
  "episodes",
  "files",
  "items",
  "job",
  "lookup",
  "media",
  "metadataProfile",
  "movie",
  "movies",
  "plan",
  "qualityProfile",
  "queue",
  "records",
  "releaseOf",
  "releases",
  "remove",
  "rootFolder",
  "series",
  "tags",
  "tracks",
] as const;

const referencePropertySet: ReadonlySet<string> = new Set(referenceProperties);

export function isReferenceProperty(name: string): boolean {
  return referencePropertySet.has(name);
}

/** An ISO-8601 calendar date, used for bounded date-window queries. */
export const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, "must be an ISO-8601 date");

/**
 * The widest calendar window one call may ask for.
 *
 * Neither application pages its calendar endpoint, so the width of the window
 * decides how much an instance is asked to assemble and send. A year covers
 * every scheduling question this view exists to answer, and reaching further is
 * a different query rather than a wider one.
 */
export const maxCalendarWindowDays = 366;

const dayMs = 86_400_000;

/**
 * Reads one calendar bound, refusing a date that does not exist.
 *
 * The date schema fixes only the shape, and `Date.parse` answers a day that is
 * shaped correctly but absent from its month by rolling it forward:
 * `2026-02-30` becomes `2026-03-02`, and `2027-02-29` becomes `2027-03-01`.
 * Accepting that would send the instance a different window than the caller
 * asked for and report nothing, which is worse than refusing the input — so the
 * parsed instant is formatted back and kept only when it is byte-identical to
 * what arrived. Every real date round-trips unchanged.
 */
function readCalendarBound(value: string): number | undefined {
  const parsed = Date.parse(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed)) {
    return undefined;
  }
  return new Date(parsed).toISOString().slice(0, 10) === value ? parsed : undefined;
}

/**
 * Whether a calendar window names two real dates, in order — what every reader
 * of the calendar view needs, whatever bound a tool puts on its width.
 */
export function isCalendarWindow(start: string, end: string): boolean {
  const from = readCalendarBound(start);
  const to = readCalendarBound(end);
  return from !== undefined && to !== undefined && from <= to;
}

/** Whether a calendar window names two real dates, in order, and is bounded. */
export function isUsableCalendarWindow(start: string, end: string): boolean {
  if (!isCalendarWindow(start, end)) {
    return false;
  }
  const from = Date.parse(`${start}T00:00:00Z`);
  const to = Date.parse(`${end}T00:00:00Z`);
  return to - from <= (maxCalendarWindowDays - 1) * dayMs;
}

/** What a caller is told when {@link isUsableCalendarWindow} refuses a window. */
export const calendarWindowMessage = `start and end must be real dates, in order, and cover at most ${maxCalendarWindowDays} days including both bounds`;

export const isoDateTimeSchema = z.iso.datetime();

/** A bounded free-text search term. Never a path, URL, or upstream route. */
export const searchTermSchema = z.string().min(1).max(200);

export function bulkReferences(schema: z.ZodString): z.ZodArray<z.ZodString> {
  return z.array(schema).min(1).max(maxBulkItems);
}

/**
 * Fields every bounded collection query shares. Every query is bounded by
 * default: omitting `pageSize` yields {@link defaultPageSize} rather than an
 * unbounded fetch, and `detail` defaults to the payload that omits large
 * nested upstream structures.
 *
 * `projection` is declared once here rather than on each of the five query
 * tools, which is what makes "a collection query accepts a projection" a
 * property of the shared shape: a query variant added to any of them gains it
 * without anyone remembering to, and no query can drift into offering a
 * differently bounded one. `detail` stays beside it as the coarser lever it
 * always was — it chooses among payloads the server decided are large, where a
 * projection names the fields the caller will actually read.
 */
export const queryBaseShape = {
  applications: applicationFilterSchema.optional(),
  detail: detailLevelSchema.default("summary"),
  ...pageShape,
  projection: projectionSchema.optional(),
} as const;

/** Fields every direct mutation intent shares. */
export const mutationBaseShape = {
  mode: modeSchema,
} as const;

/**
 * The alternative apply form: a plan reference instead of a restated intent.
 *
 * Apply mode accepts either a complete direct intent or a compatible plan
 * reference, so this is its own union member rather than an optional field
 * beside required intent fields — a `plan` that still required the intent
 * could never actually replace it. The mode is fixed to `apply` because
 * planning a plan reference has no meaning.
 */
export const planApplySchema = z.strictObject({
  mode: z.literal("apply"),
  plan: planReferenceSchema,
});
