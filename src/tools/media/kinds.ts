import { z } from "zod";
import type { SearchStartRequest } from "../../adapters/acquisition/requests.js";
import type { HistoryRecord, QueueItem } from "../../adapters/activity/model.js";
import {
  type ConfigurationRecord,
  type LookupCandidate,
  lookupApplications,
  lookupProfiles,
  recordApplications,
} from "../../adapters/library/changes.js";
import { lidarrEmptyMetadataProfile } from "../../adapters/library/lidarr.js";
import { deleteTrackFiles, readAlbumTrackFiles } from "../../adapters/library/lidarr-writes.js";
import type {
  CalendarEvent,
  LookupResult,
  MediaApplication,
  MediaItem,
  MediaLookupKind,
  MediaRecordKind,
} from "../../adapters/library/model.js";
import {
  albumTitle,
  type LibraryTitle,
  metadataIdOf,
  readAlbumTitles,
  readArtistIncludingMerged,
  readEpisodeFileResolutions,
  readEpisodeStates,
  readOverviewAlbums,
  readRecordTitleByExternalId,
  readRecordTitleById,
  readRecordTitles,
  readTrackStates,
} from "../../adapters/library/titles.js";
import {
  episodesOf,
  isTitleRecordKind,
  levelOf,
  type MediaApplicationProfile,
  mediaApplicationProfiles,
  type TitleRecordKind,
  titleRecordOf,
} from "../../adapters/media-application.js";
import { mediaApplicationIds } from "../../applications.js";
import {
  kindSettings,
  type MediaDefaultSetting,
  type TitleKind,
  titleKinds,
} from "../../config/media-kinds.js";
import type { UpstreamClient } from "../../http/client.js";
import { UpstreamError } from "../../http/errors.js";
import type { MonitorSelection, NewItemMonitorSelection } from "../schemas/library.js";
import { profileResolution, type QualityAxis } from "./resolution.js";
import type { AddInput, SearchAgainInput } from "./schemas.js";
import { episodesLabel, type NumberedPart, passed, type TitleId, type TitleUnit } from "./units.js";

export { type TitleKind, titleKinds } from "../../config/media-kinds.js";

/**
 * The kinds of title the `media` toolset talks about, and everything the kind
 * decides.
 *
 * A caller never names an application: the kind selects it. Every decision a
 * `media` tool makes about a title — which application, record, and lookup
 * serve it, what it is counted and searched by, how a download's parts are
 * labelled, how an add monitors it, which dates it is due on, and the words a
 * result uses for it — is read from the kind's one profile here, never from
 * which application answered. A kind declared in `src/config/media-kinds.ts`
 * fails to compile here until it is described, and is then served by its own
 * description or not at all.
 *
 * Several kinds may share an application. A queue row names only the
 * application, so the one table that runs the other way, {@link downloadKindFor},
 * says which kind an application's downloads are reported as.
 */

/** A TMDB id for a movie, a TVDB id for a series. */
export const titleIdSchema = z.number().int().min(1);

/**
 * A MusicBrainz id for an artist or an album: a UUID, in the lower case every
 * match of it uses.
 */
export const musicBrainzIdSchema = z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);

/** The id as a caller writes it, which every `media` input publishes as a plain string. */
export interface KindIdInput<TId extends TitleId = TitleId> {
  /** Parses every accepted form to the id {@link KindIdentity.schema} admits. */
  readonly schema: z.ZodType<TId>;
  /** The form this kind needs, in the words the listing and a refusal share. */
  readonly form: string;
  /** A made-up id in that form, which stands in for a refused one while the rest is checked. */
  readonly example: TId;
}

/**
 * An integer id, or the same digits as a string. Only the string is published:
 * a host that constrains a call to the published schema then has one type to
 * write for every kind, while a caller that sends the integer a result carries
 * is still accepted. Only the canonical spelling is, so one title has one
 * string, and both forms parse to the same number.
 */
const digitsForm = "digits, no leading zero";
const titleIdInput: KindIdInput<number> = {
  form: digitsForm,
  example: 1,
  schema: z
    .union([
      titleIdSchema,
      z
        .string()
        .regex(/^[1-9][0-9]*$/u)
        .transform(Number)
        .pipe(titleIdSchema),
    ])
    .meta({ type: "string", description: digitsForm, anyOf: undefined }),
};

/** Validated as strictly as ever; the pattern is stated by the form instead of published. */
const musicBrainzForm = "lowercase MusicBrainz UUID";
const musicBrainzIdInput: KindIdInput<string> = {
  form: musicBrainzForm,
  example: "00000000-0000-4000-8000-000000000000",
  schema: musicBrainzIdSchema.meta({ description: musicBrainzForm, pattern: undefined }),
};

