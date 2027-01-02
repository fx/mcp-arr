import { beforeEach, describe, expect, it } from "vitest";
import type { ApplicationId } from "../src/applications.js";
import type { FetchLike } from "../src/http/client.js";
import type { TitleLocks } from "../src/state/title-locks.js";
import { createWorkflowState, type WorkflowState } from "../src/state/workflow.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import { summarizeToolResult, type ToolResult } from "../src/tools/results.js";
import type { LibraryViewResult } from "../src/tools/schemas/library-results.js";
import { fixturePathFor, loadFixture } from "./support/fixtures.js";
import { watchFailures } from "./support/injected-failures.js";
import {
  allApplicationsEnvironment,
  createTestToolContext,
  fixtureRoot,
  jsonResponse,
  testApiKeys,
} from "./support/tool-context.js";

/**
 * `arr_library_change` add, monitoring, and edit intents, end to end.
 *
 * Every reference a mutation uses is obtained the way a caller obtains one: by
 * running `arr_library_query` first against the same context and using what it
 * published. Nothing is hand-minted except where a reference can only come from
 * configuration observation, which change 0008 owns and which is called out at
 * the one site that needs it.
 *
 * The instance below answers the recorded fixtures over the real upstream
 * client, and it applies writes to its own copy, so a test can assert both what
 * was sent and what a later read would see.
 */

const changeTool = findToolDefinition("arr_library_change") as ToolDefinition;
const queryTool = findToolDefinition("arr_library_query") as ToolDefinition;

const servedRoutes: Readonly<Record<string, readonly string[]>> = {
  sonarr: [
    "system/status",
    "series",
    "series/lookup",
    "episode",
    "episodefile",
    "rename",
    "command",
    "rootfolder",
    "qualityprofile",
    "qualitydefinition",
    "language",
    "tag",
  ],
  radarr: [
    "system/status",
    "movie",
    "movie/lookup",
    "collection",
    "moviefile",
    "rename",
    "command",
    "rootfolder",
    "qualityprofile",
    "qualitydefinition",
    "language",
    "tag",
  ],
  prowlarr: ["system/status"],
};

/** The collection route a single-record route belongs to. */
const singleRecordRoutes: Readonly<Record<string, string>> = {
  series: "series",
  episode: "episode",
  episodefile: "episodefile",
  movie: "movie",
  moviefile: "moviefile",
  collection: "collection",
  // A started command is read back one record at a time, which is how a job
  // projection learns what the command it stands for is doing now.
  command: "command",
};

interface RecordedRequest {
  readonly application: ApplicationId;
  readonly method: string;
  readonly route: string;
  readonly query: Readonly<Record<string, string>>;
  readonly body?: Record<string, unknown> | undefined;
}

interface Instances {
  readonly requests: readonly RecordedRequest[];
  readonly fetch: FetchLike;
  /** The instance's current copy of one route's payload. */
  body(application: ApplicationId, route: string): unknown;
  replace(application: ApplicationId, route: string, body: unknown): void;
  /** Edits one record of a collection route, as a change made behind our back. */
  patch(
    application: ApplicationId,
    route: string,
    id: number,
    fields: Record<string, unknown>,
  ): void;
  /**
   * Makes one route answer with a status, as a struggling instance would.
   * Narrow it to one method to fail a write while its read still works. The
   * test fails unless this answers a request before the route is healed or
   * given another status. With `neverServed` it fails if this answers any.
   */
  failRoute(
    application: ApplicationId,
    route: string,
    status: number,
    method?: string,
    options?: { readonly neverServed?: boolean },
  ): void;
  /** Accepts a create but answers with no body, so nothing confirms it. */
  silenceCreates(application: ApplicationId): void;
  /** Lets a route answer normally again. */
  healRoute(application: ApplicationId, route: string): void;
  /**
   * Drops the connection on every write, or on every write to one route, as a
   * lost answer would.
   */
  dropWrites(application: ApplicationId, route?: string): void;
  stop(application: ApplicationId): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function applicationForUrl(url: URL): ApplicationId {
  for (const application of ["sonarr", "radarr", "prowlarr"] as const) {
    if (url.hostname === `${application}.example.invalid`) {
      return application;
    }
  }
  throw new Error(`Unexpected upstream host: ${url.hostname}`);
}

function routeOf(url: URL): string {
  const marker = /\/api\/v\d+\//u.exec(url.pathname);
  if (marker === null) {
    throw new Error(`Unexpected upstream path: ${url.pathname}`);
  }
  return url.pathname.slice(marker.index + marker[0].length);
}

async function createInstances(): Promise<Instances> {
  const watchFailure = watchFailures();
  const bodies = new Map<string, unknown>();
  for (const [application, routes] of Object.entries(servedRoutes)) {
    for (const route of routes) {
      const fixture = await loadFixture(
        fixtureRoot,
        fixturePathFor(application as "sonarr" | "radarr" | "prowlarr", route),
      );
      bodies.set(`${application}/${route}`, structuredClone(fixture.body));
    }
  }

  const requests: RecordedRequest[] = [];
  const stopped = new Set<ApplicationId>();
  const failing = new Map<
    string,
    { status: number; method?: string | undefined; served: () => void }
  >();
  const silent = new Set<ApplicationId>();
  const dropped = new Set<string>();
  const key = (application: ApplicationId, route: string) => `${application}/${route}`;

  const collectionOf = (application: ApplicationId, route: string): Record<string, unknown>[] => {
    const stored = bodies.get(key(application, route));
    return Array.isArray(stored) ? (stored as Record<string, unknown>[]) : [];
  };

  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const application = applicationForUrl(url);
    if (stopped.has(application)) {
      throw new Error("connection refused");
    }
    if (
      init.headers === undefined ||
      (init.headers as Record<string, string>)["X-Api-Key"] !== testApiKeys[application]
    ) {
      return jsonResponse({ message: "unauthorized" }, 401);
    }

    const route = routeOf(url);
    const method = init.method ?? "GET";
    const query = Object.fromEntries(url.searchParams);
    const raw = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    requests.push({
      application,
      method,
      route,
      query,
      ...(isRecord(raw) ? { body: raw } : {}),
    });

    // Dropped after the request is recorded, because the point of this mode is
    // that the instance did receive it.
    if (method !== "GET" && (dropped.has(application) || dropped.has(key(application, route)))) {
      throw new Error("connection reset");
    }

    const failure = failing.get(key(application, route));
    if (failure !== undefined && (failure.method === undefined || failure.method === method)) {
      failure.served();
      return jsonResponse({ message: "instance error" }, failure.status);
    }

    const single = /^([a-z]+)\/(\d+)$/u.exec(route);
    const collection = single === null ? undefined : singleRecordRoutes[single[1] ?? ""];
    const id = single === null ? undefined : Number(single[2]);

    if (method === "PUT" && collection !== undefined && id !== undefined && isRecord(raw)) {
      const stored = collectionOf(application, collection);
      const index = stored.findIndex((record) => record.id === id);
      if (index < 0) {
        return jsonResponse({ message: "not found" }, 404);
      }
      stored[index] = raw;
      return jsonResponse(raw);
    }

    if (method === "DELETE" && collection !== undefined && id !== undefined) {
      const stored = collectionOf(application, collection);
      const index = stored.findIndex((record) => record.id === id);
      if (index < 0) {
        return jsonResponse({ message: "not found" }, 404);
      }
      stored.splice(index, 1);
      // A real instance answers a delete with no content at all, which is
      // exactly the answer a write has to accept without calling it broken.
      return new Response(null, { status: 200 });
    }

    // A started command is answered the way an instance answers one: with the
    // command record it queued, which is what a job projection is built from.
    if (method === "POST" && route === "command" && isRecord(raw)) {
      const created = { ...raw, id: 9001, status: "queued", trigger: "manual" };
      collectionOf(application, "command").push(created);
      return silent.has(application)
        ? new Response(null, { status: 201 })
        : jsonResponse(created, 201);
    }

    // The rename preview really is a query: it answers for the record, and the
    // season, the caller asked about.
    if (method === "GET" && route === "rename") {
      const parentKey = application === "sonarr" ? "seriesId" : "movieId";
      const parentId = Number(query[parentKey]);
      const season = query.seasonNumber;
      return jsonResponse(
        collectionOf(application, "rename").filter(
          (record) =>
            record[parentKey] === parentId &&
            (season === undefined || record.seasonNumber === Number(season)),
        ),
      );
    }

    if (method === "POST" && isRecord(raw)) {
      const created = { ...raw, id: 999 };
      collectionOf(application, route).push(created);
      return silent.has(application)
        ? new Response(null, { status: 201 })
        : jsonResponse(created, 201);
    }

    if (collection !== undefined && id !== undefined) {
      const found = collectionOf(application, collection).find((record) => record.id === id);
      return found === undefined
        ? jsonResponse({ message: "not found" }, 404)
        : jsonResponse(found);
    }

    const stored = bodies.get(key(application, route));
    return stored === undefined
      ? jsonResponse({ message: "not found" }, 404)
      : jsonResponse(stored);
  };

  return {
    requests,
    fetch,
    body: (application, route) => bodies.get(key(application, route)),
    replace: (application, route, body) => {
      bodies.set(key(application, route), body);
    },
    patch: (application, route, id, fields) => {
      const stored = collectionOf(application, route);
      const index = stored.findIndex((record) => record.id === id);
      const current = stored[index];
      if (index < 0 || current === undefined) {
        throw new Error(`No ${application} ${route} record ${id}`);
      }
      stored[index] = { ...current, ...fields };
    },
    failRoute: (application, route, status, method, options) => {
      failing.set(key(application, route), {
        status,
        method,
        served: watchFailure(
          `${method ?? "any method"} ${key(application, route)} ${status}`,
          options,
        ),
      });
    },
    silenceCreates: (application) => {
      silent.add(application);
    },
    healRoute: (application, route) => {
      failing.delete(key(application, route));
    },
    dropWrites: (application, route) => {
      dropped.add(route === undefined ? application : key(application, route));
    },
    stop: (application) => {
      stopped.add(application);
    },
  };
}

let instances: Instances;
let state: WorkflowState;
let context: ToolContext;

beforeEach(async () => {
  instances = await createInstances();
  state = createWorkflowState();
  context = createTestToolContext({
    environment: allApplicationsEnvironment,
    fetch: instances.fetch,
    state,
  });
});

async function run(definition: ToolDefinition, args: unknown): Promise<ToolResult<unknown>> {
  const parsed = definition.inputSchema.safeParse(args);
  if (!parsed.success) {
    throw new Error(`Arguments rejected by the published schema: ${parsed.error.message}`);
  }
  const result = await definition.handle(context, parsed.data);
  expect(definition.outputSchema.safeParse(result).success).toBe(true);
  return result;
}

const change = (args: unknown) => run(changeTool, args);

async function view(args: Record<string, unknown>): Promise<LibraryViewResult> {
  const result = await run(queryTool, args);
  const outcome = result.applications[0];
  if (outcome?.status !== "ok" || outcome.data === undefined) {
    throw new Error(`The query did not succeed: ${outcome?.error?.code ?? "no outcome"}`);
  }
  return outcome.data as LibraryViewResult;
}

async function seriesRecords() {
  const data = await view({ view: "series", detail: "full", applications: ["sonarr"] });
  if (data.view !== "series") {
    throw new Error("Expected the series view");
  }
  return data.items;
}

async function movieRecords() {
  const data = await view({ view: "movies", detail: "full", applications: ["radarr"] });
  if (data.view !== "movies") {
    throw new Error("Expected the movies view");
  }
  return data.items;
}

async function lookupCandidate(application: "sonarr" | "radarr", title: string) {
  const data = await view({ view: "lookup", term: "example", applications: [application] });
  if (data.view !== "lookup") {
    throw new Error("Expected the lookup view");
  }
  const found = data.items.find((item) => item.title === title);
  if (found?.reference === undefined) {
    throw new Error(`No lookup candidate named ${title}`);
  }
  return { ...found, reference: found.reference };
}

async function episodeFileRecords(series: string) {
  const data = await view({
    view: "episode_files",
    series,
    detail: "full",
    applications: ["sonarr"],
  });
  if (data.view !== "episode_files") {
    throw new Error("Expected the episode files view");
  }
  return data.items;
}

async function movieFileRecords(movie: string) {
  const data = await view({ view: "movie_files", movie, detail: "full", applications: ["radarr"] });
  if (data.view !== "movie_files") {
    throw new Error("Expected the movie files view");
  }
  return data.items;
}

function seriesByTitle(records: Awaited<ReturnType<typeof seriesRecords>>, title: string) {
  const found = records.find((record) => record.title === title);
  if (found === undefined) {
    throw new Error(`No recorded series named ${title}`);
  }
  return found;
}

function requireReference(reference: string | undefined, what: string): string {
  if (reference === undefined) {
    throw new Error(`The query published no ${what} reference`);
  }
  return reference;
}

function writes(application: ApplicationId): readonly RecordedRequest[] {
  return instances.requests.filter(
    (request) => request.application === application && request.method !== "GET",
  );
}

/** Every command this call asked the instance to start, by upstream name. */
function startedCommands(application: ApplicationId): readonly string[] {
  return instances.requests
    .filter(
      (request) =>
        request.application === application &&
        request.method === "POST" &&
        request.route === "command",
    )
    .map((request) => String(request.body?.name));
}

function outcomeFor(result: ToolResult<unknown>, application: ApplicationId) {
  const outcome = result.applications.find((entry) => entry.application === application);
  if (outcome === undefined) {
    throw new Error(`No outcome for ${application}`);
  }
  return outcome;
}

function planReference(result: ToolResult<unknown>): string {
  const reference = result.mutation?.plan;
  if (reference === undefined) {
    throw new Error("The plan minted no plan reference");
  }
  return reference;
}

/** Every error the envelope carries, wherever it recorded it. */
function errorCodes(result: ToolResult<unknown>): readonly string[] {
  return [
    ...result.errors.map((error) => error.code),
    ...result.applications.flatMap((outcome) => [
      ...(outcome.error === undefined ? [] : [outcome.error.code]),
      ...(outcome.items ?? []).flatMap((item) =>
        item.error === undefined ? [] : [item.error.code],
      ),
    ]),
  ];
}

