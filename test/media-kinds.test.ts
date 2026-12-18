import { beforeAll, describe, expect, it } from "vitest";
import type { z } from "zod";
import * as z4mini from "zod/v4-mini";
import { searchCommandName } from "../src/adapters/acquisition/commands.js";
import {
  type MediaProfile,
  radarrProfile,
  readQueueForMedia,
  sonarrProfile,
} from "../src/adapters/activity/media.js";
import type { CalendarEvent, LookupResult } from "../src/adapters/library/model.js";
import { runLibraryQuery } from "../src/adapters/library/service.js";
import { type LibraryTitle, readLibraryTitles } from "../src/adapters/library/titles.js";
import { mediaApplicationIds } from "../src/applications.js";
import { kindSettings } from "../src/config/media-kinds.js";
import { mediaToolDefinitions } from "../src/tools/media/definitions.js";
import { targetKey } from "../src/tools/media/downloads.js";
import {
  downloadKindFor,
  kindProfiles,
  misplacedDownloadKinds,
  titleKinds,
} from "../src/tools/media/kinds.js";
import { profileResolution } from "../src/tools/media/resolution.js";
import {
  addVariants,
  findInputSchema,
  fixInputSchema,
  removeInputSchema,
  searchAgainVariants,
  statusVariants,
  variantsOf,
} from "../src/tools/media/schemas.js";
import { partsOf, type TitleUnit } from "../src/tools/media/units.js";
import { activityFixture } from "./support/activity.js";
import {
  calendarEvents,
  fixtureBody,
  jsonResponse,
  libraryHarness,
  lookupResults,
  paging,
} from "./support/library.js";

/**
 * Each kind's profile over the recorded fixtures: what a title of the kind is
 * counted, searched, claimed, labelled, and dated by, read from the one
 * declaration the `media` tools decide from. Every expected value is what the
 * tools reported before the declaration existed, worked out here from the
 * recorded records rather than from the declaration under test.
 */

type UpstreamRecord = Record<string, unknown>;

/** An instant after every recorded past date and before every recorded future one. */
const now = Date.parse("2026-01-01T00:00:00Z");

const titleRoutes = { sonarr: "series", radarr: "movie" } as const;

async function libraryTitle(application: "sonarr" | "radarr", id: number): Promise<LibraryTitle> {
  const route = titleRoutes[application];
  const body = await fixtureBody<UpstreamRecord[]>(application, route);
  const { client } = libraryHarness(application, () => jsonResponse(body));
  const title = (await readLibraryTitles(client, application)).find(
    (candidate) => candidate.id === id,
  );
  if (title === undefined) {
    throw new Error(`No recorded ${route} ${id}`);
  }
  return title;
}

/** The fields of a unit a decision reads, with `released` read at {@link now}. */
function unitFacts(unit: TitleUnit) {
  return {
    id: unit.id,
    hasFile: unit.hasFile,
    monitored: unit.monitored,
    released: unit.released(now),
    dates: unit.dates,
    part: unit.part,
  };
}

async function calendar(application: "sonarr" | "radarr"): Promise<readonly CalendarEvent[]> {
  const body = await fixtureBody(application, "calendar");
  const { client } = libraryHarness(application, () => jsonResponse(body));
  const outcome = await runLibraryQuery(application, client, {
    view: "calendar",
    detail: "summary",
    start: "2000-01-01",
    end: "2030-12-31",
    paging: paging(),
  });
  if (outcome.status !== "ok") {
    throw new Error(`The recorded ${application} calendar did not read`);
  }
  return calendarEvents(outcome.data);
}

async function lookup(application: "sonarr" | "radarr"): Promise<readonly LookupResult[]> {
  const body = await fixtureBody(application, `${titleRoutes[application]}/lookup`);
  const { client } = libraryHarness(application, () => jsonResponse(body));
  const outcome = await runLibraryQuery(application, client, {
    view: "lookup",
    term: "example",
    detail: "summary",
    paging: paging(),
  });
  if (outcome.status !== "ok") {
    throw new Error(`The recorded ${application} lookup did not read`);
  }
  return lookupResults(outcome.data);
}