/** How a title of a kind is identified by its metadata source. */
export interface KindIdentity<TId extends TitleId = TitleId> {
  /** The leaf an id read from upstream is validated with, in its one internal form. */
  readonly schema: z.ZodType<TId>;
  /** What a caller's id is validated with. */
  readonly input: KindIdInput<TId>;
  /**
   * What to call that id where a search by it finds a title the library holds
   * without the metadata source; absent where no such search is offered.
   */
  readonly searchableAs?: string;
  /**
   * The metadata identifier a lookup result carries, in the form every match
   * of it uses. The lookup route and the term that asks for one identifier are
   * the lookup's own, in the application's profile.
   */
  of(result: LookupResult): TId | undefined;
  /** How a result names a lookup result, as upstream text: an album names its artist too. */
  titleOf(result: LookupResult): string;
  /** The same, for the candidate an add re-reads from the lookup. */
  titleOfCandidate(candidate: LookupCandidate): string;
}

/** How a kind's titles are read from the library, and which of them it holds. */
export interface KindLibrary<TId extends TitleId = TitleId> {
  /** On recheck, a record still listed under its previous local id is not gone, whatever metadata id it names. */
  read(client: UpstreamClient, id: TId, previousId: number): Promise<LibraryTitle | undefined>;
  /** The record a title of this kind is filed as, held or not, by its metadata identifier. */
  read(client: UpstreamClient, id: TId): Promise<LibraryTitle | undefined>;
  /** The library id named by queue and history activity of this kind. */
  activityId(row: QueueItem | HistoryRecord): number | undefined;
  /** The records the overview can verify for that activity and the calendar. */
  readByIds(client: UpstreamClient, ids: readonly number[]): Promise<readonly LibraryTitle[]>;
  /** A calendar entry can carry further evidence of the record it names. */
  matchesEntry?(media: MediaItem, title: LibraryTitle): boolean;
  /** An optional lookup that accepts merged ids for status and search only. */
  readIncludingMerged?(client: UpstreamClient, id: TId): Promise<LibraryTitle | undefined>;
  /**
   * Whether a record is in the library: a movie, a series, or an artist when
   * the application holds it, and an album when it holds it monitored.
   */
  held(title: LibraryTitle): boolean;
  /** Effective monitoring, which can depend on a parent even for a held record. */
  monitored(title: LibraryTitle): boolean | undefined;
  /** Of the records some lookup results already are, by library identifier, those it holds. */
  heldOf(client: UpstreamClient, ids: readonly number[]): Promise<ReadonlySet<number>>;
  /**
   * Of some lookup results the lookup did not mark as library records, by
   * metadata identifier, those the library holds: for a kind whose lookup
   * marks a record only under the spelling of its id it was asked with, or
   * only under the title it now names. Absent where the lookup's mark decides.
   */
  heldUnmarked?(client: UpstreamClient, ids: readonly TId[]): Promise<ReadonlySet<TId>>;
}

/** What a title of a kind is counted, searched, and claimed by. */
export interface KindUnits {
  /** The library record one unit is: the movie itself, an episode or an album. */
  readonly kind: MediaRecordKind;
  /** The units of a title, from its library record: a movie reads nothing more. */
  read(client: UpstreamClient, title: LibraryTitle): Promise<readonly TitleUnit[]>;
  /**
   * Whether the library has a file for each unit of the record with this
   * library identifier — or, for a kind that imports by track, for each of
   * these tracks — read from the records themselves; absent where the record
   * does not say.
   */
  fileStates(
    client: UpstreamClient,
    mediaId: number,
    unitIds: readonly number[],
  ): Promise<ReadonlyMap<number, boolean | undefined>>;
  /** The vertical resolution of every file the title holds, where the file names one. */
  fileResolutions(client: UpstreamClient, title: LibraryTitle): Promise<readonly number[]>;
  /** The unit one queue row is for, where it names one. */
  ofRow(row: QueueItem): number | undefined;
  /**
   * The targets an import needs a file check for, given the tracks or episodes
   * its files are approved for. A movie is its own target.
   */
  ofImport(mediaId: number, unitIds: readonly number[]): readonly number[];
  /** The claim key of one unit an import is for, which keeps two imports out of it. */
  claimKey(unitId: number): string;
  /** The search that asks for exactly these units, and nothing else. */
  search(unitIds: readonly number[]): SearchStartRequest;
}

/** How a download's parts, or a calendar entry's, are named in a result's `episodes`. */
export interface KindLabel {
  /** The part a calendar entry is for, where it names one. */
  ofEntry(media: MediaItem): NumberedPart | undefined;
  render(parts: readonly NumberedPart[]): string | undefined;
}

/** The part of a title a `media_search_again` result repeats back, as the call named it. */
export interface ScopeFields {
  readonly season?: number | undefined;
  readonly episode?: number | undefined;
}

