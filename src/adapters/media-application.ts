import { type MediaApplication, mediaApplicationIds } from "../applications.js";
import type { UpstreamBody, UpstreamClient, UpstreamQuery } from "../http/client.js";
import type { MetadataFailure } from "../http/errors.js";
import type { MonitorSelection, NewItemMonitorSelection } from "../tools/schemas/library.js";
import type { AddMediaRequest, LookupCandidate, UpstreamResource } from "./library/changes.js";
import type {
  CommandWorkflow,
  DeletionChoices,
  MoveRequest,
  RenameTarget,
} from "./library/files.js";
import * as lidarr from "./library/lidarr.js";
import * as lidarrWrites from "./library/lidarr-writes.js";
import type {
  CalendarEvent,
  LookupResult,
  MediaFileKind,
  MediaLookupKind,
  MediaRecordKind,
  MetadataId,
} from "./library/model.js";
import type { AdapterPage, PageWindow } from "./library/paging.js";
import * as radarr from "./library/radarr.js";
import type { LibraryRequestFor } from "./library/requests.js";
import * as sonarr from "./library/sonarr.js";
import { UnservedOperationError } from "./unserved.js";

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

/**
 * The library record a row is filed under: a Sonarr series, a Radarr movie, or
 * a Lidarr artist.
 */
export interface MediaRecordProfile {
  readonly kind: MediaRecordKind;
  /** The route the record lives on, and that a record is created on. */
  readonly route: string;
  /** The field that files a queue, history, blocklist, rename, or import row under it. */
  readonly field: "seriesId" | "movieId" | "artistId";
  /** The property an upstream row nests the record's own resource under. */
  readonly resource: "series" | "movie" | "artist";
  /** The statistics field that counts the files the record holds. */
  readonly fileCount: "episodeFileCount" | "movieFileCount" | "trackFileCount";
}

/**
 * One level of record beneath the top-level one, which a row may also name: a
 * Sonarr episode, or a Lidarr album and the tracks beneath it.
 */
export interface MediaChildProfile {
  readonly kind: MediaRecordKind;
  /** The route the level's records are read on. */
  readonly route: string;
  /** The field that files a row under one record of this level. */
  readonly field: "episodeId" | "albumId" | "trackId";
}

/** The file a record holds: a Sonarr episode file, a Radarr movie file, or a Lidarr track file. */
export interface MediaFileProfile {
  readonly kind: MediaFileKind;
  /** The route the files are read, edited, and deleted on. */
  readonly route: string;
  /** Filter for a deletion's file read, or undefined for a single-resource GET. */
  readonly deletionIdQuery: "trackFileIds" | undefined;
  /** The field that names the file in a rename proposal or an import row. */
  readonly field: "episodeFileId" | "movieFileId" | "trackFileId";
  /**
   * The record a file hangs off for a bulk file operation, and the field the
   * file names it by: a Sonarr series, a Radarr movie, or a Lidarr album. A
   * selection spanning two of them is refused as a cross-parent combination.
   */
  readonly parent: {
    readonly kind: MediaRecordKind;
    readonly field: "seriesId" | "movieId" | "albumId";
  };
}

/** How the application matches a title of one record kind in its metadata source. */
export interface MediaLookupProfile {
  readonly kind: MediaLookupKind;
  /** The library record a candidate of this lookup is. */
  readonly record: MediaRecordKind;
  readonly route: string;
  /** The search term that asks for exactly one metadata identifier. */
  readonly term: (metadataId: MetadataId) => string;
  /**
   * The field a candidate or a library record carries that identifier in: an
   * integer TVDB or TMDB id, or a MusicBrainz id written as text.
   */
  readonly metadataIdField: "tvdbId" | "tmdbId" | "foreignArtistId" | "foreignAlbumId";
  /** The field a candidate names its title in. */
  readonly titleField: "title" | "artistName";
  /** The reader that answers a term with this lookup's candidates alone. */
  readonly read: MediaLibraryReaders["lookup"];
}

/**
 * The title an album add is filed under, as the precondition read found it: a
 * new artist, carried as the album lookup nests it, or one already in the
 * library, as its own record reads.
 */
export type ChildAddParent =
  | { readonly status: "new"; readonly resource: Readonly<Record<string, unknown>> }
  | { readonly status: "existing"; readonly resource: UpstreamResource };

