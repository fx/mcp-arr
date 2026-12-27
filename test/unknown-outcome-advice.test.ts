import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { describeApplication, type MediaApplication } from "../src/applications.js";
import { findToolDefinition } from "../src/tools/definitions.js";
import { type ToolErrorCode, toolErrorPolicy } from "../src/tools/errors.js";
import { operationDefinitions } from "../src/tools/operations.js";
import { summarizeToolResult, type ToolResult } from "../src/tools/results.js";
import { unknownOutcomeAdvice } from "../src/tools/unknown-outcome.js";
import { recordedPages } from "./support/activity.js";
import {
  type FixtureInstance,
  instanceEnvironment,
  startFixtureInstance,
} from "./support/instance-server.js";
import { jsonResponse } from "./support/library.js";
import { call, onlyOutcome } from "./support/mutation-matrix/activity-cases.js";
import { createTestToolContext } from "./support/tool-context.js";

/**
 * What a result says once the answer to its write was lost, held to the state
 * it reports: repeating the call sends nothing, the views it names show what
 * the write did, and the call it names for a write that did nothing is sent.
 */

type Args = Record<string, unknown>;
type Tool = (typeof operationDefinitions)[number]["tool"];
/** What happens to a write: answered, carried out unanswered, never arrived, or not yet. */
type Fate = "answered" | "landed" | "vanished" | "late";
interface Row extends Args {
  readonly reference: string;
}

interface Listed {
  readonly id: number;
}

interface Title extends Partial<Listed> {
  readonly tvdbId: number;
}

const schemaOf = (name: string) => {
  const definition = findToolDefinition(name as Tool);
  if (definition === undefined) {
    throw new Error(`No tool named ${name}`);
  }
  return definition.inputSchema;
};

const started: FixtureInstance[] = [];

afterEach(async () => {
  await Promise.all(started.splice(0).map((running) => running.close()));
});

async function upstream(application: MediaApplication = "sonarr") {
  const instance = await startFixtureInstance(application);
  started.push(instance);
  const prefix = `${describeApplication(application).apiBasePath}/`;
  const wire = {
    fate: "answered" as Fate,
    /** Every write sent, by method and route. A scan re-decided is a read. */
    writes: [] as string[],
    /** Carries out the writes that had not arrived yet. */
    arrive: async () => {},
    /** What a request waits for before it is sent, if anything. */
    waits: undefined as ((route: string, method: string) => Promise<void> | undefined) | undefined,
    /** Answers a request in place of the instance. */
    answer: undefined as
      | ((route: string, method: string) => Promise<Response> | undefined)
      | undefined,
  };
  const commands: unknown[] = [];
  const context = createTestToolContext({
    environment: instanceEnvironment([instance]),
    fetch: async (input, init) => {
      const url = new URL(input);
      const route = url.pathname.replace(prefix, "");
      const method = String(init.method);
      const write = method !== "GET" && route !== "manualimport";
      if (write) {
        wire.writes.push(`${method} ${route}`);
      }
      await wire.waits?.(route, method);
      const replaced = wire.answer?.(route, method);
      if (replaced !== undefined) {
        return replaced;
      }
      const episode = /^episode\/(\d+)$/u.exec(route)?.[1];
      if (!write && episode !== undefined) {
        // The stand-in serves its episodes in lists only.
        const listed = async (route: string) =>
          (await fetch(new URL(`${prefix}${route}`, url), init)).json();
        const { records } = (await listed("wanted/missing")) as { records: readonly Listed[] };
        const every = [...((await listed("episode")) as readonly Listed[]), ...records];
        return jsonResponse(every.find(({ id }) => id === Number(episode)));
      }
      const wanted = /^(?:album|movie)\/(\d+)$/u.exec(route)?.[1];
      const cutoff = application === "lidarr" && route === "wanted/cutoff";
      if (!write && (wanted !== undefined || cutoff)) {
        // The stand-in serves most wanted items as one page only, and records no
        // album below the cutoff.
        const page = (await (
          await fetch(new URL(`${prefix}wanted/missing`, url), init)
        ).json()) as { records: readonly Listed[] };
        const found = page.records.find(({ id }) => id === Number(wanted));
        if (cutoff || found !== undefined) {
          return jsonResponse(found ?? page);
        }
      }
      if (!write) {
        const answer = await fetch(input, init);
        const sought = /^tvdb:(\d+)$/u.exec(url.searchParams.get("term") ?? "")?.[1];
        if (route === "series/lookup" && sought !== undefined) {
          // The stand-in answers every term alike, and names no series it holds.
          const read = async (from: Response) => (await from.json()) as readonly Title[];
          const held = await read(await fetch(new URL(`${prefix}series`, url), init));
          return jsonResponse(
            (await read(answer))
              .filter(({ tvdbId }) => tvdbId === Number(sought))
              .map((title) => ({
                ...title,
                id: held.find(({ tvdbId }) => tvdbId === title.tvdbId)?.id,
              })),
          );
        }
        // The stand-in keeps a started command apart from the ones it lists.
        return route === "command"
          ? jsonResponse([...((await answer.json()) as unknown[]), ...commands])
          : answer;
      }
      if (wire.fate === "vanished") {
        throw new Error("connection reset");
      }
      const carryOut = async () => {
        const answer = await fetch(input, init);
        if (route === "command") {
          commands.push(await answer.clone().json());
        }
        return answer;
      };
      if (wire.fate === "late") {
        wire.arrive = async () => void (await carryOut());
        throw new Error("connection reset");
      }
      const answer = await carryOut();
      if (wire.fate === "landed") {
        throw new Error("connection reset");
      }
      return answer;
    },
  });
  const run = (tool: Tool, args: Args) => {
    const definition = findToolDefinition(tool);
    if (definition === undefined) {
      throw new Error(`No tool named ${tool}`);
    }
    return call(definition, context, args);
  };
  const rows = async (tool: Tool, args: Args): Promise<readonly Row[]> => {
    const result = await run(tool, { ...args, applications: [application] });
    const outcome = onlyOutcome(result);
    if (outcome.status !== "ok") {
      throw new Error(`The read did not succeed: ${JSON.stringify(outcome.error)}`);
    }
    const data = outcome.data as { items?: readonly Row[]; candidates?: readonly Row[] };
    return data.items ?? data.candidates ?? [];
  };
  return { instance, context, wire, run, rows, application };
}