/** A scope as the units it selects. */
export interface UnitScope {
  /** What the result repeats of the scope the call asked for; nothing for a whole title. */
  readonly fields: ScopeFields;
  /** Whether it narrows the title at all, so selecting nothing is worth a warning. */
  readonly narrowed: boolean;
  /** Whether it names one unit explicitly, which is searched for monitored or not. */
  readonly named: boolean;
  includes(unit: TitleUnit): boolean;
}

/**
 * The queue rows of a title: those its application files under one title
 * record, and of them the title's own.
 */
export interface QueueScope {
  /** The title record the queue files the rows under. */
  readonly mediaId: number;
  /** Whether a row filed under that record is this title's. */
  includes(row: QueueItem): boolean;
  /** A download may name a title of its own, below the one the caller asked for. */
  readonly reportAs?: TitleKind;
  /** Re-read the record being fixed after reserving it, including its membership. */
  readTarget?(client: UpstreamClient, unitId: number): Promise<LibraryTitle | undefined>;
}

/** The monitoring an add sends: of the title's records, and of what its source reports later. */
export interface AddMonitoring {
  readonly monitor: MonitorSelection;
  /** Absent where the application offers no such choice. */
  readonly monitorNewItems?: NewItemMonitorSelection | undefined;
}

/**
 * How a new title of a kind is created: as a title record of its own, or as
 * the record its application adds on its own below a title record, which is
 * created with it where the library does not hold it.
 */
export type KindAddShape =
  | { readonly as: "title"; readonly record: TitleRecordKind }
  | { readonly as: "child"; readonly record: MediaRecordKind; readonly parent: TitleRecordKind };

/**
 * How a title of a kind leaves the library: its record is deleted, or, for a
 * record its application would re-create, it stops being monitored.
 */
export type KindRemoval =
  | { readonly as: "delete"; readonly files: "before_answer" | "after_answer" }
  | {
      readonly as: "unmonitor";
      readonly parent: TitleRecordKind;
      files(
        client: UpstreamClient,
        id: number,
        artistId: number,
      ): ReturnType<typeof readAlbumTrackFiles>;
      deleteFiles(client: UpstreamClient, ids: readonly number[]): Promise<void>;
      local(client: UpstreamClient, id: number): Promise<LibraryTitle | undefined>;
    };

export interface KindProfile<TId extends TitleId = TitleId> {
  readonly application: MediaApplication;
  /** The lookup that answers for this kind's metadata identifier. */
  readonly lookup: MediaLookupKind;
  /**
   * The library record a title of this kind becomes: a title record, or the
   * record its application adds on its own below one.
   */
  readonly record: MediaRecordKind;
  readonly identity: KindIdentity<TId>;
  readonly library: KindLibrary<TId>;
  readonly units: KindUnits;
  /**
   * The queue rows of a title of this kind, or `undefined` for a record that
   * names no title record to read them under. Absent for a kind whose rows are every row
   * filed under its own record, wherever it owns its application's downloads.
   */
  readonly queueScope?: ((title: LibraryTitle) => QueueScope | undefined) | undefined;
  /** Absent for a kind whose downloads and calendar entries carry no label. */
  readonly label?: KindLabel | undefined;
  /** How a validated `media_search_again` input of this kind narrows its title. */
  scope(request: SearchAgainInput): UnitScope;
  /** How a one-line summary names the scope a result repeats; empty for a whole title. */
  describeScope(fields: ScopeFields): string;
  /** The upstream monitoring a validated `media_add` input of this kind sends. */
  addOptions(request: AddInput): AddMonitoring;
  readonly add: KindAddShape;
  readonly removal: KindRemoval;
  /** The axis a quality profile is chosen on for this kind; absent for a kind with none. */
  readonly qualityAxis?: QualityAxis | undefined;
  /** The deployment-default settings a new title of this kind is added with. */
  readonly settings: readonly MediaDefaultSetting[];
  /**
   * Of an instance's metadata profiles, those a new title of this kind takes
   * when none is configured: the one there is is taken, and none or several
   * is the operator's to settle. Absent for a kind that names none.
   */
  metadataProfiles?(profiles: readonly ConfigurationRecord[]): readonly ConfigurationRecord[];
  /** The library record a calendar entry belongs to, by its library identifier. */
  recordOf(media: MediaItem): number | undefined;
  /** Every date a calendar entry may be due on. */
  dueDates(event: CalendarEvent): readonly (string | undefined)[];
  /** How a sentence names one title of this kind. */
  readonly singular: string;
  /** How a sentence names titles of this kind, in the plural. */
  readonly plural: string;
  /** The same, capitalized to open a sentence. */
  readonly pluralSentence: string;
}

/** A value from one application, narrowed to that application's own shape. */
type Served<TValue, TApplication extends MediaApplication> = Extract<
  TValue,
  { readonly application: TApplication }
>;