/** What a refused call says, on the call and on each item refused in it. */
function expectRefusal(
  result: ToolResult<unknown>,
  expected: { readonly code: string; readonly recoverable: boolean; readonly remediation: string },
  label?: string,
) {
  const [outcome] = result.applications;
  const refusals = [outcome?.error, ...(outcome?.items ?? []).map((item) => item.error)].filter(
    (error) => error !== undefined,
  );
  expect(refusals, label).not.toEqual([]);
  for (const error of refusals) {
    expect(error, label).toMatchObject(expected);
  }
}

/** A call that goes ahead once the argument the remediation names is changed. */
const correctable = (remediation: string) =>
  ({ code: "invalid_input", recoverable: true, remediation }) as const;

/** A limit of the application, which no form of the call for the same target gets past. */
const unavailable = (remediation: string) =>
  ({ code: "unsupported_capability", recoverable: false, remediation }) as const;

/** The refusal of a record of a kind the intent does not act on. */
const wrongKind = (kinds: string) =>
  unavailable(
    `This intent cannot act on that record. For this application it accepts only these kinds: ${kinds}.`,
  );

describe("arr_library_change add_media", () => {
  it("plans an add without creating anything and applies the recorded plan", async () => {
    const candidate = await lookupCandidate("sonarr", "Example New Series");
    const series = seriesByTitle(await seriesRecords(), "Example Series");

    const planned = await change({
      intent: "add_media",
      mode: "plan",
      application: "sonarr",
      lookup: candidate.reference,
      rootFolder: requireReference(series.rootFolder?.reference, "root folder"),
      qualityProfile: requireReference(series.qualityProfile?.reference, "quality profile"),
      monitor: "all",
      searchOnAdd: false,
    });

    expect(planned.status).toBe("ok");
    expect(planned.mutation?.requestedEffects).toEqual([
      {
        application: "sonarr",
        severity: "consequential",
        summary: "add “Example New Series” to the library",
      },
    ]);
    // Plan mode validated the candidate and its dependencies, and wrote nothing.
    expect((planned.mutation?.readSet ?? []).map((entry) => entry.key).sort()).toEqual([
      `lookup:${candidate.reference}`,
      expect.stringContaining("qualityProfile:"),
      expect.stringContaining("rootFolder:"),
    ]);
    expect(writes("sonarr")).toEqual([]);

    const applied = await change({ mode: "apply", plan: planReference(planned) });

    expect(applied.status).toBe("ok");
    expect(applied.mutation?.receipt).toMatchObject({ state: "succeeded" });
    expect(writes("sonarr")).toEqual([
      expect.objectContaining({ method: "POST", route: "series" }),
    ]);
    expect(writes("sonarr")[0]?.body).toMatchObject({
      tvdbId: 100004,
      rootFolderPath: "/media/example/series",
      qualityProfileId: 1,
      monitored: true,
      addOptions: { monitor: "all", searchForMissingEpisodes: false },
    });
  });

  it("answers a Sonarr add's plan and apply exactly as it did before Lidarr adds", async () => {
    const candidate = await lookupCandidate("sonarr", "Example New Series");
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const rootFolder = requireReference(series.rootFolder?.reference, "root folder");
    const qualityProfile = requireReference(series.qualityProfile?.reference, "quality profile");

    const planned = await change({
      intent: "add_media",
      mode: "plan",
      application: "sonarr",
      lookup: candidate.reference,
      rootFolder,
      qualityProfile,
      monitor: "all",
      searchOnAdd: false,
    });
    const applied = await change({ mode: "apply", plan: planReference(planned) });

    // The whole of both answers, as main gave them: no warnings member added
    // anywhere, and the same read-set fingerprints.
    const added = {
      application: "sonarr",
      severity: "consequential",
      summary: "add “Example New Series” to the library",
    };
    const answered = [{ application: "sonarr", status: "ok", warnings: [] }];
    expect(planned).toEqual({
      status: "ok",
      applications: answered,
      warnings: [],
      errors: [],
      mutation: {
        requestedEffects: [added],
        predictedEffects: [added],
        readSet: [
          { key: `lookup:${candidate.reference}`, digest: "19df51b4c864874009f781a11b2c8b51" },
          { key: `qualityProfile:${qualityProfile}`, digest: "790bdf6af3a8239262e163639a2ad7d9" },
          { key: `rootFolder:${rootFolder}`, digest: "105c3989c6364d4cb0f1f7167faa2e26" },
        ],
        plan: planReference(planned),
      },
    });
    expect(applied).toEqual({
      status: "ok",
      applications: answered,
      warnings: [],
      errors: [],
      mutation: {
        requestedEffects: [added],
        predictedEffects: [],
        receipt: { reference: expect.stringMatching(/^apl_/u), state: "succeeded" },
      },
    });
  });

  it("refuses Lidarr's add options for Sonarr and Radarr, naming what to change and writing nothing", async () => {
    const candidates = {
      sonarr: await lookupCandidate("sonarr", "Example New Series"),
      radarr: await lookupCandidate("radarr", "Example Unadded Movie"),
    };
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const movie = (await movieRecords())[0];
    const configuration = {
      sonarr: {
        rootFolder: requireReference(series.rootFolder?.reference, "root folder"),
        qualityProfile: requireReference(series.qualityProfile?.reference, "quality profile"),
      },
      radarr: {
        rootFolder: requireReference(movie?.rootFolder?.reference, "root folder"),
        qualityProfile: requireReference(movie?.qualityProfile?.reference, "quality profile"),
      },
    };

    for (const application of ["sonarr", "radarr"] as const) {
      const base = {
        intent: "add_media",
        mode: "apply",
        application,
        lookup: candidates[application].reference,
        ...configuration[application],
        monitor: "all",
        searchOnAdd: false,
      };
      const selection =
        application === "sonarr"
          ? "Set monitor to one of these: none, all, future, missing, existing."
          : "Set monitor to one of these: none, all.";
      for (const [label, extra, remediation] of [
        // Any configuration reference: it is refused before it is resolved.
        [
          "metadataProfile",
          { metadataProfile: configuration[application].qualityProfile },
          "Leave out metadataProfile.",
        ],
        ["monitorNewItems", { monitorNewItems: "none" }, "Leave out monitorNewItems."],
        ["latest", { monitor: "latest" }, selection],
        ["first", { monitor: "first" }, selection],
      ] as const) {
        const result = await change({ ...base, ...extra });
        expect(result.status, `${application} ${label}`).toBe("error");
        expectRefusal(result, correctable(remediation), `${application} ${label}`);
      }
      expect(writes(application), application).toEqual([]);

      // The same add without them, and with a selection the message named.
      expect((await change(base)).status, application).toBe("ok");
      expect(
        writes(application).map(({ method }) => method),
        application,
      ).toEqual(["POST"]);
    }
  });

  it("launches a search only when the caller asked for one", async () => {
    const candidate = await lookupCandidate("radarr", "Example Unadded Movie");
    const movie = (await movieRecords())[0];

    const applied = await change({
      intent: "add_media",
      mode: "apply",
      application: "radarr",
      lookup: candidate.reference,
      rootFolder: requireReference(movie?.rootFolder?.reference, "root folder"),
      qualityProfile: requireReference(movie?.qualityProfile?.reference, "quality profile"),
      monitor: "all",
      searchOnAdd: true,
    });

    expect(applied.status).toBe("ok");
    // The search is its own disclosed effect rather than a silent consequence.
    expect(applied.mutation?.requestedEffects).toEqual([
      expect.objectContaining({ summary: "add “Example Unadded Movie” to the library" }),
      expect.objectContaining({
        summary: "start an acquisition search for “Example Unadded Movie”",
      }),
    ]);
    expect(writes("radarr")[0]?.body).toMatchObject({
      tmdbId: 200004,
      addOptions: { monitor: "movieOnly", searchForMovie: true },
    });
  });

  it("reports an add the instance never confirmed as unresolved, not as a success", async () => {
    const candidate = await lookupCandidate("sonarr", "Example New Series");
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    instances.silenceCreates("sonarr");

    const applied = await change({
      intent: "add_media",
      mode: "apply",
      application: "sonarr",
      lookup: candidate.reference,
      rootFolder: requireReference(series.rootFolder?.reference, "root folder"),
      qualityProfile: requireReference(series.qualityProfile?.reference, "quality profile"),
      monitor: "all",
      searchOnAdd: false,
    });

    // The request was sent and may well have been accepted, so the receipt
    // stays reconcilable — and the envelope and its summary say so rather than
    // reporting a record nothing observed.
    expect(writes("sonarr")).toHaveLength(1);
    expect(applied.mutation?.receipt).toMatchObject({ state: "outcome_unknown" });
    expect(applied.status).toBe("error");
    expect(errorCodes(applied)).toContain("conflict");
    expect(summarizeToolResult("arr_library_change", applied)).toContain("conflict");
  });

  const adds = {
    sonarr: { route: "series", title: "Example New Series" },
    radarr: { route: "movie", title: "Example Unadded Movie" },
  } as const;

  async function addIntent(application: "sonarr" | "radarr") {
    const { reference } = await lookupCandidate(application, adds[application].title);
    const record =
      application === "sonarr"
        ? seriesByTitle(await seriesRecords(), "Example Series")
        : (await movieRecords())[0];
    return {
      intent: "add_media",
      mode: "apply",
      application,
      lookup: reference,
      rootFolder: requireReference(record?.rootFolder?.reference, "root folder"),
      qualityProfile: requireReference(record?.qualityProfile?.reference, "quality profile"),
      monitor: "all",
      searchOnAdd: false,
    };
  }

  it.each(["sonarr", "radarr"] as const)(
    "settles a %s add answered 409 failed as a conflict, and sends it again on retry",
    async (application) => {
      const { route } = adds[application];
      const intent = await addIntent(application);
      instances.failRoute(application, route, 409, "POST");

      const refused = await change(intent);
      expect(refused.status).toBe("error");
      expect(outcomeFor(refused, application).error).toMatchObject({
        code: "conflict",
        message: `${application}: the application reported a conflict, and this request added nothing`,
        recoverable: true,
        remediation:
          "Check whether the title is already in the library, and retry only if it is not.",
      });
      expect(refused.mutation?.receipt).toMatchObject({ state: "failed" });

      instances.healRoute(application, route);
      const retried = await change(intent);
      expect(retried.status).toBe("ok");
      expect(retried.mutation?.receipt).toMatchObject({ state: "succeeded" });
      expect(writes(application).map((write) => `${write.method} ${write.route}`)).toEqual([
        `POST ${route}`,
        `POST ${route}`,
      ]);
    },
  );

  it.each(["sonarr", "radarr"] as const)(
    "settles a %s add answered 404 failed as an unexpected response, and sends it again on retry",
    async (application) => {
      const { route } = adds[application];
      const intent = await addIntent(application);
      instances.failRoute(application, route, 404, "POST");

      const refused = await change(intent);
      expect(outcomeFor(refused, application).error).toMatchObject({
        code: "unexpected_response",
        recoverable: false,
        remediation:
          "The application's operator has to check its version and the address this server uses for it.",
      });
      expect(refused.mutation?.receipt).toMatchObject({ state: "failed" });
      expect(refused.mutation?.requestedEffects).toEqual([]);

      instances.healRoute(application, route);
      const retried = await change(intent);
      expect(retried.status).toBe("ok");
      expect(retried.mutation?.receipt).toMatchObject({ state: "succeeded" });
      expect(writes(application).map((write) => `${write.method} ${write.route}`)).toEqual([
        `POST ${route}`,
        `POST ${route}`,
      ]);
    },
  );

  it.each(["sonarr", "radarr"] as const)(
    "leaves a %s add answered 500 unknown, and sends nothing on a repeat",
    async (application) => {
      const { route } = adds[application];
      const intent = await addIntent(application);
      instances.failRoute(application, route, 500, "POST");

      const failed = await change(intent);
      expect(outcomeFor(failed, application).error?.code).toBe("unexpected_response");
      expect(failed.mutation?.receipt).toMatchObject({ state: "outcome_unknown" });

      instances.healRoute(application, route);
      const repeated = await change(intent);
      expect(repeated.mutation?.receipt).toEqual(failed.mutation?.receipt);
      expect(writes(application)).toHaveLength(1);
    },
  );

  it("refuses a plan whose candidate is no longer the one it disclosed", async () => {
    const candidate = await lookupCandidate("sonarr", "Example New Series");
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const planned = await change({
      intent: "add_media",
      mode: "plan",
      application: "sonarr",
      lookup: candidate.reference,
      rootFolder: requireReference(series.rootFolder?.reference, "root folder"),
      qualityProfile: requireReference(series.qualityProfile?.reference, "quality profile"),
      monitor: "all",
      searchOnAdd: false,
    });

    // The plan disclosed the title it would add, so applying it must not add a
    // different one.
    const lookups = instances.body("sonarr", "series/lookup") as Record<string, unknown>[];
    instances.replace(
      "sonarr",
      "series/lookup",
      lookups.map((entry) =>
        entry.tvdbId === 100004 ? { ...entry, title: "Example Renamed Series" } : entry,
      ),
    );

    const applied = await change({ mode: "apply", plan: planReference(planned) });

    expect(errorCodes(applied)).toContain("stale_plan");
    expect(writes("sonarr")).toEqual([]);
  });

  it("refuses to add a candidate the library already holds", async () => {
    const candidate = await lookupCandidate("sonarr", "Example Series");
    const series = seriesByTitle(await seriesRecords(), "Example Series");

    const applied = await change({
      intent: "add_media",
      mode: "apply",
      application: "sonarr",
      lookup: candidate.reference,
      rootFolder: requireReference(series.rootFolder?.reference, "root folder"),
      qualityProfile: requireReference(series.qualityProfile?.reference, "quality profile"),
      monitor: "all",
      searchOnAdd: false,
    });

    expect(applied.status).toBe("error");
    expect(errorCodes(applied)).toContain("conflict");
    expect(outcomeFor(applied, "sonarr").error).toMatchObject({
      code: "conflict",
      message: expect.stringContaining("already in this library"),
      recoverable: true,
      remediation:
        "Read the record from arr_library_query. Once the application has finished adding it, call arr_library_change with intent edit_media on its reference.",
    });
    expect(writes("sonarr")).toEqual([]);

    const held = seriesByTitle(await seriesRecords(), "Example Series");
    expect(held.sonarr.seriesType).toBe("standard");
    const edited = await change({
      intent: "edit_media",
      mode: "apply",
      items: [held.reference],
      changes: { seriesType: "anime" },
    });
    expect(edited.mutation?.receipt?.state).toBe("succeeded");
    expect(outcomeFor(edited, "sonarr").items).toMatchObject([
      { reference: held.reference, status: "ok" },
    ]);
    expect(writes("sonarr")).toMatchObject([{ body: { seriesType: "anime" } }]);
  });

  it("refuses a configuration reference of the wrong kind before reading anything", async () => {
    const candidate = await lookupCandidate("sonarr", "Example New Series");
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const rootFolder = requireReference(series.rootFolder?.reference, "root folder");
    const before = instances.requests.length;

    const applied = await change({
      intent: "add_media",
      mode: "apply",
      application: "sonarr",
      lookup: candidate.reference,
      rootFolder,
      // A root folder is not a quality profile, and only this tool knows that:
      // both are published as the same reference kind.
      qualityProfile: rootFolder,
      monitor: "all",
      searchOnAdd: false,
    });

    expect(errorCodes(applied)).toContain("invalid_input");
    expect(
      instances.requests.slice(before).filter((request) => request.route === "qualityprofile"),
    ).toEqual([]);
    expect(writes("sonarr")).toEqual([]);
  });

  it("refuses a dependency the instance no longer has", async () => {
    const candidate = await lookupCandidate("sonarr", "Example New Series");
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    instances.replace("sonarr", "qualityprofile", []);

    const applied = await change({
      intent: "add_media",
      mode: "apply",
      application: "sonarr",
      lookup: candidate.reference,
      rootFolder: requireReference(series.rootFolder?.reference, "root folder"),
      qualityProfile: requireReference(series.qualityProfile?.reference, "quality profile"),
      monitor: "all",
      searchOnAdd: false,
    });

    expect(errorCodes(applied)).toContain("stale_reference");
    expect(writes("sonarr")).toEqual([]);
  });

  it("refuses a monitor selection the application does not model", async () => {
    const candidate = await lookupCandidate("radarr", "Example Unadded Movie");
    const movie = (await movieRecords())[0];

    const add = (monitor: string) =>
      change({
        intent: "add_media",
        mode: "apply",
        application: "radarr",
        lookup: candidate.reference,
        rootFolder: requireReference(movie?.rootFolder?.reference, "root folder"),
        qualityProfile: requireReference(movie?.qualityProfile?.reference, "quality profile"),
        monitor,
        searchOnAdd: false,
      });

    // Radarr monitors a movie or does not; "future" describes part of a series.
    expectRefusal(await add("future"), correctable("Set monitor to one of these: none, all."));
    expect(writes("radarr")).toEqual([]);

    expect((await add("none")).status).toBe("ok");
    expect(writes("radarr").map(({ body }) => body?.addOptions)).toEqual([
      expect.objectContaining({ monitor: "none" }),
    ]);
  });

  it("reports an unreachable instance without sending the mutation", async () => {
    const candidate = await lookupCandidate("sonarr", "Example New Series");
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    instances.stop("sonarr");

    const applied = await change({
      intent: "add_media",
      mode: "apply",
      application: "sonarr",
      lookup: candidate.reference,
      rootFolder: requireReference(series.rootFolder?.reference, "root folder"),
      qualityProfile: requireReference(series.qualityProfile?.reference, "quality profile"),
      monitor: "all",
      searchOnAdd: false,
    });

    expect(errorCodes(applied)).toContain("unavailable_application");
    expect(writes("sonarr")).toEqual([]);
  });
});