type Upstream = Awaited<ReturnType<typeof upstream>>;

function first(rows: readonly Row[], matches: (row: Row) => boolean = () => true): Row {
  const found = rows.find(matches);
  if (found === undefined) {
    throw new Error("The read listed no such row");
  }
  return found;
}

const named = (value: unknown) => (value as { readonly reference: string }).reference;
const monitored = (value: unknown) => (value as { readonly monitored: boolean }).monitored;
const library = (given: Upstream, args: Args) => given.rows("arr_library_query", args);
const activity = (given: Upstream, args: Args) => given.rows("arr_activity_query", args);
const series = async (given: Upstream) =>
  first(
    await library(given, { view: "series", detail: "full" }),
    (row) => row.title === "Example Series",
  );
const episodeFiles = async (given: Upstream) =>
  library(given, {
    view: "episode_files",
    series: (await series(given)).reference,
    detail: "full",
  });
const episodes = async (given: Upstream) =>
  library(given, { view: "episodes", series: (await series(given)).reference });
const candidate = async (given: Upstream) =>
  first(
    await library(given, { view: "lookup", term: "example" }),
    (row) => row.title === "Example New Series",
  );
/** The one recorded artist whose albums are recorded too. */
const artist = async (given: Upstream) =>
  first(await library(given, { view: "artists" }), (row) => row.id === "17");
const queued = async (given: Upstream, id: string) =>
  first(await activity(given, { view: "queue" }), (row) => row.id === id);
/** A file as inspected now, with the mapping the caller corrected validated for it. */
const correctedCandidate = async (given: Upstream) => {
  const [validated, ...others] = await given.rows("arr_import_inspect", {
    source: "candidate_reprocess",
    candidate: (await importable(given)).reference,
    mapping: { releaseGroup: "ExampleGroup" },
  });
  expect(others).toEqual([]);
  expect((validated?.decision as { importable: boolean }).importable).toBe(true);
  return first(validated === undefined ? [] : [validated]);
};
const importable = async (given: Upstream) =>
  first(
    await given.rows("arr_import_inspect", {
      source: "queue_item",
      queue: (await queued(given, "502")).reference,
    }),
    (row) => (row.decision as { importable: boolean }).importable,
  );
const commandNamed = (name: string) => async (given: Upstream) =>
  (await activity(given, { view: "commands" })).some((row) => row.name === name);

interface Case {
  readonly tool: Tool;
  readonly variant?: string;
  readonly application?: MediaApplication;
  /** The arguments of a call, read afresh each time. */
  readonly args: (given: Upstream) => Promise<Args>;
  /** Whether the named views show the write. */
  readonly shown?: (given: Upstream) => Promise<boolean>;
  /** Whether this server settles by itself what a write that arrived did. */
  readonly settled?: boolean;
  /** Whether the advice leaves the write to a person instead of naming a new call. */
  readonly person?: boolean;
  /** The call the advice names where the write did nothing, if it is not the same one. */
  readonly instead?: (given: Upstream) => Promise<Args>;
}

const search = (target: string, args: Case["args"], extra: Partial<Case> = {}): Case => ({
  tool: "arr_search_start",
  variant: target,
  args: async (given) => ({ target, mode: "apply", ...(await args(given)) }),
  ...extra,
});

/** The views a text names, each with the read tool named last before it. */
function namedViews(advice: string) {
  let tool = "";
  return [...advice.matchAll(/(arr_\w+)|\b[Vv]iew (\w+)/gu)].flatMap(([, named, view]) => {
    tool = named ?? tool;
    return view === undefined ? [] : [{ tool, view }];
  });
}

/** The records one item of a wanted search is replaced by, per application. */
const wantedItems = {
  sonarr: { name: "Sonarr", target: "sonarr_episode", field: "episodes" },
  radarr: { name: "Radarr", target: "radarr_movie", field: "movies" },
  lidarr: { name: "Lidarr", target: "lidarr_album", field: "albums" },
} as const;