/**
 * How a record below the title — a Lidarr album — is added on its own, with
 * its title nested in the request.
 */
export interface MediaChildAddProfile {
  /** The record kind created, whose route the add is sent to. */
  readonly kind: MediaRecordKind;
  /** The field of the lookup candidate that nests its title's resource. */
  readonly parentResource: "artist";
  /** The field of that nested resource that names the title in its metadata source. */
  readonly parentMetadataIdField: "foreignArtistId";
  /** The field a record of the added kind names itself in its metadata source by. */
  readonly metadataIdField: "foreignAlbumId";
  /** The record of the added kind the library holds under a metadata id, wherever it is filed. */
  readonly findHeld: (
    client: UpstreamClient,
    application: MediaApplication,
    metadataId: MetadataId,
  ) => Promise<UpstreamResource | undefined>;
  /** The records of the added kind the library holds under one title. */
  readonly readHeld: (
    client: UpstreamClient,
    application: MediaApplication,
    titleId: number,
  ) => Promise<readonly UpstreamResource[]>;
  readonly payload: (
    candidate: LookupCandidate,
    parent: ChildAddParent,
    request: AddMediaRequest,
  ) => UpstreamBody;
}

/**
 * How the monitoring of a level below the title is set: one request naming
 * every selected record of that level, rather than one record write each.
 */
export interface MediaChildMonitoringProfile {
  readonly kind: MediaRecordKind;
  /** The route the one request is sent to. */
  readonly route: string;
  readonly body: (ids: readonly number[], monitored: boolean) => UpstreamBody;
  /** Re-reads the named records, so each one's outcome is what it now holds. */
  readonly readBack: (
    client: UpstreamClient,
    application: MediaApplication,
    ids: readonly number[],
  ) => Promise<readonly UpstreamResource[]>;
}

/**
 * How a history read scoped to some of the application's records is sent.
 *
 * Sonarr and Radarr answer one record's history on a route of its own, and a
 * lower date bound on `history/since`; both are unpaged and are projected into
 * a page under the scan bound. Lidarr's equivalents are unpaged too, and its
 * `history/artist` answers every per-track event an artist ever had — while
 * its paged `history` route accepts the same filters. So a Lidarr read always
 * goes to the paged route with the query's page bound, naming every artist in
 * one request or one album, and a date window is applied to the page.
 */
export type MediaHistoryProfile =
  | {
      readonly paged: false;
      /** The unpaged route that answers one record's history. */
      readonly route: string;
      readonly parameter: string;
    }
  | {
      readonly paged: true;
      /** The paged route's parameter that names every record a query names. */
      readonly parameter: string;
      /** The paged route's parameter that names one record of the level below. */
      readonly childParameter: string;
    };

/**
 * How the application names the download protocol of a queue, blocklist, or
 * history row.
 *
 * Sonarr and Radarr write the normalized words themselves. Lidarr writes the
 * class name of the protocol, and a plug-in adds protocols of its own under
 * names no table can list, so its words are mapped and anything else is
 * reported as `unknown` rather than refused, guessed, or echoed.
 */
export type MediaProtocolWords = Readonly<Record<string, "usenet" | "torrent">> | undefined;

/**
 * A protocol word in the server's words, from one already through a sanitizer:
 * passed through where the application writes the normalized words itself,
 * and otherwise mapped, with any word the profile does not list — a plug-in's
 * protocol — reported as `unknown`, never refused, guessed at, or echoed.
 */
export function protocolOf(
  words: MediaProtocolWords,
  label: string | undefined,
): string | undefined {
  if (words === undefined || label === undefined) {
    return label;
  }
  return Object.hasOwn(words, label) ? words[label] : "unknown";
}

/**
 * How one application names the things the shared activity payloads have in
 * common: which record a row is filed under, the include flags its queue
 * endpoint accepts, and the routes that answer one record's history and one
 * row's detail.
 */