describe("arr_library_change set_monitoring", () => {
  it("reports per-record outcomes and sends nothing for a record already in state", async () => {
    const records = await seriesRecords();
    const monitored = seriesByTitle(records, "Example Series");
    const unmonitored = seriesByTitle(records, "Example Retired Series");

    const applied = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [monitored.reference, unmonitored.reference],
      monitored: true,
    });

    expect(applied.status).toBe("ok");
    expect(outcomeFor(applied, "sonarr").items).toEqual([
      expect.objectContaining({
        reference: monitored.reference,
        status: "ok",
        warnings: [expect.stringContaining("already matched the requested state")],
      }),
      expect.objectContaining({ reference: unmonitored.reference, status: "ok", warnings: [] }),
    ]);
    // Only the record that actually moves is written back.
    expect(writes("sonarr")).toEqual([
      expect.objectContaining({ method: "PUT", route: "series/14" }),
    ]);
    expect(writes("sonarr")[0]?.body).toMatchObject({
      id: 14,
      monitored: true,
      // A field this project does not model survives the round trip, because
      // these APIs replace the whole resource.
      titleSlug: "example-retired-series",
    });
  });

  it("monitors one season without disturbing the rest of its series", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const seasons = await view({
      view: "seasons",
      series: series.reference,
      applications: ["sonarr"],
    });
    if (seasons.view !== "seasons") {
      throw new Error("Expected the seasons view");
    }
    const second = seasons.items.find((item) => item.sonarr.seasonNumber === 2);

    const applied = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [requireReference(second?.reference, "season")],
      monitored: true,
    });

    expect(applied.status).toBe("ok");
    expect(writes("sonarr")).toEqual([
      expect.objectContaining({ method: "PUT", route: "series/12" }),
    ]);
    expect(writes("sonarr")[0]?.body?.seasons).toEqual([
      expect.objectContaining({ seasonNumber: 1, monitored: true }),
      expect.objectContaining({ seasonNumber: 2, monitored: true }),
    ]);
  });

  it("sends one request for two records that share a resource", async () => {
    // Both seasons start monitored, so both of them change — which is what makes
    // a per-item write observable: the second would revert the first.
    instances.patch("sonarr", "series", 12, {
      seasons: [
        { seasonNumber: 1, monitored: true },
        { seasonNumber: 2, monitored: true },
      ],
    });
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const seasons = await view({
      view: "seasons",
      series: series.reference,
      applications: ["sonarr"],
    });
    if (seasons.view !== "seasons") {
      throw new Error("Expected the seasons view");
    }

    const applied = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: seasons.items.map((item) => item.reference),
      monitored: false,
    });

    expect(applied.status).toBe("ok");
    // Both seasons live in the one series resource, so it is sent once carrying
    // both changes. One request per item would send the second resource over
    // the first and silently undo it.
    expect(writes("sonarr")).toEqual([
      expect.objectContaining({ method: "PUT", route: "series/12" }),
    ]);
    expect(writes("sonarr")[0]?.body?.seasons).toEqual([
      expect.objectContaining({ seasonNumber: 1, monitored: false }),
      expect.objectContaining({ seasonNumber: 2, monitored: false }),
    ]);
    expect(outcomeFor(applied, "sonarr").items).toEqual([
      expect.objectContaining({ reference: seasons.items[0]?.reference, status: "ok" }),
      expect.objectContaining({ reference: seasons.items[1]?.reference, status: "ok" }),
    ]);
  });

  it("keeps a series change and one of its own seasons in the same request", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const seasons = await view({
      view: "seasons",
      series: series.reference,
      applications: ["sonarr"],
    });
    if (seasons.view !== "seasons") {
      throw new Error("Expected the seasons view");
    }
    const second = seasons.items.find((item) => item.sonarr.seasonNumber === 2);

    const applied = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [series.reference, requireReference(second?.reference, "season")],
      monitored: false,
    });

    expect(applied.status).toBe("ok");
    // A season is not its own upstream resource: it lives in its series. The
    // two selections are one write, or the second would undo the first.
    expect(writes("sonarr")).toEqual([
      expect.objectContaining({ method: "PUT", route: "series/12" }),
    ]);
    expect(writes("sonarr")[0]?.body).toMatchObject({ monitored: false });
    expect(writes("sonarr")[0]?.body?.seasons).toEqual([
      expect.objectContaining({ seasonNumber: 1, monitored: true }),
      expect.objectContaining({ seasonNumber: 2, monitored: false }),
    ]);
  });

  it("returns the working item and the failed item together", async () => {
    const records = await seriesRecords();
    const kept = seriesByTitle(records, "Example Retired Series");
    const removed = seriesByTitle(records, "Example Anime");
    // The record is gone from the instance, which is what a bulk request finds
    // when one of its selections was deleted after the query that listed it.
    instances.replace(
      "sonarr",
      "series",
      (instances.body("sonarr", "series") as Record<string, unknown>[]).filter(
        (record) => record.id !== 13,
      ),
    );

    const applied = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [kept.reference, removed.reference],
      monitored: true,
    });

    expect(applied.status).toBe("partial");
    expect(errorCodes(applied)).toContain("stale_reference");
    expect(errorCodes(applied)).toContain("partial_failure");
    expect(outcomeFor(applied, "sonarr").items).toEqual([
      expect.objectContaining({ reference: kept.reference, status: "ok" }),
      expect.objectContaining({ reference: removed.reference, status: "error" }),
    ]);
    // The item that could be changed still was; a bulk change is not
    // transactional and never claims to be.
    expect(writes("sonarr")).toEqual([
      expect.objectContaining({ method: "PUT", route: "series/14" }),
    ]);
    // The summary a host may show on its own must not read better than that.
    expect(summarizeToolResult("arr_library_change", applied)).toContain("1 item(s) failed");
  });

  it("keeps the receipt retryable when an item failed before anything was sent", async () => {
    const records = await seriesRecords();
    const readable = seriesByTitle(records, "Example Retired Series");
    const unreadable = seriesByTitle(records, "Example Series");
    // A failure this server cannot interpret, so it proves nothing on its own —
    // but it happened while reading, so nothing was sent for that item.
    instances.failRoute("sonarr", "series/12", 500);

    const applied = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [readable.reference, unreadable.reference],
      monitored: true,
    });

    expect(errorCodes(applied)).toContain("unexpected_response");
    // The receipt stays settled, because a mutation nothing was sent for must
    // not be closed to a later retry.
    expect(applied.mutation?.receipt).toMatchObject({ state: "succeeded" });
    expect(writes("sonarr")).toEqual([
      expect.objectContaining({ method: "PUT", route: "series/14" }),
    ]);
  });

  it("keeps a write whose answer was lost reconcilable rather than calling it failed", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    instances.dropWrites("sonarr");
    const intent = {
      intent: "set_monitoring",
      mode: "apply",
      items: [series.reference],
      monitored: false,
    };

    const applied = await change(intent);

    // The request was sent and the answer never arrived. Every item reports an
    // error, which is exactly what an apply that reached nothing looks like —
    // and settling on that resemblance would record a mutation that may have
    // applied as one that certainly did not.
    expect(writes("sonarr")).toHaveLength(1);
    expect(applied.status).toBe("error");
    expect(applied.mutation?.receipt).toMatchObject({ state: "outcome_unknown" });
    expect(errorCodes(applied)).toContain("unavailable_application");

    // A repeat is answered from that receipt rather than sending it again,
    // which is the whole point of not rounding down to `failed`.
    const repeated = await change(intent);
    expect(writes("sonarr")).toHaveLength(1);
    expect(repeated.mutation?.receipt?.reference).toBe(applied.mutation?.receipt?.reference);
  });

  it("leaves an apply that reached nothing retryable with the same input", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    instances.failRoute("sonarr", "series/12", 500);
    const intent = {
      intent: "set_monitoring",
      mode: "apply",
      items: [series.reference],
      monitored: false,
    };

    const first = await change(intent);
    expect(first.status).toBe("error");
    expect(writes("sonarr")).toEqual([]);
    // Nothing was sent, so the receipt records a failure rather than a success:
    // a failure is the one state a later identical attempt may reuse.
    expect(first.mutation?.receipt).toMatchObject({ state: "failed" });
    expect(outcomeFor(first, "sonarr").items).toEqual([
      expect.objectContaining({ reference: series.reference, status: "error" }),
    ]);

    const attempts = instances.requests.filter((request) => request.route === "series/12").length;
    const second = await change(intent);

    // The repeat really is attempted again rather than answered from the
    // receipt, which is what makes a transient read failure recoverable.
    expect(
      instances.requests.filter((request) => request.route === "series/12").length,
    ).toBeGreaterThan(attempts);
    expect(second.status).toBe("error");
  });

  it("refuses a plan whose unreadable item became readable again", async () => {
    const records = await seriesRecords();
    const readable = seriesByTitle(records, "Example Retired Series");
    const unreadable = seriesByTitle(records, "Example Anime");
    instances.failRoute("sonarr", "series/13", 500);

    const planned = await change({
      intent: "set_monitoring",
      mode: "plan",
      items: [readable.reference, unreadable.reference],
      monitored: true,
    });
    // The plan reported the item as unchangeable, so it is fingerprinted too:
    // a plan that made no claim about it could later mutate it unannounced.
    expect((planned.mutation?.readSet ?? []).map((entry) => entry.key).sort()).toEqual(
      [`media:${readable.reference}`, `media:${unreadable.reference}`].sort(),
    );

    instances.healRoute("sonarr", "series/13");
    const applied = await change({ mode: "apply", plan: planReference(planned) });

    expect(errorCodes(applied)).toContain("stale_plan");
    expect(writes("sonarr")).toEqual([]);
  });

  it("refuses a plan whose record changed underneath it", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Retired Series");
    const planned = await change({
      intent: "set_monitoring",
      mode: "plan",
      items: [series.reference],
      monitored: true,
    });
    expect(planned.mutation?.readSet).toEqual([
      { key: `media:${series.reference}`, digest: expect.any(String) },
    ]);

    instances.patch("sonarr", "series", 14, { qualityProfileId: 4 });
    const applied = await change({ mode: "apply", plan: planReference(planned) });

    expect(errorCodes(applied)).toContain("stale_plan");
    expect(writes("sonarr")).toEqual([]);
  });

  it("does not stale a plan over a series' new-item monitoring, which no change here sets", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Retired Series");
    const planned = await change({
      intent: "set_monitoring",
      mode: "plan",
      items: [series.reference],
      monitored: true,
    });

    // Changed behind the caller's back, on a field Sonarr series carry and
    // this tool neither models nor discloses for them.
    instances.patch("sonarr", "series", 14, { monitorNewItems: "all" });
    const applied = await change({ mode: "apply", plan: planReference(planned) });

    expect(applied.status).toBe("ok");
    expect(writes("sonarr")).toHaveLength(1);
  });

  it("repeats a partial bulk apply as the partial result it was", async () => {
    const records = await seriesRecords();
    const applied = seriesByTitle(records, "Example Series");
    const rejected = seriesByTitle(records, "Example Anime");
    // The read still works, so the item is validated and sent; the instance
    // then refuses the write itself.
    instances.failRoute("sonarr", "series/13", 400, "PUT");
    const intent = {
      intent: "set_monitoring",
      mode: "apply",
      items: [applied.reference, rejected.reference],
      monitored: false,
    };

    const first = await change(intent);
    expect(first.status).toBe("partial");
    expect(errorCodes(first)).toContain("upstream_rejection");

    const repeated = await change(intent);

    // The receipt is the whole of what a repeat is answered from, so it has to
    // carry the item that failed; reporting a clean success here would conceal
    // the partial failure the caller repeated the call to see.
    expect(repeated.status).toBe("partial");
    expect(errorCodes(repeated)).toContain("upstream_rejection");
    expect(outcomeFor(repeated, "sonarr").items).toEqual([
      expect.objectContaining({ reference: applied.reference, status: "ok" }),
      expect.objectContaining({ reference: rejected.reference, status: "error" }),
    ]);
    expect(writes("sonarr")).toHaveLength(2);
  });

  it("answers a repeated apply from its receipt instead of sending it again", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Retired Series");
    const intent = {
      intent: "set_monitoring",
      mode: "apply",
      items: [series.reference],
      monitored: true,
    };

    const first = await change(intent);
    const second = await change(intent);

    expect(first.mutation?.receipt).toMatchObject({ state: "succeeded" });
    expect(second.mutation?.receipt?.reference).toBe(first.mutation?.receipt?.reference);
    expect(outcomeFor(second, "sonarr").warnings).toEqual([
      expect.stringContaining("already settled as succeeded"),
    ]);
    expect(writes("sonarr")).toHaveLength(1);
  });
});