const wanted = (target: "missing" | "cutoff_unmet", application: MediaApplication): Case => {
  const { name, target: single, field } = wantedItems[application];
  return search(target, async () => ({ application, monitoredOnly: true }), {
    application,
    shown: async (given) =>
      (await activity(given, { view: "commands" })).some((row) =>
        String(row.name).startsWith(target === "missing" ? "Missing" : "CutoffUnmet"),
      ),
    instead: async (given) => {
      // The view the advice names for this application, and no other.
      const advice = unknownOutcomeAdvice("arr_search_start", target) ?? "";
      const view = new RegExp(`${name} in view (\\w+)`, "u").exec(advice)?.[1];
      const media = (await library(given, { view })).map((row) => (row.media as Row).reference);
      expect(media).not.toEqual([]);
      return { target: single, mode: "apply", [field]: media };
    },
  });
};

/** Older than any request of these tests, and newer than any recorded row. */
const testsBegan = Date.now();

/** Whether a view the text names beside the queue shows this request's effect on a release. */
async function namedElsewhere(given: Upstream, intent: string, id: string): Promise<boolean> {
  const { title } = await queued(given, id);
  expect(title).toBeTruthy();
  const views = namedViews(unknownOutcomeAdvice("arr_queue_resolve", intent) ?? "");
  const listed = await Promise.all(
    views.filter(({ view }) => view !== "queue").map(({ view }) => activity(given, { view })),
  );
  return listed
    .flat()
    .some(
      (row) =>
        row.title === title &&
        (row.eventType ?? "grabbed") === "grabbed" &&
        Date.parse(String(row.date)) >= testsBegan,
    );
}

const resolve = (intent: string, id: string, extra: Args = {}): Case => ({
  tool: "arr_queue_resolve",
  variant: intent,
  args: async (given) => ({
    intent,
    mode: "apply",
    items: [(await queued(given, id)).reference],
    ...extra,
  }),
  person: true,
  // A write that did land is settled by this server's own read of the queue.
  settled: true,
  shown: async (given) => !(await activity(given, { view: "queue" })).some((row) => row.id === id),
});

const change = (
  intent: string,
  args: Case["args"],
  shown: Case["shown"],
  application?: MediaApplication,
): Case => ({
  tool: "arr_library_change",
  variant: intent,
  ...(application === undefined ? {} : { application }),
  args: async (given) => ({ intent, mode: "apply", ...(await args(given)) }),
  ...(shown === undefined ? {} : { shown }),
});

const adding = async (given: Upstream, { reference }: Row) => {
  const { rootFolder, qualityProfile } = await series(given);
  return {
    application: "sonarr",
    lookup: reference,
    rootFolder: named(rootFolder),
    qualityProfile: named(qualityProfile),
    monitor: "none",
    searchOnAdd: false,
  };
};

/** The title that was added, looked up by its metadata id in the form the text names. */
async function lookedUpById(given: Upstream): Promise<Row> {
  const { sonarr } = await candidate(given);
  const form = /(\w+:)<id> for Sonarr/u.exec(
    unknownOutcomeAdvice("arr_library_change", "add_media") ?? "",
  )?.[1];
  const term = `${String(form)}${String((sonarr as { tvdbId: number }).tvdbId)}`;
  const found = await library(given, { view: "lookup", term });
  expect(found).toHaveLength(1);
  return first(found);
}