async function queueRows(application: "sonarr" | "radarr", profile: MediaProfile, id: number) {
  const body = await activityFixture(application, "queue/details");
  const { client } = libraryHarness(application, () => jsonResponse(body));
  return (await readQueueForMedia(client, id, profile, "summary")).items;
}

describe("the series kind", () => {
  const series = kindProfiles.series;
  let record: LibraryTitle;
  let episodes: UpstreamRecord[];

  beforeAll(async () => {
    record = await libraryTitle("sonarr", 12);
    episodes = await fixtureBody<UpstreamRecord[]>("sonarr", "episode");
  });

  it("counts a series by its own episodes, each monitored only where the series is", async () => {
    const { client, calls } = libraryHarness("sonarr", () => jsonResponse(episodes));
    const units = await series.units.read(client, record);

    expect(calls.map((call) => `${call.url.pathname}${call.url.search}`)).toEqual([
      "/api/v3/episode?seriesId=12",
    ]);
    expect(units.map(unitFacts)).toEqual([
      {
        id: 1001,
        hasFile: true,
        monitored: true,
        released: true,
        dates: ["2019-04-01T20:00:00Z"],
        part: { seasonNumber: 1, episodeNumber: 1 },
      },
      {
        id: 1003,
        hasFile: false,
        monitored: false,
        released: false,
        dates: ["2026-09-30T20:00:00Z"],
        part: { seasonNumber: 2, episodeNumber: 1 },
      },
      {
        id: 1004,
        hasFile: true,
        monitored: true,
        released: true,
        dates: ["2020-05-10T20:00:00Z"],
        part: { seasonNumber: 2, episodeNumber: 2 },
      },
    ]);

    // A monitored episode of an unmonitored series is not one the library is after.
    const retired = await libraryTitle("sonarr", 14);
    const { client: retiredClient } = libraryHarness("sonarr", () =>
      jsonResponse(episodes.map((episode) => ({ ...episode, seriesId: 14 }))),
    );
    const retiredUnits = await series.units.read(retiredClient, retired);
    expect(retiredUnits.length).toBeGreaterThan(0);
    expect(retiredUnits.every((unit) => !unit.monitored)).toBe(true);
  });

  it("reads which episodes have a file, and the resolutions of the files, by series", async () => {
    const { client, calls } = libraryHarness("sonarr", () => jsonResponse(episodes));
    const files = await series.units.fileStates(client, 12);
    expect([...files]).toEqual([
      [1001, true],
      [1003, false],
      [1004, true],
    ]);
    expect(calls.map((call) => `${call.url.pathname}${call.url.search}`)).toEqual([
      "/api/v3/episode?seriesId=12",
    ]);

    const episodeFiles = await fixtureBody<UpstreamRecord[]>("sonarr", "episodefile");
    const fileHarness = libraryHarness("sonarr", () => jsonResponse(episodeFiles));
    const expected = episodeFiles
      .filter((file) => file.seriesId === 12)
      .map((file) => (file.quality as { quality: { resolution: number } }).quality.resolution);
    expect(expected.length).toBeGreaterThan(0);
    expect(await series.units.fileResolutions(fileHarness.client, record)).toEqual(expected);
    expect(fileHarness.calls.map((call) => `${call.url.pathname}${call.url.search}`)).toEqual([
      "/api/v3/episodefile?seriesId=12",
    ]);
  });

  it("labels episodes as runs, and names the episode a queue row or calendar entry is for", async () => {
    const { client } = libraryHarness("sonarr", () => jsonResponse(episodes));
    const parts = partsOf(await series.units.read(client, record));
    expect(series.label?.render([...parts.values()])).toBe("S01E01, S02E01–E02");

    const rows = await queueRows("sonarr", sonarrProfile, 12);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map((row) => series.units.ofRow(row))).toEqual(
      rows.map((row) => (row.episode === undefined ? undefined : Number(row.episode.id))),
    );
    expect(rows.every((row) => series.units.ofRow(row) !== undefined)).toBe(true);

    const entries = await calendar("sonarr");
    expect(entries.map((entry) => series.label?.ofEntry(entry.media))).toEqual([
      { seasonNumber: 1, episodeNumber: 1 },
      { seasonNumber: 2, episodeNumber: 1 },
    ]);
  });

  it("files a calendar entry under its series and dates it by its air date alone", async () => {
    const entries = await calendar("sonarr");
    expect(entries.map((entry) => series.recordOf(entry.media))).toEqual([12, 12]);
    expect(entries.map((entry) => series.dueDates(entry))).toEqual([
      ["2019-04-01T20:00:00Z"],
      ["2026-09-30T20:00:00Z"],
    ]);
    // A movie's entry is no series' episode.
    const movies = await calendar("radarr");
    expect(movies.map((entry) => series.recordOf(entry.media))).toEqual(
      movies.map(() => undefined),
    );
    expect(movies.map((entry) => series.label?.ofEntry(entry.media))).toEqual(
      movies.map(() => undefined),
    );
  });

  it("narrows to a season, or to one named episode of it", async () => {
    const { client } = libraryHarness("sonarr", () => jsonResponse(episodes));
    const units = await series.units.read(client, record);
    const selected = (request: { season?: number; episode?: number }) => {
      const scope = series.scope(request);
      return {
        narrowed: scope.narrowed,
        named: scope.named,
        ids: units.filter(scope.includes).map((unit) => unit.id),
      };
    };
    expect(selected({})).toEqual({ narrowed: false, named: false, ids: [1001, 1003, 1004] });
    expect(selected({ season: 2 })).toEqual({ narrowed: true, named: false, ids: [1003, 1004] });
    expect(selected({ season: 2, episode: 1 })).toEqual({
      narrowed: true,
      named: true,
      ids: [1003],
    });
    expect(selected({ season: 7 })).toEqual({ narrowed: true, named: false, ids: [] });
  });

  it("imports, claims, and searches for episodes", () => {
    expect(series.units.ofImport(12, [1001, 1003])).toEqual([1001, 1003]);
    expect(series.units.ofImport(12, [])).toEqual([]);
    // The claim key every claim was held under before the declaration.
    expect(series.units.claimKey(1003)).toBe("sonarr\u0000episode:1003");
    expect(targetKey("sonarr", 1003)).toBe("sonarr\u0000episode:1003");
    const search = series.units.search([1001, 1003]);
    expect(search).toEqual({ target: "sonarr_episode", episodeIds: [1001, 1003] });
    expect(searchCommandName(series.application, search.target)).toBe("EpisodeSearch");
  });

  it("adds a series monitoring all episodes unless only future ones are chosen", () => {
    expect(series.addOptions(undefined)).toEqual({ monitor: "all" });
    expect(series.addOptions("all")).toEqual({ monitor: "all" });
    expect(series.addOptions("future")).toEqual({ monitor: "future" });
  });

  it("is identified by the TVDB id a lookup result carries", async () => {
    const results = await lookup("sonarr");
    expect(results.map((result) => series.identity.of(result))).toEqual([100_001, 100_004]);
    const movies = await lookup("radarr");
    expect(movies.map((result) => series.identity.of(result))).toEqual(movies.map(() => undefined));
  });
});