describe("arr_library_change edit_media", () => {
  it("applies typed profile and tag changes against each record's own tags", async () => {
    const records = await seriesRecords();
    const target = seriesByTitle(records, "Example Series");
    const anime = seriesByTitle(records, "Example Anime");
    const archived = seriesByTitle(records, "Example Retired Series");
    const archiveTag = archived.tags?.find((tag) => tag.id === "4");

    const applied = await change({
      intent: "edit_media",
      mode: "apply",
      items: [target.reference],
      changes: {
        qualityProfile: requireReference(anime.qualityProfile?.reference, "quality profile"),
        tags: {
          add: [requireReference(archiveTag?.reference, "tag")],
          remove: [requireReference(target.tags?.[0]?.reference, "tag")],
        },
      },
    });

    expect(applied.status).toBe("ok");
    expect(applied.mutation?.requestedEffects).toEqual([
      expect.objectContaining({ summary: "change the quality profile of 1 record(s)" }),
      expect.objectContaining({ summary: "change the tags of 1 record(s)" }),
    ]);
    expect(writes("sonarr")[0]?.body).toMatchObject({
      id: 12,
      qualityProfileId: 2,
      // Removed and added against the record's own list rather than replacing it.
      tags: [4],
    });
  });

  it("re-points a record at another root folder without moving files", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    // The archive root is in the instance's root-folder list but no library
    // record uses it, so no query publishes a reference for it. Configuration
    // observation (change 0008) is what will; until then the reference is
    // minted here in exactly the shape that change produces.
    const archiveRoot = state.references.mint({
      kind: "configuration",
      applications: ["sonarr"],
      payload: () => ({
        kind: "domain",
        snapshot: { upstreamId: "2", fingerprint: "test", detail: { kind: "root_folder" } },
      }),
    }).reference;

    const applied = await change({
      intent: "edit_media",
      mode: "apply",
      items: [series.reference],
      changes: { rootFolder: archiveRoot },
    });

    expect(applied.status).toBe("ok");
    expect(outcomeFor(applied, "sonarr").warnings).toEqual([
      expect.stringContaining("no file is moved on disk"),
    ]);
    expect(writes("sonarr")[0]?.body).toMatchObject({
      rootFolderPath: "/media/example/archive",
      // The record keeps its own folder under the new root.
      path: "/media/example/archive/Example Series",
    });
  });

  it("refuses an application-specific field the target application does not model", async () => {
    const movie = (await movieRecords())[0];

    const applied = await change({
      intent: "edit_media",
      mode: "apply",
      items: [requireReference(movie?.reference, "movie")],
      // The series type is Sonarr's; a whole-resource write would otherwise
      // tell Radarr something that is not true of a movie.
      changes: { seriesType: "anime" },
    });

    // Nothing else is asked for, so leaving it out would leave no edit.
    expectRefusal(applied, unavailable("This application cannot edit changes.seriesType."));
    expect(writes("radarr")).toEqual([]);

    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const edit = (changes: Record<string, unknown>) =>
      change({ intent: "edit_media", mode: "apply", items: [series.reference], changes });
    expectRefusal(
      await edit({ minimumAvailability: "released", tags: { add: [] } }),
      unavailable("This application cannot edit changes.minimumAvailability."),
    );
    expectRefusal(
      await edit({ seriesType: "daily", minimumAvailability: "released" }),
      correctable("Leave out changes.minimumAvailability."),
    );
    expect(writes("sonarr")).toEqual([]);

    expect((await edit({ seriesType: "daily" })).status).toBe("ok");
    expect(writes("sonarr").map(({ body }) => body?.seriesType)).toEqual(["daily"]);
  });

  it("refuses a record kind that owns none of the edited fields", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const episodes = await view({
      view: "episodes",
      series: series.reference,
      applications: ["sonarr"],
    });
    if (episodes.view !== "episodes") {
      throw new Error("Expected the episodes view");
    }

    const refused = await change({
      intent: "edit_media",
      mode: "apply",
      items: [requireReference(episodes.items[0]?.reference, "episode")],
      changes: { monitored: false },
    });

    // The series is another target, so it is not offered as a replacement.
    expectRefusal(refused, wrongKind("series"));
    expect(writes("sonarr")).toEqual([]);
  });

  it("refuses such a record for itself before any argument", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const episodes = await view({
      view: "episodes",
      series: series.reference,
      applications: ["sonarr"],
    });
    if (episodes.view !== "episodes") {
      throw new Error("Expected the episodes view");
    }
    const episode = requireReference(episodes.items[0]?.reference, "episode");
    const edit = (items: readonly string[], changes: Record<string, unknown>) =>
      change({ intent: "edit_media", mode: "apply", items, changes });

    // Neither a field the application lacks nor a profile that is none.
    for (const extra of [
      { minimumAvailability: "released" },
      { qualityProfile: series.rootFolder?.reference },
    ]) {
      const label = Object.keys(extra).join();
      const refused = await edit([episode], { seriesType: "daily", ...extra });
      expectRefusal(refused, wrongKind("series"), label);
    }

    const mixed = await edit([episode, series.reference], {
      seriesType: "daily",
      minimumAvailability: "released",
    });
    expect(outcomeFor(mixed, "sonarr").items).toMatchObject([
      { reference: episode, status: "error", error: wrongKind("series") },
      {
        reference: series.reference,
        status: "error",
        error: correctable("Leave out changes.minimumAvailability."),
      },
    ]);
    expect(writes("sonarr")).toEqual([]);

    const advised = await edit([episode, series.reference], { seriesType: "daily" });
    expect(outcomeFor(advised, "sonarr").items).toMatchObject([
      { reference: episode, status: "error", error: wrongKind("series") },
      { reference: series.reference, status: "ok" },
    ]);
    expect(writes("sonarr").map(({ body }) => body?.seriesType)).toEqual(["daily"]);
  });

  it("predicts nothing for a selection that is already in the requested state", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");

    const planned = await change({
      intent: "edit_media",
      mode: "plan",
      items: [series.reference],
      changes: { monitored: true, seriesType: "standard" },
    });

    expect(planned.mutation?.requestedEffects).toHaveLength(2);
    expect(planned.mutation?.predictedEffects).toEqual([]);
    expect(outcomeFor(planned, "sonarr").warnings).toEqual([
      expect.stringContaining("already matches the requested state"),
    ]);
  });
});

describe("arr_library_change disclosure", () => {
  it("keeps upstream payload content and credentials out of every published field", async () => {
    const canary = "CANARY-SECRET-DO-NOT-LEAK";
    instances.patch("sonarr", "series", 14, { cleanTitle: canary, imdbId: canary });

    const series = seriesByTitle(await seriesRecords(), "Example Retired Series");
    const planned = await change({
      intent: "set_monitoring",
      mode: "plan",
      items: [series.reference],
      monitored: true,
    });
    const applied = await change({ mode: "apply", plan: planReference(planned) });

    const published = [
      JSON.stringify(planned),
      JSON.stringify(applied),
      summarizeToolResult("arr_library_change", planned),
      summarizeToolResult("arr_library_change", applied),
      // The retained plan record is process-local, and must hold the caller's
      // intent rather than the upstream payload the plan was validated against.
      JSON.stringify(state.plans.resolve(planReference(planned))),
    ].join("\n");

    expect(published).not.toContain(canary);
    expect(published).not.toContain(testApiKeys.sonarr);
    expect(published).not.toContain("example.invalid");
    // The value is still carried back to the instance untouched, which is the
    // whole reason a write is a read-modify-write.
    expect(writes("sonarr")[0]?.body).toMatchObject({ cleanTitle: canary });
  });

  it("rejects a reference from a previous process lifetime for the whole call", async () => {
    const foreign = createWorkflowState();
    const stale = foreign.references.mint({
      kind: "media",
      applications: ["sonarr"],
      payload: () => ({
        kind: "domain",
        snapshot: { upstreamId: "12", fingerprint: "test", detail: { kind: "series" } },
      }),
    }).reference;

    const applied = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [stale],
      monitored: false,
    });

    expect(errorCodes(applied)).toContain("stale_reference");
    expect(instances.requests).toEqual([]);
  });
});

