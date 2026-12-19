/** A title's id, as its metadata source gives it: an integer, or a MusicBrainz id. */
export type TitleId = number | string;

/**
 * The units a title is counted and searched by.
 *
 * A movie is its own unit; a series' units are its episodes. Every tool that
 * counts what a title has or lacks, searches for it, or claims it for an import
 * works on units of one shape, read by the title's kind, so none of them asks
 * which kind it holds — see `kindProfiles` in `./kinds.ts`.
 */

/**
 * Where a unit sits in its title, for a label and for a scope that narrows the
 * title: an episode's season and episode numbers, each where the record states
 * it. A movie has none.
 */
export interface UnitPart {
  readonly seasonNumber?: number | undefined;
  readonly episodeNumber?: number | undefined;
}

/** A part that states both of its numbers, which is what a label can name. */
export interface NumberedPart {
  readonly seasonNumber: number;
  readonly episodeNumber: number;
}

/** One unit of a title, as the decisions over it read it. */
export interface TitleUnit {
  /** The library's own identifier for the unit: the movie's, or the episode's. */
  readonly id: number;
  /** Absent where the record does not say; only `false` means the library has no file. */
  readonly hasFile?: boolean | undefined;
  /**
   * Whether the library is after it: the unit is monitored, and an episode
   * only where its series is monitored too.
   */
  readonly monitored: boolean;
  /** Whether it counts as released at an instant; a unit nobody dated has not been. */
  released(now: number): boolean;
  /** Every date it is due on, as the record reports them. */
  readonly dates: readonly (string | undefined)[];
  readonly part?: UnitPart | undefined;
}

/**
 * Whether an instant has passed. A date that is absent or unreadable has not:
 * an episode nobody dated is not known to be released.
 */
export function passed(value: string | undefined, now: number): boolean {
  if (value === undefined) {
    return false;
  }
  const at = Date.parse(value);
  return !Number.isNaN(at) && at <= now;
}

/** The numbered part of every unit that states both of its numbers, by the unit's identifier. */
export type UnitParts = ReadonlyMap<number, NumberedPart>;

export function partsOf(units: readonly TitleUnit[]): UnitParts {
  const parts = new Map<number, NumberedPart>();
  for (const unit of units) {
    const seasonNumber = unit.part?.seasonNumber;
    const episodeNumber = unit.part?.episodeNumber;
    if (seasonNumber !== undefined && episodeNumber !== undefined) {
      parts.set(unit.id, { seasonNumber, episodeNumber });
    }
  }
  return parts;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * Names episodes as comma-separated runs: `S02E03`, `S02E01–E10`,
 * `S01E09–E10, S02E01`. A run is consecutive episodes of one season.
 */
export function episodesLabel(episodes: readonly NumberedPart[]): string | undefined {
  const unique = new Map<string, NumberedPart>();
  for (const episode of episodes) {
    unique.set(`${episode.seasonNumber}:${episode.episodeNumber}`, episode);
  }
  const sorted = [...unique.values()].sort(
    (left, right) =>
      left.seasonNumber - right.seasonNumber || left.episodeNumber - right.episodeNumber,
  );
  const runs: string[] = [];
  let index = 0;
  while (index < sorted.length) {
    const start = sorted[index];
    if (start === undefined) {
      break;
    }
    let end = start;
    while (
      sorted[index + 1]?.seasonNumber === start.seasonNumber &&
      sorted[index + 1]?.episodeNumber === end.episodeNumber + 1
    ) {
      index += 1;
      end = sorted[index] ?? end;
    }
    const opening = `S${pad(start.seasonNumber)}E${pad(start.episodeNumber)}`;
    runs.push(end === start ? opening : `${opening}–E${pad(end.episodeNumber)}`);
    index += 1;
  }
  return runs.length === 0 ? undefined : runs.join(", ");
}
