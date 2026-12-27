import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { MediaApplication } from "../src/applications.js";
import { findToolDefinition } from "../src/tools/definitions.js";
import {
  createToolError,
  type ToolErrorCode,
  toolErrorCodes,
  toolErrorPolicy,
} from "../src/tools/errors.js";
import { operationDefinitions } from "../src/tools/operations.js";
import { summarizeToolResult, type ToolResult } from "../src/tools/results.js";
import { unknownOutcomeAdvice, withUnknownOutcomeAdvice } from "../src/tools/unknown-outcome.js";
import { recordedPages } from "./support/activity.js";
import {
  type Args,
  activity,
  first,
  importable,
  library,
  queued,
  type Row,
  series,
  type Tool,
  type Upstream,
  upstream,
} from "./support/held-writes.js";
import { jsonResponse } from "./support/library.js";
import { onlyOutcome } from "./support/mutation-matrix/activity-cases.js";

/**
 * What a result says once the answer to its write was lost, held to the state
 * it reports: repeating the call sends nothing, the views it names show what
 * the write did, and the call it names for a write that did nothing is sent.
 */

const schemaOf = (name: string) => {
  const definition = findToolDefinition(name as Tool);
  if (definition === undefined) {
    throw new Error(`No tool named ${name}`);
  }
  return definition.inputSchema;
};

const named = (value: unknown) => (value as { readonly reference: string }).reference;
const monitored = (value: unknown) => (value as { readonly monitored: boolean }).monitored;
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
const commandNamed = (name: string) => async (given: Upstream) =>
  (await activity(given, { view: "commands" })).some((row) => row.name === name);

interface Case {
  readonly tool: Tool;
  readonly variant?: string;
  readonly application?: MediaApplication;
  /** The one write the call sends, by method and route. */
  readonly write: string;
  /** The arguments of a call, read afresh each time. */
  readonly args: (given: Upstream) => Promise<Args>;
  /** Whether the named views show the write. */
  readonly shown?: (given: Upstream) => Promise<boolean>;
  /** The target of a single search the advice names, where no new call of this one can be sent. */
  readonly single?: string;
  /** Whether the advice leaves the write to a person instead of allowing a new call. */
  readonly person?: boolean;
}

const search = (target: string, args: Case["args"], extra: Partial<Case> = {}): Case => ({
  tool: "arr_search_start",
  variant: target,
  write: "POST command",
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

const wanted = (target: "missing" | "cutoff_unmet", application: MediaApplication): Case =>
  search(target, async () => ({ application, monitoredOnly: true }), {
    application,
    single: { sonarr: "sonarr_episode", radarr: "radarr_movie", lidarr: "lidarr_album" }[
      application
    ],
    shown: async (given) =>
      (await activity(given, { view: "commands" })).some((row) =>
        String(row.name).startsWith(target === "missing" ? "Missing" : "CutoffUnmet"),
      ),
  });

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
  write: intent === "force_pending_grab" ? `POST queue/grab/${id}` : `DELETE queue/${id}`,
  args: async (given) => ({
    intent,
    mode: "apply",
    items: [(await queued(given, id)).reference],
    ...extra,
  }),
  person: true,
  shown: async (given) => !(await activity(given, { view: "queue" })).some((row) => row.id === id),
});