const cases: readonly Case[] = [
  search(
    "sonarr_episode",
    async (given) => ({
      episodes: [first(await episodes(given)).reference],
    }),
    { shown: commandNamed("EpisodeSearch") },
  ),
  search(
    "sonarr_season",
    async (given) => ({
      series: (await series(given)).reference,
      seasonNumber: 1,
    }),
    { shown: commandNamed("SeasonSearch") },
  ),
  search("sonarr_series", async (given) => ({ series: (await series(given)).reference }), {
    shown: commandNamed("SeriesSearch"),
  }),
  search(
    "radarr_movie",
    async (given) => ({
      movies: [first(await library(given, { view: "movies" })).reference],
    }),
    { application: "radarr", shown: commandNamed("MoviesSearch") },
  ),
  search(
    "lidarr_album",
    async (given) => ({
      albums: [
        first(
          await library(given, {
            view: "albums",
            artist: (await artist(given)).reference,
          }),
        ).reference,
      ],
    }),
    { application: "lidarr", shown: commandNamed("AlbumSearch") },
  ),
  search(
    "lidarr_artist",
    async (given) => ({
      artist: (await artist(given)).reference,
    }),
    { application: "lidarr", shown: commandNamed("ArtistSearch") },
  ),
  ...(["sonarr", "radarr", "lidarr"] as const).flatMap((application) => [
    wanted("missing", application),
    wanted("cutoff_unmet", application),
  ]),
  resolve("ignore_tracking", "502"),
  resolve("remove_from_client_and_delete_data", "502"),
  resolve("blocklist_and_remove", "502", { replacementSearch: "suppress" }),
  resolve("change_category_mark_imported", "502"),
  resolve("force_pending_grab", "503"),
  resolve("remove_pending", "503"),
  resolve("blocklist_pending", "503"),
  {
    tool: "arr_activity_change",
    variant: "remove_blocklist_record",
    args: async (given) => ({
      intent: "remove_blocklist_record",
      mode: "apply",
      records: [first(await activity(given, { view: "blocklist" })).reference],
    }),
    settled: true,
    shown: async (given) =>
      !(await activity(given, { view: "blocklist" })).some((row) => row.id === "7001"),
  },
  {
    tool: "arr_import_execute",
    args: async (given) => ({
      mode: "apply",
      candidates: [(await correctedCandidate(given)).reference],
      importMode: "copy",
    }),
    shown: commandNamed("ManualImport"),
  },
  {
    ...change(
      "add_media",
      async (given) => adding(given, await candidate(given)),
      async (given) => (await lookedUpById(given)).existing !== undefined,
    ),
    instead: async (given) => ({
      intent: "add_media",
      mode: "apply",
      ...(await adding(given, await lookedUpById(given))),
    }),
  },
  change(
    "set_monitoring",
    async (given) => {
      const { reference, monitoring } = await series(given);
      return { items: [reference], monitored: !monitored(monitoring) };
    },
    async (given) => !monitored((await series(given)).monitoring),
  ),
  {
    ...change(
      "set_monitoring",
      async (given) => {
        const { reference, monitoring } = await artist(given);
        return { items: [reference], monitored: !monitored(monitoring) };
      },
      async (given) => !monitored((await artist(given)).monitoring),
      "lidarr",
    ),
    instead: async (given) => {
      expect(await commandNamed("MoveArtist")(given)).toBe(false);
      const { reference, monitoring } = await artist(given);
      return {
        intent: "set_monitoring",
        mode: "apply",
        items: [reference],
        monitored: !monitored(monitoring),
      };
    },
  },
  change(
    "edit_media",
    async (given) => ({
      items: [(await series(given)).reference],
      changes: { seriesType: "anime" },
    }),
    async (given) => JSON.stringify(await series(given)).includes('"anime"'),
  ),
  change(
    "update_file_metadata",
    async (given) => ({
      files: [first(await episodeFiles(given)).reference],
      changes: { releaseGroup: "EXAMPLE" },
    }),
    async (given) => first(await episodeFiles(given)).releaseGroup === "EXAMPLE",
  ),
  change(
    "delete_media",
    async (given) => ({
      items: [(await series(given)).reference],
      deleteFiles: false,
      addImportListExclusion: false,
    }),
    async (given) =>
      !(await library(given, { view: "series" })).some((row) => row.title === "Example Series"),
  ),
  change(
    "delete_file",
    async (given) => ({ files: [first(await episodeFiles(given)).reference] }),
    async (given) => (await episodeFiles(given)).length < 2,
  ),
  {
    ...change(
      "rename",
      async (given) => ({ media: (await series(given)).reference }),
      commandNamed("RenameFiles"),
    ),
    instead: async (given) => {
      const planned = await given.run("arr_library_change", {
        intent: "rename",
        mode: "plan",
        media: (await series(given)).reference,
      });
      expect(planned.mutation?.predictedEffects).not.toEqual([]);
      return { mode: "apply", plan: planned.mutation?.plan };
    },
  },
  change(
    "move_media",
    async (given) => ({
      media: (await series(given)).reference,
      // The instance lists this root, but no record a read publishes uses it.
      rootFolder: given.context.state.references.mint({
        kind: "configuration",
        applications: ["sonarr"],
        payload: () => ({
          kind: "domain",
          snapshot: { upstreamId: "2", fingerprint: "test", detail: { kind: "root_folder" } },
        }),
      }).reference,
    }),
    commandNamed("MoveSeries"),
  ),
];

const keyOf = ({ tool, variant }: { tool: string; variant?: string | undefined }) =>
  variant === undefined ? tool : `${tool} ${variant}`;

const nameOf = (each: Case) => `${keyOf(each)} on ${each.application ?? "sonarr"}`;

/** Every hint the errors of a result publish, narrowest first. */
const hintsOf = (result: ToolResult<unknown>) =>
  result.applications.flatMap((outcome) => [
    ...(outcome.items ?? []).flatMap((item) => (item.error === undefined ? [] : [item.error])),
    ...(outcome.error === undefined ? [] : [outcome.error]),
  ]);

const repeatsNothing = "Repeating this call sends nothing";
const personChecks =
  / If an item is still listed after a few minutes, someone has to check it in the application and the download client\.$/u;

/** Asserts that every hint of a lost queue write leaves it to a person. */
function expectPerson(result: ToolResult<unknown>, intent: string) {
  const advice = unknownOutcomeAdvice("arr_queue_resolve", intent) ?? "";
  expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
  expect(advice).toMatch(personChecks);
  expect(advice).not.toContain("reference");
  expect(hintsOf(result)).not.toEqual([]);
  for (const error of hintsOf(result)) {
    expect(error).toMatchObject({ remediation: advice, recoverable: false });
  }
}