/** Whether a value came from the kind's own application, narrowing it to that shape. */
type ServedBy<TApplication extends MediaApplication> = <
  TValue extends { readonly application: MediaApplication },
>(
  value: TValue,
) => value is Served<TValue, TApplication>;

/** Whether a validated input is one of the kind's own forms, narrowing it to them. */
type OwnForm<TKind extends TitleKind> = <TValue extends { readonly kind: TitleKind }>(
  value: TValue,
) => value is Extract<TValue, { readonly kind: TKind }>;

/**
 * What a kind's description is written with: its application's guard and
 * profile, and the guard that reads a validated input as one of its own forms.
 */
interface KindContext<TKind extends TitleKind, TApplication extends MediaApplication> {
  readonly served: ServedBy<TApplication>;
  readonly own: OwnForm<TKind>;
  readonly profile: MediaApplicationProfile;
}

type KindDescription<TProfile extends KindProfile> = Omit<TProfile, "application" | "units"> & {
  readonly units: Omit<KindUnits, "claimKey">;
};

/**
 * Declares one kind served by one application.
 *
 * The description reads the application's own fields only through `served`,
 * which narrows a value to that application's shape and refuses one from any
 * other, so a kind never reads another application's values as its own; and it
 * reads a validated input's kind-specific options only through `own`, so a
 * tool hands every input to the kind whole and never looks for an option
 * itself. The claim key is derived from the application and the unit's record
 * kind, so it is written once for every kind.
 */
function declareKind<
  TProfile extends KindProfile,
  TKind extends TitleKind,
  TApplication extends MediaApplication,
>(
  kind: TKind,
  application: TApplication,
  describe: (context: KindContext<TKind, TApplication>) => KindDescription<TProfile>,
): TProfile {
  const served = <TValue extends { readonly application: MediaApplication }>(
    value: TValue,
  ): value is Served<TValue, TApplication> => value.application === application;
  const own = <TValue extends { readonly kind: TitleKind }>(
    value: TValue,
  ): value is Extract<TValue, { readonly kind: TKind }> => value.kind === kind;
  const description = describe({ served, own, profile: mediaApplicationProfiles[application] });
  return {
    ...description,
    application,
    units: {
      ...description.units,
      claimKey: (unitId: number) => `${application}\u0000${description.units.kind}:${unitId}`,
    },
  } as unknown as TProfile;
}

/** A movie or series has its own title record and a picture size. */
export type VideoKindProfile = KindProfile<number> & {
  readonly record: TitleRecordKind;
  readonly qualityAxis: QualityAxis;
};

/**
 * The library of a kind whose titles are title records: read from the whole
 * list on the record's own route, and held whenever the application holds the
 * record.
 */
function titleRecordLibrary<TId extends TitleId>(record: TitleRecordKind): KindLibrary<TId> {
  return {
    read: (client: UpstreamClient, id: TId, previousId?: number) =>
      readRecordTitleByExternalId(client, record, id, previousId),
    activityId: (row) => row.context.mediaId,
    readByIds: (client) => readRecordTitles(client, record),
    held: () => true,
    monitored: (title) => title.monitored,
    heldOf: async (_client, ids) => new Set(ids),
  };
}

/** The title a lookup result is, as it names itself. */
const ownTitle = (result: LookupResult) => result.title;

/** The title a lookup candidate is, as it names itself. */
const ownCandidateTitle = (candidate: LookupCandidate) => candidate.title;

/** The application's episodes, which a kind counted by episode cannot be served without. */
function requireEpisodes(profile: MediaApplicationProfile): MediaRecordKind {
  const episodes = episodesOf(profile);
  if (episodes === undefined) {
    throw new Error(`${profile.application} describes no episodes to count a title by`);
  }
  return episodes.kind;
}

/** A movie is its own unit. */
function movieUnit(title: LibraryTitle): TitleUnit {
  return {
    id: title.id,
    hasFile: title.hasFile,
    monitored: title.monitored === true,
    released: () => title.isAvailable === true,
    dates: title.releaseDates,
  };
}

/** A movie is a library record of its own, and is its own one unit. */
const movieRecord = "movie";

