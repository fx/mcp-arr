import { type MediaApplication, mediaApplicationIds } from "../applications.js";
import type { UpstreamBody, UpstreamClient, UpstreamQuery } from "../http/client.js";
import type { MonitorSelection } from "../tools/schemas/library.js";
import type { AddMediaRequest } from "./library/changes.js";
import type {
  CommandWorkflow,
  DeletionChoices,
  MoveRequest,
  RenameTarget,
} from "./library/files.js";
import type {
  CalendarEvent,
  LookupResult,
  MediaFileKind,
  MediaLookupKind,
  MediaRecordKind,
} from "./library/model.js";
import type { AdapterPage, PageWindow } from "./library/paging.js";
import * as radarr from "./library/radarr.js";
import type { LibraryRequestFor } from "./library/requests.js";
import * as sonarr from "./library/sonarr.js";

/**
 * What each media application does differently, stated once per application.
 *
 * The applications that own a media library answer the same questions with
 * different routes, field names, commands, and payload shapes. Every one of
 * those differences the arr layer acts on is described here, in one table keyed
 * by the declared media application set, so an application added to that set
 * fails to compile until it is described — rather than being routed down
 * another application's path by a two-way condition that still compiles.
 *
 * Outside this module, the library model, and the declaration itself, nothing
 * in the adapters or the `arr` tool handlers compares an application to a name;
 * `test/application-generality.test.ts` holds that. Where a value already
 * discriminated by application has to be narrowed to publish its own fields,
 * that is a `switch` whose default is {@link assertNever}.
 *
 * Where a difference is a payload shape rather than a name, the profile carries
 * the function that builds it, so no builder branches and the table stays
 * exhaustive.
 *
 * A library route each application's own read module already declares is
 * taken from that module's route table rather than written again, so each
 * route string exists once. The direction is deliberate: this module imports
 * the read modules for their readers, so a read module importing this one
 * back would be a cycle, and its route table would be read before it exists.
 */

/** The library record a row is filed under: a Sonarr series or a Radarr movie. */
export interface MediaRecordProfile {
  readonly kind: MediaRecordKind;
  /** The route the record lives on, and that a record is created on. */
  readonly route: string;
  /** The field that files a queue, history, blocklist, rename, or import row under it. */
  readonly field: "seriesId" | "movieId";
  /** The property an upstream row nests the record's own resource under. */
  readonly resource: "series" | "movie";
  /** The statistics field that counts the files the record holds. */
  readonly fileCount: "episodeFileCount" | "movieFileCount";
}

/** The record under the top-level one that a row may also name: a Sonarr episode. */
export interface MediaChildProfile {
  readonly kind: MediaRecordKind;
  /** The route the children are read on. */
  readonly route: string;
  /** The field that files a row under one child. */
  readonly field: "episodeId";
}

/** The file a record holds: a Sonarr episode file or a Radarr movie file. */
export interface MediaFileProfile {
  readonly kind: MediaFileKind;
  /** The route the files are read, edited, and deleted on. */
  readonly route: string;
  /** The field that names the file in a rename proposal or an import row. */
  readonly field: "episodeFileId" | "movieFileId";
}

/** How the application matches a title in its metadata source. */
export interface MediaLookupProfile {
  readonly kind: MediaLookupKind;
  readonly route: string;
  /** The search term that asks for exactly one metadata identifier. */
  readonly term: (metadataId: number) => string;
  /** The field a candidate or a library record carries that identifier in. */
  readonly metadataIdField: "tvdbId" | "tmdbId";
}

/**
 * How one application names the things the shared activity payloads have in
 * common: which record a row is filed under, the include flags its queue
 * endpoint accepts, and the route that answers one record's history.
 */
export interface MediaActivityProfile {
  readonly application: MediaApplication;
  readonly record: MediaRecordProfile;
  readonly child?: MediaChildProfile | undefined;
  /** Extra include flags the queue and queue-detail endpoints accept. */
  readonly queueInclude: UpstreamQuery;
  /** The route and parameter that answer one media record's history. */
  readonly history: { readonly route: string; readonly parameter: string };
  readonly detailParameter: string;
}

/** What a library title record itself reports, rather than its children. */
export interface MediaTitleProfile {
  /**
   * Where the record itself states whether it has a file, whether it is
   * available, and its file's quality: the property its one file is nested
   * under. A movie does; a series leaves all three to its episodes, and has
   * none.
   */
  readonly ownFile?: { readonly resource: "movieFile" } | undefined;
}

