import { afterEach, describe, expect, it } from "vitest";
import { describeApplication, type MediaApplication } from "../src/applications.js";
import { findToolDefinition } from "../src/tools/definitions.js";
import { type ToolErrorCode, toolErrorPolicy } from "../src/tools/errors.js";
import { operationDefinitions } from "../src/tools/operations.js";
import { summarizeToolResult, type ToolResult } from "../src/tools/results.js";
import { unknownOutcomeAdvice } from "../src/tools/unknown-outcome.js";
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
/** What happens to a write: answered, carried out unanswered, or never arrived. */
type Fate = "answered" | "landed" | "vanished";
interface Row extends Args {
  readonly reference: string;
}

interface Listed {
  readonly id: number;
}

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
      if (!write) {
        const answer = await fetch(input, init);
        // The stand-in keeps a started command apart from the ones it lists.
        return route === "command"
          ? jsonResponse([...((await answer.json()) as unknown[]), ...commands])
          : answer;
      }
      if (wire.fate === "vanished") {
        throw new Error("connection reset");
      }
      const answer = await fetch(input, init);
      if (route === "command") {
        commands.push(await answer.clone().json());
      }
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
  /** The views the advice names, each of which has to answer. */
  readonly views: readonly (readonly [tool: Tool, view: string])[];
  /** Whether the named views show the write; left out where this server settles that itself. */
  readonly shown?: (given: Upstream) => Promise<boolean>;
  /** The call the advice names where the write did nothing, if it is not the same one. */
  readonly instead?: (given: Upstream) => Promise<Args>;
}

const commandsAndHistory = [
  ["arr_activity_query", "commands"],
  ["arr_activity_query", "history"],
] as const;

const search = (target: string, args: Case["args"], extra: Partial<Case> = {}): Case => ({
  tool: "arr_search_start",
  variant: target,
  args: async (given) => ({ target, mode: "apply", ...(await args(given)) }),
  views: commandsAndHistory,
  ...extra,
});

const wanted = (target: string, view: string): Case =>
  search(target, async () => ({ application: "sonarr", monitoredOnly: true }), {
    views: [...commandsAndHistory, ["arr_library_query", view]],
    shown: commandNamed(target === "missing" ? "MissingEpisodeSearch" : "CutoffUnmetEpisodeSearch"),
    instead: async (given) => ({
      target: "sonarr_episode",
      mode: "apply",
      episodes: [(first(await library(given, { view })).media as Row).reference],
    }),
  });

const resolve = (intent: string, id: string, extra: Args = {}): Case => ({
  tool: "arr_queue_resolve",
  variant: intent,
  args: async (given) => ({
    intent,
    mode: "apply",
    items: [(await queued(given, id)).reference],
    ...extra,
  }),
  views: [["arr_activity_query", "queue"]],
});

const change = (
  intent: string,
  args: Case["args"],
  views: Case["views"],
  shown: Case["shown"],
  application?: MediaApplication,
): Case => ({
  tool: "arr_library_change",
  variant: intent,
  ...(application === undefined ? {} : { application }),
  args: async (given) => ({ intent, mode: "apply", ...(await args(given)) }),
  views,
  ...(shown === undefined ? {} : { shown }),
});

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
  wanted("missing", "missing_episodes"),
  wanted("cutoff_unmet", "cutoff_unmet_episodes"),
  // A write that did land is settled by this server's own read of the queue.
  resolve("ignore_tracking", "502"),
  resolve("remove_from_client_and_delete_data", "502"),
  resolve("blocklist_and_remove", "502", { replacementSearch: "suppress" }),
  resolve("change_category_mark_imported", "502"),
  {
    ...resolve("force_pending_grab", "503"),
    views: [
      ["arr_activity_query", "queue"],
      ["arr_activity_query", "history"],
    ],
  },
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
    views: [["arr_activity_query", "blocklist"]],
  },
  {
    tool: "arr_import_execute",
    args: async (given) => ({
      mode: "apply",
      candidates: [(await importable(given)).reference],
      importMode: "copy",
    }),
    views: commandsAndHistory,
    shown: commandNamed("ManualImport"),
  },
  change(
    "add_media",
    async (given) => {
      const { rootFolder, qualityProfile } = await series(given);
      return {
        application: "sonarr",
        lookup: (await candidate(given)).reference,
        rootFolder: named(rootFolder),
        qualityProfile: named(qualityProfile),
        monitor: "none",
        searchOnAdd: false,
      };
    },
    [
      ["arr_library_query", "lookup"],
      ["arr_library_query", "series"],
    ],
    async (given) =>
      (await library(given, { view: "series" })).some((row) => row.title === "Example New Series"),
  ),
  change(
    "set_monitoring",
    async (given) => {
      const { reference, monitoring } = await series(given);
      return { items: [reference], monitored: !monitored(monitoring) };
    },
    [["arr_library_query", "series"]],
    async (given) => !monitored((await series(given)).monitoring),
  ),
  change(
    "edit_media",
    async (given) => ({
      items: [(await series(given)).reference],
      changes: { seriesType: "anime" },
    }),
    [["arr_library_query", "series"]],
    async (given) => JSON.stringify(await series(given)).includes('"anime"'),
  ),
  change(
    "update_file_metadata",
    async (given) => ({
      files: [first(await episodeFiles(given)).reference],
      changes: { releaseGroup: "EXAMPLE" },
    }),
    [["arr_library_query", "episode_files"]],
    async (given) => first(await episodeFiles(given)).releaseGroup === "EXAMPLE",
  ),
  change(
    "delete_media",
    async (given) => ({
      items: [(await series(given)).reference],
      deleteFiles: false,
      addImportListExclusion: false,
    }),
    [["arr_library_query", "series"]],
    async (given) =>
      !(await library(given, { view: "series" })).some((row) => row.title === "Example Series"),
  ),
  change(
    "delete_file",
    async (given) => ({ files: [first(await episodeFiles(given)).reference] }),
    [["arr_library_query", "episode_files"]],
    async (given) => (await episodeFiles(given)).length < 2,
  ),
  change(
    "rename",
    async (given) => ({ media: (await series(given)).reference }),
    [["arr_activity_query", "commands"]],
    commandNamed("RenameFiles"),
  ),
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
    [["arr_activity_query", "commands"]],
    commandNamed("MoveSeries"),
  ),
];

