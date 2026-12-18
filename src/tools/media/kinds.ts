import { z } from "zod";
import type { SearchStartRequest } from "../../adapters/acquisition/requests.js";
import type { QueueItem } from "../../adapters/activity/model.js";
import { lookupApplications, recordApplications } from "../../adapters/library/changes.js";
import type {
  CalendarEvent,
  LookupResult,
  MediaApplication,
  MediaItem,
  MediaLookupKind,
  MediaRecordKind,
} from "../../adapters/library/model.js";
import {
  type LibraryTitle,
  readEpisodeFileResolutions,
  readEpisodeStates,
  readRecordTitleById,
} from "../../adapters/library/titles.js";
import {
  episodesOf,
  isTitleRecordKind,
  type MediaApplicationProfile,
  mediaApplicationProfiles,
  type TitleRecordKind,
} from "../../adapters/media-application.js";
import { mediaApplicationIds } from "../../applications.js";
import {
  kindSettings,
  type MediaDefaultSetting,
  type TitleKind,
  titleKinds,
} from "../../config/media-kinds.js";
import type { UpstreamClient } from "../../http/client.js";
import type { MonitorSelection } from "../schemas/library.js";
import { profileResolution, type QualityAxis } from "./resolution.js";
import type { AddInput, SearchAgainInput } from "./schemas.js";
import { episodesLabel, type NumberedPart, passed, type TitleUnit } from "./units.js";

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

/** How a title of a kind is identified by its metadata source. */
export interface KindIdentity {
  /** The published leaf the id is validated with. */
  readonly schema: z.ZodNumber;
  /**
   * The metadata identifier a lookup result carries, as reported. The lookup
   * route and the term that asks for one identifier are the lookup's own, in the
   * application's profile.
   */
  of(result: LookupResult): number | undefined;
}

/** What a title of a kind is counted, searched, and claimed by. */
export interface KindUnits {
  /** The library record one unit is: the movie itself, or an episode. */
  readonly kind: MediaRecordKind;
  /** The units of a title, from its library record: a movie reads nothing more. */
  read(client: UpstreamClient, title: LibraryTitle): Promise<readonly TitleUnit[]>;
  /**
   * Whether the library has a file for each unit of the record with this
   * library identifier, read from the records themselves; absent where the
   * record does not say.
   */
  fileStates(
    client: UpstreamClient,
    mediaId: number,
  ): Promise<ReadonlyMap<number, boolean | undefined>>;
  /** The vertical resolution of every file the title holds, where the file names one. */
  fileResolutions(client: UpstreamClient, title: LibraryTitle): Promise<readonly number[]>;
  /** The unit one queue row is for, where it names one. */
  ofRow(row: QueueItem): number | undefined;
  /**
   * The units an import into a record is for, given the episodes its files are
   * approved for: the movie itself, or those episodes.
   */
  ofImport(mediaId: number, episodeIds: readonly number[]): readonly number[];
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

export interface KindProfile {
  readonly application: MediaApplication;
  /** The lookup that answers for this kind's metadata identifier. */
  readonly lookup: MediaLookupKind;
  /** The library record a title of this kind becomes: a title record, never one nested in it. */
  readonly record: TitleRecordKind;
  readonly identity: KindIdentity;
  readonly units: KindUnits;
  /** Absent for a kind whose downloads and calendar entries carry no label. */
  readonly label?: KindLabel | undefined;
  /** How a validated `media_search_again` input of this kind narrows its title. */
  scope(request: SearchAgainInput): UnitScope;
  /** How a one-line summary names the scope a result repeats; empty for a whole title. */
  describeScope(fields: ScopeFields): string;
  /** The upstream monitoring a validated `media_add` input of this kind sends. */
  addOptions(request: AddInput): { readonly monitor: MonitorSelection };
  /** The axis a quality profile is chosen on for this kind. */
  readonly qualityAxis: QualityAxis;
  /** The deployment-default settings a new title of this kind is added with. */
  readonly settings: readonly MediaDefaultSetting[];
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

type KindDescription = Omit<KindProfile, "application" | "units"> & {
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
function declareKind<TKind extends TitleKind, TApplication extends MediaApplication>(
  kind: TKind,
  application: TApplication,
  describe: (context: KindContext<TKind, TApplication>) => KindDescription,
): KindProfile {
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
      claimKey: (unitId) => `${application}\u0000${description.units.kind}:${unitId}`,
    },
  };
}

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

const movie = declareKind("movie", "radarr", ({ served }) => ({
  lookup: "movie_lookup",
  record: movieRecord,
  identity: {
    schema: titleIdSchema,
    of: (result) => (served(result) ? result.radarr.tmdbId : undefined),
  },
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

const series = declareKind("series", "sonarr", ({ served, own, profile }) => {
  /** A calendar entry's own episode, where it is one. */
  const episodeOf = (media: MediaItem) =>
    served(media) && media.sonarr.kind === "episode" ? media.sonarr : undefined;
  return {
    lookup: "series_lookup",
    record: "series",
    identity: {
      schema: titleIdSchema,
      of: (result) => (served(result) ? result.sonarr.tvdbId : undefined),
    },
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

/**
 * One profile per declared kind.
 *
 * Typed as a record over the declared kinds, so declaring a further kind fails
 * to compile here until it is described.
 */
export const kindProfiles: Readonly<Record<TitleKind, KindProfile>> = { movie, series };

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
  lidarr: null,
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
 * The kinds whose record is not a title record, or whose record or lookup
 * another application owns, which would read or create the wrong records or
 * read one application's records through another's routes. Empty unless a
 * declaration is wrong; the module refuses to load when it is not.
 */
export function kindsServedElsewhere(
  profiles: Readonly<Record<TitleKind, KindProfile>> = kindProfiles,
): readonly TitleKind[] {
  return titleKinds.filter((kind) => {
    const { application, record, lookup } = profiles[kind];
    return (
      !isTitleRecordKind(record) ||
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