export interface MediaActivityProfile {
  readonly application: MediaApplication;
  readonly record: MediaRecordProfile;
  /** The levels beneath the record, outermost first. */
  readonly children: readonly MediaChildProfile[];
  /** Extra include flags the queue and queue-detail endpoints accept. */
  readonly queueInclude: UpstreamQuery;
  readonly history: MediaHistoryProfile;
  /** The `queue/details` parameter that scopes a focused read to one record. */
  readonly detailParameter: string;
  /**
   * Where a focused read finds a row that names no record. Sonarr and Radarr
   * answer an unscoped `queue/details` with the queue, searched under the scan
   * bound; Lidarr's unscoped `queue/details` is not read at all, and the row is
   * found on the paged `queue`, which carries rows of unknown artists.
   */
  readonly unscopedDetail: "queue_details" | "paged_queue";
  /** Whether a blocklist read may be filtered by media record; Lidarr's route offers none. */
  readonly blocklistMediaFilter: boolean;
  readonly protocols: MediaProtocolWords;
  /**
   * What a plan to resolve a queue row is established against.
   *
   * Lidarr lists one queue row per album of a download, and deleting one row
   * acts on the whole download — every album it covers, whatever artist each
   * names. So a Lidarr plan reads its selected rows and their downloads from
   * one read of the whole queue, sent with `include` alone: rows of unknown
   * records, and none of the nested records a plan does not use. Sonarr and
   * Radarr plans are established from the selected row, as they were specified.
   *
   * Marking a Lidarr grab failed acts on its whole download too, so its plan
   * reads the download's grabs, filtered by the history event type numbered
   * `grabbedEventType`.
   */
  readonly downloadScope:
    | { readonly kind: "row" }
    | {
        readonly kind: "download";
        readonly include: UpstreamQuery;
        readonly grabbedEventType: number;
      };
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
  /** The levels beneath the record, outermost first; empty where it has none. */
  readonly children: readonly MediaChildProfile[];
  readonly file: MediaFileProfile;
  /** Every lookup the application answers, one per record kind a candidate can be. */
  readonly lookups: readonly MediaLookupProfile[];
  readonly title: MediaTitleProfile;
  readonly activity: MediaActivityProfile;
  readonly library: MediaLibraryReaders;
  /**
   * The upstream command each workflow may start, and nothing else.
   *
   * The command endpoint accepts any command an instance knows, so nothing but
   * this table decides which ones are reachable. A workflow names a normalized
   * intent and the table names the one command it may become — there is no
   * passthrough, no caller-supplied name, and no default. `null` where the
   * application is not yet served by any workflow that starts one.
   */
  readonly commands: Readonly<Record<CommandWorkflow, string>> | null;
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
  /**
   * Whether a title monitors what its metadata source reports for it later,
   * and how; empty where the application offers no such choice, so naming one
   * is refused.
   */
  readonly newItemMonitorSelections: readonly NewItemMonitorSelection[];
  /**
   * Whether a title carries a metadata profile, which then every add has to
   * name and an edit may change.
   */
  readonly metadataProfiles: boolean;
  /**
   * Whether a root folder is matched and sent by its path even where it also
   * carries a display name. Lidarr's root folders are named for display, and
   * a record points at the path.
   */
  readonly rootFoldersByPath: boolean;
  /**
   * What the application's missing and cutoff-unmet searches can be asked to
   * cover: Sonarr and Radarr accept a monitored filter and otherwise search at
   * their own default wanted scope, while Lidarr's commands search monitored
   * albums of monitored artists only, whatever they are sent — so a request to
   * search past that is refused rather than sent and silently narrowed.
   */
  readonly wantedSearch: "filterable" | "monitored_only";
  /** The `addOptions` an add payload carries. Search-on-add is never defaulted. */
  readonly addOptions: (request: AddMediaRequest) => UpstreamBody;
  /**
   * The title the library holds under a metadata id, read bounded, where an add
   * has to ask the library itself whether a title exists; `undefined` where the
   * lookup's own existing-record marker decides.
   */
  readonly findTitle:
    | ((
        client: UpstreamClient,
        application: MediaApplication,
        metadataId: MetadataId,
      ) => Promise<UpstreamResource | undefined>)
    | undefined;
  /** How a record below the title is added on its own, where one can be. */
  readonly childAdd: MediaChildAddProfile | undefined;
  /** Whether an add re-reads the title from the metadata service, and fails when that does. */
  readonly addRefetchesMetadata: boolean;
  /**
   * Whether an add whose monitor selection is `none` creates the title
   * unmonitored whatever else it asks, which its plan then says.
   */
  readonly noneMonitorsNothing: boolean;
  /** How the monitoring of a level below the title is set, where it is set in bulk. */
  readonly childMonitoring: MediaChildMonitoringProfile | undefined;
  /**
   * Whether an added title keeps the actions its add asked for on its own
   * record until the application has applied them, after its first scan.
   *
   * Lidarr does, as `addOptions`, and applying them overwrites the monitoring
   * of the title's albums: an album add, a monitoring change, or a record write
   * made in between is undone or re-armed after it reported success. So those
   * writes read the title first and are refused while the options are still
   * there, and every add, which decides whether the title exists, runs under
   * one claim per title.
   */
  readonly pendingAddOptions: boolean;
  /** Whether writing a title's record queues the application's move job, whatever changed. */
  readonly recordWriteQueuesMove: boolean;
  /**
   * Whether deleting a record deletes its files before the application
   * answers, or only after, on a background task whose failure is only logged.
   * Only the first lets a successful deletion confirm the files are gone.
   */
  readonly recordFileDeletion: "before_answer" | "after_answer";
  /**
   * Whether a deletion that takes files observes where they are: the record's
   * path, and a track file's own. Lidarr's do; Sonarr's and Radarr's plans
   * keep the fingerprint they always had.
   */
  readonly deletionObservesPath: boolean;
  /**
   * Whether a rename preview's paths are disclosed and fingerprinted exactly as
   * written, a trailing space included. Lidarr's are; Sonarr's and Radarr's keep
   * the trimmed paths they always had.
   */
  readonly renamePathsAsWritten: boolean;
  /**
   * The query a record deletion is sent with. Both choices are always sent,
   * including when false, so the instance's own default never decides one.
   */
  readonly deletionQuery: (choices: DeletionChoices) => UpstreamQuery;
  /** The query a rename preview is read with. */
  readonly renameQuery: (target: RenameTarget) => UpstreamQuery;
  /** A bulk file command's payload: one title record and the files under it. */
  readonly bulkFileBody: (parentId: number, fileIds: readonly number[]) => UpstreamBody;
  /** The move command's payload, for one record. */
  readonly moveBody: (request: MoveRequest) => UpstreamBody;
  /**
   * What a manual import is validated and executed by: each file on its own,
   * or each album as a whole. Lidarr's reprocessing and import command both
   * group the files they are sent by album and judge each group as one, so a
   * Lidarr import is planned, validated, and sent an album at a time.
   */
  readonly importUnit: "file" | "album";
  /**
   * The fields a manual-import row — a reprocess element and a command file
   * alike — names its mapping with.
   */
  readonly importRowRecord: (mapping: ImportRowMapping) => UpstreamBody;
  /**
   * The flags every manual-import row is sent with, whatever its mapping
   * names — a row that names no record carries them too.
   */
  readonly importRowFlags: UpstreamBody;
  /** The flags a manual-import scan is sent with beyond the scan's own target. */
  readonly importScanQuery: UpstreamQuery;
  /** The `ManualImport` command's body around the files it carries. */
  readonly importCommand: (files: readonly UpstreamBody[], importMode: string) => UpstreamBody;
  /**
   * The answer that means the application's metadata service failed, rather
   * than the instance, the request, or something in front of it.
   */
  readonly metadataFailure: MetadataFailure;
  /**
   * The title lookup the application answers from its own library for a title
   * it holds, before it asks its metadata service, so it works while that
   * service is failing. `undefined` where every title lookup asks it first.
   */
  readonly libraryLookup: LibraryLookup | undefined;
}