describe("the advice of a write whose answer was lost", () => {
  it.each(cases.map((each) => [nameOf(each), each] as const))(
    "holds for %s that never arrived",
    async (_name, each) => {
      const given = await upstream(each.application);
      const args = await each.args(given);
      given.wire.fate = "vanished";

      const lost = await given.run(each.tool, args);

      expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
      const sent = given.wire.writes.length;
      expect(sent).toBeGreaterThan(0);
      const advice = unknownOutcomeAdvice(each.tool, each.variant) ?? "";
      expect(hintsOf(lost).map((error) => error.remediation)).toEqual(
        hintsOf(lost).map(() => advice),
      );
      expect(hintsOf(lost)).not.toEqual([]);
      expect(summarizeToolResult(each.tool, lost)).toContain(advice);
      expect(advice).toContain(repeatsNothing);

      given.wire.fate = "answered";
      const repeated = await given.run(each.tool, args);
      expect(given.wire.writes).toHaveLength(sent);
      expect(repeated.mutation?.receipt).toEqual(lost.mutation?.receipt);
      expect(hintsOf(repeated)).toEqual(hintsOf(lost));
      expect(onlyOutcome(repeated).warnings).toEqual([
        "the outcome of this exact mutation is not known; its existing receipt is returned and nothing was sent again",
      ]);

      for (const { tool, view } of namedViews(advice)) {
        if (tool === "arr_activity_query") {
          await activity(given, { view });
        }
      }
      if (each.shown !== undefined) {
        expect(await each.shown(given)).toBe(false);
      }

      if (each.person) {
        expectPerson(lost, each.variant ?? "");
        return;
      }
      const again = await given.run(each.tool, await (each.instead ?? each.args)(given));
      expect(given.wire.writes.length).toBeGreaterThan(sent);
      expect(again.mutation?.receipt?.state).toBe("succeeded");
      if (each.tool === "arr_import_execute") {
        expect(given.instance.commands.at(-1)?.body.files).toEqual([
          expect.objectContaining({ releaseGroup: "ExampleGroup" }),
        ]);
      }
    },
  );

  it.each([
    ["force_pending_grab", "503", "history", { eventType: "grabbed" }],
    ["blocklist_pending", "503", "blocklist", {}],
    ["blocklist_and_remove", "502", "blocklist", {}],
  ] as const)(
    "shows %s of an item still queued in the view it names",
    async (intent, id, route, fields) => {
      const given = await upstream();
      const extra = intent === "blocklist_and_remove" ? { replacementSearch: "suppress" } : {};
      const args = await resolve(intent, id, extra).args(given);
      const { title } = await queued(given, id);
      given.wire.fate = "vanished";
      expectPerson(await given.run("arr_queue_resolve", args), intent);
      expect(await namedElsewhere(given, intent, id)).toBe(false);

      const { page, row } = await recordedPages("sonarr", route);
      const shown = row({ ...fields, sourceTitle: title, date: new Date().toISOString() });
      given.wire.answer = (asked) =>
        asked === route ? Promise.resolve(jsonResponse(page([shown]))) : undefined;

      expect(await namedElsewhere(given, intent, id)).toBe(true);
    },
  );

  it.each([
    ["remove_from_client_and_delete_data", {}],
    ["blocklist_and_remove", { replacementSearch: "suppress" }],
  ] as const)(
    "leaves a Lidarr %s whose answer was unreadable to a person",
    async (intent, extra) => {
      const given = await upstream("lidarr");
      const { id } = first(await activity(given, { view: "queue" }));
      const args = await resolve(intent, String(id), extra).args(given);
      given.wire.answer = (_route, method) =>
        method === "DELETE"
          ? Promise.resolve(new Response("not JSON", { status: 200 }))
          : undefined;

      const lost = await given.run("arr_queue_resolve", args);

      expectPerson(lost, intent);
      expect(given.wire.writes).toHaveLength(1);
      expect((await queued(given, String(id))).id).toBe(id);
      const repeated = await given.run("arr_queue_resolve", args);
      expect(hintsOf(repeated)).toEqual(hintsOf(lost));
      expect(given.wire.writes).toHaveLength(1);
    },
  );

  it.each(
    cases.flatMap((each) =>
      each.shown === undefined || each.settled ? [] : [[nameOf(each), each, each.shown] as const],
    ),
  )("names what shows %s that did arrive", async (_name, each, shown) => {
    const given = await upstream(each.application);
    const args = await each.args(given);
    given.wire.fate = "landed";

    const lost = await given.run(each.tool, args);

    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(await shown(given)).toBe(true);
  });

  it.each(
    cases.flatMap((each) =>
      each.shown === undefined ? [] : [[nameOf(each), each, each.shown] as const],
    ),
  )("has %s waited for, which can still arrive after a first look", async (_name, each, shown) => {
    const given = await upstream(each.application);
    const args = await each.args(given);
    given.wire.fate = "late";

    const lost = await given.run(each.tool, args);

    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(await shown(given)).toBe(false);
    expect(hintsOf(lost)[0]?.remediation).toContain("after a few minutes");
    await given.wire.arrive();
    expect(await shown(given)).toBe(true);
    expect(given.wire.writes).toHaveLength(1);
  });

  it("names only views the read tools publish", () => {
    const texts = operationDefinitions.flatMap(
      ({ tool, variant }) => unknownOutcomeAdvice(tool, variant) ?? [],
    );
    const views = texts.flatMap(namedViews);
    expect(views.length).toBeGreaterThan(0);
    for (const { tool, view } of views) {
      const published = JSON.stringify(z.toJSONSchema(schemaOf(tool), { io: "input" }));
      expect(published, `${tool} ${view}`).toContain(`"${view}"`);
    }
  });

  it("says that a listed command names no target, wherever it names that view", () => {
    for (const { tool, variant } of operationDefinitions) {
      const advice = unknownOutcomeAdvice(tool, variant) ?? "";
      expect(
        advice.includes("A command names no target, so go by when it was queued or started."),
        keyOf({ tool, variant }),
      ).toBe(advice.includes("view commands"));
    }
    for (const intent of ["set_monitoring", "edit_media"]) {
      expect(unknownOutcomeAdvice("arr_library_change", intent)).toContain(
        "Before writing a Lidarr artist again, check arr_activity_query, view commands, for a move the first write may have queued.",
      );
    }
    expect(unknownOutcomeAdvice("arr_import_execute", undefined)).toMatch(
      /import the new candidates, applying any corrected mapping again first\.$/u,
    );
  });

  it("covers every operation that changes something", () => {
    // A release grab, a mark-failed, and a job cancellation are followed in
    // the suites of their own tools.
    const elsewhere = [
      "arr_release_grab",
      "arr_activity_change mark_history_failed",
      "arr_job_cancel",
    ];
    const mutating = operationDefinitions.filter(
      ({ sideEffect }) => sideEffect !== "read" && sideEffect !== "external",
    );
    expect(mutating.map(keyOf).sort()).toEqual([...new Set(cases.map(keyOf)), ...elsewhere].sort());
    for (const { tool, variant } of mutating) {
      const advice = unknownOutcomeAdvice(tool, variant);
      expect(advice, keyOf({ tool, variant })).toBeDefined();
      // A lost mark-failed is held back for good, which its advice says instead.
      expect(advice?.includes(repeatsNothing), keyOf({ tool, variant })).toBe(
        variant !== "mark_history_failed",
      );
      // A slow request can still arrive, so nothing is sent again at once.
      expect(advice?.toLowerCase().includes("after a few minutes"), keyOf({ tool, variant })).toBe(
        tool !== "arr_job_cancel",
      );
      for (const code of ["timeout", "unavailable_application", "conflict"] as ToolErrorCode[]) {
        expect(advice).not.toBe(toolErrorPolicy(code).remediation);
      }
    }
  });
});