/** The library views whose reader differs by application. */
export interface MediaLibraryReaders {
  readonly calendar: (
    client: UpstreamClient,
    window: PageWindow,
    request: LibraryRequestFor<"calendar">,
  ) => Promise<AdapterPage<CalendarEvent>>;
  readonly lookup: (
    client: UpstreamClient,
    window: PageWindow,
    request: LibraryRequestFor<"lookup">,
  ) => Promise<AdapterPage<LookupResult>>;
}

export interface MediaApplicationProfile {
  readonly application: MediaApplication;
  /**
   * Every library record kind the application models — its top-level record,
   * and whatever it keeps under or beside it — with the route of the resource
   * one record of that kind lives in. A season lives in its series. Each kind
   * belongs to exactly one application, and the kind-to-application and
   * kind-to-route tables are derived from this.
   */
  readonly recordRoutes: Readonly<Partial<Record<MediaRecordKind, string>>>;
  readonly record: MediaRecordProfile;
  /** Absent for an application whose records have no children. */
  readonly child?: MediaChildProfile | undefined;
  readonly file: MediaFileProfile;
  readonly lookup: MediaLookupProfile;
  readonly title: MediaTitleProfile;
  readonly activity: MediaActivityProfile;
  readonly library: MediaLibraryReaders;
  /**
   * The upstream command each workflow may start, and nothing else.
   *
   * The command endpoint accepts any command an instance knows, so nothing but
   * this table decides which ones are reachable. A workflow names a normalized
   * intent and the table names the one command it may become — there is no
   * passthrough, no caller-supplied name, and no default.
   */
  readonly commands: Readonly<Record<CommandWorkflow, string>>;
  /**
   * The monitor selections the application actually models.
   *
   * Sonarr monitors a series at season granularity and names each of these
   * selections itself. Radarr has no equivalent: a movie is monitored or it is
   * not, so the selections that describe part of a series are refused rather
   * than quietly collapsed into "monitored", which would add a record under a
   * rule the caller did not ask for.
   */
  readonly monitorSelections: readonly MonitorSelection[];
  /** The `addOptions` an add payload carries. Search-on-add is never defaulted. */
  readonly addOptions: (request: AddMediaRequest) => UpstreamBody;
  /**
   * The query a record deletion is sent with. Both choices are always sent,
   * including when false, so the instance's own default never decides one.
   */
  readonly deletionQuery: (choices: DeletionChoices) => UpstreamQuery;
  /** The query a rename preview is read with. */
  readonly renameQuery: (target: RenameTarget) => UpstreamQuery;
  /** A bulk file command's payload: one parent record and the files under it. */
  readonly bulkFileBody: (parentId: number, fileIds: readonly number[]) => UpstreamBody;
  /** The move command's payload, for one record. */
  readonly moveBody: (request: MoveRequest) => UpstreamBody;
  /** The field a manual-import row names its record with. */
  readonly importRowRecord: (mediaId: number) => UpstreamBody;
}

const series = {
  kind: "series",
  route: sonarr.sonarrRoutes.series,
  field: "seriesId",
  resource: "series",
  fileCount: "episodeFileCount",
} as const satisfies MediaRecordProfile;

const episode: MediaChildProfile = {
  kind: "episode",
  route: sonarr.sonarrRoutes.episode,
  field: "episodeId",
};

const movie = {
  kind: "movie",
  route: radarr.radarrRoutes.movie,
  field: "movieId",
  resource: "movie",
  fileCount: "movieFileCount",
} as const satisfies MediaRecordProfile;