/** A title lookup that needs no metadata service, as a hint names it. */
export interface LibraryLookup {
  /** The application, as a sentence names it. */
  readonly applicationName: string;
  /** The identifier it takes, such as a TVDB id. */
  readonly idName: string;
  /** The search term that asks for one identifier. */
  readonly term: string;
}

/** What one manual-import row maps its file to. */
export interface ImportRowMapping {
  /** The series, movie, or artist. */
  readonly mediaId: number;
  readonly albumId?: number | undefined;
  readonly releaseId?: number | undefined;
  readonly trackIds?: readonly number[] | undefined;
}

/**
 * The one command a manual import submits, written once: no published input
 * and no field of any reference can reach the name an instance is asked to run.
 */
export const manualImportCommandName = "ManualImport";

/** The command body Sonarr and Radarr import with: the name, the mode, the files. */
function fileImportCommand(files: readonly UpstreamBody[], importMode: string): UpstreamBody {
  return { name: manualImportCommandName, importMode, files: [...files] };
}

function notServed(application: MediaApplication, operation: string): never {
  throw new UnservedOperationError(application, operation);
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

const seriesLookup: MediaLookupProfile = {
  kind: "series_lookup",
  record: "series",
  route: sonarr.sonarrRoutes.seriesLookup,
  term: (metadataId) => `tvdb:${metadataId}`,
  metadataIdField: "tvdbId",
  titleField: "title",
  read: (client, window, request) => sonarr.lookupSeries(client, window, request),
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
  children: [episode],
  file: {
    kind: "episode_file",
    route: sonarr.sonarrRoutes.episodeFile,
    deletionIdQuery: undefined,
    field: "episodeFileId",
    parent: { kind: series.kind, field: series.field },
  },
  lookups: [seriesLookup],
  title: {},
  activity: {
    application: "sonarr",
    record: series,
    children: [episode],
    queueInclude: { includeUnknownSeriesItems: true, includeSeries: true, includeEpisode: true },
    history: { paged: false, route: "history/series", parameter: series.field },
    detailParameter: series.field,
    unscopedDetail: "queue_details",
    blocklistMediaFilter: true,
    protocols: undefined,
    downloadScope: { kind: "row" },
  },
  library: {
    calendar: (client, window, request) => sonarr.listCalendar(client, window, request),
    lookup: seriesLookup.read,
  },
  commands: { rename_files: "RenameFiles", move_record: "MoveSeries" },
  monitorSelections: ["none", "all", "future", "missing", "existing"],
  newItemMonitorSelections: [],
  metadataProfiles: false,
  rootFoldersByPath: false,
  wantedSearch: "filterable",
  addOptions: (request) => ({
    monitor: request.monitor,
    searchForMissingEpisodes: request.searchOnAdd,
    searchForCutoffUnmetEpisodes: false,
  }),
  findTitle: undefined,
  childAdd: undefined,
  addRefetchesMetadata: false,
  noneMonitorsNothing: false,
  childMonitoring: undefined,
  pendingAddOptions: false,
  recordWriteQueuesMove: false,
  // `SeriesService.DeleteSeries` publishes `SeriesDeletedEvent` and answers;
  // `MediaFileDeletionService` deletes the folder in its asynchronous handler.
  recordFileDeletion: "after_answer",
  deletionObservesPath: false,
  renamePathsAsWritten: false,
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
  importUnit: "file",
  importRowRecord: (mapping) => ({ seriesId: mapping.mediaId }),
  importRowFlags: {},
  importScanQuery: {},
  importCommand: fileImportCommand,
  // Sonarr 4.0.19.2979's `SkyHookProxy` raises a failure of a title search, by
  // name or by id, as a `SkyHookException`, a client exception of status 503
  // that the API's error pipeline answers with `{ message, description }`:
  //   "Search for '…' failed. Unable to communicate with SkyHook. …"
  //   "Search for '…' failed. Invalid response received from SkyHook. …"
  // The quoted term is the caller's and can name the service itself, so each
  // phrase starts at the quote that closes it.
  metadataFailure: {
    status: 503,
    messagePhrases: [
      "' failed. Unable to communicate with SkyHook.",
      "' failed. Invalid response received from SkyHook.",
    ],
  },
  // A `tvdb:` search returns a series the library holds before it asks the service.
  libraryLookup: { applicationName: "Sonarr", idName: "TVDB id", term: "tvdb:<id>" },
} satisfies MediaApplicationProfile;

const movieLookup: MediaLookupProfile = {
  kind: "movie_lookup",
  record: "movie",
  route: radarr.radarrRoutes.movieLookup,
  term: (metadataId) => `tmdb:${metadataId}`,
  metadataIdField: "tmdbId",
  titleField: "title",
  read: (client, window, request) => radarr.lookupMovies(client, window, request),
};

const radarrProfile = {
  application: "radarr",
  recordRoutes: { movie: movie.route, collection: radarr.radarrRoutes.collection },
  record: movie,
  children: [],
  file: {
    kind: "movie_file",
    route: radarr.radarrRoutes.movieFile,
    deletionIdQuery: undefined,
    field: "movieFileId",
    parent: { kind: movie.kind, field: movie.field },
  },
  lookups: [movieLookup],
  title: { ownFile: { resource: "movieFile" } },
  activity: {
    application: "radarr",
    record: movie,
    children: [],
    queueInclude: { includeUnknownMovieItems: true, includeMovie: true },
    history: { paged: false, route: "history/movie", parameter: movie.field },
    detailParameter: movie.field,
    unscopedDetail: "queue_details",
    blocklistMediaFilter: true,
    protocols: undefined,
    downloadScope: { kind: "row" },
  },
  library: {
    calendar: (client, window, request) => radarr.listCalendar(client, window, request),
    lookup: movieLookup.read,
  },
  commands: { rename_files: "RenameFiles", move_record: "MoveMovie" },
  monitorSelections: ["none", "all"],
  newItemMonitorSelections: [],
  metadataProfiles: false,
  rootFoldersByPath: false,
  wantedSearch: "filterable",
  addOptions: (request) => ({
    monitor: request.monitor !== "none" ? "movieOnly" : "none",
    searchForMovie: request.searchOnAdd,
  }),
  findTitle: undefined,
  childAdd: undefined,
  addRefetchesMetadata: false,
  noneMonitorsNothing: false,
  childMonitoring: undefined,
  pendingAddOptions: false,
  recordWriteQueuesMove: false,
  recordFileDeletion: "before_answer",
  deletionObservesPath: false,
  renamePathsAsWritten: false,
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
  importUnit: "file",
  importRowRecord: (mapping) => ({ movieId: mapping.mediaId }),
  importRowFlags: {},
  importScanQuery: {},
  importCommand: fileImportCommand,
  // Radarr 6.3.0.10514 raises it as Sonarr does, under its own service's name:
  //   "Search for '…' failed. Unable to communicate with RadarrAPI. …"
  //   "Search for '…' failed. Invalid response received from RadarrAPI. …"
  metadataFailure: {
    status: 503,
    messagePhrases: [
      "' failed. Unable to communicate with RadarrAPI.",
      "' failed. Invalid response received from RadarrAPI.",
    ],
  },
  // It asks the service first for a `tmdb:` or `imdb:` id too.
  libraryLookup: undefined,
} satisfies MediaApplicationProfile;

const artist = {
  kind: "artist",
  route: lidarr.lidarrRoutes.artist,
  field: "artistId",
  resource: "artist",
  fileCount: "trackFileCount",
} as const satisfies MediaRecordProfile;

/** The level monitoring, wanted state, and acquisition live at. */
const album: MediaChildProfile = {
  kind: "album",
  route: lidarr.lidarrRoutes.album,
  field: "albumId",
};

/** Read-only detail of an album's selected release. */
const track: MediaChildProfile = {
  kind: "track",
  route: lidarr.lidarrRoutes.track,
  field: "trackId",
};

const artistLookup: MediaLookupProfile = {
  kind: "artist_lookup",
  record: "artist",
  route: lidarr.lidarrRoutes.artistLookup,
  term: lidarr.lidarrLookupTerm,
  metadataIdField: "foreignArtistId",
  titleField: "artistName",
  read: (client, window, request) => lidarr.lookupArtists(client, window, request),
};

const albumLookup: MediaLookupProfile = {
  kind: "album_lookup",
  record: "album",
  route: lidarr.lidarrRoutes.albumLookup,
  term: lidarr.lidarrLookupTerm,
  metadataIdField: "foreignAlbumId",
  titleField: "title",
  read: (client, window, request) => lidarr.lookupAlbums(client, window, request),
};

/**
 * Lidarr 3.1.6.5079.
 *
 * A move, the one write this profile still has no builder for, states that it
 * is not served rather than borrowing another application's shape: the change
 * that extends it to Lidarr replaces that entry.
 */
const lidarrProfile = {
  application: "lidarr",
  recordRoutes: { artist: artist.route, album: album.route, track: track.route },
  record: artist,
  children: [album, track],
  file: {
    kind: "track_file",
    route: lidarr.lidarrRoutes.trackFile,
    deletionIdQuery: "trackFileIds",
    field: "trackFileId",
    parent: { kind: album.kind, field: "albumId" },
  },
  lookups: [artistLookup, albumLookup],
  title: {},
  activity: {
    application: "lidarr",
    record: artist,
    children: [album, track],
    queueInclude: { includeUnknownArtistItems: true, includeArtist: true, includeAlbum: true },
    history: { paged: true, parameter: "artistIds", childParameter: album.field },
    detailParameter: artist.field,
    unscopedDetail: "paged_queue",
    blocklistMediaFilter: false,
    // The two built-in `IDownloadProtocol` classes, serialized by class name.
    protocols: { UsenetDownloadProtocol: "usenet", TorrentDownloadProtocol: "torrent" },
    // `EntityHistoryEventType.Grabbed` is 1.
    downloadScope: {
      kind: "download",
      include: { includeUnknownArtistItems: true },
      grabbedEventType: 1,
    },
  },
  library: {
    calendar: (client, window, request) => lidarr.listCalendar(client, window, request),
    lookup: (client, window, request) => lidarr.lookupMusic(client, window, request),
  },
  commands: { rename_files: "RenameFiles", move_record: "MoveArtist" },
  monitorSelections: ["none", "all", "future", "missing", "existing", "latest", "first"],
  newItemMonitorSelections: ["all", "none", "new"],
  metadataProfiles: true,
  rootFoldersByPath: true,
  // `AlbumSearchService` filters both commands to monitored albums of monitored
  // artists in Lidarr 3.1.6.5079 and reads no filter from the command body.
  wantedSearch: "monitored_only",
  // An artist add. `AddArtistService` creates the artist unmonitored whenever
  // `monitor` is `none`, whatever `monitored` says, and an empty
  // `albumsToMonitor` leaves the album selection to `monitor`.
  addOptions: (request) => ({
    monitor: request.monitor,
    albumsToMonitor: [],
    monitored: request.monitor !== "none",
    searchForMissingAlbums: request.searchOnAdd,
  }),
  findTitle: (client, application, metadataId) =>
    lidarrWrites.findArtist(client, application, metadataId),
  childAdd: {
    kind: album.kind,
    parentResource: "artist",
    parentMetadataIdField: "foreignArtistId",
    metadataIdField: "foreignAlbumId",
    findHeld: (client, application, metadataId) =>
      lidarrWrites.findAlbum(client, application, metadataId),
    readHeld: (client, application, titleId) =>
      lidarrWrites.readArtistAlbums(client, application, titleId),
    payload: (candidate, parent, request) =>
      lidarrWrites.albumAddPayload(candidate, parent, request),
  },
  // `AddArtistService` and `AddAlbumService` re-read what they add from the
  // metadata service, and the add fails when it does.
  addRefetchesMetadata: true,
  noneMonitorsNothing: true,
  childMonitoring: {
    kind: album.kind,
    route: lidarrWrites.lidarrWriteRoutes.albumMonitor,
    body: (ids, monitored) => ({ albumIds: [...ids], monitored }),
    readBack: (client, application, ids) => lidarrWrites.readAlbums(client, application, ids),
  },
  pendingAddOptions: true,
  // `ArtistController.UpdateArtist` pushes a `MoveArtistCommand` on every
  // update, carrying the request's `moveFiles`, which this server never sets.
  recordWriteQueuesMove: true,
  // `DeleteArtist` and `DeleteAlbum` publish an event and answer;
  // `MediaFileDeletionService` deletes the files in its asynchronous handlers.
  recordFileDeletion: "after_answer",
  deletionObservesPath: true,
  renamePathsAsWritten: true,
  deletionQuery: (choices) => ({
    deleteFiles: choices.deleteFiles,
    addImportListExclusion: choices.addImportListExclusion,
  }),
  renameQuery: (target) => ({ artistId: target.id, albumId: target.childId }),
  bulkFileBody: (parentId, fileIds) => ({ artistId: parentId, files: [...fileIds] }),
  // A move is not served: `MoveArtistService` moves the folder and re-points
  // the track files but never saves the artist's own new path.
  moveBody: () => notServed("lidarr", "moving a title"),
  importUnit: "album",
  importRowRecord: (mapping) => ({
    artistId: mapping.mediaId,
    ...(mapping.albumId === undefined ? {} : { albumId: mapping.albumId }),
    ...(mapping.releaseId === undefined ? {} : { albumReleaseId: mapping.releaseId }),
    trackIds: [...(mapping.trackIds ?? [])],
  }),
  // Every Lidarr row is sent with the three flags its resource defaults
  // otherwise, whatever its mapping names. `replaceExistingFiles` true would
  // make the reprocess drop the album's tracks already in the library from
  // matching and make a command delete every existing file of the album; it is
  // never sent. `disableReleaseSwitching` true would permanently pin the album
  // to the imported release; it is never sent either. `additionalFile` marks a
  // row Lidarr itself added as library context, which no row this server sends
  // is.
  importRowFlags: {
    replaceExistingFiles: false,
    disableReleaseSwitching: false,
    additionalFile: false,
  },
  // `replaceExistingFiles` defaults to true on Lidarr's scan, which both
  // leaves the album's tracks already in the library out of matching and,
  // carried into a command, deletes every existing file of the album. It is
  // never left to that default.
  importScanQuery: { replaceExistingFiles: false },
  // The command's own replace flag, never left to a default: true would
  // delete every existing file of each album the command imports.
  importCommand: (files, importMode) => ({
    name: manualImportCommandName,
    importMode,
    replaceExistingFiles: false,
    files: [...files],
  }),
  // Lidarr 3.1.6.5079's `SkyHookProxy` raises every metadata-service failure as
  // a `SkyHookException`, a client exception of status 503 that the API's
  // error pipeline answers with `{ message, description }`. Every message it
  // raises names the service:
  //   "Unable to communicate with LidarrAPI. Service temporarily unavailable (503)."
  //   "Search for '…' failed. Unable to communicate with LidarrAPI. …"
  //   "Search for '…' failed. Invalid response received from LidarrAPI. …"
  //   "Search for '…' failed. LidarrAPI Temporarily Unavailable (503)"
  //   "Search by fingerprint failed. Unable to communicate with LidarrAPI. …"
  //   "Search by fingerprint failed. Invalid response received from LidarrAPI."
  //   "Search by fingerprint failed. LidarrAPI Temporarily Unavailable (503)"
  metadataFailure: { status: 503, messagePhrases: ["LidarrAPI"] },
  libraryLookup: { applicationName: "Lidarr", idName: "MusicBrainz id", term: "lidarr:<id>" },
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
  lidarr: lidarrProfile,
} satisfies Record<MediaApplication, MediaApplicationProfile>;

export const mediaApplicationProfiles: Readonly<Record<MediaApplication, MediaApplicationProfile>> =
  profiles;

/** A profile as it is written, with the literal kinds it names. */
type WrittenProfile = (typeof profiles)[MediaApplication];

/**
 * The record kinds a title is: each application's own top-level record, the
 * one a title is added as, listed in its library, and removed as. A kind kept
 * under or beside it — a season, an episode, an album, a track, a collection —
 * is not one, so it cannot be read or created as a title, and no read of the
 * whole collection can be sent for it.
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
 * The unpaged route that answers one record's history, for a read that re-reads
 * one record through it. An application whose history is read on the paged
 * route alone has none, and no operation that re-reads that way serves it yet.
 */
export function recordHistoryRoute(profile: MediaActivityProfile): {
  readonly route: string;
  readonly parameter: string;
} {
  if (profile.history.paged) {
    throw new UnservedOperationError(profile.application, "re-reading one record's history");
  }
  return profile.history;
}

/** The level of one kind beneath the application's record, where it has one. */
export function levelOf(
  profile: { readonly children: readonly MediaChildProfile[] },
  kind: MediaRecordKind,
): MediaChildProfile | undefined {
  return profile.children.find((level) => level.kind === kind);
}

/**
 * The lookup a candidate for one record kind is found by, where the
 * application answers one.
 */
export function lookupOf(
  profile: MediaApplicationProfile,
  record: MediaRecordKind,
): MediaLookupProfile | undefined {
  return profile.lookups.find((lookup) => lookup.record === record);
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
  readonly children: readonly MediaChildProfile[];
}): MediaChildProfile | undefined {
  return levelOf(profile, "episode");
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