const change = (
  intent: string,
  write: string,
  args: Case["args"],
  shown: Case["shown"],
  application?: MediaApplication,
): Case => ({
  tool: "arr_library_change",
  variant: intent,
  write,
  ...(application === undefined ? {} : { application }),
  args: async (given) => ({ intent, mode: "apply", ...(await args(given)) }),
  ...(shown === undefined ? {} : { shown }),
});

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
    write: "DELETE blocklist/7001",
    args: async (given) => ({
      intent: "remove_blocklist_record",
      mode: "apply",
      records: [first(await activity(given, { view: "blocklist" })).reference],
    }),
    shown: async (given) =>
      !(await activity(given, { view: "blocklist" })).some((row) => row.id === "7001"),
  },
  {
    tool: "arr_import_execute",
    write: "POST command",
    args: async (given) => ({
      mode: "apply",
      candidates: [(await importable(given)).reference],
      importMode: "copy",
    }),
    shown: commandNamed("ManualImport"),
  },
  change(
    "add_media",
    "POST series",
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
    async (given) => (await lookedUpById(given)).existing !== undefined,
  ),
  change(
    "set_monitoring",
    "PUT series/12",
    async (given) => {
      const { reference, monitoring } = await series(given);
      return { items: [reference], monitored: !monitored(monitoring) };
    },
    async (given) => !monitored((await series(given)).monitoring),
  ),
  change(
    "set_monitoring",
    "PUT artist/17",
    async (given) => {
      const { reference, monitoring } = await artist(given);
      return { items: [reference], monitored: !monitored(monitoring) };
    },
    async (given) => !monitored((await artist(given)).monitoring),
    "lidarr",
  ),
  change(
    "edit_media",
    "PUT series/12",
    async (given) => ({
      items: [(await series(given)).reference],
      changes: { seriesType: "anime" },
    }),
    async (given) => JSON.stringify(await series(given)).includes('"anime"'),
  ),
  change(
    "update_file_metadata",
    "PUT episodefile/2001",
    async (given) => ({
      files: [first(await episodeFiles(given)).reference],
      changes: { releaseGroup: "EXAMPLE" },
    }),
    async (given) => first(await episodeFiles(given)).releaseGroup === "EXAMPLE",
  ),
  change(
    "delete_media",
    "DELETE series/12",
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
    "DELETE episodefile/2001",
    async (given) => ({ files: [first(await episodeFiles(given)).reference] }),
    async (given) => (await episodeFiles(given)).length < 2,
  ),
  change(
    "rename",
    "POST command",
    async (given) => ({ media: (await series(given)).reference }),
    commandNamed("RenameFiles"),
  ),
  change(
    "move_media",
    "POST command",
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

const repeatsNothing = "While this server runs, repeating this call sends nothing";
const singleSearch =
  "Once it is clear that this one had no effect, search single episodes, movies or albums by their references from arr_library_query instead, or have someone start the search in the application.";
const newRequest = "Make a new request only once it is clear that this one had no effect.";
const personChecks =
  / If an item is still listed after a few minutes, someone has to check it in the application and the download client\.$/u;

const metadataFailedText =
  "The application's metadata source failed, so the outcome is unknown: its operator has to check what the request did. While this server runs, repeating this call sends nothing.";
/** Each application's own answer for a failed metadata service. */
const metadataFailures: Readonly<Record<MediaApplication, string>> = {
  sonarr: "Search for 'example' failed. Unable to communicate with SkyHook. example",
  radarr: "Search for 'example' failed. Invalid response received from RadarrAPI. example",
  lidarr: "Unable to communicate with LidarrAPI. example",
};
const metadataFailure = (application: MediaApplication) =>
  jsonResponse({ message: metadataFailures[application], description: "example" }, 503);

/** Asserts that every hint of a lost queue write leaves it to a person. */
function expectPerson(
  result: ToolResult<unknown>,
  intent: string,
  code: ToolErrorCode = "unavailable_application",
) {
  const advice = unknownOutcomeAdvice("arr_queue_resolve", intent) ?? "";
  const { recoverable, remediation: own } = toolErrorPolicy(code);
  const remediation = recoverable ? advice : `${own} ${advice}`;
  expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
  expect(advice).toMatch(personChecks);
  expect(advice).not.toContain("reference");
  expect(hintsOf(result)).not.toEqual([]);
  for (const error of hintsOf(result)) {
    expect(error).toMatchObject({ code, remediation, recoverable: false });
  }
}

/** The effects a plan of these arguments names. */
async function plannedEffects(given: Upstream, tool: Tool, args: Args) {
  const planned = await given.run(tool, { ...args, mode: "plan" });
  const effects = planned.mutation?.requestedEffects ?? [];
  expect(effects).not.toEqual([]);
  return effects;
}

describe("the advice of a write whose answer was lost", () => {
  it.each(cases.map((each) => [nameOf(each), each] as const))(
    "holds for %s that never arrived",
    async (_name, each) => {
      const given = await upstream(each.application);
      const args = await each.args(given);
      const effects = await plannedEffects(given, each.tool, args);
      given.wire.fate = "vanished";

      const lost = await given.run(each.tool, args);

      expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(lost.mutation?.requestedEffects).toEqual(effects);
      expect(given.wire.writes).toEqual([each.write]);
      const advice = unknownOutcomeAdvice(each.tool, each.variant) ?? "";
      expect(hintsOf(lost)).not.toEqual([]);
      for (const error of hintsOf(lost)) {
        expect(error).toMatchObject({
          code: "unavailable_application",
          remediation: advice,
          recoverable: !each.person,
        });
      }
      // What a person has to do is no step of the caller's.
      expect(/someone has to/u.test(advice)).toBe(each.person === true);
      expect(summarizeToolResult(each.tool, lost)).toContain(advice);
      expect(advice).toContain(repeatsNothing);

      given.wire.fate = "answered";
      const repeated = await given.run(each.tool, args);
      expect(given.wire.writes).toHaveLength(1);
      expect(repeated.mutation?.receipt).toEqual(lost.mutation?.receipt);
      expect(repeated.mutation?.requestedEffects).toEqual([]);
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
      } else if (each.single !== undefined) {
        expect(advice).not.toContain(newRequest);
        expect(advice).toContain(`${repeatsNothing}. ${singleSearch}`);
        // Its input names no reference, so a fresh plan is the same call too.
        const planned = await given.run(each.tool, { ...(await each.args(given)), mode: "plan" });
        const applied = await given.run(each.tool, {
          mode: "apply",
          plan: planned.mutation?.plan,
        });
        expect(applied.mutation?.receipt).toEqual(lost.mutation?.receipt);
        expect(given.wire.writes).toHaveLength(1);
        const single = cases.find(({ variant }) => variant === each.single);
        const started = await given.run(each.tool, (await single?.args(given)) ?? {});
        expect(started.mutation?.receipt?.state).toBe("succeeded");
        expect(given.wire.writes).toHaveLength(2);
      } else {
        // The new request it names is one this server sends.
        const fresh = await given.run(each.tool, await each.args(given));
        expect(fresh.mutation?.receipt?.reference).not.toBe(lost.mutation?.receipt?.reference);
        expect(given.wire.writes.length).toBeGreaterThan(1);
        expect(advice).toContain(`${repeatsNothing}. ${newRequest}`);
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

      expectPerson(lost, intent, "unexpected_response");
      expect(given.wire.writes).toHaveLength(1);
      expect((await queued(given, String(id))).id).toBe(id);
      const repeated = await given.run("arr_queue_resolve", args);
      expect(hintsOf(repeated)).toEqual(hintsOf(lost));
      expect(given.wire.writes).toHaveLength(1);
    },
  );

  it.each(
    cases.flatMap((each) =>
      each.shown === undefined ? [] : [[nameOf(each), each, each.shown] as const],
    ),
  )(
    "names what shows %s, which can still arrive after a first look",
    async (_name, each, shown) => {
      const given = await upstream(each.application);
      const args = await each.args(given);
      given.wire.fate = "late";

      const lost = await given.run(each.tool, args);

      expect(hintsOf(lost)[0]?.code).toBe("unavailable_application");
      expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(await shown(given)).toBe(false);
      await given.wire.arrive();
      expect(await shown(given)).toBe(true);
      expect(given.wire.writes).toHaveLength(1);
    },
  );

  it.each(cases.map((each) => [nameOf(each), each] as const))(
    "leaves %s to the operator where the metadata source failed",
    async (_name, each) => {
      const given = await upstream(each.application);
      const args = await each.args(given);
      given.wire.answer = () =>
        given.wire.writes.length > 0
          ? Promise.resolve(metadataFailure(given.application))
          : undefined;

      const lost = await given.run(each.tool, args);

      expect(given.wire.writes).toHaveLength(1);
      expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(hintsOf(lost)).not.toEqual([]);
      for (const error of hintsOf(lost)) {
        expect(error).toMatchObject({
          code: "metadata_unavailable",
          recoverable: false,
          remediation: metadataFailedText,
        });
      }
      given.wire.answer = undefined;
      expect(hintsOf(await given.run(each.tool, args))).toEqual(hintsOf(lost));
      expect(given.wire.writes).toHaveLength(1);
    },
  );

  it.each([
    ["remove_from_client_and_delete_data", {}],
    ["blocklist_and_remove", { replacementSearch: "suppress" }],
  ] as const)(
    "leaves a Lidarr %s to the operator where the metadata source failed, and says what it holds",
    async (intent, extra) => {
      const given = await upstream("lidarr");
      const { id } = first(await activity(given, { view: "queue" }));
      const args = await resolve(intent, String(id), extra).args(given);
      given.wire.answer = (_route, method) =>
        method === "DELETE" ? Promise.resolve(metadataFailure("lidarr")) : undefined;

      const lost = await given.run("arr_queue_resolve", args);

      expect(given.wire.writes).toHaveLength(1);
      expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(hintsOf(lost)).toHaveLength(2);
      for (const error of hintsOf(lost)) {
        expect(error).toMatchObject({
          code: "metadata_unavailable",
          recoverable: false,
          remediation: `${metadataFailedText} An unanswered replacement or queue deletion holds its download and blocks album imports until this server restarts. Ask the operator to verify that all imports have ended and no outstanding writes can still take effect before restarting this server.`,
        });
      }
    },
  );

  it.each(cases.map((each) => [nameOf(each), each] as const))(
    "holds for %s that was answered 503, which does not show whether it arrived",
    async (_name, each) => {
      const given = await upstream(each.application);
      const args = await each.args(given);
      const effects = await plannedEffects(given, each.tool, args);
      given.wire.answer = (route, method) =>
        method === "GET" || route === "manualimport"
          ? undefined
          : Promise.resolve(jsonResponse({ message: "example" }, 503));

      const unknown = await given.run(each.tool, args);

      expect(unknown.mutation?.receipt?.state).toBe("outcome_unknown");
      // Listed as for a write that got no answer, since it may have been carried out.
      expect(unknown.mutation?.requestedEffects).toEqual(effects);
      expect(given.wire.writes).toEqual([each.write]);
      const { remediation } = toolErrorPolicy("unexpected_response");
      expect(hintsOf(unknown)).not.toEqual([]);
      for (const error of hintsOf(unknown)) {
        expect(error).toMatchObject({
          code: "unexpected_response",
          remediation: `${remediation} ${unknownOutcomeAdvice(each.tool, each.variant)}`,
          recoverable: false,
        });
      }

      given.wire.answer = undefined;
      const repeated = await given.run(each.tool, args);
      expect(given.wire.writes).toHaveLength(1);
      expect(repeated.mutation?.receipt).toEqual(unknown.mutation?.receipt);
      expect(hintsOf(repeated)).toEqual(hintsOf(unknown));
    },
  );

  it.each([401, 403])(
    "sends an accepted change to the operator where the read after it answers %d",
    async (status) => {
      const given = await upstream("lidarr");
      const album = first(
        await library(given, { view: "albums", artist: (await artist(given)).reference }),
      );
      given.wire.answer = (_route, method) =>
        given.wire.writes.length === 0
          ? undefined
          : Promise.resolve(
              method === "PUT" ? jsonResponse([], 202) : jsonResponse({ message: "no" }, status),
            );

      const lost = await given.run("arr_library_change", {
        intent: "set_monitoring",
        mode: "apply",
        items: [album.reference],
        monitored: !monitored(album.monitoring),
      });

      expect(given.wire.writes).toEqual(["PUT album/monitor"]);
      expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(onlyOutcome(lost).items?.[0]?.error).toMatchObject({
        code: "upstream_authentication",
        recoverable: false,
        remediation: `Correct that application's API-key environment variable and restart the server. ${String(
          unknownOutcomeAdvice("arr_library_change", "set_monitoring"),
        )}`,
      });
      expect(onlyOutcome(lost).error).toEqual(onlyOutcome(lost).items?.[0]?.error);
    },
  );

  it("keeps what only the operator can settle unrecoverable, and its hint first", () => {
    const operators = toolErrorCodes.filter((code) => !toolErrorPolicy(code).recoverable);
    expect(operators).toContain("upstream_authentication");
    for (const { tool, variant } of operationDefinitions) {
      const advice = unknownOutcomeAdvice(tool, variant);
      for (const code of advice === undefined ? [] : operators) {
        const error = createToolError({ code, message: "example" });
        const advised = withUnknownOutcomeAdvice(error, tool, variant);
        expect(advised, `${keyOf({ tool, variant })} ${code}`).toEqual({
          ...error,
          recoverable: false,
          remediation: `${toolErrorPolicy(code).remediation} ${String(advice)}`,
        });
        expect(withUnknownOutcomeAdvice(advised, tool, variant)).toEqual(advised);
      }
    }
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
    expect(unknownOutcomeAdvice("arr_activity_change", "mark_history_failed")).toMatch(
      / Unless such an event is certain, someone has to check in the application before it is marked failed again\.$/u,
    );
    for (const [intent, effect] of [
      ["remove_from_client_and_delete_data", "its data was deleted"],
      ["blocklist_and_remove", "its data was deleted"],
      ["change_category_mark_imported", "its category was changed"],
      ["force_pending_grab", "its release arrived there"],
    ] as const) {
      expect(unknownOutcomeAdvice("arr_queue_resolve", intent)).toContain(
        `Whether or not the item is still listed, someone has to check in the download client whether ${effect}.`,
      );
    }
    for (const intent of ["set_monitoring", "edit_media"]) {
      expect(unknownOutcomeAdvice("arr_library_change", intent)).toContain(
        "A write to a Lidarr artist also queues a move: check arr_activity_query, view commands, for it.",
      );
    }
    for (const { tool, variant } of operationDefinitions) {
      if (tool === "arr_search_start") {
        expect(unknownOutcomeAdvice(tool, variant)).toContain("view history for recent grabs.");
      }
    }
    expect(unknownOutcomeAdvice("arr_import_execute", undefined)).toMatch(
      /view history for recent imports\. .* History does not name the file; the library folder shows whether it is there\. /u,
    );
    expect(unknownOutcomeAdvice("arr_import_execute", undefined)).toMatch(
      / A new import starts from a new inspection, with any corrected mapping applied again\.$/u,
    );
  });

  it("counts only entries newer than the request, wherever it reads history or the blocklist", () => {
    for (const { tool, variant } of operationDefinitions) {
      // Its evidence is a record that is gone, not an entry that was added.
      if (variant === "remove_blocklist_record") {
        continue;
      }
      const advice = unknownOutcomeAdvice(tool, variant) ?? "";
      const counted =
        variant === "mark_history_failed"
          ? "newer than the request"
          : "Only an entry newer than the request counts, and it does not show which request made it.";
      expect(advice.includes(counted), keyOf({ tool, variant })).toBe(
        /view (history|blocklist)/iu.test(advice),
      );
    }
  });

  it("has every page read twice wherever it reads something from what is not listed", () => {
    for (const { tool, variant } of operationDefinitions) {
      const advice = unknownOutcomeAdvice(tool, variant) ?? "";
      if (/no longer listed|otherwise|view commands/iu.test(advice)) {
        expect(advice, keyOf({ tool, variant })).toContain(
          variant === "mark_history_failed"
            ? "every page"
            : "Entries can move between pages while you read, so read every page twice before taking something as not listed.",
        );
      }
    }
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
      for (const code of ["timeout", "unavailable_application", "conflict"] as ToolErrorCode[]) {
        expect(advice).not.toBe(toolErrorPolicy(code).remediation);
      }
    }
  });
});

