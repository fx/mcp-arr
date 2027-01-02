import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type MediaRecordKind, mediaRecordKinds } from "../src/adapters/library/model.js";
import type { FetchLike } from "../src/http/client.js";
import { createWorkflowState, type WorkflowState } from "../src/state/workflow.js";
import { findToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import { type ToolError, toolErrorForReferenceFailure } from "../src/tools/errors.js";
import { wrongKindAdvice } from "../src/tools/media-reference-advice.js";
import type { ToolName } from "../src/tools/names.js";
import { libraryQueryInputSchema } from "../src/tools/schemas/library.js";
import { activityFixture } from "./support/activity.js";
import { fixtureBody, jsonResponse } from "./support/library.js";
import {
  type LidarrInstance,
  lidarrInstanceEnvironment,
  startLidarrInstance,
} from "./support/lidarr-instance.js";
import { reprocessAnswer } from "./support/manual-import.js";
import { createMediaInstances, type MediaInstances } from "./support/media.js";
import { createTestToolContext, sampleReferences } from "./support/tool-context.js";

/**
 * What a caller is told when it passes a media reference of the wrong kind.
 *
 * A metadata lookup result carries a reference of its own, which only an add
 * takes, and `existing.reference` where the library holds the title. Each
 * piece of advice is followed here against the same stand-in that refused the
 * call, and the record then asked for is a literal of that stand-in's library.
 */

type Application = "sonarr" | "radarr" | "lidarr";
type LookupKind = "series_lookup" | "movie_lookup" | "artist_lookup" | "album_lookup";
type Args = Record<string, unknown>;

/** Titles the stand-ins' libraries hold, and ones only their metadata sources know. */
const titles: Readonly<
  Record<
    LookupKind,
    { application: Application; kind: string; held: string; recordId: string; unheld: string }
  >
> = {
  series_lookup: {
    application: "sonarr",
    kind: "series",
    held: "tvdb:100001",
    recordId: "12",
    unheld: "tvdb:100004",
  },
  movie_lookup: {
    application: "radarr",
    kind: "movie",
    held: "tmdb:200001",
    recordId: "8",
    unheld: "tmdb:200004",
  },
  artist_lookup: {
    application: "lidarr",
    kind: "artist",
    held: "lidarr:00000000-0000-4000-8000-000000000083",
    recordId: "17",
    unheld: "lidarr:00000000-0000-4000-8000-000000000002",
  },
  album_lookup: {
    application: "lidarr",
    kind: "album",
    held: "lidarr:00000000-0000-4000-8000-000000000001",
    recordId: "63",
    unheld: "lidarr:00000000-0000-4000-8000-000000000004",
  },
};

const lookupKinds = Object.keys(titles) as LookupKind[];

const passExisting =
  "This is the lookup result's own reference. In a new call, pass that result's existing.reference instead. ";
const artistNeeded = " That view needs the artist's library reference, not a lookup result's.";
const addFirst = (name: string, term: string) =>
  `${passExisting}If it has no existing, look for the title in arr_library_query, view ${name}; if the library does not hold it, add it first with arr_library_change, intent add_media, then look it up again by its metadata id (${term}) and pass the existing.reference of that result.`;
const lookInLibrary: Readonly<Record<LookupKind, string>> = {
  series_lookup: `${passExisting}If it has no existing, look for the title in arr_library_query, view series.`,
  movie_lookup: `${passExisting}If it has no existing, look for the title in arr_library_query, view movies.`,
  artist_lookup: `${passExisting}If it has no existing, look for the title in arr_library_query, view artists.`,
  album_lookup: `${passExisting}If it has no existing, look for the title in arr_library_query, view albums.${artistNeeded}`,
};
const addAdvice: Readonly<Record<LookupKind, string>> = {
  series_lookup: addFirst("series", "tvdb:<id>"),
  movie_lookup: addFirst("movies", "tmdb:<id>"),
  artist_lookup: addFirst("artists", "lidarr:<id>"),
  album_lookup: addFirst("albums", "lidarr:<id>") + artistNeeded,
};
const viewAdvice = (name: string, parent?: string) =>
  `Pass a record's reference from arr_library_query, view ${name}.${
    parent === undefined
      ? ""
      : ` That view needs the ${parent}'s library reference, not a lookup result's.`
  }`;
const accepts = (kinds: string) =>
  `This intent cannot act on that record. For this application it accepts only these kinds: ${kinds}.`;
const artistsOrOneAlbum =
  "This filter takes the library references of artists, or of exactly one album alone. Ask for an album in a call of its own.";

/**
 * The write routes the media stand-in does not serve, answered over its own
 * recording of every request. A replaced record is what a later read gives.
 */
function withWrites(instances: MediaInstances): FetchLike {
  return async (input, init) => {
    const unserved = await instances.fetch(input, init);
    const sent = instances.requests.at(-1);
    if (sent === undefined || sent.application === "prowlarr" || sent.application === "lidarr") {
      return unserved;
    }
    const record = /^(?:series|movie)\/\d+$/u.test(sent.route);
    if (sent.method === "PUT" && record) {
      instances.serve(sent.application, sent.route, sent.body);
      return jsonResponse(sent.body, 202);
    }
    if (sent.method === "DELETE" && record) {
      return new Response(null, { status: 200 });
    }
    if (sent.method === "POST" && sent.route === "manualimport") {
      const rows = JSON.parse(String(init.body)) as readonly Args[];
      reprocessed.push(rows);
      return jsonResponse(rows.map((row) => reprocessAnswer(row)));
    }
    if (sent.method === "POST" && sent.route === "command") {
      return jsonResponse({ ...sent.body, id: 9_001, status: "queued" }, 201);
    }
    return unserved;
  };
}

/** A recorded activity page whose first row is filed under the title held here. */
function pageOf(field: "seriesId" | "artistId", page: { records: readonly Args[] }) {
  const id = { seriesId: 12, artistId: 17 }[field];
  const [first, ...others] = page.records;
  const other = { ...first, id: 9_001, [field]: 999 };
  const records = [{ ...first, [field]: id }, ...others, other];
  return { ...page, totalRecords: records.length, records };
}

let media: MediaInstances;
let lidarr: LidarrInstance;
let state: WorkflowState;
/** What each Sonarr or Radarr reprocess sent: a list, which the stand-in does not record. */
let reprocessed: (readonly Args[])[];
let contexts: Readonly<Record<Application, ToolContext>>;

beforeEach(async () => {
  media = await createMediaInstances();
  lidarr = await startLidarrInstance();
  state = createWorkflowState();
  reprocessed = [];
  const mediaApplications = createTestToolContext({ fetch: withWrites(media), state });
  contexts = {
    sonarr: mediaApplications,
    radarr: mediaApplications,
    lidarr: createTestToolContext({ environment: lidarrInstanceEnvironment(lidarr), state }),
  };
  const empty = { page: 1, pageSize: 25, totalRecords: 0, records: [] };
  media.serve("sonarr", "release", []);
  // Each holds rows of other titles too, so a filter that reached it shows.
  media.serve("sonarr", "queue", pageOf("seriesId", await activityFixture("sonarr", "queue")));
  media.serve(
    "sonarr",
    "blocklist",
    pageOf("seriesId", await activityFixture("sonarr", "blocklist")),
  );
  const lidarrQueue = pageOf("artistId", await activityFixture("lidarr", "queue"));
  lidarr.answerRead("queue", () => lidarrQueue);
  media.serve("sonarr", "history/series", []);
  media.serve("sonarr", "series", await fixtureBody("sonarr", "series"));
  media.serve("sonarr", "episode", await fixtureBody("sonarr", "episode"));
  media.serve("radarr", "moviefile", []);
  media.serve("radarr", "release", []);
  media.serve("radarr", "movie", await fixtureBody("radarr", "movie"));
  media.serve("radarr", "collection", await fixtureBody("radarr", "collection"));
  media.serve("radarr", "rename", await fixtureBody("radarr", "rename"));
  media.serve("sonarr", "rename", await fixtureBody("sonarr", "rename"));
  media.serve("radarr", "queue", await activityFixture("radarr", "queue"));
  for (const application of ["sonarr", "radarr"] as const) {
    for (const route of ["manualimport", "qualitydefinition", "language"]) {
      media.serve(application, route, await fixtureBody(application, route));
    }
    // A second root folder, so that a move to it is one.
    media.serve(application, "rootfolder", [
      { id: 2, path: "/media/example/archive", accessible: true, freeSpace: 1_000_000_000 },
      { id: 1, path: "/media/example/current", accessible: true, freeSpace: 1_000_000_000 },
    ]);
  }
  lidarr.proposeRenames([
    {
      artistId: 17,
      albumId: 63,
      trackNumbers: [1],
      trackFileId: 603,
      existingPath: "Example Album/01.flac",
      newPath: "Example Album/01 - Example Track.flac",
    },
  ]);
  for (const route of ["history", "blocklist"]) {
    lidarr.answerRead(route, () => empty);
  }
  for (const route of ["track", "manualimport", "release"]) {
    lidarr.answerRead(route, () => []);
  }
});

afterEach(async () => {
  await lidarr.close();
});

/** One call, its plan or receipt, and the one application's outcome. */
async function run(application: Application, tool: ToolName, args: Args) {
  const definition = findToolDefinition(tool);
  const parsed = definition?.inputSchema.safeParse(args);
  if (definition === undefined || parsed?.success !== true) {
    throw new Error(`Arguments rejected by the published schema: ${parsed?.error?.message}`);
  }
  const result = await definition.handle(contexts[application], parsed.data);
  expect(definition.outputSchema.safeParse(result).success).toBe(true);
  const [outcome, ...rest] = result.applications;
  if (outcome === undefined || rest.length > 0) {
    throw new Error("Expected exactly one outcome");
  }
  return { outcome, mutation: result.mutation };
}

async function call(application: Application, tool: ToolName, args: Args) {
  return (await run(application, tool, args)).outcome;
}

interface Item {
  readonly reference: string;
  readonly kind: string;
  readonly id?: string;
  readonly existing?: { readonly reference: string; readonly id: string };
  readonly rootFolder?: { readonly reference: string };
  readonly sonarr?: { readonly tvdbId?: unknown };
  readonly radarr?: { readonly tmdbId?: unknown };
  readonly lidarr?: { readonly kind?: string };
  readonly media?: { readonly id: string; readonly reference: string };
  readonly episode?: { readonly id: string; readonly reference: string };
}

async function view(application: Application, args: Args): Promise<readonly Item[]> {
  const outcome = await call(application, "arr_library_query", {
    ...args,
    applications: [application],
  });
  expect(outcome.error).toBeUndefined();
  return (outcome.data as { items: readonly Item[] }).items;
}

/** The reference a library view gives now for one record, where the advice says to look. */
async function listedReference(application: Application, args: Args, id: string): Promise<string> {
  const item = (await view(application, args)).find((candidate) => candidate.id === id);
  if (item === undefined) {
    throw new Error(`No record ${id} in view ${String(args.view)} of ${application}`);
  }
  return item.reference;
}

async function lookUp(kind: LookupKind, term: string): Promise<Item> {
  const { application, kind: record } = titles[kind];
  const found = (await view(application, { view: "lookup", term })).filter(
    (item) => item.lidarr?.kind === undefined || item.lidarr.kind === record,
  );
  expect(found).toHaveLength(1);
  return found[0] as Item;
}

/** The library reference of a title the library holds, from its lookup result. */
function existingOf(item: Item, id: string): string {
  expect(item.existing?.id).toBe(id);
  return item.existing?.reference ?? "";
}

async function queueOf(application: Application): Promise<readonly Item[]> {
  const outcome = await call(application, "arr_activity_query", {
    view: "queue",
    applications: [application],
  });
  expect(outcome.error).toBeUndefined();
  return (outcome.data as { items: readonly Item[] }).items;
}

interface Sent {
  readonly method: string;
  readonly route: string;
  readonly query: Readonly<Record<string, string | readonly string[]>>;
  readonly body?: unknown;
}

/** Every request sent so far but the version check each call may make first. */
function requests(application: Application): readonly Sent[] {
  const all: readonly Sent[] = application === "lidarr" ? lidarr.requests : media.requests;
  return all.filter((request) => request.route !== "system/status");
}

/** The errors of one outcome, the call's own or its items'. */
function errorsOf(outcome: Awaited<ReturnType<typeof call>>): readonly ToolError[] {
  return [outcome.error, ...(outcome.items ?? []).map((item) => item.error)].filter(
    (error) => error !== undefined,
  );
}

async function expectRefused(
  application: Application,
  tool: ToolName,
  args: Args,
  expected: Partial<ToolError>,
): Promise<void> {
  const before = requests(application).length;
  const errors = errorsOf(await call(application, tool, args));
  expect(requests(application).slice(before)).toEqual([]);
  expect(errors).not.toEqual([]);
  for (const error of errors) {
    expect(error).toMatchObject(expected);
  }
}

/** The call goes ahead and asks the application for this record. */
async function expectAccepted(
  application: Application,
  tool: ToolName,
  args: Args,
  route: string,
  query: Args = {},
): Promise<readonly Item[]> {
  const before = requests(application).length;
  const outcome = await call(application, tool, args);
  expect(errorsOf(outcome)).toEqual([]);
  expect(requests(application).slice(before)).toContainEqual(
    expect.objectContaining({ route, query: expect.objectContaining(query) }),
  );
  return (outcome.data as { items?: readonly Item[] } | undefined)?.items ?? [];
}

/** The call records a plan with exactly these effects, having read this record. */
async function expectPlanned(
  application: Application,
  tool: ToolName,
  args: Args,
  route: string,
  effects: readonly Args[],
): Promise<void> {
  expect(args.mode).toBe("plan");
  const before = requests(application).length;
  const { outcome, mutation } = await run(application, tool, args);
  expect(errorsOf(outcome)).toEqual([]);
  expect(mutation?.plan).toMatch(/^pln_/u);
  expect(mutation?.predictedEffects).toEqual(effects);
  const sent = requests(application).slice(before);
  expect(sent).toContainEqual(expect.objectContaining({ route }));
  expect(sent.filter((request) => request.method !== "GET")).toEqual([]);
}

async function configurationOf(
  application: Application,
  domain: "root_folders" | "quality_profiles" | "metadata_profiles",
): Promise<string> {
  const outcome = await call(application, "arr_config_observe", {
    domain,
    applications: [application],
  });
  const reference = (outcome.data as { records: readonly { reference: string }[] }).records[0]
    ?.reference;
  if (reference === undefined) {
    throw new Error(`No ${domain} on ${application}`);
  }
  return reference;
}

type MediaLookup = "series_lookup" | "movie_lookup";

/** The lookup result of a held title, which the metadata source does not mark as held. */
async function lookUpUnmarked(lookup: MediaLookup): Promise<Item> {
  const { kind, held, recordId } = titles[lookup];
  const application = lookup === "series_lookup" ? "sonarr" : "radarr";
  const record = media.catalog(application).find((entry) => String(entry.id) === recordId);
  const { id, ...unmarked } = record ?? {};
  expect(id).toBe(Number(recordId));
  // The stand-in reads the record from the same list, so it is served apart.
  media.serve(application, `${kind}/${recordId}`, record);
  media.serve(application, `${kind}/lookup`, [unmarked]);
  const result = await lookUp(lookup, held);
  expect(result.existing).toBeUndefined();
  return result;
}

/**
 * The ids the stand-ins give what they create: they number it from 501 and from
 * 90,001, and an album's new artist takes the first of those.
 */
const createdIds: Readonly<Record<LookupKind, string>> = {
  series_lookup: "501",
  movie_lookup: "501",
  artist_lookup: "90001",
  album_lookup: "90002",
};

/**
 * Adds a title the library lacks, and returns the reference a new lookup gives
 * for the record. A Sonarr or Radarr title is first looked for in the library, as
 * the advice says.
 */
async function addedReference(lookup: LookupKind, reference: string): Promise<string> {
  const { application, held, unheld } = titles[lookup];
  if (application !== "lidarr") {
    const listed = await view(application, {
      view: application === "sonarr" ? "series" : "movies",
    });
    const terms = listed.map(({ sonarr, radarr }) =>
      sonarr === undefined ? `tmdb:${radarr?.tmdbId}` : `tvdb:${sonarr.tvdbId}`,
    );
    expect(terms).toContain(held);
    expect(terms).not.toContain(unheld);
    // Monitored, so that a plan has monitoring to stop, and with a folder to scan.
    media.answerCreatesWith(application, {
      monitored: true,
      path: "/media/example/current/Example Added Title",
    });
  }
  const added = await call(application, "arr_library_change", {
    intent: "add_media",
    mode: "apply",
    application,
    lookup: reference,
    rootFolder: await configurationOf(application, "root_folders"),
    qualityProfile: await configurationOf(application, "quality_profiles"),
    ...(application === "lidarr"
      ? { metadataProfile: await configurationOf(application, "metadata_profiles") }
      : {}),
    monitor: "all",
    searchOnAdd: false,
  });
  expect(errorsOf(added)).toEqual([]);
  return existingOf(await lookUp(lookup, unheld), createdIds[lookup]);
}

interface Site {
  readonly name: string;
  readonly lookup: LookupKind;
  readonly tool: ToolName;
  readonly args: (reference: string) => Args;
  readonly message: string;
  /** What is asked of the application for the record held, by its library id. */
  readonly route: string;
  readonly query?: Args;
  /** Where this server filters the answer itself: the title each row names. */
  readonly rows?: (item: Item) => string | undefined;
  /** What the plan of a call in plan mode predicts. */
  readonly effects?: readonly Args[];
  /** The one command the same call sends in apply mode. */
  readonly command?: Args;
}

/** One place for each way a tool reads a media reference that names a record. */
const sites: readonly Site[] = [
  {
    name: "arr_library_query seasons",
    lookup: "series_lookup",
    tool: "arr_library_query",
    args: (series) => ({ view: "seasons", series, applications: ["sonarr"] }),
    message: "sonarr: series must name a series record",
    route: "series/12",
  },
  {
    name: "arr_library_query series, as a filter",
    lookup: "series_lookup",
    tool: "arr_library_query",
    args: (series) => ({ view: "series", media: [series], applications: ["sonarr"] }),
    message: "sonarr: media must name a series record",
    route: "series",
    rows: (item) => item.id,
  },
  {
    name: "arr_release_search of a season",
    lookup: "series_lookup",
    tool: "arr_release_search",
    args: (series) => ({ target: "sonarr_season", series, seasonNumber: 1 }),
    message: "sonarr: series must name a series record",
    route: "release",
    query: { seriesId: "12", seasonNumber: "1" },
  },
  {
    name: "arr_search_start of a series",
    lookup: "series_lookup",
    tool: "arr_search_start",
    args: (series) => ({ target: "sonarr_series", mode: "plan", series }),
    message: "sonarr: series must name a series record",
    route: "series/12",
    effects: [
      {
        application: "sonarr",
        severity: "consequential",
        summary: "run SeriesSearch for 1 selected item(s), which may grab and download releases",
      },
    ],
    command: { name: "SeriesSearch", seriesId: 12 },
  },
  {
    name: "arr_activity_query queue",
    lookup: "series_lookup",
    tool: "arr_activity_query",
    args: (series) => ({ view: "queue", media: [series], applications: ["sonarr"] }),
    message: "sonarr: media must name a series record",
    route: "queue",
    rows: (item) => item.media?.id,
  },
  {
    name: "arr_activity_query blocklist",
    lookup: "series_lookup",
    tool: "arr_activity_query",
    args: (series) => ({ view: "blocklist", media: [series], applications: ["sonarr"] }),
    message: "sonarr: media must name a series record",
    route: "blocklist",
    rows: (item) => item.media?.id,
  },
  {
    name: "arr_activity_query history",
    lookup: "series_lookup",
    tool: "arr_activity_query",
    args: (series) => ({ view: "history", media: [series], applications: ["sonarr"] }),
    message: "sonarr: media must name a series record",
    route: "history/series",
    query: { seriesId: "12" },
  },
  {
    name: "arr_library_query movie_files",
    lookup: "movie_lookup",
    tool: "arr_library_query",
    args: (movie) => ({ view: "movie_files", movie, applications: ["radarr"] }),
    message: "radarr: movie must name a movie record",
    route: "moviefile",
    query: { movieId: "8" },
  },
  {
    name: "arr_release_search of a movie",
    lookup: "movie_lookup",
    tool: "arr_release_search",
    args: (movie) => ({ target: "radarr_movie", movie }),
    message: "radarr: movie must name a movie record",
    route: "release",
    query: { movieId: "8" },
  },
  {
    name: "arr_import_inspect of a series folder",
    lookup: "series_lookup",
    tool: "arr_import_inspect",
    args: (series) => ({ source: "library_context", media: series }),
    message: "sonarr: media must name a record of kind series",
    route: "manualimport",
    query: { seriesId: "12" },
  },
  {
    name: "arr_import_inspect of a movie folder",
    lookup: "movie_lookup",
    tool: "arr_import_inspect",
    args: (movie) => ({ source: "library_context", media: movie }),
    message: "radarr: media must name a record of kind movie",
    route: "manualimport",
    query: { movieId: "8" },
  },
  {
    name: "arr_library_query albums",
    lookup: "artist_lookup",
    tool: "arr_library_query",
    args: (artist) => ({ view: "albums", artist, applications: ["lidarr"] }),
    message: "lidarr: artist must name a artist record",
    route: "album",
    query: { artistId: "17" },
  },
  {
    name: "arr_activity_query history of an artist",
    lookup: "artist_lookup",
    tool: "arr_activity_query",
    args: (artist) => ({ view: "history", media: [artist], applications: ["lidarr"] }),
    message: "lidarr: media must name a artist record",
    route: "history",
    query: { artistIds: "17" },
  },
  {
    name: "arr_import_inspect of an artist folder",
    lookup: "artist_lookup",
    tool: "arr_import_inspect",
    args: (artist) => ({ source: "library_context", media: artist }),
    message: "lidarr: media must name a record of kind artist",
    route: "manualimport",
    query: { artistId: "17" },
  },
  {
    name: "arr_library_query tracks",
    lookup: "album_lookup",
    tool: "arr_library_query",
    args: (album) => ({ view: "tracks", album, applications: ["lidarr"] }),
    message: "lidarr: album must name a album record",
    route: "track",
    query: { albumId: "63" },
  },
  {
    name: "arr_release_search of an album",
    lookup: "album_lookup",
    tool: "arr_release_search",
    args: (album) => ({ target: "lidarr_album", album }),
    message: "lidarr: album must name a album record",
    route: "release",
    query: { albumId: "63" },
  },
  {
    name: "arr_activity_query history of one album",
    lookup: "album_lookup",
    tool: "arr_activity_query",
    args: (album) => ({ view: "history", media: [album], applications: ["lidarr"] }),
    message: "lidarr: media must name a album record",
    route: "history",
    query: { albumId: "63" },
  },
];

describe("a lookup result's own reference where a library record is required", () => {
  it.each(sites)(
    "$name: refuses it, and takes the result's existing.reference",
    async ({ lookup, tool, args, message, route, query, rows, effects, command }) => {
      const { application, held, recordId } = titles[lookup];
      const result = await lookUp(lookup, held);

      await expectRefused(application, tool, args(result.reference), {
        code: "invalid_input",
        recoverable: true,
        message,
        remediation: addAdvice[lookup],
      });
      const corrected = args(existingOf(result, recordId));
      if (effects !== undefined) {
        await expectPlanned(application, tool, corrected, route, effects);
        const before = requests(application).length;
        const applied = await call(application, tool, { ...corrected, mode: "apply" });
        expect(errorsOf(applied)).toEqual([]);
        expect(applied.status).toBe("ok");
        const sent = requests(application)
          .slice(before)
          .filter((request) => request.method !== "GET");
        expect(sent.map(({ method, route, body }) => ({ method, route, body }))).toEqual([
          { method: "POST", route: "command", body: command },
        ]);
        return;
      }
      const items = await expectAccepted(application, tool, corrected, route, query);
      if (rows !== undefined) {
        expect([...new Set(items.map(rows))]).toEqual([recordId]);
      }
    },
  );

  const afterAdd: readonly (readonly [
    lookup: LookupKind,
    tool: ToolName,
    args: (reference: string) => Args,
    route: string,
    query: Args,
  ])[] = [
    [
      "series_lookup",
      "arr_library_query",
      (series) => ({ view: "seasons", series, applications: ["sonarr"] }),
      "series/501",
      {},
    ],
    [
      "series_lookup",
      "arr_import_inspect",
      (series) => ({ source: "library_context", media: series }),
      "manualimport",
      { seriesId: "501" },
    ],
    [
      "movie_lookup",
      "arr_library_change",
      (movie) => ({ intent: "set_monitoring", mode: "plan", items: [movie], monitored: false }),
      "movie/501",
      {},
    ],
    [
      "movie_lookup",
      "arr_import_inspect",
      (movie) => ({ source: "library_context", media: movie }),
      "manualimport",
      { movieId: "501" },
    ],
    [
      "artist_lookup",
      "arr_library_query",
      (artist) => ({ view: "albums", artist, applications: ["lidarr"] }),
      "album",
      { artistId: "90001" },
    ],
    [
      "album_lookup",
      "arr_library_query",
      (album) => ({ view: "tracks", album, applications: ["lidarr"] }),
      "track",
      { albumId: "90002" },
    ],
  ];

  it.each(afterAdd)(
    "%s of a title the library does not hold, for %s: is taken once the title is added and looked up by its id",
    async (lookup, tool, args, route, query) => {
      const { application, unheld } = titles[lookup];
      const result = await lookUp(lookup, unheld);
      expect(result.existing).toBeUndefined();
      await expectRefused(application, tool, args(result.reference), {
        // The Radarr change refuses by another code.
        ...(tool === "arr_library_change"
          ? { code: "unsupported_capability", recoverable: false }
          : { code: "invalid_input", recoverable: true }),
        remediation: addAdvice[lookup],
      });

      const corrected = args(await addedReference(lookup, result.reference));
      if (tool === "arr_library_change") {
        await expectPlanned(application, tool, corrected, route, [
          {
            application: "radarr",
            severity: "consequential",
            summary: "stop monitoring 1 record(s)",
          },
        ]);
      } else {
        await expectAccepted(application, tool, corrected, route, query);
      }
    },
  );

  it("takes the reference the named view gives for a held title the lookup does not mark, without an add", async () => {
    const { id, ...unmarked } = lidarr.artists().find((artist) => artist.id === 17) ?? {};
    expect(id).toBe(17);
    lidarr.answerRead("artist/lookup", () => [unmarked]);
    const result = await lookUp("artist_lookup", titles.artist_lookup.held);
    expect(result.existing).toBeUndefined();
    const albums = (artist?: string) => ({ view: "albums", artist, applications: ["lidarr"] });

    await expectRefused("lidarr", "arr_library_query", albums(result.reference), {
      code: "invalid_input",
      recoverable: true,
      remediation: addAdvice.artist_lookup,
    });
    const listed = (await view("lidarr", { view: "artists" })).find((item) => item.id === "17");
    await expectAccepted("lidarr", "arr_library_query", albums(listed?.reference), "album", {
      artistId: "17",
    });
    expect(lidarr.writes).toEqual([]);
  });
});

describe("a correction of a Lidarr import candidate", () => {
  it.each([
    {
      field: "media",
      lookup: "artist_lookup",
      message: "lidarr: media must name a artist record",
    },
    {
      field: "album",
      lookup: "album_lookup",
      message: "lidarr: album must name a album record",
    },
  ] as const)(
    "mapping.$field: refuses a lookup result's own reference, and takes its existing.reference",
    async ({ field, lookup, message }) => {
      // The recorded files are mapped to album 32 of artist 7. Each case moves
      // them to album 63, which the library holds under artist 17.
      const files = await fixtureBody<readonly Args[]>("lidarr", "manualimport");
      lidarr.answerRead("manualimport", () => files);
      lidarr.answerReprocess((sent) =>
        sent.map((element) => {
          const album = lidarr.albums().find(({ id }) => id === element.albumId);
          return {
            ...files.find((file) => file.path === element.path),
            artist: lidarr.artists().find(({ id }) => id === element.artistId),
            album,
            albumReleaseId: (album?.releases as readonly Args[] | undefined)?.[0]?.id,
            tracks: [],
          };
        }),
      );
      const artist = (await view("lidarr", { view: "artists" })).find((item) => item.id === "17");
      const album = (await view("lidarr", { view: "albums", artist: artist?.reference })).find(
        (item) => item.id === "63",
      );
      const scanned = await call("lidarr", "arr_import_inspect", {
        source: "library_context",
        media: artist?.reference,
      });
      expect(errorsOf(scanned)).toEqual([]);
      const [candidate] = (scanned.data as { candidates: readonly Item[] }).candidates;
      const result = await lookUp(lookup, titles[lookup].held);
      const reprocess = (reference: string) => ({
        source: "candidate_reprocess",
        candidate: candidate?.reference,
        mapping: { media: artist?.reference, album: album?.reference, [field]: reference },
      });

      await expectRefused("lidarr", "arr_import_inspect", reprocess(result.reference), {
        code: "invalid_input",
        recoverable: true,
        message,
        remediation: addAdvice[lookup],
      });

      const before = requests("lidarr").length;
      const corrected = await call(
        "lidarr",
        "arr_import_inspect",
        reprocess(existingOf(result, titles[lookup].recordId)),
      );
      expect(errorsOf(corrected)).toEqual([]);
      expect(corrected.status).toBe("ok");
      const sent = requests("lidarr")
        .slice(before)
        .filter((request) => request.method !== "GET");
      expect(sent.map(({ method, route }) => ({ method, route }))).toEqual([
        { method: "POST", route: "manualimport" },
      ]);
      const rows = sent[0]?.body as readonly Args[];
      expect(rows).toHaveLength(11);
      expect(rows.map(({ path, artistId, albumId }) => ({ path, artistId, albumId }))).toEqual(
        files.map(({ path }) => ({ path, artistId: 17, albumId: 63 })),
      );

      const { candidates, albums } = corrected.data as {
        candidates: readonly Item[];
        albums: readonly Args[];
      };
      const mapped = {
        media: expect.objectContaining({ kind: "artist", id: "17" }),
        album: expect.objectContaining({ kind: "album", id: "63" }),
      };
      expect(candidates).toHaveLength(11);
      for (const published of candidates) {
        expect(published).toMatchObject(mapped);
      }
      expect(albums).toEqual([
        {
          ...mapped,
          releases: ["193"],
          mixed: false,
          members: 11,
          candidates: candidates.map(({ reference }) => reference),
          context: [],
        },
      ]);
    },
  );
});

describe("a correction of a Sonarr or Radarr import candidate", () => {
  /** The references a correction may name, each of or under the title held. */
  async function referencesOf(application: "sonarr" | "radarr") {
    const lookup = application === "sonarr" ? "series_lookup" : "movie_lookup";
    const result = await lookUp(lookup, titles[lookup].held);
    const shared = {
      lookup: result.reference,
      held: existingOf(result, titles[lookup].recordId),
    };
    if (application === "radarr") {
      const [collection] = await view("radarr", { view: "collections" });
      return { ...shared, collection: collection?.reference };
    }
    return { ...shared, pilot: await episodeReference("1001") };
  }

  /** The reference of an episode, from the view of the series the series view gives. */
  async function episodeReference(id: string) {
    const series = await listedReference("sonarr", { view: "series" }, "12");
    return listedReference("sonarr", { view: "episodes", series }, id);
  }

  /** A file of the title's folder, which the application matched to another title. */
  async function mismatched(application: "sonarr" | "radarr", folder: string) {
    const rows = await fixtureBody<readonly Args[]>(application, "manualimport");
    const wrong =
      application === "sonarr"
        ? { series: { id: 13, title: "Example Anime" }, episodes: [{ id: 1002 }] }
        : { movie: { id: 9, title: "Example Awaited Movie" } };
    media.serve(application, "manualimport", [{ ...rows[0], ...wrong }]);
    const scanned = await call(application, "arr_import_inspect", {
      source: "library_context",
      media: folder,
    });
    expect(errorsOf(scanned)).toEqual([]);
    const { candidates } = scanned.data as { candidates: readonly Item[] };
    expect(candidates).toHaveLength(1);
    return candidates[0]?.reference;
  }

  /** The correction goes ahead, and the one file is sent mapped to exactly these records. */
  async function expectCorrected(
    application: "sonarr" | "radarr",
    candidate: string | undefined,
    mapping: Args,
    expected: Args,
  ): Promise<void> {
    const outcome = await call(application, "arr_import_inspect", {
      source: "candidate_reprocess",
      candidate,
      mapping,
    });
    expect(errorsOf(outcome)).toEqual([]);
    expect(outcome.status).toBe("ok");
    expect(reprocessed).toHaveLength(1);
    expect(
      reprocessed[0]?.map(({ seriesId, episodeIds, movieId }) => ({
        seriesId,
        episodeIds,
        movieId,
      })),
    ).toEqual([expected]);
  }

  type References = Readonly<Record<string, string | undefined>>;
  const corrections: readonly {
    readonly name: string;
    readonly application: "sonarr" | "radarr";
    readonly wrong: (references: References) => Args;
    /** Runs after the refusal, so that a view it reads is the one the caller is sent to. */
    readonly right: (references: References) => Args | Promise<Args>;
    readonly message: string;
    readonly remediation: string;
    readonly sent: Args;
  }[] = [
    {
      name: "a series lookup result as the series",
      application: "sonarr",
      wrong: ({ lookup }) => ({ media: lookup }),
      right: ({ held }) => ({ media: held }),
      message: "sonarr: media must name a series record",
      remediation: addAdvice.series_lookup,
      sent: { seriesId: 12 },
    },
    {
      name: "an episode as the series",
      application: "sonarr",
      wrong: ({ pilot }) => ({ media: pilot, episodes: [pilot] }),
      right: async ({ pilot }) => ({
        media: await listedReference("sonarr", { view: "series" }, "12"),
        episodes: [pilot],
      }),
      message: "sonarr: media must name a series record",
      remediation: viewAdvice("series"),
      sent: { seriesId: 12, episodeIds: [1001] },
    },
    {
      name: "a series as the episode",
      application: "sonarr",
      wrong: ({ held }) => ({ media: held, episodes: [held] }),
      right: async ({ held }) => ({ media: held, episodes: [await episodeReference("1001")] }),
      message: "sonarr: episodes must name a episode record",
      remediation: viewAdvice("episodes", "series"),
      sent: { seriesId: 12, episodeIds: [1001] },
    },
    {
      name: "a series lookup result after an episode",
      application: "sonarr",
      wrong: ({ held, pilot, lookup }) => ({ media: held, episodes: [pilot, lookup] }),
      right: async ({ held, pilot }) => ({
        media: held,
        episodes: [pilot, await episodeReference("1003")],
      }),
      message: "sonarr: episodes must name a episode record",
      remediation: viewAdvice("episodes", "series"),
      sent: { seriesId: 12, episodeIds: [1001, 1003] },
    },
    {
      name: "a movie lookup result as the movie",
      application: "radarr",
      wrong: ({ lookup }) => ({ media: lookup }),
      right: ({ held }) => ({ media: held }),
      message: "radarr: media must name a movie record",
      remediation: addAdvice.movie_lookup,
      sent: { movieId: 8 },
    },
    {
      name: "a collection as the movie",
      application: "radarr",
      wrong: ({ collection }) => ({ media: collection }),
      right: async () => ({ media: await listedReference("radarr", { view: "movies" }, "8") }),
      message: "radarr: media must name a movie record",
      remediation: viewAdvice("movies"),
      sent: { movieId: 8 },
    },
  ];

  it.each(corrections)(
    "$application: refuses $name, and sends the record the advice leads to",
    async ({ application, wrong, right, message, remediation, sent }) => {
      const references = await referencesOf(application);
      const candidate = await mismatched(application, references.held);
      await expectRefused(
        application,
        "arr_import_inspect",
        { source: "candidate_reprocess", candidate, mapping: wrong(references) },
        { code: "invalid_input", recoverable: true, message, remediation },
      );
      await expectCorrected(application, candidate, await right(references), sent);
    },
  );

  const unmarked = [
    { title: "held", lookup: "series_lookup", name: "series", sent: { seriesId: 12 } },
    { title: "unheld", lookup: "series_lookup", name: "series", sent: { seriesId: 501 } },
    { title: "held", lookup: "movie_lookup", name: "movies", sent: { movieId: 8 } },
    { title: "unheld", lookup: "movie_lookup", name: "movies", sent: { movieId: 501 } },
  ] as const;

  it.each(unmarked)(
    "$lookup without existing, of a title $title: refuses it as the media, and sends the record the advice leads to",
    async ({ title, lookup, name, sent }) => {
      const application = lookup === "series_lookup" ? "sonarr" : "radarr";
      const held = () => listedReference(application, { view: name }, titles[lookup].recordId);
      const candidate = await mismatched(application, await held());
      const result =
        title === "held"
          ? await lookUpUnmarked(lookup)
          : await lookUp(lookup, titles[lookup].unheld);
      expect(result.existing).toBeUndefined();
      await expectRefused(
        application,
        "arr_import_inspect",
        { source: "candidate_reprocess", candidate, mapping: { media: result.reference } },
        { code: "invalid_input", recoverable: true, remediation: addAdvice[lookup] },
      );
      const media =
        title === "held" ? await held() : await addedReference(lookup, result.reference);
      await expectCorrected(application, candidate, { media }, sent);
    },
  );

  it("takes the series and the episode an activity row names", async () => {
    const { held } = await referencesOf("sonarr");
    const candidate = await mismatched("sonarr", held);
    const row = (await queueOf("sonarr")).find((item) => item.episode?.id === "1001");
    await expectCorrected(
      "sonarr",
      candidate,
      { media: row?.media?.reference, episodes: [row?.episode?.reference] },
      { seriesId: 12, episodeIds: [1001] },
    );
  });
});

describe("a scan of a Sonarr or Radarr library folder", () => {
  const folder = (reference?: string, seasonNumber?: number) => ({
    source: "library_context",
    media: reference,
    ...(seasonNumber === undefined ? {} : { seasonNumber }),
  });

  it.each([
    { application: "sonarr", kind: "season", name: "series", id: "12", query: { seriesId: "12" } },
    { application: "sonarr", kind: "episode", name: "series", id: "12", query: { seriesId: "12" } },
    { application: "radarr", kind: "collection", name: "movies", id: "8", query: { movieId: "8" } },
  ] as const)(
    "$application: refuses a $kind, and takes the reference of the view it names",
    async ({ application, kind, name, id, query }) => {
      const [other] = await view(application, {
        view: `${kind}s`,
        ...(kind === "collection"
          ? {}
          : { series: await listedReference(application, { view: name }, id) }),
      });
      await expectRefused(application, "arr_import_inspect", folder(other?.reference), {
        code: "invalid_input",
        recoverable: true,
        message: `${application}: media must name a record of kind ${application === "sonarr" ? "series" : "movie"}`,
        remediation: viewAdvice(name),
      });
      await expectAccepted(
        application,
        "arr_import_inspect",
        folder(await listedReference(application, { view: name }, id)),
        "manualimport",
        query,
      );
    },
  );

  it.each([
    { application: "sonarr", lookup: "series_lookup", name: "series", query: { seriesId: "12" } },
    { application: "radarr", lookup: "movie_lookup", name: "movies", query: { movieId: "8" } },
  ] as const)(
    "$application: refuses the lookup result of a held title without existing, and takes the reference of the $name view",
    async ({ application, lookup, name, query }) => {
      const result = await lookUpUnmarked(lookup);
      await expectRefused(application, "arr_import_inspect", folder(result.reference), {
        code: "invalid_input",
        recoverable: true,
        remediation: addAdvice[lookup],
      });
      await expectAccepted(
        application,
        "arr_import_inspect",
        folder(await listedReference(application, { view: name }, titles[lookup].recordId)),
        "manualimport",
        query,
      );
      expect(media.writes()).toEqual([]);
    },
  );

  it.each([
    { application: "sonarr", id: "12", query: { seriesId: "12" } },
    { application: "radarr", id: "8", query: { movieId: "8" } },
  ] as const)(
    "$application: takes the title an activity row names",
    async ({ application, id, query }) => {
      const row = (await queueOf(application)).find((item) => item.media?.id === id);
      await expectAccepted(
        application,
        "arr_import_inspect",
        folder(row?.media?.reference),
        "manualimport",
        query,
      );
    },
  );

  it("narrows the scan of a series to one season", async () => {
    const [series] = await view("sonarr", { view: "series" });
    await expectAccepted(
      "sonarr",
      "arr_import_inspect",
      folder(series?.reference, 2),
      "manualimport",
      { seriesId: "12", seasonNumber: "2" },
    );
  });
});

describe("a media reference where a file reference is required", () => {
  it.each([
    {
      application: "sonarr",
      records: "series",
      recordId: "12",
      files: "episode_files",
      under: "series",
      route: "episodefile",
      id: "2001",
    },
    {
      application: "radarr",
      records: "movies",
      recordId: "8",
      files: "movie_files",
      under: "movie",
      route: "moviefile",
      id: "501",
    },
  ] as const)(
    "$application: is refused with a hint to pass a file's, which the $files view gives",
    async ({ application, records, recordId, files, under, route, id }) => {
      const recorded = await fixtureBody<readonly Args[]>(application, route);
      media.serve(application, route, recorded);
      for (const entry of recorded) {
        media.serve(application, `${route}/${String(entry.id)}`, entry);
      }
      const record = () => listedReference(application, { view: records }, recordId);
      const refused = state.references.resolve(await record(), "media_file");
      expect(refused).toEqual({ ok: false, reason: "wrong_kind", kind: "media_file" });
      expect(toolErrorForReferenceFailure("wrong_kind", "media_file", application)).toMatchObject({
        code: "stale_reference",
        recoverable: true,
        remediation:
          "Pass a media file reference instead. A new reference of the kind given here is refused as well.",
      });

      // A new reference of the kind given is refused as well.
      const again = await record();
      expect(state.references.resolve(again, "media_file")).toEqual(refused);

      const file = await listedReference(application, { view: files, [under]: again }, id);
      const deletion = { intent: "delete_file", mode: "plan", files: [file] };
      await expectPlanned(application, "arr_library_change", deletion, `${route}/${id}`, [
        { application, severity: "destructive", summary: "delete 1 file(s) from disk" },
      ]);
    },
  );
});

describe("a record of another kind", () => {
  const recordViews: readonly (readonly [
    kind: MediaRecordKind,
    view: string,
    parent: string | undefined,
  ])[] = [
    ["series", "series", undefined],
    ["season", "seasons", "series"],
    ["episode", "episodes", "series"],
    ["movie", "movies", undefined],
    ["collection", "collections", undefined],
    ["artist", "artists", undefined],
    ["album", "albums", "artist"],
    ["track", "tracks", "album"],
  ];

  it("names the view that returns a series, and then the one that returns its episodes", async () => {
    const [series] = await view("sonarr", { view: "series" });
    const [episode] = await view("sonarr", { view: "episodes", series: series?.reference });
    const ofSeason = (reference?: string) => ({
      target: "sonarr_season",
      series: reference,
      seasonNumber: 1,
    });
    await expectRefused("sonarr", "arr_release_search", ofSeason(episode?.reference), {
      code: "invalid_input",
      recoverable: true,
      remediation: viewAdvice("series"),
    });
    await expectAccepted("sonarr", "arr_release_search", ofSeason(series?.reference), "release", {
      seriesId: "12",
    });

    const ofEpisode = (reference?: string) => ({ target: "sonarr_episode", episode: reference });
    for (const wrong of [
      series?.reference,
      (await lookUp("series_lookup", titles.series_lookup.held)).reference,
    ]) {
      await expectRefused("sonarr", "arr_release_search", ofEpisode(wrong), {
        code: "invalid_input",
        recoverable: true,
        remediation: viewAdvice("episodes", "series"),
      });
    }
    await expectAccepted("sonarr", "arr_release_search", ofEpisode(episode?.reference), "release", {
      episodeId: "1001",
    });
  });

  it("names the view that returns a movie", async () => {
    const [collection] = await view("radarr", { view: "collections" });
    const ofMovie = (movie?: string) => ({ target: "radarr_movie", movie });
    await expectRefused("radarr", "arr_release_search", ofMovie(collection?.reference), {
      code: "invalid_input",
      recoverable: true,
      remediation: viewAdvice("movies"),
    });
    const [movie] = await view("radarr", { view: "movies" });
    await expectAccepted("radarr", "arr_release_search", ofMovie(movie?.reference), "release", {
      movieId: "8",
    });
  });

  it("names the views that return an artist and an album", async () => {
    const artist = (await view("lidarr", { view: "artists" })).find((item) => item.id === "17");
    const album = (await view("lidarr", { view: "albums", artist: artist?.reference })).find(
      (item) => item.id === "64",
    );

    const folder = (reference?: string) => ({ source: "library_context", media: reference });
    await expectRefused("lidarr", "arr_import_inspect", folder(album?.reference), {
      code: "invalid_input",
      recoverable: true,
      remediation: viewAdvice("artists"),
    });
    await expectAccepted(
      "lidarr",
      "arr_import_inspect",
      folder(artist?.reference),
      "manualimport",
      {
        artistId: "17",
      },
    );

    const queue = (reference?: string) => ({
      view: "queue",
      media: [reference],
      applications: ["lidarr"],
    });
    await expectRefused("lidarr", "arr_activity_query", queue(album?.reference), {
      code: "invalid_input",
      recoverable: true,
      remediation: viewAdvice("artists"),
    });
    const rows = await expectAccepted(
      "lidarr",
      "arr_activity_query",
      queue(artist?.reference),
      "queue",
    );
    expect([...new Set(rows.map((row) => row.media?.id))]).toEqual(["17"]);

    const ofAlbum = (reference?: string) => ({ target: "lidarr_album", album: reference });
    for (const wrong of [
      artist?.reference,
      (await lookUp("artist_lookup", titles.artist_lookup.held)).reference,
    ]) {
      await expectRefused("lidarr", "arr_release_search", ofAlbum(wrong), {
        code: "invalid_input",
        recoverable: true,
        remediation: viewAdvice("albums", "artist"),
      });
    }
    await expectAccepted("lidarr", "arr_release_search", ofAlbum(album?.reference), "release", {
      albumId: "64",
    });
  });

  it("has a view for every record kind", () => {
    expect(recordViews.map(([kind]) => kind)).toEqual([...mediaRecordKinds]);
  });

  it.each(recordViews)(
    "names the published view of a %s, and what it is read under",
    (kind, name, parent) => {
      expect(wrongKindAdvice(kind, "other")).toBe(viewAdvice(name, parent));
      expect(
        libraryQueryInputSchema.safeParse({
          view: name,
          ...(parent === undefined ? {} : { [parent]: sampleReferences.media }),
        }).success,
      ).toBe(true);
    },
  );

  it("keeps the general hint where the reference does not say what it names", async () => {
    const { reference } = state.references.mint({
      kind: "media",
      applications: ["sonarr"],
      payload: () => ({ kind: "domain", snapshot: { upstreamId: "12", fingerprint: "test" } }),
    });
    await expectRefused(
      "sonarr",
      "arr_library_query",
      { view: "seasons", series: reference, applications: ["sonarr"] },
      {
        code: "invalid_input",
        recoverable: true,
        remediation:
          "Correct the arguments to match the tool's declared input schema and call it again.",
      },
    );
  });
});

describe("a Lidarr activity filter that names an album", () => {
  it.each([
    ["an album beside an artist", ["artist", "album"], artistsOrOneAlbum],
    ["two albums", ["album", "album"], artistsOrOneAlbum],
    [
      "an album's lookup result after an artist",
      ["artist", "albumLookup"],
      `${artistsOrOneAlbum} ${addAdvice.album_lookup}`,
    ],
    [
      "an artist's lookup result before an album",
      ["artistLookup", "album"],
      `${artistsOrOneAlbum} ${addAdvice.artist_lookup}`,
    ],
  ] as const)("says what the history filter takes for %s", async (_name, selected, remediation) => {
    const artistLookup = await lookUp("artist_lookup", titles.artist_lookup.held);
    const albumLookup = await lookUp("album_lookup", titles.album_lookup.held);
    const references = {
      artist: existingOf(artistLookup, "17"),
      album: existingOf(albumLookup, "63"),
      artistLookup: artistLookup.reference,
      albumLookup: albumLookup.reference,
    };
    const history = (names: readonly (keyof typeof references)[]) => ({
      view: "history",
      media: names.map((name) => references[name]),
      applications: ["lidarr"],
    });

    await expectRefused("lidarr", "arr_activity_query", history(selected), {
      code: "invalid_input",
      recoverable: true,
      message: "lidarr: media must name a artist record",
      remediation,
    });
    // Each reference corrected as the hint says: a lookup result's for its
    // existing one, and every album asked for alone.
    const corrected = {
      artist: "artist",
      artistLookup: "artist",
      album: "album",
      albumLookup: "album",
    } as const;
    for (const name of selected) {
      await expectAccepted(
        "lidarr",
        "arr_activity_query",
        history([corrected[name]]),
        "history",
        corrected[name] === "album" ? { albumId: "63" } : { artistIds: "17" },
      );
    }
  });

  it.each(["artist_lookup", "album_lookup"] as const)(
    "%s without existing in a mixed filter: the view it names gives the reference a history of its own takes",
    async (lookup) => {
      const artist = (await view("lidarr", { view: "artists" })).find((item) => item.id === "17");
      const album = (await view("lidarr", { view: "albums", artist: artist?.reference })).find(
        (item) => item.id === "63",
      );
      const { kind, held, recordId } = titles[lookup];
      const records = lookup === "artist_lookup" ? lidarr.artists() : lidarr.albums();
      const { id, ...unmarked } = records.find((record) => String(record.id) === recordId) ?? {};
      expect(id).toBe(Number(recordId));
      lidarr.answerRead(`${kind}/lookup`, () => [unmarked]);
      const result = await lookUp(lookup, held);
      expect(result.existing).toBeUndefined();
      const [beside, listed, query] =
        lookup === "artist_lookup"
          ? [album, artist, { artistIds: "17" }]
          : [artist, album, { albumId: "63" }];
      const history = (...references: readonly (string | undefined)[]) => ({
        view: "history",
        media: references,
        applications: ["lidarr"],
      });

      await expectRefused(
        "lidarr",
        "arr_activity_query",
        history(result.reference, beside?.reference),
        {
          code: "invalid_input",
          recoverable: true,
          remediation: `${artistsOrOneAlbum} ${addAdvice[lookup]}`,
        },
      );
      await expectAccepted(
        "lidarr",
        "arr_activity_query",
        history(listed?.reference),
        "history",
        query,
      );
    },
  );

  it("keeps the artist advice for several references that name no album", async () => {
    const other = (await view("lidarr", { view: "artists" })).find((item) => item.id === "5");
    const result = await lookUp("artist_lookup", titles.artist_lookup.held);
    const history = (artist: string) => ({
      view: "history",
      media: [other?.reference, artist],
      applications: ["lidarr"],
    });
    await expectRefused("lidarr", "arr_activity_query", history(result.reference), {
      code: "invalid_input",
      recoverable: true,
      remediation: addAdvice.artist_lookup,
    });
    await expectAccepted(
      "lidarr",
      "arr_activity_query",
      history(existingOf(result, "17")),
      "history",
      { artistIds: ["5", "17"] },
    );
  });

  it("says to leave the filter out of a blocklist that takes none", async () => {
    const result = await lookUp("album_lookup", titles.album_lookup.held);
    const blocklist = { view: "blocklist", applications: ["lidarr"] };
    await expectRefused(
      "lidarr",
      "arr_activity_query",
      { ...blocklist, media: [result.reference] },
      {
        code: "invalid_input",
        recoverable: true,
        remediation: "Leave out media: this application's blocklist cannot be filtered by it.",
      },
    );
    await expectAccepted("lidarr", "arr_activity_query", blocklist, "blocklist");
  });
});

describe("arr_library_change with a lookup result's own reference", () => {
  const intents = ["set_monitoring", "edit_media", "delete_media", "rename", "move_media"] as const;
  type Intent = (typeof intents)[number];

  async function argsOf(intent: Intent, mode: string, reference: string, application: Application) {
    const shared = { intent, mode };
    switch (intent) {
      case "set_monitoring":
        return { ...shared, items: [reference], monitored: false };
      case "edit_media":
        return { ...shared, items: [reference], changes: { monitored: false } };
      case "delete_media":
        return {
          ...shared,
          items: [reference],
          deleteFiles: false,
          addImportListExclusion: false,
        };
      case "rename":
        return { ...shared, media: reference };
      case "move_media":
        return {
          ...shared,
          media: reference,
          rootFolder: await configurationOf(application, "root_folders"),
        };
    }
  }

  const effect = (application: Application, severity: string, summary: string) => ({
    application,
    severity,
    summary,
  });
  const unmonitored = "stop monitoring 1 record(s)";
  const removed = "remove 1 record(s) from the library";
  const artistUpdate = [
    effect("lidarr", "consequential", unmonitored),
    effect(
      "lidarr",
      "consequential",
      "queue the application's move job for 1 artist record(s), as it does on every artist update; this change does not ask it to move any file",
    ),
  ];
  /** What the plan of each intent predicts for the title held. */
  const planned: Readonly<Record<LookupKind, Partial<Record<Intent, readonly Args[]>>>> = {
    series_lookup: {
      set_monitoring: [effect("sonarr", "consequential", unmonitored)],
      edit_media: [effect("sonarr", "consequential", unmonitored)],
      delete_media: [effect("sonarr", "destructive", removed)],
      rename: [effect("sonarr", "destructive", "rename 2 file(s) of “Example Series” on disk")],
      move_media: [
        effect(
          "sonarr",
          "destructive",
          "move the files of “Example Series” to the selected root folder",
        ),
      ],
    },
    movie_lookup: {
      set_monitoring: [effect("radarr", "consequential", unmonitored)],
      edit_media: [effect("radarr", "consequential", unmonitored)],
      delete_media: [effect("radarr", "destructive", removed)],
      rename: [effect("radarr", "destructive", "rename 1 file(s) of “Example Movie” on disk")],
      move_media: [
        effect(
          "radarr",
          "destructive",
          "move the files of “Example Movie” to the selected root folder",
        ),
      ],
    },
    artist_lookup: {
      set_monitoring: artistUpdate,
      edit_media: artistUpdate,
      delete_media: [effect("lidarr", "destructive", removed)],
      rename: [effect("lidarr", "destructive", "rename 1 file(s) of “Example Title 35” on disk")],
    },
    album_lookup: {
      set_monitoring: [effect("lidarr", "consequential", unmonitored)],
      delete_media: [effect("lidarr", "destructive", removed)],
      rename: [effect("lidarr", "destructive", "rename 1 file(s) of “Example Title 1” on disk")],
    },
  };

  const deletion = { deleteFiles: "false", addImportListExclusion: "false" };
  /** The one write each intent sends for the title held, which starts out monitored. */
  const writes: Readonly<Record<LookupKind, Partial<Record<Intent, Partial<Sent>>>>> = {
    series_lookup: {
      set_monitoring: { method: "PUT", route: "series/12", body: { id: 12, monitored: false } },
      edit_media: { method: "PUT", route: "series/12", body: { id: 12, monitored: false } },
      delete_media: { method: "DELETE", route: "series/12", query: { ...deletion } },
      rename: {
        method: "POST",
        route: "command",
        body: { name: "RenameFiles", seriesId: 12, files: [2001, 2003] },
      },
      move_media: {
        method: "POST",
        route: "command",
        body: {
          name: "MoveSeries",
          seriesId: 12,
          destinationPath: "/media/example/archive/Example Series",
        },
      },
    },
    movie_lookup: {
      set_monitoring: { method: "PUT", route: "movie/8", body: { id: 8, monitored: false } },
      edit_media: { method: "PUT", route: "movie/8", body: { id: 8, monitored: false } },
      delete_media: {
        method: "DELETE",
        route: "movie/8",
        query: { deleteFiles: "false", addImportExclusion: "false" },
      },
      rename: {
        method: "POST",
        route: "command",
        body: { name: "RenameFiles", movieId: 8, files: [501] },
      },
      move_media: {
        method: "POST",
        route: "command",
        body: {
          name: "MoveMovie",
          movieId: 8,
          destinationPath: "/media/example/archive/Example Movie (2021)",
        },
      },
    },
    artist_lookup: {
      set_monitoring: { method: "PUT", route: "artist/17", body: { id: 17, monitored: false } },
      edit_media: { method: "PUT", route: "artist/17", body: { id: 17, monitored: false } },
      delete_media: { method: "DELETE", route: "artist/17", query: { ...deletion } },
      rename: {
        method: "POST",
        route: "command",
        body: { name: "RenameFiles", artistId: 17, files: [603] },
      },
    },
    album_lookup: {
      set_monitoring: {
        method: "PUT",
        route: "album/monitor",
        body: { albumIds: [63], monitored: false },
      },
      delete_media: { method: "DELETE", route: "album/63", query: { ...deletion } },
      rename: {
        method: "POST",
        route: "command",
        body: { name: "RenameFiles", artistId: 17, files: [603] },
      },
    },
  };

  // Lidarr serves no move, and an album is not edited.
  const cases = lookupKinds.flatMap((lookup) =>
    intents
      .filter((intent) => intent !== "move_media" || titles[lookup].application !== "lidarr")
      .filter((intent) => intent !== "edit_media" || lookup !== "album_lookup")
      .map((intent) => [lookup, intent] as const),
  );

  it.each(cases)(
    "%s, %s: refuses it, and takes the result's existing.reference",
    async (lookup, intent) => {
      const { application, held, recordId, kind } = titles[lookup];
      const result = await lookUp(lookup, held);
      const advice =
        intent === "set_monitoring" || intent === "edit_media"
          ? addAdvice[lookup]
          : lookInLibrary[lookup];
      for (const mode of ["plan", "apply"]) {
        await expectRefused(
          application,
          "arr_library_change",
          await argsOf(intent, mode, result.reference, application),
          {
            ...(application === "lidarr"
              ? { code: "invalid_input", recoverable: true }
              : { code: "unsupported_capability", recoverable: false }),
            remediation: advice,
          },
        );
      }
      const existing = existingOf(result, recordId);
      const expected = writes[lookup][intent];
      const effects = planned[lookup][intent];
      if (expected === undefined || effects === undefined) {
        throw new Error(`Nothing expected for ${lookup} ${intent}`);
      }
      await expectPlanned(
        application,
        "arr_library_change",
        await argsOf(intent, "plan", existing, application),
        `${kind}/${recordId}`,
        effects,
      );

      const before = requests(application).length;
      const applied = await call(
        application,
        "arr_library_change",
        await argsOf(intent, "apply", existing, application),
      );
      expect(errorsOf(applied)).toEqual([]);
      expect(applied.status).toBe("ok");
      const sent = requests(application)
        .slice(before)
        .filter((request) => request.method !== "GET");
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject(expected);
    },
  );

  it.each(["artist_lookup", "album_lookup"] as const)(
    "%s of a held title the lookup does not mark: the view it names gives the reference delete_media takes",
    async (lookup) => {
      const { held, recordId, kind } = titles[lookup];
      const records = lookup === "artist_lookup" ? lidarr.artists() : lidarr.albums();
      const { id, ...unmarked } = records.find((record) => String(record.id) === recordId) ?? {};
      expect(id).toBe(Number(recordId));
      lidarr.answerRead(`${kind}/lookup`, () => [unmarked]);
      const result = await lookUp(lookup, held);
      expect(result.existing).toBeUndefined();

      await expectRefused(
        "lidarr",
        "arr_library_change",
        await argsOf("delete_media", "plan", result.reference, "lidarr"),
        { code: "invalid_input", recoverable: true, remediation: lookInLibrary[lookup] },
      );

      const artist = (await view("lidarr", { view: "artists" })).find((item) => item.id === "17");
      const listed =
        lookup === "artist_lookup"
          ? artist
          : (await view("lidarr", { view: "albums", artist: artist?.reference })).find(
              (item) => item.id === recordId,
            );
      await expectPlanned(
        "lidarr",
        "arr_library_change",
        await argsOf("delete_media", "plan", listed?.reference ?? "", "lidarr"),
        `${kind}/${recordId}`,
        [effect("lidarr", "destructive", removed)],
      );
    },
  );

  it("names the kinds the intent accepts, where it takes no record of that lookup", async () => {
    const result = await lookUp("album_lookup", titles.album_lookup.held);
    for (const mode of ["plan", "apply"]) {
      await expectRefused(
        "lidarr",
        "arr_library_change",
        await argsOf("edit_media", mode, result.reference, "lidarr"),
        { code: "invalid_input", recoverable: true, remediation: accepts("artist") },
      );
    }
  });

  it("names the kinds the intent accepts for a track", async () => {
    lidarr.answerRead("track", () => [
      { id: 901, artistId: 17, albumId: 63, title: "Example Track", hasFile: false },
    ]);
    const held = await lookUp("album_lookup", titles.album_lookup.held);
    const [track] = await view("lidarr", { view: "tracks", album: existingOf(held, "63") });
    await expectRefused(
      "lidarr",
      "arr_library_change",
      await argsOf("set_monitoring", "apply", track?.reference ?? "", "lidarr"),
      { code: "invalid_input", recoverable: true, remediation: accepts("artist, album") },
    );
  });

  it("refuses that item alone, and changes the one beside it", async () => {
    const result = await lookUp("album_lookup", titles.album_lookup.held);
    const good = existingOf(result, "63");
    const before = requests("lidarr").length;
    expect(lidarr.albums().find((album) => album.id === 63)?.monitored).toBe(true);

    const outcome = await call("lidarr", "arr_library_change", {
      intent: "set_monitoring",
      mode: "apply",
      items: [good, result.reference],
      monitored: false,
    });

    expect(outcome.items).toMatchObject([
      { reference: good, status: "ok" },
      {
        reference: result.reference,
        status: "error",
        error: {
          code: "invalid_input",
          recoverable: true,
          remediation: addAdvice.album_lookup,
        },
      },
    ]);
    expect(
      requests("lidarr")
        .slice(before)
        .filter((request) => request.method !== "GET"),
    ).toMatchObject([
      { method: "PUT", route: "album/monitor", body: { albumIds: [63], monitored: false } },
    ]);
  });
});