const movie: VideoKindProfile = declareKind("movie", "radarr", ({ served }) => ({
  lookup: "movie_lookup",
  record: movieRecord,
  identity: {
    schema: titleIdSchema,
    input: titleIdInput,
    of: (result) => (served(result) ? result.radarr.tmdbId : undefined),
    titleOf: ownTitle,
    titleOfCandidate: ownCandidateTitle,
  },
  library: titleRecordLibrary(movieRecord),
  units: {
    kind: movieRecord,
    read: async (_client, title) => [movieUnit(title)],
    fileStates: async (client, mediaId) => {
      const record = await readRecordTitleById(client, movieRecord, mediaId);
      return new Map(record === undefined ? [] : [[record.id, record.hasFile]]);
    },
    fileResolutions: async (_client, title) =>
      title.fileResolution === undefined ? [] : [title.fileResolution],
    ofRow: (row) => row.context.mediaId,
    ofImport: (mediaId) => [mediaId],
    search: (unitIds) => ({ target: "radarr_movie", movieIds: [...unitIds] }),
  },
  scope: () => ({ fields: {}, narrowed: false, named: false, includes: () => true }),
  describeScope: () => "",
  addOptions: () => ({ monitor: "all" }),
  add: { as: "title", record: movieRecord },
  removal: { as: "delete", files: "before_answer" },
  qualityAxis: profileResolution,
  settings: kindSettings.movie,
  // An entry is filed under a movie only when it names one; any other record
  // of the same application numbers something else.
  recordOf: (media) =>
    served(media) && media.ref.kind === movieRecord ? Number(media.ref.id) : undefined,
  // Radarr returns a movie when any of its release dates falls on the days it
  // was asked for, and anchors the entry to the earliest of those. The
  // overview's window starts now rather than at midnight, so an anchor earlier
  // the same day has passed while a later release is still to come: every
  // release date the movie carries is a candidate, not only the anchor.
  dueDates: (event) => {
    const media = event.media;
    return served(media) && media.radarr.kind === "movie"
      ? [
          event.start,
          media.radarr.releaseDates?.inCinemas,
          media.radarr.releaseDates?.physicalRelease,
          media.radarr.releaseDates?.digitalRelease,
        ]
      : [event.start];
  },
  singular: "movie",
  plural: "movies",
  pluralSentence: "Movies",
}));

const series: VideoKindProfile = declareKind("series", "sonarr", ({ served, own, profile }) => {
  /** A calendar entry's own episode, where it is one. */
  const episodeOf = (media: MediaItem) =>
    served(media) && media.sonarr.kind === "episode" ? media.sonarr : undefined;
  return {
    lookup: "series_lookup",
    record: "series",
    identity: {
      schema: titleIdSchema,
      input: titleIdInput,
      of: (result) => (served(result) ? result.sonarr.tvdbId : undefined),
      titleOf: ownTitle,
      titleOfCandidate: ownCandidateTitle,
    },
    library: titleRecordLibrary("series"),
    units: {
      kind: requireEpisodes(profile),
      read: async (client, title) =>
        (await readEpisodeStates(client, title.id)).map((episode) => ({
          id: episode.id,
          hasFile: episode.hasFile,
          monitored: title.monitored === true && episode.monitored === true,
          released: (now: number) => passed(episode.airDateUtc, now),
          dates: [episode.airDateUtc],
          part: { seasonNumber: episode.seasonNumber, episodeNumber: episode.episodeNumber },
        })),
      fileStates: async (client, mediaId) =>
        new Map(
          (await readEpisodeStates(client, mediaId)).map((episode) => [
            episode.id,
            episode.hasFile,
          ]),
        ),
      fileResolutions: (client, title) => readEpisodeFileResolutions(client, title.id),
      ofRow: (row) => (row.episode === undefined ? undefined : Number(row.episode.id)),
      ofImport: (_mediaId, episodeIds) => episodeIds,
      search: (unitIds) => ({ target: "sonarr_episode", episodeIds: [...unitIds] }),
    },
    label: {
      ofEntry: (media) => {
        const episode = episodeOf(media);
        return episode === undefined
          ? undefined
          : { seasonNumber: episode.seasonNumber, episodeNumber: episode.episodeNumber };
      },
      render: episodesLabel,
    },
    scope: (request) => {
      const { season, episode }: ScopeFields = own(request) ? request : {};
      return {
        fields: {
          ...(season === undefined ? {} : { season }),
          ...(episode === undefined ? {} : { episode }),
        },
        narrowed: season !== undefined || episode !== undefined,
        named: episode !== undefined,
        includes: (unit) =>
          (season === undefined || unit.part?.seasonNumber === season) &&
          (episode === undefined || unit.part?.episodeNumber === episode),
      };
    },
    describeScope: ({ season, episode }) =>
      season === undefined
        ? ""
        : ` season ${season}${episode === undefined ? "" : ` episode ${episode}`}`,
    // The form defaults the choice to every episode, so it is always stated.
    addOptions: (request) => ({ monitor: own(request) ? request.episodes : "all" }),
    add: { as: "title", record: "series" },
    removal: { as: "delete", files: "before_answer" },
    qualityAxis: profileResolution,
    settings: kindSettings.series,
    recordOf: (media) => episodeOf(media)?.seriesId,
    // An episode has one date.
    dueDates: (event) => [event.start],
    singular: "series",
    plural: "TV series",
    pluralSentence: "TV series",
  };
});