describe("the movie kind", () => {
  const movie = kindProfiles.movie;

  it("counts a movie as its own one unit, read from its library record alone", async () => {
    const { client, calls } = libraryHarness("radarr", () => jsonResponse([]));
    const released = await movie.units.read(client, await libraryTitle("radarr", 8));
    const awaited = await movie.units.read(client, await libraryTitle("radarr", 9));
    const archived = await movie.units.read(client, await libraryTitle("radarr", 10));

    expect(calls).toEqual([]);
    expect([...released, ...awaited, ...archived].map(unitFacts)).toEqual([
      {
        id: 8,
        hasFile: true,
        monitored: true,
        released: true,
        dates: ["2021-06-01T00:00:00Z", "2021-09-01T00:00:00Z", "2021-08-01T00:00:00Z"],
        part: undefined,
      },
      {
        id: 9,
        hasFile: false,
        monitored: true,
        released: false,
        dates: ["2026-11-20T00:00:00Z"],
        part: undefined,
      },
      {
        id: 10,
        hasFile: true,
        monitored: false,
        released: true,
        dates: ["2004-03-05T00:00:00Z", "2004-08-10T00:00:00Z"],
        part: undefined,
      },
    ]);
  });

  it("reads whether a movie has a file from the movie list, and its file's resolution from its record", async () => {
    const movies = await fixtureBody<UpstreamRecord[]>("radarr", "movie");
    const { client, calls } = libraryHarness("radarr", () => jsonResponse(movies));
    expect([...(await movie.units.fileStates(client, 8))]).toEqual([[8, true]]);
    expect([...(await movie.units.fileStates(client, 9))]).toEqual([[9, false]]);
    expect([...(await movie.units.fileStates(client, 404))]).toEqual([]);
    expect(calls.map((call) => call.url.pathname)).toEqual([
      "/api/v3/movie",
      "/api/v3/movie",
      "/api/v3/movie",
    ]);

    const fileHarness = libraryHarness("radarr", () => jsonResponse([]));
    expect(
      await movie.units.fileResolutions(fileHarness.client, await libraryTitle("radarr", 8)),
    ).toEqual([1080]);
    expect(
      await movie.units.fileResolutions(fileHarness.client, await libraryTitle("radarr", 9)),
    ).toEqual([]);
    expect(fileHarness.calls).toEqual([]);
  });

  it("carries no label, and names the movie a queue row is for", async () => {
    expect(movie.label).toBeUndefined();
    const rows = await queueRows("radarr", radarrProfile, 8);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map((row) => movie.units.ofRow(row))).toEqual(
      rows.map((row) => row.context.mediaId),
    );
  });

  it("files a calendar entry under itself and dates it by every release date it carries", async () => {
    const entries = await calendar("radarr");
    expect(entries.map((entry) => movie.recordOf(entry.media))).toEqual([8, 9, 11]);
    const [released, awaited, later] = entries;
    expect(entries.map((entry) => movie.dueDates(entry))).toEqual([
      [released?.start, "2021-06-01T00:00:00Z", "2021-09-01T00:00:00Z", "2021-08-01T00:00:00Z"],
      [awaited?.start, "2026-11-20T00:00:00Z", undefined, undefined],
      [later?.start, "2022-10-05T00:00:00Z", "2023-03-14T00:00:00Z", "2023-01-10T00:00:00Z"],
    ]);
    // An episode's entry is no movie.
    const episodes = await calendar("sonarr");
    expect(episodes.map((entry) => movie.recordOf(entry.media))).toEqual([undefined, undefined]);
    expect(episodes.map((entry) => movie.dueDates(entry))).toEqual(
      episodes.map((entry) => [entry.start]),
    );
  });

  it("is never narrowed, and imports, claims, and searches for the movie itself", () => {
    const scope = movie.scope({});
    expect({ narrowed: scope.narrowed, named: scope.named }).toEqual({
      narrowed: false,
      named: false,
    });
    expect(movie.units.ofImport(8, [])).toEqual([8]);
    expect(movie.units.ofImport(8, [1001])).toEqual([8]);
    expect(movie.units.claimKey(8)).toBe("radarr\u0000movie:8");
    expect(targetKey("radarr", 8)).toBe("radarr\u0000movie:8");
    const search = movie.units.search([8]);
    expect(search).toEqual({ target: "radarr_movie", movieIds: [8] });
    expect(searchCommandName(movie.application, search.target)).toBe("MoviesSearch");
  });

  it("adds a movie monitored, whatever monitoring choice reaches it", () => {
    expect(movie.addOptions(undefined)).toEqual({ monitor: "all" });
    expect(movie.addOptions("future")).toEqual({ monitor: "all" });
  });

  it("is identified by the TMDB id a lookup result carries", async () => {
    const results = await lookup("radarr");
    expect(results.map((result) => movie.identity.of(result))).toEqual([200_001, 200_004]);
    const series = await lookup("sonarr");
    expect(series.map((result) => movie.identity.of(result))).toEqual(series.map(() => undefined));
  });
});