describe("arr_library_change delete_media", () => {
  it("plans a deletion, discloses what goes with it, and sends nothing", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Retired Series");

    const planned = await change({
      intent: "delete_media",
      mode: "plan",
      items: [series.reference],
      deleteFiles: false,
      addImportListExclusion: false,
    });

    expect(planned.status).toBe("ok");
    expect(planned.mutation?.requestedEffects).toEqual([
      {
        application: "sonarr",
        severity: "destructive",
        summary: "remove 1 record(s) from the library",
      },
    ]);
    // The choice not to take the files with the record is disclosed rather
    // than left to be inferred from the absence of an effect.
    expect(outcomeFor(planned, "sonarr").warnings).toEqual([
      expect.stringContaining("files are left on disk"),
    ]);
    expect(writes("sonarr")).toEqual([]);

    const applied = await change({ mode: "apply", plan: planReference(planned) });

    expect(applied.status).toBe("ok");
    expect(applied.mutation?.receipt).toMatchObject({ state: "succeeded" });
    // The result reports what happened to each record, and nothing for the call.
    expect(outcomeFor(applied, "sonarr").warnings).toEqual([]);
    expect(outcomeFor(applied, "sonarr").items?.[0]?.warnings).toEqual([
      "the record was removed; its files were left on disk",
    ]);
    // Both choices travel explicitly, including the false one: leaving it out
    // would let the instance's own default decide it.
    expect(writes("sonarr")).toEqual([
      expect.objectContaining({
        method: "DELETE",
        route: "series/14",
        query: { deleteFiles: "false", addImportListExclusion: "false" },
      }),
    ]);
    expect(
      (instances.body("sonarr", "series") as Record<string, unknown>[]).map((record) => record.id),
    ).not.toContain(14);
  });

  it("requests physical deletion only when the caller asked for it", async () => {
    const movie = (await movieRecords())[0];

    const applied = await change({
      intent: "delete_media",
      mode: "apply",
      items: [requireReference(movie?.reference, "movie")],
      deleteFiles: true,
      addImportListExclusion: true,
    });

    expect(applied.status).toBe("ok");
    expect(applied.mutation?.requestedEffects).toEqual([
      expect.objectContaining({
        severity: "destructive",
        summary: "remove 1 record(s) from the library",
      }),
      expect.objectContaining({
        severity: "destructive",
        summary: "delete the files of 1 record(s) from disk",
      }),
      expect.objectContaining({
        severity: "consequential",
        summary: "exclude 1 record(s) from future import-list additions",
      }),
    ]);
    // Radarr deletes the files after it answers, as every application does.
    expect(outcomeFor(applied, "radarr").warnings).toEqual([]);
    expect(outcomeFor(applied, "radarr").items?.[0]?.warnings).toEqual([
      "the record was removed; deletion of its files was requested and is unconfirmed",
    ]);
    // Radarr spells the exclusion differently from Sonarr, and the difference
    // is the adapter's business rather than the caller's.
    expect(writes("radarr")).toEqual([
      expect.objectContaining({
        method: "DELETE",
        route: "movie/8",
        query: { deleteFiles: "true", addImportExclusion: "true" },
      }),
    ]);
  });

  it("says a Sonarr deletion's files are requested and unconfirmed, in the plan and the result", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Retired Series");
    const planned = await change({
      intent: "delete_media",
      mode: "plan",
      items: [series.reference],
      deleteFiles: true,
      addImportListExclusion: false,
    });

    // Sonarr deletes a series' files in an asynchronous handler, after it answers.
    expect(planned.mutation?.requestedEffects?.map((effect) => effect.summary)).toContain(
      "request that the application delete the files of 1 record(s) from disk after it answers; this server cannot confirm that they are deleted",
    );
    expect(outcomeFor(planned, "sonarr").warnings.join("\n")).not.toContain(
      "deleted from disk by this change",
    );

    const applied = await change({ mode: "apply", plan: planReference(planned) });
    expect(outcomeFor(applied, "sonarr").items?.[0]?.warnings).toEqual([
      "the record was removed; deletion of its files was requested and is unconfirmed",
      "the application skips deleting this series's files when its folder is, or contains, another series's folder",
    ]);
  });

  it("takes no claim and reads nothing more for a Sonarr or Radarr deletion", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Retired Series");
    const movie = (await movieRecords())[0];
    const files = await movieFileRecords(requireReference(movie?.reference, "movie"));
    const asked: (readonly string[])[] = [];
    const titleLocks: TitleLocks = {
      run: state.titleLocks.run,
      runAll(keys, action) {
        asked.push(keys);
        return state.titleLocks.runAll(keys, action);
      },
      get size() {
        return state.titleLocks.size;
      },
    };
    context = createTestToolContext({
      environment: allApplicationsEnvironment,
      fetch: instances.fetch,
      state: { ...state, titleLocks },
    });
    const reads = (from: number) =>
      instances.requests
        .slice(from)
        .filter((request) => request.method === "GET")
        .map((request) => `${request.application} ${request.route}`);

    const before = instances.requests.length;
    const deleted = await change({
      intent: "delete_media",
      mode: "apply",
      items: [series.reference],
      deleteFiles: false,
      addImportListExclusion: false,
    });
    expect(deleted.status).toBe("ok");
    expect(reads(before)).toEqual(["sonarr system/status", "sonarr series/14"]);

    const fileBefore = instances.requests.length;
    const removed = await change({
      intent: "delete_file",
      mode: "apply",
      files: [requireReference(files[0]?.reference, "movie file")],
    });
    expect(removed.status).toBe("ok");
    expect(reads(fileBefore)).toEqual(["radarr system/status", "radarr moviefile/501"]);
    expect(asked.every((keys) => keys.length === 0)).toBe(true);
  });

  it("settles a Radarr deletion refused with 429 failed, and sends it again on retry", async () => {
    const movie = (await movieRecords())[0];
    instances.failRoute("radarr", "movie/8", 429, "DELETE");
    const intent = {
      intent: "delete_media",
      mode: "apply",
      items: [requireReference(movie?.reference, "movie")],
      deleteFiles: false,
      addImportListExclusion: false,
    };

    const refused = await change(intent);
    expect(outcomeFor(refused, "radarr").items?.[0]?.error?.code).toBe("rate_limit");
    expect(refused.mutation?.receipt).toMatchObject({ state: "failed" });

    instances.healRoute("radarr", "movie/8");
    const retried = await change(intent);
    expect(retried.status).toBe("ok");
    expect(writes("radarr").map((write) => `${write.method} ${write.route}`)).toEqual([
      "DELETE movie/8",
      "DELETE movie/8",
    ]);
  });

  it("refuses a plan whose record no longer holds what the plan disclosed", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Retired Series");
    const planned = await change({
      intent: "delete_media",
      mode: "plan",
      items: [series.reference],
      deleteFiles: true,
      addImportListExclusion: false,
    });

    // Files arrived after the plan reported how much data was under the
    // record, and this plan asked for those files to be deleted.
    instances.patch("sonarr", "series", 14, {
      statistics: { episodeFileCount: 9, sizeOnDisk: 9_000_000_000 },
    });
    const applied = await change({ mode: "apply", plan: planReference(planned) });

    expect(errorCodes(applied)).toContain("stale_plan");
    expect(writes("sonarr")).toEqual([]);
  });

  it("keeps a records-only plan applicable when something unrelated moved", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Retired Series");
    const planned = await change({
      intent: "delete_media",
      mode: "plan",
      items: [series.reference],
      deleteFiles: false,
      addImportListExclusion: false,
    });

    // A metadata refresh and an import both land between planning and applying,
    // and this plan disclosed neither the title nor the amount of data: the
    // files stay on disk either way, so neither is a reason to expire it.
    instances.patch("sonarr", "series", 14, {
      title: "Example Renamed Series",
      statistics: { episodeFileCount: 9, sizeOnDisk: 9_000_000_000 },
    });
    const applied = await change({ mode: "apply", plan: planReference(planned) });

    expect(errorCodes(applied)).not.toContain("stale_plan");
    expect(writes("sonarr")).toEqual([
      expect.objectContaining({ method: "DELETE", route: "series/14" }),
    ]);
  });

  it("returns the removed record and the stale one together", async () => {
    const records = await seriesRecords();
    const kept = seriesByTitle(records, "Example Retired Series");
    const gone = seriesByTitle(records, "Example Anime");
    instances.replace(
      "sonarr",
      "series",
      (instances.body("sonarr", "series") as Record<string, unknown>[]).filter(
        (record) => record.id !== 13,
      ),
    );

    const applied = await change({
      intent: "delete_media",
      mode: "apply",
      items: [kept.reference, gone.reference],
      deleteFiles: false,
      addImportListExclusion: false,
    });

    expect(applied.status).toBe("partial");
    // Only the record that was removed reports it.
    expect(outcomeFor(applied, "sonarr").items).toEqual([
      expect.objectContaining({
        reference: kept.reference,
        status: "ok",
        warnings: ["the record was removed; its files were left on disk"],
      }),
      expect.objectContaining({
        reference: gone.reference,
        status: "error",
        warnings: [],
        error: expect.objectContaining({ code: "stale_reference" }),
      }),
    ]);
    expect(instances.requests).toContainEqual(
      expect.objectContaining({ method: "GET", route: "series/13" }),
    );
    expect(outcomeFor(applied, "sonarr").warnings).toEqual([]);
    expect(applied.mutation?.requestedEffects.map((effect) => effect.summary)).toEqual([
      "remove 1 record(s) from the library",
    ]);
    expect(writes("sonarr")).toEqual([
      expect.objectContaining({ method: "DELETE", route: "series/14" }),
    ]);
  });

  it("refuses a record kind that is not its own thing on disk", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const seasons = await view({
      view: "seasons",
      series: series.reference,
      applications: ["sonarr"],
    });
    if (seasons.view !== "seasons") {
      throw new Error("Expected the seasons view");
    }

    const other = seriesByTitle(await seriesRecords(), "Example Retired Series");
    const remove = (...items: readonly (string | undefined)[]) =>
      change({
        intent: "delete_media",
        mode: "apply",
        items,
        deleteFiles: false,
        addImportListExclusion: false,
      });
    const season = requireReference(seasons.items[0]?.reference, "season");

    expectRefusal(await remove(season), wrongKind("series"));
    expect(writes("sonarr")).toEqual([]);

    // Beside a series, only the season is refused, and its own series stays.
    const mixed = await remove(season, other.reference);
    expectRefusal(mixed, wrongKind("series"));
    expect(outcomeFor(mixed, "sonarr").items?.map((item) => item.status)).toEqual(["error", "ok"]);
    expect(writes("sonarr").map(({ method, route }) => `${method} ${route}`)).toEqual([
      `DELETE series/${other.id}`,
    ]);
  });

  it("reports an unreachable instance without sending the deletion", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Retired Series");
    instances.stop("sonarr");

    const applied = await change({
      intent: "delete_media",
      mode: "apply",
      items: [series.reference],
      deleteFiles: true,
      addImportListExclusion: false,
    });

    expect(errorCodes(applied)).toContain("unavailable_application");
    expect(writes("sonarr")).toEqual([]);
  });
});

describe("arr_library_change update_file_metadata", () => {
  it("writes the instance's own quality over the file and keeps the rest", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const files = await episodeFileRecords(series.reference);
    const target = files.find((file) => file.id === "2001");

    const applied = await change({
      intent: "update_file_metadata",
      mode: "apply",
      files: [requireReference(target?.reference, "episode file")],
      // Named in the caller's own words; the instance's spelling is what gets
      // written.
      changes: { quality: "webdl-720p", releaseGroup: "EXAMPLEALT" },
    });

    expect(applied.status).toBe("ok");
    expect(applied.mutation?.requestedEffects).toEqual([
      expect.objectContaining({ summary: "set the recorded quality of 1 file(s) to webdl-720p" }),
      expect.objectContaining({ summary: "set the recorded release group of 1 file(s)" }),
    ]);
    expect(writes("sonarr")).toEqual([
      expect.objectContaining({ method: "PUT", route: "episodefile/2001" }),
    ]);
    expect(writes("sonarr")[0]?.body).toMatchObject({
      id: 2001,
      releaseGroup: "EXAMPLEALT",
      quality: {
        quality: { id: 4, name: "WEBDL-720p" },
        // The revision describes the release the file came from and is not
        // what a metadata correction changes, so it survives untouched.
        revision: { version: 1, real: 0, isRepack: false },
      },
      // A field this project does not model survives the round trip.
      qualityCutoffNotMet: false,
    });
  });

  it("counts a file named twice as two in its effects, and writes it once", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const named = async () =>
      (await episodeFileRecords(series.reference)).find((file) => file.id === "2001")?.reference;
    const files = [await named(), await named()];

    const applied = await change({
      intent: "update_file_metadata",
      mode: "apply",
      files,
      changes: { releaseGroup: "EXAMPLEALT" },
    });

    expect(outcomeFor(applied, "sonarr").items?.map((item) => item.status)).toEqual(["ok", "ok"]);
    expect(applied.mutation?.requestedEffects).toEqual([
      expect.objectContaining({ summary: "set the recorded release group of 2 file(s)" }),
    ]);
    expect(writes("sonarr")).toEqual([
      expect.objectContaining({ method: "PUT", route: "episodefile/2001" }),
    ]);
  });

  it("refuses a quality this instance does not define, before writing anything", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const files = await episodeFileRecords(series.reference);

    const applied = await change({
      intent: "update_file_metadata",
      mode: "apply",
      files: [requireReference(files[0]?.reference, "episode file")],
      changes: { quality: "Remux-2160p" },
    });

    expect(errorCodes(applied)).toContain("invalid_input");
    // The name is what the caller has to correct, so the message says which one
    // the instance did not recognize.
    expect(outcomeFor(applied, "sonarr").error?.message).toContain("Remux-2160p");
    expect(writes("sonarr")).toEqual([]);
  });

  it("refuses a language this instance does not know", async () => {
    const movie = (await movieRecords())[0];
    const files = await movieFileRecords(requireReference(movie?.reference, "movie"));

    const applied = await change({
      intent: "update_file_metadata",
      mode: "apply",
      files: [requireReference(files[0]?.reference, "movie file")],
      changes: { languages: ["English", "Klingon"] },
    });

    expect(errorCodes(applied)).toContain("invalid_input");
    // One of two named languages failed, so the message has to say which.
    expect(outcomeFor(applied, "radarr").error?.message).toContain("Klingon");
    expect(writes("radarr")).toEqual([]);
  });

  it("refuses a selection that spans two parent records rather than splitting it", async () => {
    // One of the two files now belongs to another series, which is what a bulk
    // request finds when a file was moved after the query that listed it.
    instances.patch("sonarr", "episodefile", 2003, { seriesId: 13 });
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const files = await episodeFileRecords(series.reference);

    const applied = await change({
      intent: "update_file_metadata",
      mode: "apply",
      files: files.map((file) => file.reference),
      changes: { releaseGroup: "EXAMPLEALT" },
    });

    expect(errorCodes(applied)).toContain("invalid_input");
    expect(outcomeFor(applied, "sonarr").error?.message).toContain("same series");
    // Not even the file that would have been fine on its own is written.
    expect(writes("sonarr")).toEqual([]);
  });

  it("sends nothing for a file that already carries the requested metadata", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const files = await episodeFileRecords(series.reference);

    const planned = await change({
      intent: "update_file_metadata",
      mode: "plan",
      files: [requireReference(files[0]?.reference, "episode file")],
      changes: { releaseGroup: "EXAMPLEGRP" },
    });

    expect(planned.mutation?.requestedEffects).toHaveLength(1);
    expect(planned.mutation?.predictedEffects).toEqual([]);
    expect(outcomeFor(planned, "sonarr").warnings).toEqual([
      expect.stringContaining("nothing in this selection needs to be sent"),
    ]);

    const applied = await change({ mode: "apply", plan: planReference(planned) });

    expect(applied.status).toBe("ok");
    expect(writes("sonarr")).toEqual([]);
    expect(outcomeFor(applied, "sonarr").items).toEqual([
      expect.objectContaining({
        status: "ok",
        warnings: [expect.stringContaining("already matched the requested metadata")],
      }),
    ]);
  });
});

describe("arr_library_change delete_file", () => {
  it("deletes each selected file and says so as a destructive effect", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const files = await episodeFileRecords(series.reference);

    const applied = await change({
      intent: "delete_file",
      mode: "apply",
      files: files.map((file) => file.reference),
    });

    expect(applied.status).toBe("ok");
    expect(applied.mutation?.requestedEffects).toEqual([
      { application: "sonarr", severity: "destructive", summary: "delete 2 file(s) from disk" },
    ]);
    expect(writes("sonarr")).toEqual([
      expect.objectContaining({ method: "DELETE", route: "episodefile/2001" }),
      expect.objectContaining({ method: "DELETE", route: "episodefile/2003" }),
    ]);
    expect(instances.body("sonarr", "episodefile")).toEqual([]);
  });

  it("fails a malformed file naming another series on its own, and deletes the file beside it", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const files = await episodeFileRecords(series.reference);
    // A file now naming another series in an answer that cannot be read as a
    // file: an unobserved state.
    instances.patch("sonarr", "episodefile", 2003, { seriesId: 13, quality: 42 });

    const applied = await change({
      intent: "delete_file",
      mode: "apply",
      files: files.map((file) => file.reference),
    });

    expect(outcomeFor(applied, "sonarr").items?.map((item) => item.status)).toEqual([
      "ok",
      "error",
    ]);
    expect(writes("sonarr")).toEqual([
      expect.objectContaining({ method: "DELETE", route: "episodefile/2001" }),
    ]);
  });

  it("settles a Sonarr file deletion refused with 409 failed, and sends it again on retry", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const files = await episodeFileRecords(series.reference);
    instances.failRoute("sonarr", "episodefile/2001", 409, "DELETE");
    const intent = {
      intent: "delete_file",
      mode: "apply",
      files: [requireReference(files[0]?.reference, "episode file")],
    };

    const refused = await change(intent);
    expect(outcomeFor(refused, "sonarr").items?.[0]?.error).toMatchObject({
      code: "conflict",
      recoverable: true,
    });
    expect(refused.mutation?.receipt).toMatchObject({ state: "failed" });

    instances.healRoute("sonarr", "episodefile/2001");
    const retried = await change(intent);
    expect(retried.status).toBe("ok");
    expect(writes("sonarr").map((write) => `${write.method} ${write.route}`)).toEqual([
      "DELETE episodefile/2001",
      "DELETE episodefile/2001",
    ]);
  });

  it("leaves a deletion that reached nothing retryable with the same input", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const files = await episodeFileRecords(series.reference);
    instances.failRoute("sonarr", "episodefile/2001", 500);
    const intent = {
      intent: "delete_file",
      mode: "apply",
      files: [requireReference(files[0]?.reference, "episode file")],
    };

    const first = await change(intent);

    expect(first.status).toBe("error");
    expect(writes("sonarr")).toEqual([]);
    // Nothing was sent, and this server can show it, so the receipt records a
    // failure — the one state a later identical attempt may reuse.
    expect(first.mutation?.receipt).toMatchObject({ state: "failed" });

    const attempts = instances.requests.filter(
      (request) => request.route === "episodefile/2001",
    ).length;
    await change(intent);

    expect(
      instances.requests.filter((request) => request.route === "episodefile/2001").length,
    ).toBeGreaterThan(attempts);
  });

  it("keeps a deletion whose answer was lost reconcilable rather than calling it failed", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const files = await episodeFileRecords(series.reference);
    instances.dropWrites("sonarr");

    const applied = await change({
      intent: "delete_file",
      mode: "apply",
      files: [requireReference(files[0]?.reference, "episode file")],
    });

    // The request was sent and the answer never arrived. Every item reports an
    // error, and settling on that resemblance would record a deletion that may
    // have happened as one that certainly did not.
    expect(writes("sonarr")).toHaveLength(1);
    expect(applied.mutation?.receipt).toMatchObject({ state: "outcome_unknown" });
    expect(errorCodes(applied)).toContain("unavailable_application");
  });
});