/** Missing monitoring is an unreadable answer, never a decision to stop looking. */
function musicMonitoring(
  title: LibraryTitle,
  operation: "artist" | "album",
  flag: boolean | undefined,
): boolean {
  if (typeof flag !== "boolean") {
    throw new UpstreamError("unexpected-response", { application: title.application, operation });
  }
  return flag;
}

/** An album is monitored only when it and its artist both are. */
function albumMonitored(album: LibraryTitle, artistMonitored: boolean): boolean {
  return musicMonitoring(album, "album", album.monitored) && artistMonitored;
}

/** One album as a unit: it has its file when every track of its selected release has one. */
function albumUnit(album: LibraryTitle, artistMonitored: boolean): TitleUnit {
  return {
    id: album.id,
    hasFile: album.hasFile,
    monitored: albumMonitored(album, artistMonitored),
    released: (now) => album.releaseDates.some((date) => passed(date, now)),
    dates: album.releaseDates,
  };
}

/** The album a queue row or a calendar entry is for, where it names one. */
function albumOf(ref: { readonly id: string } | undefined): number | undefined {
  const id = ref === undefined ? Number.NaN : Number(ref.id);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/** A MusicBrainz id a lookup result carries, in the form every match of it uses. */
function musicBrainzIdOf(value: string | undefined): string | undefined {
  const id = metadataIdOf(value);
  return typeof id === "string" ? id : undefined;
}

/**
 * What the music kinds share: the album is the unit both count and search by,
 * since it is what the application monitors, lists as wanted, searches for,
 * and queues; neither has a label or a quality axis. An import fills tracks,
 * so whether the library has their files is read from those tracks.
 */
function musicUnits(): Omit<KindUnits, "claimKey" | "read"> {
  return {
    kind: "album",
    fileStates: (client, _mediaId, trackIds) => readTrackStates(client, trackIds),
    fileResolutions: async () => [],
    ofRow: (row) => albumOf(row.album),
    ofImport: (_mediaId, trackIds) => trackIds,
    search: (unitIds) => ({ target: "lidarr_album", albumIds: [...unitIds] }),
  };
}

/** Every queue row filed under a title's own record. */
export const ownRows = (title: LibraryTitle): QueueScope => ({
  mediaId: title.id,
  includes: () => true,
});

/**
 * The album library. The application keeps an unmonitored record of every
 * album its metadata profile admits for an artist it holds, so holding a
 * record is not having the album; being after it is, and a record that does
 * not say whether it is monitored is an answer this server cannot read.
 */
function albumLibrary(): KindLibrary<string> {
  const held = (title: LibraryTitle) => musicMonitoring(title, "album", title.monitored);
  const read = async (client: UpstreamClient, id: string) =>
    (await readAlbumTitles(client, { foreignAlbumId: id }))[0];
  return {
    read,
    activityId: (row) => albumOf(row.album),
    readByIds: readOverviewAlbums,
    held,
    monitored: (title) =>
      albumMonitored(title, musicMonitoring(title, "album", title.parent?.monitored)),
    heldOf: async (client, ids) =>
      new Set(
        (await readAlbumTitles(client, { albumIds: ids })).filter(held).map((title) => title.id),
      ),
    heldUnmarked: async (client, ids) => {
      const found = await Promise.all(
        ids.map(async (id) => {
          const title = await read(client, id);
          return title !== undefined && held(title) ? [id] : [];
        }),
      );
      return new Set(found.flat());
    },
  };
}

/** A music kind narrows its title by nothing: an artist or an album is searched whole. */
const wholeTitle = (): UnitScope => ({
  fields: {},
  narrowed: false,
  named: false,
  includes: () => true,
});

const artist: KindProfile<string> = declareKind("artist", "lidarr", ({ served, profile, own }) => {
  const record = titleRecordOf[profile.application];
  return {
    lookup: "artist_lookup",
    record,
    identity: {
      schema: musicBrainzIdSchema,
      input: musicBrainzIdInput,
      searchableAs: "MusicBrainz id",
      of: (result) =>
        served(result) && result.lidarr.kind === "artist"
          ? musicBrainzIdOf(result.lidarr.musicBrainzId)
          : undefined,
      titleOf: ownTitle,
      titleOfCandidate: ownCandidateTitle,
    },
    library: {
      ...titleRecordLibrary(record),
      // Never infer absence from incomplete identity data. A delete must
      // map the requested metadata id to precisely one local record and back.
      read: async (client, id, previousId?: number) => {
        const titles = await readRecordTitles(client, record);
        const wanted = metadataIdOf(id);
        const matches = titles.filter((title) => title.externalId === wanted);
        const [match] = matches;
        if (
          titles.some((title) => title.externalId === undefined || title.id <= 0) ||
          matches.length > 1 ||
          titles.some((title) => title.id === previousId && title.externalId !== wanted) ||
          (match && titles.some((title) => title !== match && title.id === match.id))
        ) {
          throw new UpstreamError("unexpected-response", {
            application: profile.application,
            operation: record,
          });
        }
        return match;
      },
      readIncludingMerged: readArtistIncludingMerged,
      // Asked for by its id, bounded, as its lookup can leave it unmarked.
      heldUnmarked: async (client, ids) => {
        const findTitle = profile.findTitle;
        const found = await Promise.all(
          ids.map(async (id) =>
            findTitle !== undefined &&
            (await findTitle(client, profile.application, id)) !== undefined
              ? [id]
              : [],
          ),
        );
        return new Set(found.flat());
      },
    },
    units: {
      ...musicUnits(),
      read: async (client, title) => {
        const monitored = musicMonitoring(title, "artist", title.monitored);
        return (await readAlbumTitles(client, { artistId: title.id })).map((album) =>
          albumUnit(album, monitored),
        );
      },
    },
    queueScope: (title) => ({
      ...ownRows(title),
      reportAs: "album",
      readTarget: async (client, id) => {
        const [album] = await readAlbumTitles(client, { albumIds: [id] });
        return album?.parent?.id === title.id && album.parent.externalId === title.externalId
          ? album
          : undefined;
      },
    }),
    scope: wholeTitle,
    describeScope: () => "",
    addOptions: (request) =>
      own(request) && request.albums === "future"
        ? { monitor: "future", monitorNewItems: "new" }
        : { monitor: "all", monitorNewItems: "all" },
    add: { as: "title", record },
    removal: { as: "delete", files: profile.recordFileDeletion },
    settings: kindSettings.artist,
    // Any but the reserved empty one, which would hold none of its albums.
    metadataProfiles: (profiles) =>
      profiles.filter((profile) => profile.name !== lidarrEmptyMetadataProfile),
    // An artist falls due on its albums' release dates: an album's entry is
    // filed under the artist it names, at the release date it is anchored to.
    recordOf: (media) =>
      served(media) && media.lidarr.kind === "album" && media.lidarr.artistId > 0
        ? media.lidarr.artistId
        : undefined,
    dueDates: (event) => [event.start],
    singular: "artist",
    plural: "artists",
    pluralSentence: "Artists",
  };
});

const album: KindProfile<string> = declareKind("album", "lidarr", ({ served, profile }) => ({
  lookup: "album_lookup",
  record: "album",
  identity: {
    schema: musicBrainzIdSchema,
    input: musicBrainzIdInput,
    searchableAs: "MusicBrainz id",
    of: (result) =>
      served(result) && result.lidarr.kind === "album"
        ? musicBrainzIdOf(result.lidarr.musicBrainzId)
        : undefined,
    // Named with its artist, so two albums of one name can be told apart.
    titleOf: (result) =>
      served(result) && result.lidarr.kind === "album"
        ? (albumTitle(result.lidarr.artistName, result.title) ?? result.title)
        : result.title,
    titleOfCandidate: (candidate) => {
      const artist = candidate.resource.artist;
      const name =
        typeof artist === "object" && artist !== null && "artistName" in artist
          ? artist.artistName
          : undefined;
      return (
        albumTitle(typeof name === "string" ? name : undefined, candidate.title) ?? candidate.title
      );
    },
  },
  library: {
    ...albumLibrary(),
    matchesEntry: (media, title) =>
      served(media) &&
      media.lidarr.kind === "album" &&
      media.lidarr.artistId === title.parent?.id &&
      (media.lidarr.musicBrainzId === undefined ||
        musicBrainzIdOf(media.lidarr.musicBrainzId) === title.externalId),
  },
  units: {
    ...musicUnits(),
    read: async (_client, title) => [
      albumUnit(title, musicMonitoring(title, "album", title.parent?.monitored)),
    ],
  },
  // The queue files an album's rows under its artist.
  queueScope: (title) =>
    title.parent === undefined
      ? undefined
      : {
          mediaId: title.parent.id,
          includes: (row) => albumOf(row.album) === title.id,
          readTarget: async (client, id) => {
            const [current] = await readAlbumTitles(client, { albumIds: [id] });
            return current !== undefined &&
              current.externalId === title.externalId &&
              current.parent?.id === title.parent?.id
              ? current
              : undefined;
          },
        },
  scope: wholeTitle,
  describeScope: () => "",
  // The album alone, never the rest of its artist's discography.
  addOptions: () => ({ monitor: "all", monitorNewItems: "none" }),
  add: { as: "child", record: "album", parent: titleRecordOf[profile.application] },
  // Never a deletion of the album, which the application would re-create at
  // its artist's next refresh.
  removal: {
    as: "unmonitor",
    parent: titleRecordOf[profile.application],
    files: (client, id, artistId) => readAlbumTrackFiles(client, profile.application, id, artistId),
    deleteFiles: deleteTrackFiles,
    local: async (client, id) => (await readAlbumTitles(client, { albumIds: [id] }))[0],
  },
  settings: kindSettings.album,
  // The reserved empty one, as Lidarr's own client gives an artist an album
  // add creates: it holds the albums added to it and nothing else.
  metadataProfiles: (profiles) =>
    profiles.filter((profile) => profile.name === lidarrEmptyMetadataProfile),
  recordOf: (media) =>
    served(media) && media.ref.kind === "album" ? albumOf(media.ref) : undefined,
  // An album has one date, its release date, which its entry is anchored to.
  dueDates: (event) => [event.start],
  singular: "album",
  plural: "albums",
  pluralSentence: "Albums",
}));

/** Every kind must supply its own identity and behavior. */
export const kindProfiles = {
  movie,
  series,
  artist,
  album,
} as const satisfies Readonly<Record<TitleKind, KindProfile>>;

/** After validation, a dynamic kind and its id travel together through the tools. */
export function profileForKind(kind: TitleKind): KindProfile {
  return kindProfiles[kind];
}

/**
 * The kind each application's downloads are reported as.
 *
 * A queue row names only the application it came from, and a future
 * application may serve several kinds, so which kind its downloads belong to is
 * the toolset's own decision, stated per application. Keyed by the declared
 * media application set, so an application added to that set fails to compile
 * here until it is placed. `null` places an application no kind serves yet:
 * none of its downloads is reported as any kind's.
 */
export const downloadKindFor: Readonly<Record<MediaApplication, TitleKind | null>> = {
  sonarr: "series",
  radarr: "movie",
  lidarr: "album",
};

/**
 * The kind an application's downloads are reported as, for a download that is
 * one of a kind's. An application no kind serves has none, and no such
 * download can reach here.
 */
export function downloadKindOf(application: MediaApplication): TitleKind {
  const kind = downloadKindFor[application];
  if (kind === null) {
    throw new Error(`no kind serves the downloads of ${application}`);
  }
  return kind;
}

/**
 * Whether a title of this kind is the one its application's queue and history
 * rows are filed under. Only such a title is matched to those rows by its
 * library identifier: another kind's identifiers number a different record,
 * and the same number would name someone else's download or import.
 */
export function ownsDownloads(
  kind: TitleKind,
  table: Readonly<Record<MediaApplication, TitleKind | null>> = downloadKindFor,
): boolean {
  return table[kindProfiles[kind].application] === kind;
}

/**
 * The applications whose downloads are reported as a kind that application
 * does not serve, which would read one application's rows through another's
 * units. Empty unless the two tables above disagree; the module refuses to
 * load when it is not.
 */
export function misplacedDownloadKinds(
  table: Readonly<Record<MediaApplication, TitleKind | null>> = downloadKindFor,
): readonly MediaApplication[] {
  return mediaApplicationIds.filter((application) => {
    const kind = table[application];
    return kind !== null && kindProfiles[kind].application !== application;
  });
}

const misplaced = misplacedDownloadKinds();
if (misplaced.length > 0) {
  throw new Error(
    `downloads of ${misplaced.join(", ")} are reported as a kind another application serves`,
  );
}

/**
 * Whether a kind is created and leaves the library as its record allows: a
 * title record of its own is added as one and deleted, and a record below one
 * is added below its application's title record, as a level the application
 * describes, and is unmonitored rather than deleted, since the application
 * would create it again.
 */
function shapedAsItsRecord({ application, record, add, removal }: KindProfile): boolean {
  if (add.as === "title") {
    return isTitleRecordKind(record) && add.record === record && removal.as === "delete";
  }
  return (
    add.record === record &&
    add.parent === titleRecordOf[application] &&
    levelOf(mediaApplicationProfiles[application], record) !== undefined &&
    removal.as === "unmonitor" &&
    removal.parent === add.parent
  );
}

/**
 * The kinds whose record and add do not agree, whose
 * lookup answers for another record, or whose record or lookup another
 * application owns, which would read or create the wrong records or read one
 * application's records through another's routes. Empty unless a declaration
 * is wrong; the module refuses to load when it is not.
 */
export function kindsServedElsewhere(
  profiles: Readonly<Record<TitleKind, KindProfile>> = kindProfiles,
): readonly TitleKind[] {
  return titleKinds.filter((kind) => {
    const { application, record, lookup } = profiles[kind];
    return (
      !shapedAsItsRecord(profiles[kind]) ||
      lookupProfiles[lookup].record !== record ||
      recordApplications[record] !== application ||
      lookupApplications[lookup] !== application
    );
  });
}

const elsewhere = kindsServedElsewhere();
if (elsewhere.length > 0) {
  throw new Error(
    `${elsewhere.join(", ")} name a record that is no title's, or a record or lookup their own application does not own`,
  );
}