describe("an import whose scan failed before its command", () => {
  it("settles failed, and the same call then imports once", async () => {
    const given = await upstream();
    const args = await cases.find(({ tool }) => tool === "arr_import_execute")?.args(given);
    if (args === undefined) {
      throw new Error("No import case");
    }
    let scans = 0;
    // The validation reads the scan and has it re-decided; the submission
    // then reads it once more, and that is the read that fails.
    given.wire.answer = (route, method) => {
      if (route !== "manualimport" || method !== "GET") {
        return undefined;
      }
      scans += 1;
      return scans === 2 ? Promise.reject(new Error("connection reset")) : undefined;
    };

    const failed = await given.run("arr_import_execute", args);

    expect(scans).toBe(2);
    expect(onlyOutcome(failed).error?.code).toBe("unavailable_application");
    expect(failed.mutation?.receipt?.state).toBe("failed");
    expect(given.wire.writes).toEqual([]);

    const retried = await given.run("arr_import_execute", args);

    expect(retried.mutation?.receipt?.state).toBe("succeeded");
    expect(given.wire.writes).toEqual(["POST command"]);
  });
});

describe("a call that overlaps the same call still being sent", () => {
  async function overlapping(fate: Fate) {
    const given = await upstream();
    const args = {
      target: "sonarr_series",
      mode: "apply",
      series: (await series(given)).reference,
    };
    let arrive = () => {};
    let release = () => {};
    const arrived = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    given.wire.answer = (route, method) =>
      route === "command" && method === "POST"
        ? (async () => {
            arrive();
            await released;
            if (fate === "vanished") {
              throw new Error("connection reset");
            }
            return jsonResponse({ id: 77, name: "SeriesSearch", status: "queued" }, 201);
          })()
        : undefined;
    const running = given.run("arr_search_start", args);
    await arrived;
    const overlapped = await given.run("arr_search_start", args);
    release();
    return { given, args, first: await running, overlapped };
  }

  it.each([
    ["answered", "succeeded"],
    ["vanished", "outcome_unknown"],
  ] as const)(
    "says the outcome is not known yet, and learns it later where it is %s",
    async (fate, state) => {
      const { given, args, first: sent, overlapped } = await overlapping(fate);

      expect(overlapped.status).toBe("error");
      expect(overlapped.mutation?.receipt).toEqual({
        reference: sent.mutation?.receipt?.reference,
        state: "applying",
      });
      expect(onlyOutcome(overlapped)).toMatchObject({
        warnings: [
          "this exact mutation is still being sent by another call, so its outcome is not known yet; nothing was sent again",
        ],
        error: {
          code: "conflict",
          recoverable: true,
          remediation:
            "Wait for the other call to finish, then repeat this call: it reports what the other did, or sends the change if that had no effect.",
        },
      });

      const repeated = await given.run("arr_search_start", args);
      expect(sent.mutation?.receipt?.state).toBe(state);
      expect(repeated.mutation?.receipt).toEqual(sent.mutation?.receipt);
      expect(given.wire.writes).toEqual(["POST command"]);
    },
  );
});