describe("arr_library_change rename", () => {
  it("previews the proposed paths without starting a rename command", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");

    const planned = await change({ intent: "rename", mode: "plan", media: series.reference });

    expect(planned.status).toBe("ok");
    expect(planned.mutation?.requestedEffects).toEqual([
      {
        application: "sonarr",
        severity: "destructive",
        summary: "rename 2 file(s) of “Example Series” on disk",
      },
    ]);
    // The proposed old and new paths are what a preview exists to return.
    expect(outcomeFor(planned, "sonarr").warnings).toEqual([
      expect.stringContaining(
        "rename Season 01/Example Series - S01E01 - Example Pilot Bluray-1080p.mkv to Season 01/",
      ),
      expect.stringContaining("rename Season 02/"),
    ]);
    expect(writes("sonarr")).toEqual([]);
  });

  it("renames exactly the files the preview named, as an allowlisted command", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");

    const applied = await change({ intent: "rename", mode: "apply", media: series.reference });

    expect(applied.status).toBe("ok");
    expect(startedCommands("sonarr")).toEqual(["RenameFiles"]);
    expect(writes("sonarr")[0]?.body).toEqual({
      name: "RenameFiles",
      seriesId: 12,
      files: [2001, 2003],
    });

    // The command became a job the caller can follow, and the reference really
    // resolves through the job tool rather than merely looking like one.
    const job = applied.mutation?.job;
    expect(job).toMatch(/^job_/u);
    const projected = await run(findToolDefinition("arr_job_get") as ToolDefinition, { job });
    // The published command name is the allowlisted one this server sent, so
    // nothing an instance chose to answer with reaches a tool result.
    expect(projected.applications[0]?.data).toMatchObject({
      command: { name: "RenameFiles", upstreamId: "9001" },
      status: "queued",
    });
  });

  it("narrows the preview to the season the reference names", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const seasons = await view({
      view: "seasons",
      series: series.reference,
      applications: ["sonarr"],
    });
    if (seasons.view !== "seasons") {
      throw new Error("Expected the seasons view");
    }
    const second = seasons.items.find((item) => item.sonarr.seasonNumber === 2);

    const applied = await change({
      intent: "rename",
      mode: "apply",
      media: requireReference(second?.reference, "season"),
    });

    expect(applied.status).toBe("ok");
    expect(writes("sonarr")[0]?.body).toEqual({
      name: "RenameFiles",
      seriesId: 12,
      files: [2003],
    });
  });

  it("refuses a selection it cannot disclose in full rather than previewing part of it", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    // More files than one result can list. Truncating the preview and renaming
    // all of them anyway would let an apply touch files the plan never showed.
    instances.replace(
      "sonarr",
      "rename",
      Array.from({ length: 60 }, (_unused, index) => ({
        seriesId: 12,
        seasonNumber: 1,
        episodeFileId: 3000 + index,
        existingPath: `Season 01/Example Series - S01E${index} - Example Bluray-1080p.mkv`,
        newPath: `Season 01/Example Series - S01E${index} - Example [Bluray-1080p].mkv`,
      })),
    );

    const planned = await change({ intent: "rename", mode: "plan", media: series.reference });

    expect(errorCodes(planned)).toContain("invalid_input");
    expect(outcomeFor(planned, "sonarr").error?.message).toContain("select a single season");
    expect(startedCommands("sonarr")).toEqual([]);
  });

  it("keeps a rename plan applicable when the record itself moved", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const planned = await change({ intent: "rename", mode: "plan", media: series.reference });

    // The proposals are relative to the record's own folder, and the command
    // names file identifiers rather than paths, so a relocation renames the
    // same files the same way and is no reason to expire the plan.
    instances.patch("sonarr", "series", 12, {
      path: "/media/example/archive/Example Series",
      rootFolderPath: "/media/example/archive",
    });
    const applied = await change({ mode: "apply", plan: planReference(planned) });

    expect(errorCodes(applied)).not.toContain("stale_plan");
    expect(startedCommands("sonarr")).toEqual(["RenameFiles"]);
  });

  it("refuses a plan whose proposed paths have changed", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const planned = await change({ intent: "rename", mode: "plan", media: series.reference });

    // The instance now proposes something else, so the paths this plan
    // disclosed are no longer the paths an apply would produce.
    const proposals = instances.body("sonarr", "rename") as Record<string, unknown>[];
    instances.replace(
      "sonarr",
      "rename",
      proposals.filter((proposal) => proposal.seasonNumber === 1),
    );
    const applied = await change({ mode: "apply", plan: planReference(planned) });

    expect(errorCodes(applied)).toContain("stale_plan");
    expect(startedCommands("sonarr")).toEqual([]);
  });

  it("withholds a proposed path carrying the configured key and quotes a plain one as written", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const [first, ...rest] = instances.body("sonarr", "rename") as Record<string, unknown>[];
    // A proposal whose new path carries the configured key: an unobserved state.
    instances.replace("sonarr", "rename", [
      { ...first, newPath: `Season 01/${String(testApiKeys.sonarr)}.mkv` },
      ...rest,
    ]);

    const planned = await change({ intent: "rename", mode: "plan", media: series.reference });

    const said = outcomeFor(planned, "sonarr").warnings.join("\n");
    expect(said).not.toContain(String(testApiKeys.sonarr));
    expect(said).toContain("[withheld");
    expect(said).toContain(String(first?.existingPath));
  });
  it("starts nothing for a record the instance proposes no rename for", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Retired Series");

    const applied = await change({ intent: "rename", mode: "apply", media: series.reference });

    expect(applied.status).toBe("ok");
    expect(applied.mutation?.requestedEffects).toEqual([]);
    expect(outcomeFor(applied, "sonarr").items).toEqual([
      expect.objectContaining({
        warnings: [expect.stringContaining("proposes no rename")],
      }),
    ]);
    expect(startedCommands("sonarr")).toEqual([]);
  });

  it("refuses a record kind no rename preview is defined for", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const episodes = await view({
      view: "episodes",
      series: series.reference,
      applications: ["sonarr"],
    });
    if (episodes.view !== "episodes") {
      throw new Error("Expected the episodes view");
    }

    const refused = await change({
      intent: "rename",
      mode: "apply",
      media: requireReference(episodes.items[0]?.reference, "episode"),
    });

    expectRefusal(refused, wrongKind("series, season"));
    expect(writes("sonarr")).toEqual([]);
  });

  it("refuses to move a season, naming no series, or to monitor a lookup result", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const seasons = await view({
      view: "seasons",
      series: series.reference,
      applications: ["sonarr"],
    });
    if (seasons.view !== "seasons") {
      throw new Error("Expected the seasons view");
    }
    const moved = await change({
      intent: "move_media",
      mode: "apply",
      media: requireReference(seasons.items[0]?.reference, "season"),
      rootFolder: requireReference(series.rootFolder?.reference, "root folder"),
    });
    expectRefusal(moved, wrongKind("series"));

    const monitored = await change({
      intent: "set_monitoring",
      mode: "apply",
      items: [(await lookupCandidate("sonarr", "Example New Series")).reference],
      monitored: true,
    });
    expectRefusal(
      monitored,
      unavailable(
        "This is the lookup result's own reference. In a new call, pass that result's existing.reference instead. If it has no existing, look for the title in arr_library_query, view series; if the library does not hold it, add it first with arr_library_change, intent add_media, then look it up again by its metadata id (tvdb:<id>) and pass the existing.reference of that result.",
      ),
    );
    expect(writes("sonarr")).toEqual([]);
  });
});

describe("arr_library_change move_media", () => {
  it("moves a record with paths the instance reported, not paths a caller wrote", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    // The archive root is in the instance's root-folder list but no library
    // record uses it, so configuration observation is what will publish a
    // reference for it; until then it is minted in exactly that shape.
    const archiveRoot = state.references.mint({
      kind: "configuration",
      applications: ["sonarr"],
      payload: () => ({
        kind: "domain",
        snapshot: { upstreamId: "2", fingerprint: "test", detail: { kind: "root_folder" } },
      }),
    }).reference;

    const planned = await change({
      intent: "move_media",
      mode: "plan",
      media: series.reference,
      rootFolder: archiveRoot,
    });

    expect(planned.mutation?.requestedEffects).toEqual([
      {
        application: "sonarr",
        severity: "destructive",
        summary: "move the files of “Example Series” to the selected root folder",
      },
    ]);
    expect(writes("sonarr")).toEqual([]);

    const applied = await change({ mode: "apply", plan: planReference(planned) });

    expect(applied.status).toBe("ok");
    expect(startedCommands("sonarr")).toEqual(["MoveSeries"]);
    expect(writes("sonarr")[0]?.body).toEqual({
      name: "MoveSeries",
      seriesId: 12,
      sourcePath: "/media/example/series/Example Series",
      // The record's own folder under the selected root, which is exactly where
      // a root-folder edit would have re-pointed it without moving anything.
      destinationPath: "/media/example/archive/Example Series",
    });
    expect(applied.mutation?.job).toMatch(/^job_/u);
  });

  it("sends nothing for a record already under the selected root folder", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");

    const applied = await change({
      intent: "move_media",
      mode: "apply",
      media: series.reference,
      rootFolder: requireReference(series.rootFolder?.reference, "root folder"),
    });

    expect(applied.status).toBe("ok");
    expect(applied.mutation?.requestedEffects).toEqual([]);
    expect(outcomeFor(applied, "sonarr").items).toEqual([
      expect.objectContaining({
        warnings: [expect.stringContaining("already under the selected root folder")],
      }),
    ]);
    expect(startedCommands("sonarr")).toEqual([]);
  });

  it("refuses a root folder the instance no longer has", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const rootFolder = requireReference(series.rootFolder?.reference, "root folder");
    instances.replace("sonarr", "rootfolder", []);

    const applied = await change({
      intent: "move_media",
      mode: "apply",
      media: series.reference,
      rootFolder,
    });

    expect(errorCodes(applied)).toContain("stale_reference");
    expect(startedCommands("sonarr")).toEqual([]);
  });
});

describe("arr_library_change file and path disclosure", () => {
  it("keeps upstream payload content and credentials out of every published field", async () => {
    const canary = "CANARY-SECRET-DO-NOT-LEAK";
    instances.patch("sonarr", "episodefile", 2001, { sceneName: canary, originalFilePath: canary });

    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const files = await episodeFileRecords(series.reference);
    const reference = requireReference(files[0]?.reference, "episode file");
    const planned = await change({
      intent: "update_file_metadata",
      mode: "plan",
      files: [reference],
      changes: { quality: "WEBDL-720p" },
    });
    const applied = await change({ mode: "apply", plan: planReference(planned) });

    const published = [
      JSON.stringify(planned),
      JSON.stringify(applied),
      summarizeToolResult("arr_library_change", planned),
      summarizeToolResult("arr_library_change", applied),
      JSON.stringify(state.plans.resolve(planReference(planned))),
    ].join("\n");

    expect(published).not.toContain(canary);
    expect(published).not.toContain(testApiKeys.sonarr);
    expect(published).not.toContain("example.invalid");
    // The value is still carried back to the instance untouched, which is the
    // whole reason a file edit is a read-modify-write.
    expect(writes("sonarr")[0]?.body).toMatchObject({ sceneName: canary });
  });

  it("starts only the commands the allowlist names, whatever the intent", async () => {
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const archiveRoot = state.references.mint({
      kind: "configuration",
      applications: ["sonarr"],
      payload: () => ({
        kind: "domain",
        snapshot: { upstreamId: "2", fingerprint: "test", detail: { kind: "root_folder" } },
      }),
    }).reference;

    await change({ intent: "rename", mode: "apply", media: series.reference });
    await change({
      intent: "move_media",
      mode: "apply",
      media: series.reference,
      rootFolder: archiveRoot,
    });

    // The command endpoint can start anything an instance knows how to do, so
    // what this server ever names there is the whole of the guarantee.
    expect(new Set(startedCommands("sonarr"))).toEqual(new Set(["RenameFiles", "MoveSeries"]));
  });
});