describe("kind profiles", () => {
  it("choose quality on resolution and add with the settings each kind names", () => {
    for (const kind of titleKinds) {
      expect(kindProfiles[kind].qualityAxis, kind).toBe(profileResolution);
      expect(kindProfiles[kind].settings, kind).toEqual(kindSettings[kind]);
      expect(kindProfiles[kind].settings, kind).toEqual(["qualityProfile", "rootFolder"]);
    }
  });

  it("report each application's downloads as a kind that application serves", () => {
    expect(downloadKindFor).toEqual({ sonarr: "series", radarr: "movie" });
    expect(Object.keys(downloadKindFor).sort()).toEqual([...mediaApplicationIds].sort());
    expect(misplacedDownloadKinds()).toEqual([]);
    // The check the module loads under is not vacuous: swapped, both are misplaced.
    expect(misplacedDownloadKinds({ sonarr: "movie", radarr: "series" })).toEqual([
      "sonarr",
      "radarr",
    ]);
  });
});

/** The published JSON Schema of one input, as the server SDK converts it. */
function publishedInput(schema: z.ZodType): Record<string, unknown> {
  return z4mini.toJSONSchema(schema as never, {
    target: "draft-7",
    io: "input",
  }) as unknown as Record<string, unknown>;
}

/** Strings no declared kind is, which no form may accept as one. */
const undeclaredKinds = ["music", "episode", ""];