describe("a queue item an earlier call sent, named again beside another", () => {
  const ignoring = async (given: Upstream, ...ids: string[]) => ({
    intent: "ignore_tracking",
    mode: "apply",
    items: await Promise.all(ids.map(async (id) => (await queued(given, id)).reference)),
  });
  const inFlight =
    "Once that other call has finished, resolve this item alone: that reports what the other call did, or sends the item if that had no effect.";
  const itemsOf = (result: ToolResult<unknown>) => onlyOutcome(result).items ?? [];

  it("reports no outcome while that call is still sending it", async () => {
    const given = await upstream();
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const alone = await ignoring(given, "502");
    const both = { ...alone, items: [...alone.items, ...(await ignoring(given, "501")).items] };
    const arrived = new Promise<void>((resolve) => {
      given.wire.waits = (route, method) => {
        if (method !== "DELETE" || route !== "queue/502") {
          return undefined;
        }
        resolve();
        return released;
      };
    });
    const running = given.run("arr_queue_resolve", alone);
    await arrived;

    const overlapped = await given.run("arr_queue_resolve", both);

    expect(overlapped.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(onlyOutcome(overlapped).error?.remediation).toBe(`${inFlight} ${repeatsNothing}.`);
    expect(itemsOf(overlapped)).toMatchObject([
      {
        status: "error",
        warnings: [
          "this item was still being sent by another call when this call ran, so its outcome was not known yet; nothing was sent again",
        ],
        error: {
          code: "conflict",
          message:
            "sonarr: another apply of this exact queue item was still being sent when this call ran; nothing was sent for it",
          remediation: inFlight,
        },
      },
      { status: "ok" },
    ]);
    release();
    expect((await running).mutation?.receipt?.state).toBe("succeeded");
    const sent = given.wire.writes.length;
    const replayed = await given.run("arr_queue_resolve", both);
    // Told from the receipt after that call has ended, so in the past tense.
    expect(itemsOf(replayed)).toEqual(itemsOf(overlapped));
    expect(JSON.stringify(itemsOf(replayed))).not.toMatch(/\bis still\b|\bWait for\b/u);
    const read = await given.run("arr_queue_resolve", alone);
    expect(read.mutation?.receipt?.state).toBe("succeeded");
    expect(given.wire.writes).toHaveLength(sent);
  });

  it("settles failed where every item is still being sent, so a repeat reads them again", async () => {
    const given = await upstream();
    const applied = await ignoring(given, "502");
    const refused = await ignoring(given, "501");
    const both = { ...applied, items: [...applied.items, ...refused.items] };
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let refusing = true;
    given.wire.waits = (_route, method) => (method === "DELETE" ? released : undefined);
    given.wire.answer = (route, method) =>
      refusing && method === "DELETE" && route === "queue/501"
        ? Promise.resolve(jsonResponse({ message: "refused" }, 400))
        : undefined;
    const running = [applied, refused].map((args) => given.run("arr_queue_resolve", args));
    await vi.waitFor(() => expect(given.wire.writes).toHaveLength(2));

    const overlapped = await given.run("arr_queue_resolve", both);

    expect(overlapped.mutation?.receipt?.state).toBe("failed");
    expect(itemsOf(overlapped)).toMatchObject([
      { status: "error", error: { remediation: inFlight } },
      { status: "error", error: { remediation: inFlight } },
    ]);
    expect(given.wire.writes).toHaveLength(2);
    release();
    expect((await Promise.all(running)).map((run) => run.mutation?.receipt?.state)).toEqual([
      "succeeded",
      "failed",
    ]);
    refusing = false;

    const repeated = await given.run("arr_queue_resolve", both);

    expect(itemsOf(repeated)).toMatchObject([
      { status: "ok", warnings: [expect.stringContaining("already applied")] },
      { status: "ok", warnings: [] },
    ]);
    expect(repeated.mutation?.receipt?.state).toBe("succeeded");
    expect(given.wire.writes).toEqual(["DELETE queue/502", "DELETE queue/501", "DELETE queue/501"]);
  });

  it("settles failed where one item could not be read and the other was refused", async () => {
    const given = await upstream();
    const both = await ignoring(given, "502", "501");
    let reads = 0;
    given.wire.answer = (route, method) => {
      if (method === "DELETE") {
        return Promise.resolve(jsonResponse({ message: "refused" }, 400));
      }
      if (!route.startsWith("queue")) {
        return undefined;
      }
      reads += 1;
      return reads === 1 ? Promise.reject(new Error("connection reset")) : undefined;
    };

    const failed = await given.run("arr_queue_resolve", both);

    expect(itemsOf(failed).map((item) => item.error?.code)).toEqual([
      "unavailable_application",
      "upstream_rejection",
    ]);
    expect(failed.mutation?.receipt?.state).toBe("failed");
    expect(failed.mutation?.requestedEffects).toEqual([]);
    expect(JSON.stringify(failed)).not.toContain(repeatsNothing);
    given.wire.answer = undefined;
    const retried = await given.run("arr_queue_resolve", both);
    expect(retried.mutation?.receipt?.state).toBe("succeeded");
    expect(given.wire.writes).toHaveLength(3);
  });

  it("stays unknown where it sent nothing but names an item whose outcome is unknown", async () => {
    const given = await upstream();
    const alone = await ignoring(given, "502");
    given.wire.fate = "vanished";
    await given.run("arr_queue_resolve", alone);
    given.wire.fate = "answered";

    // The other item is a pending release, which this intent refuses.
    const both = { ...alone, items: [...alone.items, ...(await ignoring(given, "503")).items] };
    const repeated = await given.run("arr_queue_resolve", both);

    expect(itemsOf(repeated).map((item) => item.status)).toEqual(["error", "error"]);
    expect(repeated.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(given.wire.writes).toHaveLength(1);
  });

  it("reports the current state of an item that was only routed to an import before", async () => {
    const given = await upstream();
    const items = [(await queued(given, "502")).reference, (await queued(given, "501")).reference];
    const routing = { intent: "route_to_manual_import", mode: "apply" };
    const routed = await given.run("arr_queue_resolve", { ...routing, items: items.slice(0, 1) });
    expect(itemsOf(routed)).toMatchObject([{ status: "ok" }]);
    const ignored = { ...(await ignoring(given, "502")), items: items.slice(0, 1) };
    await given.run("arr_queue_resolve", ignored);

    const result = await given.run("arr_queue_resolve", { ...routing, items });

    expect(itemsOf(result)[0]).toMatchObject({
      status: "error",
      warnings: [],
      error: { code: "stale_reference" },
    });
  });

  it("repeats that its outcome is not known once its answer was lost", async () => {
    const given = await upstream();
    const alone = await ignoring(given, "502");
    const both = { ...alone, items: [...alone.items, ...(await ignoring(given, "501")).items] };
    given.wire.fate = "vanished";
    await given.run("arr_queue_resolve", alone);
    given.wire.fate = "answered";

    const repeated = await given.run("arr_queue_resolve", both);

    expect(itemsOf(repeated)).toMatchObject([
      {
        status: "error",
        warnings: [
          expect.stringContaining("could not establish what it did"),
          "the outcome of this exact item is not known; its existing receipt is repeated and nothing was sent again",
        ],
        error: { remediation: unknownOutcomeAdvice("arr_queue_resolve", "ignore_tracking") },
      },
      { status: "ok" },
    ]);
    expect(given.wire.writes).toHaveLength(2);
  });
});

describe("a call whose twin applies while it is still being validated", () => {
  it.each(["direct", "planned"])("is answered from the receipt where it is %s", async (how) => {
    const given = await upstream();
    const direct = {
      intent: "ignore_tracking",
      mode: "apply",
      items: [(await queued(given, "502")).reference],
    };
    const planned = await given.run("arr_queue_resolve", { ...direct, mode: "plan" });
    const args = how === "direct" ? direct : { mode: "apply", plan: planned.mutation?.plan };
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    given.wire.waits = (route) => {
      if (held || !route.startsWith("queue")) {
        return undefined;
      }
      held = true;
      return released;
    };
    const validating = given.run("arr_queue_resolve", args);
    await vi.waitFor(() => expect(held).toBe(true));

    const applied = await given.run("arr_queue_resolve", args);
    release();
    const late = await validating;

    expect(applied.mutation?.receipt?.state).toBe("succeeded");
    expect(late.status).toBe("ok");
    expect(late.mutation?.receipt).toEqual(applied.mutation?.receipt);
    expect(given.wire.writes).toHaveLength(1);
  });

  it("is answered from the receipt where its own validation is refused", async () => {
    const given = await upstream();
    const args = await cases.find(({ tool }) => tool === "arr_import_execute")?.args(given);
    if (args === undefined) {
      throw new Error("No import case");
    }
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    given.wire.waits = (route) => {
      if (held || route !== "manualimport") {
        return undefined;
      }
      held = true;
      return released;
    };
    // An imported file is no longer in the folder that is scanned.
    given.wire.answer = (route, method) =>
      route === "manualimport" && method === "GET" && given.wire.writes.length > 0
        ? Promise.resolve(jsonResponse([]))
        : undefined;
    const validating = given.run("arr_import_execute", args);
    await vi.waitFor(() => expect(held).toBe(true));

    const applied = await given.run("arr_import_execute", args);
    release();
    const late = await validating;

    expect(applied.mutation?.receipt?.state).toBe("succeeded");
    expect(late.mutation?.receipt).toEqual(applied.mutation?.receipt);
    expect(given.wire.writes).toEqual(["POST command"]);
  });
});

describe("an item that already matched, beside a failed write to its record", () => {
  it.each([
    ["was lost", "vanished", undefined, "outcome_unknown"],
    ["was refused", "answered", 400, "failed"],
  ] as const)("keeps its own outcome where that write %s", async (_name, fate, status, state) => {
    const given = await upstream();
    const seasons = await library(given, {
      view: "seasons",
      series: (await series(given)).reference,
    });
    const items = [...seasons, ...seasons.slice(1)].map((row) => row.reference);
    given.wire.fate = fate;
    given.wire.answer = (_route, method) =>
      method === "PUT" && status !== undefined
        ? Promise.resolve(jsonResponse({ message: "refused" }, status))
        : undefined;

    // The first season is monitored already, and the second is named twice.
    const result = await given.run("arr_library_change", {
      intent: "set_monitoring",
      mode: "apply",
      items: [
        ...items,
        (await library(given, { view: "seasons", series: (await series(given)).reference }))[1]
          ?.reference,
      ],
      monitored: true,
    });

    expect(onlyOutcome(result).items?.map((item) => item.status)).toEqual([
      "ok",
      "error",
      "error",
      "error",
    ]);
    expect(onlyOutcome(result).items?.[0]?.warnings).toEqual([
      "this record already matched the requested state; nothing was sent for it",
    ]);
    expect(result.mutation?.receipt?.state).toBe(state);
    expect(given.wire.writes).toHaveLength(1);
  });
});