describe("the effects of a call that sends one request", () => {
  const single = cases.filter(
    ({ tool, variant }) =>
      tool === "arr_search_start" ||
      tool === "arr_import_execute" ||
      ["add_media", "rename", "move_media"].includes(variant ?? ""),
  );
  const commands = single.filter(({ variant }) => variant !== "add_media");

  it.each(single.map((each) => [nameOf(each), each] as const))(
    "are those its plan names where the answer to a planned %s was lost",
    async (_name, each) => {
      const given = await upstream(each.application);
      const planned = await given.run(each.tool, { ...(await each.args(given)), mode: "plan" });
      const effects = planned.mutation?.requestedEffects ?? [];
      expect(effects).not.toEqual([]);
      const args = { mode: "apply", plan: planned.mutation?.plan };
      given.wire.fate = "vanished";

      const lost = await given.run(each.tool, args);

      expect(onlyOutcome(lost).error?.code).toBe("unavailable_application");
      expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(lost.mutation?.requestedEffects).toEqual(effects);
      expect(given.wire.writes).toEqual([each.write]);
      const repeated = await given.run(each.tool, args);
      expect(repeated.mutation?.receipt).toEqual(lost.mutation?.receipt);
      expect(repeated.mutation?.requestedEffects).toEqual([]);
      expect(given.wire.writes).toHaveLength(1);
    },
  );

  it.each([
    ...single.map((each) => [nameOf(each), 400, "upstream_rejection", each] as const),
    ...commands.map((each) => [nameOf(each), 404, "unexpected_response", each] as const),
  ])("are none where %s was answered %d", async (_name, status, code, each) => {
    const given = await upstream(each.application);
    const args = await each.args(given);
    given.wire.answer = (route, method) =>
      `${method} ${route}` === each.write
        ? Promise.resolve(jsonResponse({ message: "refused" }, status))
        : undefined;

    const refused = await given.run(each.tool, args);

    expect(given.wire.writes).toEqual([each.write]);
    expect(onlyOutcome(refused).error?.code).toBe(code);
    expect(refused.mutation?.receipt?.state).toBe("failed");
    expect(refused.mutation?.requestedEffects).toEqual([]);
  });
});

describe("an item that already matched, beside a failed write to its record", () => {
  it.each([
    ["was lost", "vanished", undefined, "outcome_unknown", "unavailable_application"],
    ["was refused", "answered", 400, "failed", "upstream_rejection"],
  ] as const)(
    "keeps its own outcome where that write %s",
    async (_name, fate, status, state, code) => {
      const given = await upstream();
      const seasons = await library(given, {
        view: "seasons",
        series: (await series(given)).reference,
      });
      const items = [...seasons, ...seasons.slice(1)].map((row) => row.reference);
      given.wire.fate = fate;
      if (status !== undefined) {
        given.wire.answer = (_route, method) =>
          method === "PUT"
            ? Promise.resolve(jsonResponse({ message: "refused" }, status))
            : undefined;
      }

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

      expect(onlyOutcome(result).items?.map((item) => item.error?.code)).toEqual([
        undefined,
        code,
        code,
        code,
      ]);
      expect(onlyOutcome(result).items?.[0]?.warnings).toEqual([
        "this record already matched the requested state; nothing was sent for it",
      ]);
      expect(result.mutation?.receipt?.state).toBe(state);
      expect(given.wire.writes).toHaveLength(1);
    },
  );
});