const sonarrProfile = {
  application: "sonarr",
  recordRoutes: { series: series.route, season: series.route, episode: episode.route },
  record: series,
  child: episode,
  file: { kind: "episode_file", route: sonarr.sonarrRoutes.episodeFile, field: "episodeFileId" },
  lookup: {
    kind: "series_lookup",
    route: sonarr.sonarrRoutes.seriesLookup,
    term: (metadataId) => `tvdb:${metadataId}`,
    metadataIdField: "tvdbId",
  },
  title: {},
  activity: {
    application: "sonarr",
    record: series,
    child: episode,
    queueInclude: { includeUnknownSeriesItems: true, includeSeries: true, includeEpisode: true },
    history: { route: "history/series", parameter: series.field },
    detailParameter: series.field,
  },
  library: {
    calendar: (client, window, request) => sonarr.listCalendar(client, window, request),
    lookup: (client, window, request) => sonarr.lookupSeries(client, window, request),
  },
  commands: { rename_files: "RenameFiles", move_record: "MoveSeries" },
  monitorSelections: ["none", "all", "future", "missing", "existing"],
  addOptions: (request) => ({
    monitor: request.monitor,
    searchForMissingEpisodes: request.searchOnAdd,
    searchForCutoffUnmetEpisodes: false,
  }),
  deletionQuery: (choices) => ({
    deleteFiles: choices.deleteFiles,
    addImportListExclusion: choices.addImportListExclusion,
  }),
  renameQuery: (target) => ({ seriesId: target.id, seasonNumber: target.seasonNumber }),
  bulkFileBody: (parentId, fileIds) => ({ seriesId: parentId, files: [...fileIds] }),
  moveBody: (request) => ({
    sourcePath: request.sourcePath,
    destinationPath: request.destinationPath,
    seriesId: request.recordId,
  }),
  importRowRecord: (mediaId) => ({ seriesId: mediaId }),
} satisfies MediaApplicationProfile;

const radarrProfile = {
  application: "radarr",
  recordRoutes: { movie: movie.route, collection: radarr.radarrRoutes.collection },
  record: movie,
  file: { kind: "movie_file", route: radarr.radarrRoutes.movieFile, field: "movieFileId" },
  lookup: {
    kind: "movie_lookup",
    route: radarr.radarrRoutes.movieLookup,
    term: (metadataId) => `tmdb:${metadataId}`,
    metadataIdField: "tmdbId",
  },
  title: { ownFile: { resource: "movieFile" } },
  activity: {
    application: "radarr",
    record: movie,
    queueInclude: { includeUnknownMovieItems: true, includeMovie: true },
    history: { route: "history/movie", parameter: movie.field },
    detailParameter: movie.field,
  },
  library: {
    calendar: (client, window, request) => radarr.listCalendar(client, window, request),
    lookup: (client, window, request) => radarr.lookupMovies(client, window, request),
  },
  commands: { rename_files: "RenameFiles", move_record: "MoveMovie" },
  monitorSelections: ["none", "all"],
  addOptions: (request) => ({
    monitor: request.monitor !== "none" ? "movieOnly" : "none",
    searchForMovie: request.searchOnAdd,
  }),
  deletionQuery: (choices) => ({
    deleteFiles: choices.deleteFiles,
    addImportExclusion: choices.addImportListExclusion,
  }),
  renameQuery: (target) => ({ movieId: target.id }),
  bulkFileBody: (parentId, fileIds) => ({ movieId: parentId, files: [...fileIds] }),
  moveBody: (request) => ({
    sourcePath: request.sourcePath,
    destinationPath: request.destinationPath,
    movieId: request.recordId,
  }),
  importRowRecord: (mediaId) => ({ movieId: mediaId }),
} satisfies MediaApplicationProfile;

/**
 * One profile per declared media application.
 *
 * Typed as a record over the declared set, so declaring a further application
 * fails to compile here until it is described.
 */
const profiles = {
  sonarr: sonarrProfile,
  radarr: radarrProfile,
} satisfies Record<MediaApplication, MediaApplicationProfile>;

export const mediaApplicationProfiles: Readonly<Record<MediaApplication, MediaApplicationProfile>> =
  profiles;

/** A profile as it is written, with the literal kinds it names. */
type WrittenProfile = (typeof profiles)[MediaApplication];

/**
 * The record kinds a title is: each application's own top-level record, the
 * one a title is added as, listed in its library, and removed as. A kind kept
 * under or beside it — a season, an episode, a collection — is not one, so it
 * cannot be read or created as a title.
 */
export type TitleRecordKind = WrittenProfile["record"]["kind"];

/** Each application's title record kind, read from its profile. */
export const titleRecordOf = Object.fromEntries(
  mediaApplicationIds.map((application) => [application, profiles[application].record.kind]),
) as Readonly<Record<MediaApplication, TitleRecordKind>>;