const keyOf = ({ tool, variant }: { tool: string; variant?: string | undefined }) =>
  variant === undefined ? tool : `${tool} ${variant}`;

/** Every hint the errors of a result publish, narrowest first. */
const hintsOf = (result: ToolResult<unknown>) =>
  result.applications.flatMap((outcome) => [
    ...(outcome.items ?? []).flatMap((item) => (item.error === undefined ? [] : [item.error])),
    ...(outcome.error === undefined ? [] : [outcome.error]),
  ]);

const repeatsNothing = "Repeating this call sends nothing";

describe("the advice of a write whose answer was lost", () => {
  it.each(cases.map((each) => [keyOf(each), each] as const))(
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
        "this exact mutation was already sent by this server and its outcome is not known; its existing receipt is returned and nothing was sent again",
      ]);

      for (const [tool, view] of each.views) {
        expect(advice).toContain(tool);
        if (tool === "arr_activity_query") {
          expect(advice).toContain(`view ${view}`);
          await activity(given, { view });
        }
      }
      if (each.shown !== undefined) {
        expect(await each.shown(given)).toBe(false);
      }

      const again = await given.run(each.tool, await (each.instead ?? each.args)(given));
      expect(given.wire.writes.length).toBeGreaterThan(sent);
      expect(again.mutation?.receipt?.state).toBe("succeeded");
    },
  );

  it.each(
    cases.flatMap((each) =>
      each.shown === undefined ? [] : [[keyOf(each), each, each.shown] as const],
    ),
  )("names what shows %s that did arrive", async (_name, each, shown) => {
    const given = await upstream(each.application);
    const args = await each.args(given);
    given.wire.fate = "landed";

    const lost = await given.run(each.tool, args);

    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(await shown(given)).toBe(true);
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
    expect(mutating.map(keyOf).sort()).toEqual([...cases.map(keyOf), ...elsewhere].sort());
    for (const { tool, variant } of mutating) {
      const advice = unknownOutcomeAdvice(tool, variant);
      expect(advice, keyOf({ tool, variant })).toBeDefined();
      // A lost mark-failed is held back for good, which its advice says instead.
      expect(advice?.includes(repeatsNothing), keyOf({ tool, variant })).toBe(
        variant !== "mark_history_failed",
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
            "Wait for the other call to finish, then repeat this call to read its outcome.",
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

    expect(itemsOf(overlapped)).toMatchObject([
      {
        status: "error",
        warnings: [
          "this item is still being sent by another call, so its outcome is not known yet; nothing was sent again",
        ],
        error: {
          code: "conflict",
          remediation: expect.stringMatching(
            /^Wait for the other call to finish, then read arr_activity_query, view queue, again: an item no longer listed was resolved\. Repeating this call sends nothing\.$/u,
          ),
        },
      },
      { status: "ok" },
    ]);
    release();
    expect((await running).mutation?.receipt?.state).toBe("succeeded");
    expect((await activity(given, { view: "queue" })).map((row) => row.id)).not.toContain("502");
    const sent = given.wire.writes.length;
    await given.run("arr_queue_resolve", both);
    expect(given.wire.writes).toHaveLength(sent);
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
          "this item was already sent by this server and its outcome is not known; its existing receipt is repeated and nothing was sent again",
        ],
        error: { remediation: unknownOutcomeAdvice("arr_queue_resolve", "ignore_tracking") },
      },
      { status: "ok" },
    ]);
    expect(given.wire.writes).toHaveLength(2);
  });
});
