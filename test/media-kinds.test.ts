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
import {
  createRecord,
  lookupApplications,
  lookupProfiles,
} from "../src/adapters/library/changes.js";
import type { CalendarEvent, LookupResult } from "../src/adapters/library/model.js";
import { mediaLookupKinds } from "../src/adapters/library/model.js";
import { runLibraryQuery, runLookupQuery } from "../src/adapters/library/service.js";
import {
  type LibraryTitle,
  readLibraryTitles,
  readRecordTitleByExternalId,
  readRecordTitles,
} from "../src/adapters/library/titles.js";
import {
  isTitleRecordKind,
  mediaApplicationProfiles,
  type TitleRecordKind,
  titleRecordKinds,
} from "../src/adapters/media-application.js";
import { describeApplication, mediaApplicationIds } from "../src/applications.js";
import { kindSettings } from "../src/config/media-kinds.js";
import type { UpstreamClient } from "../src/http/client.js";
import { chooseDefaults, type SettingChoosers } from "../src/tools/media/add.js";
import { mediaToolDefinitions } from "../src/tools/media/definitions.js";
import { targetKey } from "../src/tools/media/downloads.js";
import {
  downloadKindFor,
  kindProfiles,
  kindsServedElsewhere,
  misplacedDownloadKinds,
  ownsDownloads,
  type TitleKind,
  titleKinds,
  type VideoKindProfile,
} from "../src/tools/media/kinds.js";
import { profileResolution } from "../src/tools/media/resolution.js";
import {
  addInputSchema,
  addVariants,
  findInputSchema,
  fixVariants,
  removeVariants,
  searchAgainInputSchema,
  searchAgainVariants,
  statusVariants,
  variantsOf,
} from "../src/tools/media/schemas.js";
import { overviewGroups } from "../src/tools/media/status.js";
import { partsOf, type TitleUnit } from "../src/tools/media/units.js";
import type { MediaToolName } from "../src/tools/names.js";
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
    const files = await series.units.fileStates(client, 12, []);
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
    // Read from the input exactly as the tool validates it.
    const selected = (asked: { season?: number; episode?: number }) => {
      const scope = series.scope(searchAgainInputSchema.parse({ kind: "series", id: 1, ...asked }));
      return {
        fields: scope.fields,
        narrowed: scope.narrowed,
        named: scope.named,
        ids: units.filter(scope.includes).map((unit) => unit.id),
        summary: series.describeScope(scope.fields),
      };
    };
    expect(selected({})).toEqual({
      fields: {},
      narrowed: false,
      named: false,
      ids: [1001, 1003, 1004],
      summary: "",
    });
    expect(selected({ season: 2 })).toEqual({
      fields: { season: 2 },
      narrowed: true,
      named: false,
      ids: [1003, 1004],
      summary: " season 2",
    });
    expect(selected({ season: 2, episode: 1 })).toEqual({
      fields: { season: 2, episode: 1 },
      narrowed: true,
      named: true,
      ids: [1003],
      summary: " season 2 episode 1",
    });
    expect(selected({ season: 7 })).toEqual({
      fields: { season: 7 },
      narrowed: true,
      named: false,
      ids: [],
      summary: " season 7",
    });
    // A movie's form is not a series', so it narrows no series.
    const other = series.scope(searchAgainInputSchema.parse({ kind: "movie", id: 1 }));
    expect({ fields: other.fields, narrowed: other.narrowed, named: other.named }).toEqual({
      fields: {},
      narrowed: false,
      named: false,
    });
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
    const add = (input: Record<string, unknown>) =>
      series.addOptions(addInputSchema.parse({ kind: "series", id: 1, ...input }));
    expect(add({})).toEqual({ monitor: "all" });
    expect(add({ episodes: "all" })).toEqual({ monitor: "all" });
    expect(add({ episodes: "future" })).toEqual({ monitor: "future" });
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
    expect([...(await movie.units.fileStates(client, 8, []))]).toEqual([[8, true]]);
    expect([...(await movie.units.fileStates(client, 9, []))]).toEqual([[9, false]]);
    expect([...(await movie.units.fileStates(client, 404, []))]).toEqual([]);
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
    const scope = movie.scope(searchAgainInputSchema.parse({ kind: "movie", id: 8 }));
    expect({ fields: scope.fields, narrowed: scope.narrowed, named: scope.named }).toEqual({
      fields: {},
      narrowed: false,
      named: false,
    });
    expect(movie.describeScope(scope.fields)).toBe("");
    expect(movie.units.ofImport(8, [])).toEqual([8]);
    expect(movie.units.ofImport(8, [1001])).toEqual([8]);
    expect(movie.units.claimKey(8)).toBe("radarr\u0000movie:8");
    expect(targetKey("radarr", 8)).toBe("radarr\u0000movie:8");
    const search = movie.units.search([8]);
    expect(search).toEqual({ target: "radarr_movie", movieIds: [8] });
    expect(searchCommandName(movie.application, search.target)).toBe("MoviesSearch");
  });

  it("adds a movie monitored, whatever form reaches it", () => {
    expect(movie.addOptions(addInputSchema.parse({ kind: "movie", id: 8 }))).toEqual({
      monitor: "all",
    });
    expect(
      movie.addOptions(addInputSchema.parse({ kind: "series", id: 1, episodes: "future" })),
    ).toEqual({ monitor: "all" });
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
    for (const kind of ["movie", "series"] as const) {
      expect(kindProfiles[kind].qualityAxis, kind).toBe(profileResolution);
      expect(kindProfiles[kind].settings, kind).toEqual(kindSettings[kind]);
      expect(kindProfiles[kind].settings, kind).toEqual(["qualityProfile", "rootFolder"]);
    }
  });

  it("report each application's downloads as a kind that application serves", () => {
    expect(downloadKindFor).toEqual({ sonarr: "series", radarr: "movie", lidarr: "album" });
    expect(Object.keys(downloadKindFor).sort()).toEqual([...mediaApplicationIds].sort());
    expect(misplacedDownloadKinds()).toEqual([]);
    // The check the module loads under is not vacuous: swapped, both are misplaced.
    expect(misplacedDownloadKinds({ sonarr: "movie", radarr: "series", lidarr: null })).toEqual([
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
  const formsByTool: Readonly<Record<MediaToolName, readonly z.ZodObject[]>> = {
    media_find: [findInputSchema],
    media_add: variantsOf(addVariants),
    media_status: statusVariants,
    media_fix: fixVariants,
    media_search_again: variantsOf(searchAgainVariants),
    media_remove: removeVariants,
  };

  /**
   * For each input and each kind, complete requests the tool accepts — one for
   * every form the kind has. Keyed by kind, so a kind declared later fails to
   * compile here until its requests are written.
   */
  const id = "aaaa1111-0000-4000-8000-000000000001";
  const music = { artist: [{ kind: "artist", id }], album: [{ kind: "album", id }] };
  const requests: Readonly<
    Record<MediaToolName, Readonly<Record<TitleKind, readonly Record<string, unknown>[]>>>
  > = {
    media_find: {
      artist: [{ kind: "artist", text: "example" }],
      album: [{ kind: "album", text: id }],
      movie: [{ text: "example", kind: "movie" }],
      series: [{ text: "example", kind: "series" }],
    },
    media_add: {
      ...music,
      movie: [{ kind: "movie", id: 1, resolution: "1080p" }],
      series: [{ kind: "series", id: 1, episodes: "future" }],
    },
    media_status: {
      ...music,
      movie: [{ kind: "movie", id: 1 }],
      series: [{ kind: "series", id: 1 }],
    },
    media_fix: { ...music, movie: [{ kind: "movie", id: 1 }], series: [{ kind: "series", id: 1 }] },
    media_search_again: {
      ...music,
      movie: [{ kind: "movie", id: 1 }],
      series: [
        { kind: "series", id: 1, season: 1 },
        { kind: "series", id: 1, season: 1, episode: 1 },
      ],
    },
    media_remove: {
      ...music,
      movie: [{ kind: "movie", id: 1, delete_files: true }],
      series: [{ kind: "series", id: 1 }],
    },
  };

  it("publish exactly the kinds a complete request of each input is accepted with", () => {
    expect(Object.keys(requests).sort()).toEqual(
      mediaToolDefinitions.map((definition) => definition.name).sort(),
    );
    for (const definition of mediaToolDefinitions) {
      const accepted: string[] = [];
      for (const kind of titleKinds) {
        const samples = requests[definition.name][kind];
        expect(samples.length, `${definition.name} ${kind}`).toBeGreaterThan(0);
        for (const request of samples) {
          // The validator the server itself runs, over the whole request.
          const parsed = definition.inputSchema.safeParse(request);
          expect(parsed.success, `${definition.name} ${JSON.stringify(request)}`).toBe(true);
          expect((parsed.data as { kind?: unknown }).kind, definition.name).toBe(kind);
          for (const undeclared of undeclaredKinds) {
            expect(
              definition.inputSchema.safeParse({ ...request, kind: undeclared }).success,
              `${definition.name} accepts kind ${JSON.stringify(undeclared)}`,
            ).toBe(false);
          }
        }
        if (!accepted.includes(kind)) {
          accepted.push(kind);
        }
      }
      const properties = publishedInput(definition.inputSchema).properties as Record<
        string,
        { readonly enum?: readonly string[] }
      >;
      expect(properties.kind?.enum, definition.name).toEqual(accepted);
      expect(accepted, definition.name).toEqual([...titleKinds]);
    }
  });

  it("refuses the wrong id form and any option the kind does not take", () => {
    for (const tool of mediaToolDefinitions) {
      if (tool.name === "media_find") continue;
      for (const kind of titleKinds) {
        const ids =
          kind === "artist" || kind === "album"
            ? [1, "1", id.toUpperCase(), "bad", ` ${id}`]
            : [
                id,
                "",
                "0",
                "0123",
                "1.5",
                "1e3",
                " 123",
                "-1",
                "9007199254740992",
                "1\n",
                0,
                1.5,
                -1,
              ];
        for (const invalid of ids) {
          expect(tool.inputSchema.safeParse({ kind, id: invalid }).success, tool.name).toBe(false);
        }
      }
    }
    for (const kind of ["artist", "album"]) {
      expect(addInputSchema.safeParse({ kind, id, resolution: "720p" }).success).toBe(false);
      expect(addInputSchema.safeParse({ kind, id, episodes: "future" }).success).toBe(false);
      expect(searchAgainInputSchema.safeParse({ kind, id, season: 1 }).success).toBe(false);
    }
    expect(addInputSchema.parse({ kind: "artist", id })).toEqual({
      kind: "artist",
      id,
      albums: "all",
    });
    expect(addInputSchema.safeParse({ kind: "album", id, albums: "all" }).success).toBe(false);
  });

  it("accept a movie or series id as an integer or as the same digits, parsed alike", () => {
    for (const tool of mediaToolDefinitions) {
      if (tool.name === "media_find") continue;
      for (const kind of ["movie", "series"] as const) {
        for (const request of requests[tool.name][kind]) {
          for (const number of [1, 123, Number.MAX_SAFE_INTEGER]) {
            const fromInteger = tool.inputSchema.parse({ ...request, id: number });
            const fromString = tool.inputSchema.parse({ ...request, id: String(number) });
            expect(fromInteger, tool.name).toMatchObject({ kind, id: number });
            expect(fromString, tool.name).toEqual(fromInteger);
          }
        }
      }
    }
  });

  it("name the form a kind needs when its id does not fit, and nothing else otherwise", () => {
    const digits = "digits, no leading zero";
    const uuid = "lowercase MusicBrainz UUID";
    const forms = { movie: digits, series: digits, artist: uuid, album: uuid };
    for (const tool of mediaToolDefinitions) {
      if (tool.name === "media_find") continue;
      const messages = (input: unknown) =>
        tool.inputSchema.safeParse(input).error?.issues.map((issue) => issue.message);
      for (const kind of titleKinds) {
        const expected = [`kind=${kind} needs id (${forms[kind]})`];
        expect(messages({ kind, id: "bad value" }), tool.name).toEqual(expected);
        expect(messages({ kind }), tool.name).toEqual(expected);
        // A fitting id leaves the union's own wording, whatever else is wrong.
        const [request] = requests[tool.name][kind];
        const extra = messages({ ...request, unexpected: true });
        expect(extra?.length, tool.name).toBeGreaterThan(0);
        expect(extra?.join(), tool.name).not.toContain("needs id");
      }
      for (const input of [{ kind: "music", id: "bad" }, { id: "bad" }, null, "text"]) {
        expect(messages(input)?.join() ?? "accepted", tool.name).not.toContain("needs id");
        expect(tool.inputSchema.safeParse(input).success, tool.name).toBe(false);
      }
    }
  });

  it("follow the id message with the union's own issues for the rest of the call", () => {
    const refusal = "kind=series needs id (digits, no leading zero)";
    const refused = "0987654321";
    const messages = (tool: string, input: unknown) =>
      mediaToolDefinitions
        .find((definition) => definition.name === tool)
        ?.inputSchema.safeParse(input)
        .error?.issues.map((issue) => issue.message) ?? [];

    expect(messages("media_add", { kind: "series", id: refused, episodes: "invalid" })).toEqual([
      refusal,
      'Invalid option: expected one of "all"|"future"',
    ]);

    for (const tool of mediaToolDefinitions) {
      if (tool.name === "media_find") continue;
      const request = { kind: "series", id: refused, unexpected: true };
      const reported = messages(tool.name, request);
      expect(reported[0], tool.name).toBe(refusal);
      // Whatever the union says of the same request with a fitting id.
      expect(reported.slice(1), tool.name).toEqual(messages(tool.name, { ...request, id: 1 }));
      expect(reported.length, tool.name).toBeGreaterThan(1);
      expect(reported.join(), tool.name).not.toMatch(/"kind"|"id"/u);
      expect(JSON.stringify(tool.inputSchema.safeParse(request).error), tool.name).not.toContain(
        refused,
      );
    }
  });

  it("say which form takes a misplaced option, after the id message if there is one", () => {
    const messages = (schema: z.ZodType, input: unknown) =>
      schema.safeParse(input).error?.issues.map((issue) => issue.message);

    // Two forms share kind=series, which still names every form that takes these.
    for (const key of ["season", "episode"]) {
      expect(messages(searchAgainInputSchema, { kind: "movie", id: 1, [key]: 2 }), key).toEqual([
        `Unrecognized key: "${key}". Only kind=series takes "${key}" at the top level; leave it out there otherwise.`,
      ]);
    }
    // This call already names that kind, so naming it again would not help.
    expect(messages(searchAgainInputSchema, { kind: "series", id: 1, episode: 3 })).toEqual([
      'Unrecognized key: "episode". Only another form takes "episode" at the top level; leave it out there otherwise.',
    ]);

    const episodes =
      'Unrecognized key: "episodes". Only kind=series takes "episodes" at the top level; leave it out there otherwise.';
    const request = { kind: "movie", id: 1, episodes: "future" };
    expect(messages(addInputSchema, request)).toEqual([episodes]);
    expect(messages(addInputSchema, { ...request, id: "bad" })).toEqual([
      "kind=movie needs id (digits, no leading zero)",
      episodes,
    ]);
  });

  it("use an example id that fits its kind's strict form", () => {
    for (const kind of titleKinds) {
      const { schema, input } = kindProfiles[kind].identity;
      expect(schema.safeParse(input.example).success, kind).toBe(true);
    }
  });

  it("accept a complete request through every form that names a kind", () => {
    // A form no complete request satisfies would publish its kind and refuse it.
    for (const [name, forms] of Object.entries(formsByTool)) {
      const samples = titleKinds.flatMap((kind) => requests[name as MediaToolName][kind]);
      for (const form of forms) {
        if (form.shape.kind === undefined) {
          continue;
        }
        expect(
          samples.some((request) => form.safeParse(request).success),
          `${name} has a form no request satisfies`,
        ).toBe(true);
      }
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
    // @ts-expect-error -- an add does not choose the quality profile, so the setting is ignored.
    { rootFolder: () => undefined } satisfies SettingChoosers,
    // @ts-expect-error -- a season is no title record: its route answers with series.
    (client: UpstreamClient) => readRecordTitles(client, "season"),
    // @ts-expect-error -- a season is created with its series, never on its own.
    (client: UpstreamClient) => createRecord(client, "season", {}),
    // @ts-expect-error -- a collection is no title record either.
    (client: UpstreamClient) => readRecordTitleByExternalId(client, "collection", 1),
    // @ts-expect-error -- a kind cannot be declared over a nested record.
    { ...kindProfiles.series, record: "season" } satisfies VideoKindProfile,
  ];
}

describe("tables keyed by a declared set", () => {
  it("are the tables the type check refuses with a member missing", () => {
    // Evaluated as well as type-checked, so none of them is dead code the
    // checker could stop reading.
    expect(incompleteTables()).toHaveLength(9);
  });
});

describe("several kinds on one application", () => {
  /**
   * A test-only kind table in which radarr serves a second kind beside movies,
   * so each grouping below has to tell two kinds of one application apart by
   * their own declarations.
   */
  const syntheticProfiles = {
    movie: { application: "radarr" },
    extra: { application: "radarr" },
    series: { application: "sonarr" },
  } as const;
  const syntheticDownloads = { radarr: "movie", sonarr: "series", lidarr: null } as const;

  it("read each application's queue once, as the one kind its downloads are reported as", () => {
    expect(
      overviewGroups(["movie", "extra", "series"], syntheticProfiles, syntheticDownloads),
    ).toEqual([
      { application: "radarr", kinds: ["movie", "extra"], downloads: "movie" },
      { application: "sonarr", kinds: ["series"], downloads: "series" },
    ]);
    // A kind whose application's downloads are another kind's reads no queue.
    expect(overviewGroups(["extra"], syntheticProfiles, syntheticDownloads)).toEqual([
      { application: "radarr", kinds: ["extra"] },
    ]);
    expect(overviewGroups(["artist", "album"], kindProfiles, downloadKindFor)).toEqual([
      { application: "lidarr", kinds: ["artist", "album"], downloads: "album" },
    ]);
    // The music kinds share one overview group.
    expect(overviewGroups(titleKinds, kindProfiles, downloadKindFor)).toEqual([
      { application: "radarr", kinds: ["movie"], downloads: "movie" },
      { application: "sonarr", kinds: ["series"], downloads: "series" },
      { application: "lidarr", kinds: ["artist", "album"], downloads: "album" },
    ]);
  });

  it("read and create a title only as a title record, on that record's own route", async () => {
    // The title records are each application's own top-level record, read from
    // the profiles; a season, an episode, or a collection is none.
    expect(titleRecordKinds).toEqual(
      mediaApplicationIds.map((application) => mediaApplicationProfiles[application].record.kind),
    );
    expect(titleRecordKinds).toEqual(["series", "movie", "artist"]);
    for (const kind of ["season", "episode", "collection"] as const) {
      expect(isTitleRecordKind(kind), kind).toBe(false);
    }

    for (const [application, record] of [
      ["sonarr", "series"],
      ["radarr", "movie"],
    ] as const) {
      const body = await fixtureBody<UpstreamRecord[]>(application, record);
      const { client, calls } = libraryHarness(application, () => jsonResponse(body));
      const titles = await readRecordTitles(client, record);
      expect(titles.map((title) => title.id)).toEqual(body.map((entry) => entry.id));
      await readRecordTitleByExternalId(client, record, 1);
      expect(calls.map((call) => call.url.pathname)).toEqual([
        `/api/v3/${record}`,
        `/api/v3/${record}`,
      ]);
      const created = libraryHarness(application, () => jsonResponse({ id: 5 }));
      await createRecord(created.client, record, { title: "Example" });
      expect(created.calls.map((call) => `${call.init.method} ${call.url.pathname}`)).toEqual([
        `POST /api/v3/${record}`,
      ]);
    }
  });

  it("look a kind up through its own lookup's reader", async () => {
    for (const kind of mediaLookupKinds) {
      const application = lookupApplications[kind];
      const { client, calls } = libraryHarness(application, () => jsonResponse([]));
      const outcome = await runLookupQuery(kind, client, {
        view: "lookup",
        term: "example",
        detail: "summary",
        paging: paging(),
      });
      expect(outcome.status, kind).toBe("ok");
      expect(
        calls.map((call) => call.url.pathname),
        kind,
      ).toEqual([`${describeApplication(application).apiBasePath}/${lookupProfiles[kind].route}`]);
    }
    for (const kind of titleKinds) {
      expect(lookupApplications[kindProfiles[kind].lookup], kind).toBe(
        kindProfiles[kind].application,
      );
    }
  });

  it("match a kind's titles to queue and history rows only where it owns them", () => {
    expect(titleKinds.map((kind) => ownsDownloads(kind))).toEqual([true, true, false, true]);
    // Sonarr's downloads reported as movies: the series kind owns none of them,
    // and the movie kind owns only radarr's, since its own application is radarr.
    const elsewhere = { sonarr: "movie", radarr: "movie", lidarr: null } as const;
    expect(ownsDownloads("series", elsewhere)).toBe(false);
    expect(ownsDownloads("movie", elsewhere)).toBe(true);
    expect(ownsDownloads("movie", { sonarr: "series", radarr: "series", lidarr: null })).toBe(
      false,
    );
  });

  it("refuse a kind whose record or lookup another application owns", () => {
    expect(kindsServedElsewhere()).toEqual([]);
    const declared = kindProfiles;
    expect(
      kindsServedElsewhere({
        ...declared,
        movie: { ...kindProfiles.movie, record: "series" },
        series: { ...kindProfiles.series, lookup: "movie_lookup" },
      }),
    ).toEqual(["movie", "series"]);
    // A record nested in a title shares its route and is refused as one,
    // even when its own application owns it.
    expect(
      kindsServedElsewhere({
        ...declared,
        series: { ...kindProfiles.series, record: "season" as TitleRecordKind },
      }),
    ).toEqual(["series"]);
    // A record below a title is added below it and unmonitored, never deleted;
    // and an album is not added as a title of its own.
    expect(
      kindsServedElsewhere({
        ...declared,
        artist: { ...kindProfiles.artist, removal: kindProfiles.album.removal },
        album: { ...kindProfiles.album, add: { as: "title", record: "artist" } },
      }),
    ).toEqual(["artist", "album"]);
  });
});

describe("deployment defaults an add chooses", () => {
  it.each([
    ["artist", undefined, "recorded", 1],
    ["artist", undefined, "multiple", undefined],
    ["artist", undefined, "reserved only", undefined],
    ["artist", "Another", "multiple", 3],
    ["artist", "Unknown", "recorded", undefined],
    ["album", undefined, "multiple", 2],
    ["album", undefined, "no reserved", undefined],
    ["album", "Another", "multiple", 3],
    ["album", "Unknown", "recorded", undefined],
  ] as const)(
    "resolves %s metadata profile %s with %s profiles",
    async (kind, configured, state, expected) => {
      const recorded = await fixtureBody<UpstreamRecord[]>("lidarr", "metadataprofile");
      // Unobserved states vary only the set of profiles the instance offers.
      const bodies: Record<string, unknown> = {
        qualityprofile: await fixtureBody("lidarr", "qualityprofile"),
        metadataprofile:
          state === "multiple"
            ? [...recorded, { ...recorded[0], id: 3, name: "Another" }]
            : state === "reserved only"
              ? recorded.filter((profile) => profile.id === 2)
              : state === "no reserved"
                ? recorded.filter((profile) => profile.id !== 2)
                : recorded,
      };
      const { client } = libraryHarness("lidarr", (call) =>
        jsonResponse(bodies[call.url.pathname.split("/").at(-1) ?? ""]),
      );
      const outcome = await chooseDefaults(
        client,
        kind,
        ["metadataProfile"],
        configured ? { metadataProfile: configured } : {},
        undefined,
      );
      if (expected === undefined) {
        expect(outcome).toMatchObject({
          ok: false,
          errors: [
            {
              code: "deployment_configuration",
              remediation: expect.stringContaining(
                `ARR_MCP_MEDIA_${kind.toUpperCase()}_METADATA_PROFILE`,
              ),
            },
          ],
        });
      } else {
        expect(outcome).toMatchObject({ ok: true, chosen: { metadataProfile: { id: expected } } });
      }
    },
  );

  /** A movie instance serving its recorded root folders and quality profiles. */
  async function instance() {
    const bodies: Record<string, unknown> = {
      rootfolder: await fixtureBody("radarr", "rootfolder"),
      qualityprofile: await fixtureBody("radarr", "qualityprofile"),
    };
    return libraryHarness("radarr", (call) =>
      jsonResponse(bodies[call.url.pathname.replace(/^.*\/api\/v3\//u, "")] ?? []),
    );
  }

  it("choose, read for, and check only the settings a kind declares", async () => {
    // A test-only kind declaring the quality profile alone: its stale root
    // folder default is neither read for nor checked.
    const onlyProfile = await instance();
    const profileOutcome = await chooseDefaults(
      onlyProfile.client,
      "movie",
      ["qualityProfile"],
      { qualityProfile: "Example Bluray", rootFolder: "/stale" },
      undefined,
    );
    expect(onlyProfile.calls.map((call) => call.url.pathname)).toEqual(["/api/v3/qualityprofile"]);
    expect(profileOutcome.ok).toBe(true);
    if (profileOutcome.ok) {
      expect(Object.keys(profileOutcome.chosen)).toEqual(["qualityProfile"]);
      expect(profileOutcome.chosen.qualityProfile?.profile.name).toBe("Example Bluray");
    }

    // One declaring the root folder alone: two profiles and none configured
    // would be ambiguous, but a profile is not its to choose.
    const onlyFolder = await instance();
    const folderOutcome = await chooseDefaults(
      onlyFolder.client,
      "movie",
      ["rootFolder"],
      {},
      undefined,
    );
    expect(onlyFolder.calls.map((call) => call.url.pathname)).toEqual([
      "/api/v3/rootfolder",
      "/api/v3/qualityprofile",
    ]);
    expect(folderOutcome.ok).toBe(true);
    if (folderOutcome.ok) {
      expect(folderOutcome.chosen).toEqual({ rootFolder: "/media/example/movies" });
    }
  });

  it("read the quality profiles best-effort only for a kind that does not choose one", async () => {
    const folders = await fixtureBody("radarr", "rootfolder");
    const failing = () =>
      libraryHarness("radarr", (call) =>
        call.url.pathname.endsWith("/qualityprofile")
          ? jsonResponse({ message: "unavailable" }, 500)
          : jsonResponse(folders),
      );

    const onlyFolder = await chooseDefaults(
      failing().client,
      "movie",
      ["rootFolder"],
      {},
      undefined,
    );
    expect(onlyFolder).toEqual({
      ok: true,
      chosen: { rootFolder: "/media/example/movies" },
      profiles: undefined,
    });

    const both = await chooseDefaults(
      failing().client,
      "movie",
      kindProfiles.movie.settings,
      {},
      undefined,
    );
    expect(both.ok).toBe(false);
    if (!both.ok) {
      expect(both.errors.map((error) => error.code)).toEqual(["unexpected_response"]);
    }
  });

  it("report every declared setting's problems, root folder first", async () => {
    const both = await instance();
    const outcome = await chooseDefaults(
      both.client,
      "movie",
      kindProfiles.movie.settings,
      { rootFolder: "/stale" },
      undefined,
    );
    expect(both.calls.map((call) => call.url.pathname)).toEqual([
      "/api/v3/rootfolder",
      "/api/v3/qualityprofile",
    ]);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.errors.map((error) => [error.code, error.message])).toEqual([
        [
          "deployment_configuration",
          "ARR_MCP_MEDIA_MOVIE_ROOT_FOLDER names a root folder the source of movies does not have",
        ],
        [
          "deployment_configuration",
          "the source of movies has several quality profiles and ARR_MCP_MEDIA_MOVIE_QUALITY_PROFILE is not set",
        ],
      ]);
    }
  });
});