/** The same, as a list, in declared application order. */
export const titleRecordKinds: readonly TitleRecordKind[] = mediaApplicationIds.map(
  (application) => titleRecordOf[application],
);

/** Whether a record kind is a title's, read from the list above. */
export function isTitleRecordKind(kind: MediaRecordKind): kind is TitleRecordKind {
  return titleRecordKinds.some((member) => member === kind);
}

/**
 * Which application owns each kind, derived from the kinds the profiles name.
 *
 * Ownership is stated once, in the profiles; this only inverts it. A kind no
 * profile names fails to compile at the call, through the trailing parameter
 * that is required exactly when one is missing, and a kind two profiles name
 * fails when the module loads — either way before any request could be routed
 * to an application that does not model it.
 */
export function kindOwners<TKind extends string, TOwned extends TKind>(
  kinds: readonly TKind[],
  owned: (profile: WrittenProfile) => readonly TOwned[],
  ...unowned: [Exclude<TKind, TOwned>] extends [never] ? [] : [missing: Exclude<TKind, TOwned>]
): Readonly<Record<TKind, MediaApplication>> {
  void unowned;
  return Object.fromEntries(
    kinds.map((kind) => {
      const owners = mediaApplicationIds.filter((application) =>
        (owned(profiles[application]) as readonly TKind[]).includes(kind),
      );
      const [owner] = owners;
      if (owner === undefined || owners.length > 1) {
        throw new Error(`media kind ${kind} must belong to exactly one application`);
      }
      return [kind, owner];
    }),
  ) as Record<TKind, MediaApplication>;
}

/** The kinds one profile table names, with each profile's literal keys kept. */
type KindsOf<TTable> = TTable extends unknown ? keyof TTable & string : never;

/** The kinds a profile describes in a table keyed by kind, for {@link kindOwners}. */
export function kindsOf<TTable extends object>(table: TTable): readonly KindsOf<TTable>[] {
  return Object.keys(table) as KindsOf<TTable>[];
}

/**
 * One fact per kind, read from the profile of the application that owns it.
 *
 * The owners are what {@link kindOwners} derived from the same profiles, so a
 * fact missing for an owned kind is a profile that names a kind without
 * describing it, and fails when the module loads.
 */
export function kindFacts<TKind extends string, TFact>(
  owners: Readonly<Record<TKind, MediaApplication>>,
  read: (profile: MediaApplicationProfile, kind: TKind) => TFact | undefined,
): Readonly<Record<TKind, TFact>> {
  return Object.fromEntries(
    (Object.keys(owners) as TKind[]).map((kind) => {
      const fact = read(mediaApplicationProfiles[owners[kind]], kind);
      if (fact === undefined) {
        throw new Error(`media kind ${kind} is owned by a profile that does not describe it`);
      }
      return [kind, fact];
    }),
  ) as Record<TKind, TFact>;
}

/**
 * The application's episodes, where its records have children and those
 * children are episodes.
 *
 * Every read, association, and correction that speaks of episodes — an
 * upstream `episodeId`, `episodes`, or `episodeIds`, or a result published as
 * an episode — asks this rather than whether the records have children at all,
 * so an application whose children are something else is refused there exactly
 * as one with none is, instead of being sent or read as episodes.
 */
export function episodesOf(profile: {
  readonly child?: MediaChildProfile | undefined;
}): MediaChildProfile | undefined {
  return profile.child?.kind === "episode" ? profile.child : undefined;
}

/**
 * Whether the application keeps seasons: the part of a series a rename or a
 * search can be narrowed to.
 */
export function modelsSeasons(profile: MediaApplicationProfile): boolean {
  return profile.recordRoutes.season !== undefined;
}

/** One fact read from every profile, as a table over the declared set. */
export function perMediaApplication<TValue>(
  read: (profile: MediaApplicationProfile) => TValue,
): Readonly<Record<MediaApplication, TValue>> {
  return Object.fromEntries(
    mediaApplicationIds.map((application) => [
      application,
      read(mediaApplicationProfiles[application]),
    ]),
  ) as Record<MediaApplication, TValue>;
}

/**
 * The default of a `switch` that has a branch for every member of a union.
 *
 * Typed `never`, so a member added to the union and given no branch fails to
 * compile at the call. Reaching it at run time means a value arrived that its
 * own type says cannot exist.
 */
export function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${JSON.stringify(value)}`);
}