describe("arr_library_change refuses Lidarr's own choices for Sonarr and Radarr", () => {
  it("refuses a metadata profile and new-item monitoring on an edit", async () => {
    for (const application of ["sonarr", "radarr"] as const) {
      const record =
        application === "sonarr"
          ? seriesByTitle(await seriesRecords(), "Example Series")
          : (await movieRecords())[0];
      const reference = requireReference(record?.reference, "record");
      const qualityProfile = requireReference(record?.qualityProfile?.reference, "quality profile");
      // Any configuration reference will do: the choice is refused before the
      // reference is resolved.
      const edit = (changes: Record<string, unknown>) =>
        change({
          intent: "edit_media",
          mode: "apply",
          items: [reference],
          changes: { monitored: record?.monitoring?.monitored !== true, ...changes },
        });
      for (const [field, changes] of [
        ["metadataProfile", { metadataProfile: qualityProfile }],
        ["monitorNewItems", { monitorNewItems: "none" }],
      ] as const) {
        expectRefusal(
          await edit(changes),
          correctable(`Leave out changes.${field}.`),
          `${application} ${field}`,
        );
        const alone = await change({
          intent: "edit_media",
          mode: "apply",
          items: [reference],
          changes,
        });
        expectRefusal(
          alone,
          unavailable(`This application cannot edit changes.${field}.`),
          `${application} ${field}`,
        );
      }
      expectRefusal(
        await edit({ metadataProfile: qualityProfile, monitorNewItems: "none" }),
        correctable("Leave out changes.metadataProfile and changes.monitorNewItems."),
        application,
      );
      expect(writes(application), application).toEqual([]);

      expect((await edit({})).status, application).toBe("ok");
      expect(
        writes(application).map(({ body }) => body?.monitored),
        application,
      ).toEqual([record?.monitoring?.monitored !== true]);
    }
  });

  it("refuses a record or file of a kind only another application has", async () => {
    const mint = (kind: "media" | "media_file", recordKind: string) =>
      state.references.mint({
        kind,
        applications: ["sonarr"],
        payload: () => ({
          kind: "domain",
          snapshot: { upstreamId: "1", fingerprint: "test", detail: { kind: recordKind } },
        }),
      }).reference;
    const series = seriesByTitle(await seriesRecords(), "Example Series");
    const add = {
      intent: "add_media",
      application: "sonarr",
      rootFolder: series.rootFolder?.reference,
      qualityProfile: series.qualityProfile?.reference,
      monitor: "all",
      searchOnAdd: false,
    };
    const record = unavailable("This application cannot act on that record.");
    const file = unavailable("This application cannot act on that file.");
    const movie = mint("media", "movie");
    const files = [mint("media_file", "movie_file")];

    for (const [args, expected] of [
      [
        { ...add, lookup: mint("media", "movie_lookup") },
        unavailable("This application cannot add that title."),
      ],
      // The title is refused before the arguments that are wrong beside it.
      ...[
        { monitor: "none", metadataProfile: series.qualityProfile?.reference },
        { monitor: "first" },
      ].map(
        (wrong) =>
          [
            { ...add, ...wrong, lookup: mint("media", "movie_lookup") },
            unavailable("This application cannot add that title."),
          ] as const,
      ),
      [{ intent: "set_monitoring", items: [movie], monitored: true }, record],
      [
        {
          intent: "edit_media",
          items: [movie],
          changes: { monitored: true, minimumAvailability: "released" },
        },
        record,
      ],
      [
        {
          intent: "delete_media",
          items: [movie],
          deleteFiles: false,
          addImportListExclusion: false,
        },
        record,
      ],
      [{ intent: "delete_file", files }, file],
      [{ intent: "update_file_metadata", files, changes: { releaseGroup: "Example" } }, file],
    ] as const) {
      expectRefusal(await change({ mode: "apply", ...args }), expected, args.intent);
    }

    // A library record is no lookup result, whatever else the add names.
    const library = await change({
      ...add,
      mode: "apply",
      lookup: series.reference,
      metadataProfile: series.qualityProfile?.reference,
    });
    const { error } = outcomeFor(library, "sonarr");
    expect(error?.code).toBe("invalid_input");
    expect(error?.message).toContain("lookup must name a metadata lookup result");
    expect(error?.remediation).not.toContain("metadataProfile");
    expect(writes("sonarr")).toEqual([]);
  });
});

describe("arr_library_change writes the instance refuses", () => {
  type Served = "sonarr" | "radarr";
  type Intent = Record<string, unknown> & { readonly intent: string };

  interface RefusedWrite {
    readonly intent: Intent;
    readonly method: string;
    readonly route: string;
  }

  /** The recorded series or movies, by reference. */
  async function records(application: Served, ...titles: string[]): Promise<string[]> {
    const items = application === "sonarr" ? await seriesRecords() : await movieRecords();
    return titles.map((title) =>
      requireReference(items.find((item) => item.title === title)?.reference, title),
    );
  }

  /** The recorded files of the recorded series or movie, by reference. */
  async function files(application: Served): Promise<string[]> {
    const [parent] = await records(application, firstTitle[application]);
    const items =
      application === "sonarr"
        ? await episodeFileRecords(parent ?? "")
        : await movieFileRecords(parent ?? "");
    return items.map((item) => requireReference(item.reference, "file"));
  }

  const firstTitle = { sonarr: "Example Series", radarr: "Example Movie" } as const;
  const secondTitle = { sonarr: "Example Anime", radarr: "Example Awaited Movie" } as const;
  const unmonitoredTitle = {
    sonarr: "Example Retired Series",
    radarr: "Example Archived Movie",
  } as const;
  const recordRoute = { sonarr: "series/12", radarr: "movie/8" } as const;
  const secondRoute = { sonarr: "series/13", radarr: "movie/9" } as const;
  const fileRoute = { sonarr: "episodefile/2001", radarr: "moviefile/501" } as const;

  /** A root folder no record is under, in the shape configuration observation publishes. */
  function otherRoot(application: Served): string {
    const [root] = instances.body(application, "rootfolder") as Record<string, unknown>[];
    instances.replace(application, "rootfolder", [
      root,
      { ...root, id: 2, path: "/media/example/archive" },
    ]);
    return state.references.mint({
      kind: "configuration",
      applications: [application],
      payload: () => ({
        kind: "domain",
        snapshot: { upstreamId: "2", fingerprint: "test", detail: { kind: "root_folder" } },
      }),
    }).reference;
  }

  const refusedWrites: Readonly<Record<string, (application: Served) => Promise<RefusedWrite>>> = {
    add_media: async (application) => {
      const existing = application === "sonarr" ? await seriesRecords() : await movieRecords();
      const title = application === "sonarr" ? "Example New Series" : "Example Unadded Movie";
      return {
        intent: {
          intent: "add_media",
          application,
          lookup: (await lookupCandidate(application, title)).reference,
          rootFolder: existing[0]?.rootFolder?.reference,
          qualityProfile: existing[0]?.qualityProfile?.reference,
          monitor: "all",
          searchOnAdd: false,
        },
        method: "POST",
        route: application === "sonarr" ? "series" : "movie",
      };
    },
    set_monitoring: async (application) => ({
      intent: {
        intent: "set_monitoring",
        items: await records(application, firstTitle[application]),
        monitored: false,
      },
      method: "PUT",
      route: recordRoute[application],
    }),
    edit_media: async (application) => ({
      intent: {
        intent: "edit_media",
        items: await records(application, firstTitle[application]),
        changes: { rootFolder: otherRoot(application) },
      },
      method: "PUT",
      route: recordRoute[application],
    }),
    delete_media: async (application) => ({
      intent: {
        intent: "delete_media",
        items: await records(application, firstTitle[application]),
        deleteFiles: false,
        addImportListExclusion: false,
      },
      method: "DELETE",
      route: recordRoute[application],
    }),
    update_file_metadata: async (application) => ({
      intent: {
        intent: "update_file_metadata",
        files: (await files(application)).slice(0, 1),
        changes: { releaseGroup: "EXAMPLEALT" },
      },
      method: "PUT",
      route: fileRoute[application],
    }),
    delete_file: async (application) => ({
      intent: { intent: "delete_file", files: (await files(application)).slice(0, 1) },
      method: "DELETE",
      route: fileRoute[application],
    }),
    rename: async (application) => ({
      intent: { intent: "rename", media: (await records(application, firstTitle[application]))[0] },
      method: "POST",
      route: "command",
    }),
    move_media: async (application) => ({
      intent: {
        intent: "move_media",
        media: (await records(application, firstTitle[application]))[0],
        rootFolder: otherRoot(application),
      },
      method: "POST",
      route: "command",
    }),
  };

  const sentTo = (application: Served) =>
    writes(application).map((write) => `${write.method} ${write.route}`);

  const cases = Object.keys(refusedWrites).flatMap((intent) =>
    (["sonarr", "radarr"] as const).flatMap((application) =>
      (["direct", "planned"] as const).map((form) => ({ intent, application, form })),
    ),
  );

  it.each(cases)(
    "settles a $form $intent refused on $application failed, and sends it again on retry",
    async ({ intent: name, application, form }) => {
      const prepared = await refusedWrites[name]?.(application);
      if (prepared === undefined) {
        throw new Error(`No refused write for ${name}`);
      }
      const { intent, method, route } = prepared;
      const apply =
        form === "direct"
          ? { ...intent, mode: "apply" }
          : { mode: "apply", plan: planReference(await change({ ...intent, mode: "plan" })) };

      instances.failRoute(application, route, 400, method);
      const refused = await change(apply);
      expect(refused.status).toBe("error");
      expect(errorCodes(refused)).toContain("upstream_rejection");
      expect(refused.mutation?.receipt).toMatchObject({ state: "failed" });

      instances.healRoute(application, route);
      const retried = await change(apply);
      expect(retried.status).toBe("ok");
      expect(retried.mutation?.receipt).toMatchObject({ state: "succeeded" });
      expect(sentTo(application)).toEqual([`${method} ${route}`, `${method} ${route}`]);
    },
  );

  /** Two writes of one call, for each intent that sends one write per item. */
  const pairs: Readonly<
    Record<string, () => Promise<{ intent: Intent; routes: readonly [string, string] }>>
  > = {
    set_monitoring: async () => ({
      intent: {
        intent: "set_monitoring",
        items: await records("sonarr", firstTitle.sonarr, secondTitle.sonarr),
        monitored: false,
      },
      routes: [recordRoute.sonarr, secondRoute.sonarr],
    }),
    edit_media: async () => ({
      intent: {
        intent: "edit_media",
        items: await records("sonarr", firstTitle.sonarr, secondTitle.sonarr),
        changes: { rootFolder: otherRoot("sonarr") },
      },
      routes: [recordRoute.sonarr, secondRoute.sonarr],
    }),
    update_file_metadata: async () => ({
      intent: {
        intent: "update_file_metadata",
        files: await files("sonarr"),
        changes: { releaseGroup: "EXAMPLEALT" },
      },
      routes: [fileRoute.sonarr, "episodefile/2003"],
    }),
  };

  async function pairOf(name: string) {
    const prepared = await pairs[name]?.();
    if (prepared === undefined) {
      throw new Error(`No pair of writes for ${name}`);
    }
    return { apply: { ...prepared.intent, mode: "apply" }, routes: prepared.routes };
  }

  /** What each intent of {@link pairs} reports as requested for this many things. */
  const pairEffects: Readonly<Record<string, (count: number) => string>> = {
    set_monitoring: (count) => `stop monitoring ${count} record(s)`,
    edit_media: (count) =>
      `re-point ${count} record(s) at a different root folder without moving files`,
    update_file_metadata: (count) => `set the recorded release group of ${count} file(s)`,
  };
  const requested = (result: ToolResult<unknown>) =>
    result.mutation?.requestedEffects.map((effect) => effect.summary);

  /** The code each selected thing failed with, if it did. */
  const codes = (result: ToolResult<unknown>) =>
    outcomeFor(result, "sonarr").items?.map((item) => item.error?.code);

  /** The writes sent so far were one to each of these routes, in order. */
  const expectPuts = (...routes: readonly string[]) =>
    expect(sentTo("sonarr")).toEqual(routes.map((route) => `PUT ${route}`));

  const statuses = (result: ToolResult<unknown>) =>
    outcomeFor(result, "sonarr").items?.map((item) => item.status);

  it.each(Object.keys(pairs))(
    "settles %s failed when both of its writes are refused",
    async (name) => {
      const { apply, routes } = await pairOf(name);
      for (const route of routes) instances.failRoute("sonarr", route, 400, "PUT");

      const refused = await change(apply);
      expect(codes(refused)).toEqual(["upstream_rejection", "upstream_rejection"]);
      expectPuts(...routes);
      expect(refused.mutation?.receipt).toMatchObject({ state: "failed" });
      expect(requested(refused)).toEqual([]);
      expect(outcomeFor(refused, "sonarr").warnings).toEqual([]);

      for (const route of routes) instances.healRoute("sonarr", route);
      expect((await change(apply)).status).toBe("ok");
      expectPuts(...routes, ...routes);
    },
  );

  it.each(
    Object.keys(pairs).flatMap((name) => [
      { name, refused: 0 },
      { name, refused: 1 },
    ]),
  )(
    "answers a repeat of $name from its receipt when only write $refused was refused",
    async ({ name, refused }) => {
      const { apply, routes } = await pairOf(name);
      instances.failRoute("sonarr", routes[refused] ?? "", 400, "PUT");

      const first = await change(apply);
      expect(first.status).toBe("partial");
      expect(codes(first)).toEqual(
        refused === 0 ? ["upstream_rejection", undefined] : [undefined, "upstream_rejection"],
      );
      expectPuts(...routes);
      expect(first.mutation?.receipt).toMatchObject({ state: "succeeded" });
      expect(requested(first)).toEqual([pairEffects[name]?.(1)]);

      instances.healRoute("sonarr", routes[refused] ?? "");
      const repeated = await change(apply);
      expect(repeated.mutation?.receipt).toEqual(first.mutation?.receipt);
      expect(codes(repeated)).toEqual(codes(first));
      expectPuts(...routes);
    },
  );

  it.each(
    Object.keys(pairs).flatMap((name) => [
      { name, lost: 0, other: "refused" },
      { name, lost: 0, other: "accepted" },
      { name, lost: 1, other: "refused" },
      { name, lost: 1, other: "accepted" },
    ]),
  )(
    "keeps $name unknown when the answer to write $lost was lost and the other was $other",
    async ({ name, lost, other }) => {
      const { apply, routes } = await pairOf(name);
      instances.dropWrites("sonarr", routes[lost]);
      if (other === "refused") {
        instances.failRoute("sonarr", routes[1 - lost] ?? "", 400, "PUT");
      }

      const first = await change(apply);
      const lostCode = "unavailable_application";
      const otherCode = other === "refused" ? "upstream_rejection" : undefined;
      expect(codes(first)).toEqual(lost === 0 ? [lostCode, otherCode] : [otherCode, lostCode]);
      expectPuts(...routes);
      expect(first.mutation?.receipt).toMatchObject({ state: "outcome_unknown" });
      // A request whose answer was lost was still requested.
      expect(requested(first)).toEqual([pairEffects[name]?.(other === "refused" ? 1 : 2)]);

      instances.healRoute("sonarr", routes[1 - lost] ?? "");
      const repeated = await change(apply);
      expect(repeated.mutation?.receipt?.reference).toBe(first.mutation?.receipt?.reference);
      expectPuts(...routes);
    },
  );

  it.each(["sonarr", "radarr"] as const)(
    "sends a refused %s change again when the record beside it already matched",
    async (application) => {
      const apply = {
        intent: "set_monitoring",
        mode: "apply",
        items: await records(application, unmonitoredTitle[application], firstTitle[application]),
        monitored: false,
      };
      const route = recordRoute[application];
      instances.failRoute(application, route, 400, "PUT");

      const refused = await change(apply);
      expect(refused.status).toBe("error");
      expect(outcomeFor(refused, application).items?.map((item) => item.status)).toEqual([
        "ok",
        "error",
      ]);
      expect(refused.mutation?.receipt).toMatchObject({ state: "failed" });

      instances.healRoute(application, route);
      expect((await change(apply)).status).toBe("ok");
      expect(sentTo(application)).toEqual([`PUT ${route}`, `PUT ${route}`]);
    },
  );

  it.each(Object.keys(pairs))(
    "lists no effect of %s once every selected thing already matches",
    async (name) => {
      const { apply, routes } = await pairOf(name);
      const first = await change(apply);
      expect(statuses(first)).toEqual(["ok", "ok"]);
      expect(requested(first)).toEqual([pairEffects[name]?.(2)]);

      // Its references are new, so this call is not answered from the first one's receipt.
      const applied = await change((await pairOf(name)).apply);

      expect(statuses(applied)).toEqual(["ok", "ok"]);
      expect(applied.mutation?.receipt).toMatchObject({ state: "succeeded" });
      expect(applied.mutation?.receipt?.reference).not.toBe(first.mutation?.receipt?.reference);
      expect(requested(applied)).toEqual([]);
      expect(outcomeFor(applied, "sonarr").warnings).toEqual([]);
      expectPuts(...routes);
    },
  );

  it("sends a refused file change again when the file beside it already matched", async () => {
    instances.patch("sonarr", "episodefile", 2003, { releaseGroup: "EXAMPLEALT" });
    const { apply, routes } = await pairOf("update_file_metadata");
    instances.failRoute("sonarr", routes[0], 400, "PUT");

    const refused = await change(apply);
    expect(statuses(refused)).toEqual(["error", "ok"]);
    expect(refused.mutation?.receipt).toMatchObject({ state: "failed" });

    instances.healRoute("sonarr", routes[0]);
    expect((await change(apply)).status).toBe("ok");
    expect(sentTo("sonarr")).toEqual([`PUT ${routes[0]}`, `PUT ${routes[0]}`]);
  });

  it("tries a record that could not be read again when the record beside it already matched", async () => {
    const apply = {
      intent: "set_monitoring",
      mode: "apply",
      items: await records("sonarr", unmonitoredTitle.sonarr, firstTitle.sonarr),
      monitored: false,
    };
    instances.failRoute("sonarr", recordRoute.sonarr, 500, "GET");

    const unread = await change(apply);
    expect(unread.mutation?.receipt).toMatchObject({ state: "failed" });
    expect(writes("sonarr")).toEqual([]);

    instances.healRoute("sonarr", recordRoute.sonarr);
    expect((await change(apply)).status).toBe("ok");
    expect(sentTo("sonarr")).toEqual([`PUT ${recordRoute.sonarr}`]);
  });
});