describe("published kinds", () => {
  /** Every form each `media` input validates with. */
  const forms: Readonly<Record<string, readonly z.ZodObject[]>> = {
    media_find: [findInputSchema],
    media_add: variantsOf(addVariants),
    media_status: statusVariants,
    media_fix: [fixInputSchema],
    media_search_again: variantsOf(searchAgainVariants),
    media_remove: [removeInputSchema],
  };

  it("publish exactly the kinds some form of each input accepts", () => {
    expect(Object.keys(forms).sort()).toEqual(
      mediaToolDefinitions.map((definition) => definition.name).sort(),
    );
    for (const definition of mediaToolDefinitions) {
      const accepted = new Set<string>();
      for (const form of forms[definition.name] ?? []) {
        const kind = form.shape.kind as z.ZodType | undefined;
        for (const candidate of [...titleKinds, ...undeclaredKinds]) {
          if (kind?.safeParse(candidate).success === true) {
            accepted.add(candidate);
          }
        }
      }
      const properties = publishedInput(definition.inputSchema).properties as Record<
        string,
        { readonly enum?: readonly string[] }
      >;
      expect(properties.kind?.enum, definition.name).toEqual(
        titleKinds.filter((kind) => accepted.has(kind)),
      );
      expect([...accepted], definition.name).toEqual(
        titleKinds.filter((kind) => accepted.has(kind)),
      );
      expect(accepted.size, definition.name).toBe(titleKinds.length);
    }
  });

  it("build each kind's forms from a table that names every kind, in declared order", () => {
    expect(Object.keys(addVariants)).toEqual([...titleKinds]);
    expect(Object.keys(searchAgainVariants)).toEqual([...titleKinds]);
    for (const table of [addVariants, searchAgainVariants]) {
      for (const kind of titleKinds) {
        for (const form of table[kind]) {
          expect(form.shape.kind.safeParse(kind).success, kind).toBe(true);
          for (const other of titleKinds.filter((candidate) => candidate !== kind)) {
            expect(form.shape.kind.safeParse(other).success, `${kind} admits ${other}`).toBe(false);
          }
        }
      }
    }
  });
});

/**
 * Type-level: each table keyed by a declared set fails to compile with a
 * member missing. The type check runs these; if a table ever compiled with a
 * member left out, the `@ts-expect-error` above it would itself be the error.
 */
function incompleteTables(): unknown[] {
  return [
    // @ts-expect-error -- radarr's downloads are placed under no kind.
    { sonarr: "series" } satisfies typeof downloadKindFor,
    // @ts-expect-error -- the series forms are missing, so not every kind has one.
    variantsOf({ movie: addVariants.movie }),
    // @ts-expect-error -- the movie form is missing, so not every kind has one.
    variantsOf({ series: searchAgainVariants.series }),
    // @ts-expect-error -- the series kind is not described.
    { movie: kindProfiles.movie } satisfies typeof kindProfiles,
  ];
}

describe("tables keyed by a declared set", () => {
  it("are the tables the type check refuses with a member missing", () => {
    // Evaluated as well as type-checked, so none of them is dead code the
    // checker could stop reading.
    expect(incompleteTables()).toHaveLength(4);
  });
});