/**
 * A tag edit writes a record's whole tag list back, so it rests on the list
 * the record reports. Each record is read on its own route, which answers with
 * one record and is never paged, so no case here has a cut page.
 */
describe("arr_library_change edit_media over a record's current tags", () => {
  const titles = [
    {
      noun: "series",
      application: "sonarr",
      route: "series",
      view: "series",
      subject: 12,
      other: 14,
      own: 3,
      added: 5,
    },
    {
      noun: "movie",
      application: "radarr",
      route: "movie",
      view: "movies",
      subject: 8,
      other: 10,
      own: 7,
      added: 8,
    },
    {
      noun: "collection",
      application: "radarr",
      route: "collection",
      view: "collections",
      subject: 21,
      other: 22,
      own: 7,
      added: 8,
    },
  ] as const;
  type Title = (typeof titles)[number];

  const unknownTags = [
    ["missing", undefined],
    ["null", null],
    ["not a list", "7"],
    ["a list holding null", [7, null]],
    ["a list holding text", [7, "8"]],
    ["a list holding a fraction", [7, 1.5]],
    ["a list holding zero", [7, 0]],
    ["a list holding a negative number", [7, -8]],
  ] as const;
  const cases = titles.flatMap((title) =>
    unknownTags.map(([state, tags]) => [title.noun, state, title, tags] as const),
  );

  /** References to the subject and the record beside it, both reporting one tag. */
  async function selection({ application, route, view: name, subject, other, own }: Title) {
    // The recorded collections have no tags, so each record is given its own.
    instances.patch(application, route, subject, { tags: [own] });
    instances.patch(application, route, other, { tags: [own] });
    const data = await view({ view: name, applications: [application] });
    const items = "items" in data ? (data.items as { id?: string; reference?: string }[]) : [];
    return [subject, other].map((id) =>
      requireReference(items.find((item) => item.id === String(id))?.reference, "record"),
    ) as [string, string];
  }

  function tag(application: "sonarr" | "radarr", id: number): string {
    return state.references.mint({
      kind: "configuration",
      applications: [application],
      payload: () => ({
        kind: "domain",
        snapshot: { upstreamId: String(id), fingerprint: "test", detail: { kind: "tag" } },
      }),
    }).reference;
  }

  function itemErrors(result: ToolResult<unknown>, application: ApplicationId) {
    return outcomeFor(result, application).items?.map((item) => item.error?.code);
  }

  function sentRecords(application: ApplicationId) {
    return writes(application).map(({ method, route, body }) => ({
      method,
      route,
      tags: body?.tags,
      monitored: body?.monitored,
    }));
  }

  it.each(cases)(
    "refuses a %s whose tags are %s, whole, and edits the record beside it",
    async (_noun, _state, title, tags) => {
      const { application, route, subject, other, own, added } = title;
      const [unreadable, readable] = await selection(title);
      instances.patch(application, route, subject, { tags });

      const result = await change({
        intent: "edit_media",
        mode: "apply",
        items: [unreadable, readable, unreadable],
        changes: { monitored: false, tags: { add: [tag(application, added)] } },
      });

      expect(result.status).toBe("partial");
      expect(itemErrors(result, application)).toEqual([
        "unexpected_response",
        undefined,
        "unexpected_response",
      ]);
      expect(outcomeFor(result, application).items?.[0]?.error?.message).toBe(
        `${application}: this record does not report its current tags in a form this server can read, so they cannot be changed`,
      );
      expect(sentRecords(application)).toEqual([
        { method: "PUT", route: `${route}/${other}`, tags: [own, added], monitored: false },
      ]);
    },
  );

  it.each(titles.map((title) => [title.noun, title] as const))(
    "removes no tag from a %s that does not say which it has, and sends nothing",
    async (_noun, title) => {
      const { application, route, subject, own } = title;
      const [reference] = await selection(title);
      for (const [label, tags] of unknownTags) {
        instances.patch(application, route, subject, { tags });
        const result = await change({
          intent: "edit_media",
          mode: "apply",
          items: [reference],
          changes: { tags: { remove: [tag(application, own)] } },
        });
        expect(result.status, label).toBe("error");
        expect(itemErrors(result, application), label).toEqual(["unexpected_response"]);
      }
      expect(writes(application)).toEqual([]);
    },
  );

  it.each(titles.map((title) => [title.noun, title] as const))(
    "plans and applies a tag edit of a %s only where the tags are known",
    async (_noun, title) => {
      const { application, route, subject, other, own, added } = title;
      const [first, second] = await selection(title);
      const args = {
        intent: "edit_media",
        mode: "plan",
        items: [first, second],
        changes: { tags: { add: [tag(application, added)] } },
      };

      // Known when planned, and not when applied: the plan no longer holds.
      const planned = await change(args);
      expect(planned.status).toBe("ok");
      instances.patch(application, route, subject, { tags: null });
      const stale = await change({ mode: "apply", plan: planReference(planned) });
      expect(errorCodes(stale)).toContain("stale_plan");
      expect(writes(application)).toEqual([]);

      const partial = await change(args);
      expect(itemErrors(partial, application)).toEqual(["unexpected_response", undefined]);
      await change({ mode: "apply", plan: planReference(partial) });
      expect(sentRecords(application)).toEqual([
        expect.objectContaining({ route: `${route}/${other}`, tags: [own, added] }),
      ]);
    },
  );

  it.each(titles.map((title) => [title.noun, title] as const))(
    "reads an empty tag list of a %s as no tags",
    async (_noun, title) => {
      const { application, route, subject, added } = title;
      const [reference] = await selection(title);
      instances.patch(application, route, subject, { tags: [] });

      const result = await change({
        intent: "edit_media",
        mode: "apply",
        items: [reference],
        changes: { tags: { add: [tag(application, added)] } },
      });

      expect(result.status).toBe("ok");
      expect(sentRecords(application)).toEqual([
        expect.objectContaining({ route: `${route}/${subject}`, tags: [added] }),
      ]);
    },
  );

  it.each(titles.map((title) => [title.noun, title] as const))(
    "changes other fields of a %s whose tags are not known, which that does not rest on",
    async (_noun, title) => {
      const { application, route, subject } = title;
      const [reference] = await selection(title);
      instances.patch(application, route, subject, { tags: null });

      const monitoring = await change({
        intent: "set_monitoring",
        mode: "apply",
        items: [reference],
        monitored: false,
      });
      expect(monitoring.status).toBe("ok");
      const edited = await change({
        intent: "edit_media",
        mode: "apply",
        items: [reference],
        changes: { monitored: true },
      });
      expect(edited.status).toBe("ok");
      // The record goes back as it was read, its tags included.
      const sent = { method: "PUT", route: `${route}/${subject}`, tags: null };
      expect(sentRecords(application)).toEqual([
        { ...sent, monitored: false },
        { ...sent, monitored: true },
      ]);
    },
  );

  it.each(titles.map((title) => [title.noun, title] as const))(
    "sends no tag edit of a %s that is gone or cannot be read",
    async (_noun, title) => {
      const { application, route, subject, added } = title;
      const [reference] = await selection(title);
      for (const status of [404, 500]) {
        instances.failRoute(application, `${route}/${subject}`, status, "GET");
        const result = await change({
          intent: "edit_media",
          mode: "apply",
          items: [reference],
          changes: { tags: { add: [tag(application, added)] } },
        });
        expect(result.status, String(status)).toBe("error");
      }
      expect(writes(application)).toEqual([]);
    },
  );
});

/**
 * An add rests on the lookup alone to say whether Sonarr or Radarr already
 * holds the title. The lookup answers with a plain list, never a page.
 */
describe("arr_library_change add_media over the id a lookup reports", () => {
  const candidates = [
    { application: "sonarr", route: "series/lookup", title: "Example New Series" },
    { application: "radarr", route: "movie/lookup", title: "Example Unadded Movie" },
  ] as const;

  async function addArgs({ application, title }: (typeof candidates)[number]) {
    const found = await lookupCandidate(application, title);
    const [record] = application === "sonarr" ? await seriesRecords() : await movieRecords();
    return {
      intent: "add_media",
      application,
      lookup: found.reference,
      rootFolder: requireReference(record?.rootFolder?.reference, "root folder"),
      qualityProfile: requireReference(record?.qualityProfile?.reference, "quality profile"),
      monitor: "all",
      searchOnAdd: false,
    };
  }

  /** Sets the id of the candidate titled `title`; the row beside it stays. */
  function answerId({ application, route, title }: (typeof candidates)[number], id: unknown) {
    const rows = instances.body(application, route) as Record<string, unknown>[];
    instances.replace(
      application,
      route,
      rows.map((row) => (row.title === title ? { ...row, id } : row)),
    );
  }

  it.each(candidates)(
    "refuses a $application add whose candidate's id is unreadable, planned or applied",
    async (subject) => {
      const args = await addArgs(subject);
      const planned = await change({ ...args, mode: "plan" });
      expect(planned.status).toBe("ok");

      for (const id of [null, -1, "12", 1.5]) {
        answerId(subject, id);
        for (const attempt of [
          { ...args, mode: "plan" },
          { ...args, mode: "apply" },
          { mode: "apply", plan: planReference(planned) },
        ]) {
          const result = await change(attempt);
          expect(result.status, String(id)).toBe("error");
          expect(errorCodes(result), String(id)).toContain("unexpected_response");
        }
      }
      expect(writes(subject.application)).toEqual([]);
    },
  );

  it.each(candidates)(
    "refuses a $application add when several rows answer for its candidate",
    async (subject) => {
      const { application, route, title } = subject;
      const args = { ...(await addArgs(subject)), mode: "apply" };
      const row = (instances.body(application, route) as Record<string, unknown>[]).find(
        (record) => record.title === title,
      );
      const answer = (ids: readonly unknown[]) =>
        instances.replace(
          application,
          route,
          ids.map((id) => ({ ...row, id })),
        );
      // The application answers an identifier with one title or none.
      for (const ids of [
        [undefined, undefined],
        [undefined, 77],
        [77, 77],
        [77, 78],
      ]) {
        answer(ids);
        expect(errorCodes(await change(args)), JSON.stringify(ids)).toEqual([
          "unexpected_response",
        ]);
      }
      expect(writes(application)).toEqual([]);
    },
  );

  it.each(candidates)(
    "adds a $application candidate whose id is absent or zero, whatever the row beside it says",
    async (subject) => {
      const { application, route, title } = subject;
      for (const id of [undefined, 0]) {
        instances = await createInstances();
        context = createTestToolContext({
          environment: allApplicationsEnvironment,
          fetch: instances.fetch,
          state,
        });
        const args = await addArgs(subject);
        answerId(subject, id);
        const rows = instances.body(application, route) as Record<string, unknown>[];
        instances.replace(
          application,
          route,
          rows.map((row) => (row.title === title ? row : { ...row, id: null })),
        );

        const result = await change({ ...args, mode: "apply" });

        expect(result.status, String(id)).toBe("ok");
        expect(writes(application).map((write) => [write.method, write.body?.title])).toEqual([
          ["POST", title],
        ]);
      }
    },
  );

  it.each(candidates)(
    "adds nothing when $application's lookup fails, drops the candidate, or holds the title",
    async (subject) => {
      const { application, route } = subject;
      const args = { ...(await addArgs(subject)), mode: "apply" };

      answerId(subject, 77);
      expect(errorCodes(await change(args))).toEqual(["conflict"]);

      instances.failRoute(application, route, 500);
      expect(errorCodes(await change(args))).toEqual(["unexpected_response"]);
      instances.healRoute(application, route);

      instances.replace(application, route, []);
      expect(errorCodes(await change(args))).toEqual(["stale_reference"]);
      expect(writes(application)).toEqual([]);
    },
  );
});
