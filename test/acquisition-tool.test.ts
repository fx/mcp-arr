import { beforeAll, describe, expect, it } from "vitest";
import { grabConcurrency, upstreamSearchCacheMs } from "../src/adapters/acquisition/grab.js";
import { type ApplicationId, describeApplication } from "../src/applications.js";
import type { FetchLike } from "../src/http/client.js";
import { withheldTextMarker } from "../src/http/secrets.js";
import { createManualClock } from "../src/state/clock.js";
import { referenceLifetimes } from "../src/state/references.js";
import { createWorkflowState, type WorkflowState } from "../src/state/workflow.js";
import { releaseGrabHandler } from "../src/tools/acquisition.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import type { OperationInvocation } from "../src/tools/operations.js";
import { summarizeToolResult, type ToolResult } from "../src/tools/results.js";
import type {
  ReleaseGrabResultData,
  ReleaseSearchResult,
} from "../src/tools/schemas/acquisition-results.js";
import { fixtureBody } from "./support/library.js";
import {
  allApplicationsEnvironment,
  createTestToolContext,
  jsonResponse,
  lidarrEnvironment,
  loadStatusFixtures,
  sampleReferences,
  testApiKeys,
} from "./support/tool-context.js";

/**
 * `arr_release_search` and `arr_release_grab` as a caller sees them.
 *
 * Everything here goes through the registered definitions — published schema
 * first, then the shared dispatcher — because the properties this pair has to
 * hold are properties of the whole path: that a search result carries an opaque
 * reference and never the cache identity behind it, that a grab reaches an
 * instance only through such a reference, and that an expired or unrecognized
 * one is refused before any request is sent.
 */

const searchTool = findToolDefinition("arr_release_search") as ToolDefinition;
const grabTool = findToolDefinition("arr_release_grab") as ToolDefinition;

interface UpstreamRequest {
  readonly application: ApplicationId;
  readonly method: string;
  readonly route: string;
  readonly query: URLSearchParams;
  readonly body: unknown;
}

interface Upstream {
  readonly fetch: FetchLike;
  readonly requests: UpstreamRequest[];
}

interface UpstreamOptions {
  /** Answers a grab; the default accepts every release. */
  readonly grab?: (request: UpstreamRequest) => Response | Promise<Response>;
  /** Answers a read; the default serves the recorded fixture for the route. */
  readonly read?: (request: UpstreamRequest) => Response | undefined;
  /** Drops every request, the way an instance that is not running does. */
  readonly unreachable?: boolean;
}

/** The route each application resolves a grab on, and the only route it writes. */
const grabRoutes: Readonly<Record<ApplicationId, string>> = {
  sonarr: "release",
  radarr: "release",
  lidarr: "release",
  prowlarr: "search",
};

let statuses: Awaited<ReturnType<typeof loadStatusFixtures>>;
const searchBodies = new Map<string, unknown>();

beforeAll(async () => {
  statuses = await loadStatusFixtures();
  for (const [application, route] of [
    ["sonarr", "release"],
    ["radarr", "release"],
    ["lidarr", "release"],
    ["prowlarr", "search"],
    ["prowlarr", "indexer"],
    ["prowlarr", "indexerstatus"],
  ] as const) {
    searchBodies.set(`${application}/${route}`, await fixtureBody(application, route));
  }
});

function applicationForHost(host: string): ApplicationId {
  for (const application of ["sonarr", "radarr", "lidarr", "prowlarr"] as const) {
    if (host.includes(`${application}.example.invalid`)) {
      return application;
    }
  }
  throw new Error(`Unexpected upstream host: ${host}`);
}

/**
 * A stand-in instance that answers the recorded search fixtures and records
 * every request, so a test can assert both what came back and what was sent.
 *
 * It refuses what a real instance refuses: a grab is accepted only on the route
 * that application resolves one on, any other write is `404`, and any other
 * method is `405`. A stub that accepted every POST would let a grab sent to the
 * wrong endpoint look exactly like one sent to the right one.
 */
function upstream(options: UpstreamOptions = {}): Upstream {
  const requests: UpstreamRequest[] = [];

  const fetch: FetchLike = (input, init) => {
    if (options.unreachable === true) {
      return Promise.reject(new Error("connection refused"));
    }
    const url = new URL(input);
    const application = applicationForHost(url.host);
    const prefix = `${describeApplication(application).apiBasePath}/`;
    const route = url.pathname.slice(url.pathname.indexOf(prefix) + prefix.length);
    const request: UpstreamRequest = {
      application,
      method: String(init.method),
      route,
      query: url.searchParams,
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
    };
    requests.push(request);

    if (request.method === "POST") {
      if (route !== grabRoutes[application]) {
        return Promise.resolve(jsonResponse({ message: "not found" }, 404));
      }
      return Promise.resolve(options.grab?.(request) ?? jsonResponse({}));
    }
    if (request.method !== "GET") {
      return Promise.resolve(jsonResponse({ message: "method not allowed" }, 405));
    }
    if (route === "system/status") {
      return Promise.resolve(jsonResponse(statuses.get(application)?.body));
    }
    const overridden = options.read?.(request);
    if (overridden !== undefined) {
      return Promise.resolve(overridden);
    }
    const body = searchBodies.get(`${application}/${route}`);
    return Promise.resolve(
      body === undefined ? jsonResponse({ message: "not found" }, 404) : jsonResponse(body),
    );
  };

  return { fetch, requests };
}

function contextFor(instance: Upstream, state?: WorkflowState): ToolContext {
  return createTestToolContext({
    environment: { ...allApplicationsEnvironment, ...lidarrEnvironment },
    fetch: instance.fetch,
    ...(state === undefined ? {} : { state }),
  });
}

/**
 * Calls a registered tool the way its host does: validate against the published
 * schema first, then hand the parsed arguments to the definition, then hold the
 * envelope to the tool's own declared output schema.
 */
async function call(
  definition: ToolDefinition,
  context: ToolContext,
  args: unknown,
): Promise<ToolResult<unknown>> {
  const parsed = definition.inputSchema.safeParse(args);
  if (!parsed.success) {
    throw new Error(`Arguments rejected by the published schema: ${parsed.error.message}`);
  }
  const result = await definition.handle(context, parsed.data);
  expect(definition.outputSchema.safeParse(result).success).toBe(true);
  return result;
}

function outcomeFor(result: ToolResult<unknown>, application: ApplicationId) {
  const outcome = result.applications.find((entry) => entry.application === application);
  if (outcome === undefined) {
    throw new Error(`No outcome for ${application}`);
  }
  return outcome;
}

function searchDataFor(result: ToolResult<unknown>, application: ApplicationId) {
  const outcome = outcomeFor(result, application);
  if (outcome.status !== "ok") {
    throw new Error(`${application} did not succeed: ${outcome.error?.code ?? "unknown"}`);
  }
  return outcome.data as ReleaseSearchResult;
}

/** Mints the media reference a search target names, as a library query would. */
function mintMedia(
  state: WorkflowState,
  application: ApplicationId,
  kind: string,
  upstreamId: string,
): string {
  return state.references.mint({
    kind: "media",
    applications: [application],
    payload: () => ({
      kind: "domain",
      snapshot: { upstreamId, fingerprint: "test-fingerprint", detail: { kind } },
    }),
  }).reference;
}

interface SearchedState {
  readonly state: WorkflowState;
  readonly context: ToolContext;
  readonly instance: Upstream;
  readonly releases: ReleaseSearchResult["releases"];
}

/**
 * Runs one Sonarr episode search and returns everything it produced, which is
 * the starting point for every grab below: a grab can only name a reference a
 * search actually minted.
 */
async function searched(options: UpstreamOptions & { state?: WorkflowState } = {}) {
  const state = options.state ?? createWorkflowState();
  const instance = upstream(options);
  const context = contextFor(instance, state);
  const result = await call(searchTool, context, {
    target: "sonarr_episode",
    episode: mintMedia(state, "sonarr", "episode", "42"),
  });
  const searchedState: SearchedState = {
    state,
    context,
    instance,
    releases: searchDataFor(result, "sonarr").releases,
  };
  return searchedState;
}

function grabDataFor(result: ToolResult<unknown>, application: ApplicationId) {
  const outcome = outcomeFor(result, application);
  return outcome.data as ReleaseGrabResultData | undefined;
}

describe("the stand-in instance itself", () => {
  const url = (application: ApplicationId, route: string): string =>
    `https://${application}.example.invalid${describeApplication(application).apiBasePath}/${route}`;

  it("accepts a grab only on the route that application resolves one on", async () => {
    const instance = upstream();
    const grab = JSON.stringify({ guid: "example-guid" });

    // The grab tests assert that a release was grabbed by looking at what was
    // posted, so the stub has to be the thing that refuses the wrong post.
    expect(
      (await instance.fetch(url("sonarr", "release"), { method: "POST", body: grab })).status,
    ).toBe(200);
    expect(
      (await instance.fetch(url("sonarr", "search"), { method: "POST", body: grab })).status,
    ).toBe(404);
    expect(
      (await instance.fetch(url("prowlarr", "release"), { method: "POST", body: grab })).status,
    ).toBe(404);
    expect((await instance.fetch(url("sonarr", "release"), { method: "PUT" })).status).toBe(405);
  });

  it("serves each application only its own recorded routes", async () => {
    const instance = upstream();

    expect((await instance.fetch(url("prowlarr", "search"), { method: "GET" })).status).toBe(200);
    expect((await instance.fetch(url("sonarr", "search"), { method: "GET" })).status).toBe(404);
  });
});

describe("arr_release_search results", () => {
  it("publishes every release behind an opaque reference and never its cache identity", async () => {
    const { releases, instance } = await searched();
    const fixture = searchBodies.get("sonarr/release") as readonly Record<string, unknown>[];

    expect(releases).toHaveLength(fixture.length);
    for (const release of releases) {
      expect(release.reference).toMatch(/^rel_[A-Za-z0-9_-]{30}$/u);
      expect(release.application).toBe("sonarr");
    }
    // Every reference is distinct, so two releases can never be grabbed as one.
    expect(new Set(releases.map((release) => release.reference)).size).toBe(releases.length);

    // The upstream cache identity is what the reference replaces, so none of it
    // may appear anywhere in the published payload.
    const serialized = JSON.stringify(releases);
    for (const record of fixture) {
      expect(serialized).not.toContain(String(record.guid));
    }
    // The references, whose shape is checked above, are left out here: their
    // random body can spell a short word by coincidence.
    const described = JSON.stringify(releases.map(({ reference, ...rest }) => rest));
    for (const forbidden of ["guid", "downloadUrl", "magnetUrl", "infoUrl"]) {
      expect(described).not.toContain(forbidden);
    }

    // The search itself is a read: nothing was posted to the instance.
    expect(instance.requests.every((request) => request.method === "GET")).toBe(true);
    expect(instance.requests.map((request) => request.route)).toContain("release");
  });

  it("reports Prowlarr per-indexer completeness through the published result", async () => {
    const instance = upstream();
    const result = await call(searchTool, contextFor(instance), {
      target: "prowlarr_aggregate",
      term: "example series",
    });

    const data = searchDataFor(result, "prowlarr");
    expect(data.target).toBe("prowlarr_aggregate");
    expect(data.completeness?.indexers.length).toBeGreaterThan(0);
    for (const release of data.releases) {
      expect(release.reference).toMatch(/^rel_/u);
    }
  });

  it("refuses a media reference that names the wrong kind of record", async () => {
    const state = createWorkflowState();
    const instance = upstream();
    const result = await call(searchTool, contextFor(instance, state), {
      target: "sonarr_episode",
      episode: mintMedia(state, "sonarr", "series", "12"),
    });

    expect(outcomeFor(result, "sonarr").error?.code).toBe("invalid_input");
    expect(instance.requests.some((request) => request.route === "release")).toBe(false);
  });

  it("tells two releases apart by their own titles where both are withheld", async () => {
    const [recorded] = searchBodies.get("sonarr/release") as readonly Record<string, unknown>[];
    const state = createWorkflowState();
    /** Searches one release under a title, and reads what its reference stands for. */
    const fingerprintOf = async (title: string) => {
      const { releases } = await searched({
        state,
        read: ({ route }) =>
          route === "release" ? jsonResponse([{ ...recorded, title }]) : undefined,
      });
      const [release] = releases;
      expect(release?.title).toBe(withheldTextMarker);
      const resolution = state.references.resolve(release?.reference ?? "", "release");
      if (!resolution.ok || resolution.entry.payload.kind !== "domain") {
        throw new Error("Expected the release's reference to resolve");
      }
      return resolution.entry.payload.snapshot.fingerprint;
    };

    const first = await fingerprintOf(`Example One ${testApiKeys.sonarr}`);
    expect(await fingerprintOf(`Example One ${testApiKeys.sonarr}`)).toBe(first);
    expect(await fingerprintOf(`Example Two ${testApiKeys.sonarr}`)).not.toBe(first);
  });

  it("keeps a planted upstream secret out of every result, reference, and receipt", async () => {
    const secret = "canary-tracker-passkey-9f3d21ab";
    const fixture = searchBodies.get("sonarr/release") as readonly Record<string, unknown>[];
    // The secret is planted in exactly the places an instance could carry one:
    // a protected link, a cache key, and the one free-form sentence an
    // application composes for itself.
    const poisoned = fixture.map((record) => ({
      ...record,
      downloadUrl: `https://tracker.example.invalid/dl?passkey=${secret}`,
      magnetUrl: `magnet:?xt=urn:btih:${secret}`,
      rejections: [{ reason: `Release blocked by passkey=${secret}`, type: "permanent" }],
    }));

    const state = createWorkflowState();
    // Served through the same guarded instance the other tests use, so the
    // secret is planted in the recorded route's answer rather than in a stub
    // that would have answered any route at all.
    const instance = upstream({
      read: (request) => (request.route === "release" ? jsonResponse(poisoned) : undefined),
      grab: () => jsonResponse(poisoned[0]),
    });
    const context = contextFor(instance, state);

    const search = await call(searchTool, context, {
      target: "sonarr_episode",
      episode: mintMedia(state, "sonarr", "episode", "42"),
    });
    const releases = searchDataFor(search, "sonarr").releases;
    expect(JSON.stringify(search)).not.toContain(secret);
    for (const release of releases) {
      expect(release.reference).not.toContain(secret);
    }

    const grab = await call(grabTool, context, {
      mode: "apply",
      releases: [releases[0]?.reference],
    });
    expect(JSON.stringify(grab)).not.toContain(secret);
  });
});

describe("arr_release_grab", () => {
  it("grabs only through a reference a search minted, sending the cache identity", async () => {
    const { context, instance, releases } = await searched();
    const reference = releases[0]?.reference;
    const fixture = searchBodies.get("sonarr/release") as readonly Record<string, unknown>[];

    const result = await call(grabTool, context, { mode: "apply", releases: [reference] });

    expect(result.status).toBe("ok");
    expect(grabDataFor(result, "sonarr")).toEqual({
      stage: "applied",
      requested: 1,
      accepted: 1,
      releases: [
        {
          reference,
          application: "sonarr",
          title: fixture[0]?.title,
          indexer: { id: fixture[0]?.indexerId, name: fixture[0]?.indexer },
          protocol: fixture[0]?.protocol,
          outcome: "accepted",
        },
      ],
    });
    expect(result.mutation?.receipt?.state).toBe("succeeded");

    const posted = instance.requests.filter((request) => request.method === "POST");
    expect(posted).toHaveLength(1);
    expect(posted[0]?.route).toBe("release");
    expect(posted[0]?.body).toEqual({ guid: fixture[0]?.guid, indexerId: fixture[0]?.indexerId });
  });

  it("returns stale_reference with its remediation once a reference has expired", async () => {
    const clock = createManualClock(Date.now());
    const state = createWorkflowState({ clock });
    const { context, instance, releases } = await searched({ state });

    clock.advance(referenceLifetimes.release + 1);
    const before = instance.requests.length;
    const result = await call(grabTool, context, {
      mode: "apply",
      releases: [releases[0]?.reference],
    });

    const error = result.errors[0];
    expect(result.status).toBe("error");
    expect(error?.code).toBe("stale_reference");
    expect(error?.recoverable).toBe(true);
    expect(error?.remediation).toContain("Repeat the query");
    expect(error?.message).toContain("expired");
    // Refused before anything reached the instance, and before a receipt exists.
    expect(instance.requests).toHaveLength(before);
    expect(result.mutation?.receipt).toBeUndefined();
  });

  it("rejects a release reference this server never issued", async () => {
    const instance = upstream();
    const result = await call(grabTool, contextFor(instance), {
      mode: "apply",
      releases: [sampleReferences.release],
    });

    expect(result.errors[0]?.code).toBe("stale_reference");
    expect(instance.requests).toEqual([]);
  });

  it("refuses a release reference that does not stand for a search result", async () => {
    const state = createWorkflowState();
    const instance = upstream();
    const foreign = state.references.mint({
      kind: "release",
      applications: ["sonarr"],
      payload: () => ({
        kind: "domain",
        snapshot: { upstreamId: "12", fingerprint: "x", detail: { kind: "queue" } },
      }),
    }).reference;

    const result = await call(grabTool, contextFor(instance, state), {
      mode: "apply",
      releases: [foreign],
    });

    expect(outcomeFor(result, "sonarr").error?.code).toBe("invalid_input");
    expect(instance.requests.some((request) => request.method === "POST")).toBe(false);
  });

  it("discloses the effects in plan mode and sends nothing until the plan is applied", async () => {
    const { context, instance, releases } = await searched();
    const reference = releases[0]?.reference;

    const planned = await call(grabTool, context, { mode: "plan", releases: [reference] });
    expect(planned.status).toBe("ok");
    expect(grabDataFor(planned, "sonarr")).toMatchObject({ stage: "planned" });
    expect(planned.mutation?.requestedEffects).toHaveLength(1);
    expect(planned.mutation?.requestedEffects[0]?.severity).toBe("consequential");
    expect(planned.mutation?.readSet?.length).toBeGreaterThan(0);
    const plan = planned.mutation?.plan;
    expect(plan).toMatch(/^pln_/u);
    expect(instance.requests.some((request) => request.method === "POST")).toBe(false);

    const applied = await call(grabTool, context, { mode: "apply", plan });
    expect(applied.status).toBe("ok");
    expect(grabDataFor(applied, "sonarr")).toMatchObject({ stage: "applied", accepted: 1 });
    expect(instance.requests.filter((request) => request.method === "POST")).toHaveLength(1);
  });

  it("refuses a grab plan whose window has passed rather than grabbing on it", async () => {
    const clock = createManualClock(Date.now());
    const state = createWorkflowState({ clock });
    const { context, instance, releases } = await searched({ state });

    const planned = await call(grabTool, context, {
      mode: "plan",
      releases: [releases[0]?.reference],
    });
    clock.advance(referenceLifetimes.release + 1);

    const applied = await call(grabTool, context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });

    // A grab plan and the releases it names run out together — both kinds hold
    // the same lifetime, and neither may outlive the instance's own cache — so
    // the plan itself is what no longer resolves, and the caller is told to
    // plan again rather than being handed a grab this server cannot send.
    expect(referenceLifetimes.plan).toBe(referenceLifetimes.release);
    expect(applied.status).toBe("error");
    expect(applied.errors[0]?.code).toBe("stale_plan");
    expect(applied.errors[0]?.remediation).toContain("Create a new plan");
    expect(instance.requests.some((request) => request.method === "POST")).toBe(false);
  });

  it("stops grabbing the moment a selected reference runs out mid-call", async () => {
    const clock = createManualClock(Date.now());
    const state = createWorkflowState({ clock });
    // The first grab to reach the instance takes the whole window with it, so
    // every release still queued behind it is out of time by the time its own
    // request would go out. Resolving the references once up front would send
    // them anyway; each one is re-checked against the clock instead.
    const { context, instance, releases } = await searched({
      state,
      grab: () => {
        clock.advance(referenceLifetimes.release + 1);
        return jsonResponse({});
      },
    });
    expect(releases.length).toBeGreaterThan(2);

    const before = instance.requests.filter((request) => request.method === "POST").length;
    const result = await call(grabTool, context, {
      mode: "apply",
      releases: releases.map((release) => release.reference),
    });

    const posted = instance.requests.filter((request) => request.method === "POST").length - before;
    expect(posted).toBe(1);
    expect(result.status).toBe("partial");
    const items = outcomeFor(result, "sonarr").items ?? [];
    expect(items[0]?.status).toBe("ok");
    for (const item of items.slice(1)) {
      expect(item.status).toBe("error");
      expect(item.error?.code).toBe("stale_reference");
    }
  });

  it("returns the existing receipt when the same grab is repeated", async () => {
    const { context, instance, releases } = await searched();
    const args = { mode: "apply", releases: [releases[0]?.reference] };

    const first = await call(grabTool, context, args);
    const second = await call(grabTool, context, args);

    expect(second.mutation?.receipt).toEqual(first.mutation?.receipt);
    expect(outcomeFor(second, "sonarr").warnings.join(" ")).toContain(
      "already settled as succeeded",
    );
    expect(instance.requests.filter((request) => request.method === "POST")).toHaveLength(1);
  });

  it("grabs the refused release alone once a new call names only that one", async () => {
    const fixture = searchBodies.get("sonarr/release") as readonly Record<string, unknown>[];
    const [acceptedGuid, limitedGuid] = fixture.map((release) => String(release.guid));
    const answered: [guid: string, status: number][] = [];
    let limited = true;
    const { context, releases } = await searched({
      grab: (request) => {
        const { guid } = request.body as { guid: string };
        const status = limited && guid === limitedGuid ? 429 : 200;
        answered.push([guid, status]);
        return jsonResponse({}, status);
      },
    });
    const selected = releases.slice(0, 2).map((release) => release.reference);

    const result = await call(grabTool, context, { mode: "apply", releases: selected });

    expect(answered.splice(0)).toEqual([
      [acceptedGuid, 200],
      [limitedGuid, 429],
    ]);
    expect(outcomeFor(result, "sonarr").items?.map((item) => item.error?.code)).toEqual([
      undefined,
      "rate_limit",
    ]);
    expect(result.mutation?.receipt?.state).toBe("succeeded");
    expect(result.errors).toEqual([
      expect.objectContaining({
        code: "partial_failure",
        recoverable: true,
        remediation:
          "Follow the remediation of each failed application or item. If that means calling again, name only what failed.",
      }),
    ]);

    limited = false;
    const repeated = await call(grabTool, context, { mode: "apply", releases: [selected[1]] });

    expect(answered).toEqual([[limitedGuid, 200]]);
    expect(outcomeFor(repeated, "sonarr").items).toEqual([
      { reference: selected[1], status: "ok", warnings: [] },
    ]);
    expect(repeated.mutation?.receipt?.state).toBe("succeeded");
  });

  it("reports each release's own outcome when only some are accepted", async () => {
    const fixture = searchBodies.get("sonarr/release") as readonly Record<string, unknown>[];
    const refused = String(fixture[1]?.guid);
    const { context, releases } = await searched({
      grab: (request) =>
        (request.body as { guid: string }).guid === refused
          ? jsonResponse({ message: "canary-upstream-detail" }, 400)
          : jsonResponse({}),
    });

    const selected = releases.slice(0, 2).map((release) => release.reference);
    const result = await call(grabTool, context, { mode: "apply", releases: selected });

    expect(result.status).toBe("partial");
    expect(result.errors.some((error) => error.code === "partial_failure")).toBe(true);
    const items = outcomeFor(result, "sonarr").items ?? [];
    expect(items.map((item) => [item.reference, item.status])).toEqual([
      [selected[0], "ok"],
      [selected[1], "error"],
    ]);
    expect(items[1]?.error?.code).toBe("upstream_rejection");
    expect(JSON.stringify(result)).not.toContain("canary");
    expect(grabDataFor(result, "sonarr")).toMatchObject({ requested: 2, accepted: 1 });
  });

  it("fails the call when nothing was accepted, keeping every release's reason", async () => {
    const { context, releases } = await searched({
      grab: () => jsonResponse({ message: "no" }, 400),
    });
    const selected = releases.slice(0, 2).map((release) => release.reference);

    const result = await call(grabTool, context, { mode: "apply", releases: selected });

    expect(result.status).toBe("error");
    // Every release failed the same way, so that code and its remedy survive
    // rather than being flattened into a generic partial failure.
    expect(outcomeFor(result, "sonarr").error?.code).toBe("upstream_rejection");
    expect((outcomeFor(result, "sonarr").items ?? []).map((item) => item.status)).toEqual([
      "error",
      "error",
    ]);
    // Upstream refused it, so the receipt stays retryable rather than claiming
    // a mutation this server knows did not happen.
    expect(result.mutation?.receipt?.state).toBe("failed");
  });

  describe("when an answer is lost", () => {
    const answers = {
      accepted: () => jsonResponse({}),
      refused: () => jsonResponse({ message: "no" }, 400),
      expired: () => jsonResponse({ message: "gone" }, 404),
      lost: () => {
        throw new Error("socket hang up");
      },
    } as const;

    /**
     * Grabs one release per answer, in order, then repeats the same call. Each
     * answer has to reach the release it is meant for, and no other is sent.
     */
    async function grabWith(...outcomes: readonly (keyof typeof answers)[]) {
      const fixture = searchBodies.get("sonarr/release") as readonly { guid: string }[];
      const intended = outcomes.map((answer, index) => [fixture[index]?.guid, answer]);
      const answered: [guid: string, answer: string][] = [];
      const { context, releases } = await searched({
        grab: (request) => {
          const { guid } = request.body as { guid: string };
          const answer = outcomes[fixture.findIndex((release) => release.guid === guid)];
          answered.push([guid, answer ?? "unexpected"]);
          return answer === undefined ? jsonResponse({}, 500) : answers[answer]();
        },
      });
      const args = {
        mode: "apply",
        releases: releases.slice(0, outcomes.length).map((release) => release.reference),
      };
      const result = await call(grabTool, context, args);
      expect(answered.splice(0)).toEqual(intended);
      const repeated = await call(grabTool, context, args);
      return { result, repeated, intended, answeredAgain: answered };
    }

    const codes = {
      accepted: undefined,
      refused: "upstream_rejection",
      expired: "stale_reference",
      lost: "unavailable_application",
    } as const;
    const checkFirst =
      "Check the application's history and the download client for this release before grabbing it again. While this server runs, repeating this call sends nothing. To grab it again on purpose, repeat the release search and use the new reference.";

    it.each([
      [["accepted", "lost"]],
      [["lost", "accepted"]],
      [["accepted", "lost", "refused"]],
      [["lost", "refused"]],
      [["refused", "lost"]],
      [["lost", "lost"]],
      [["lost"]],
    ] as const)("keeps the outcome of %j unknown and sends nothing again", async (outcomes) => {
      const { result, repeated, answeredAgain } = await grabWith(...outcomes);

      const outcome = outcomeFor(result, "sonarr");
      const items = outcome.items ?? [];
      expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(items.map((item) => item.status)).toEqual(
        outcomes.map((answer) => (answer === "accepted" ? "ok" : "error")),
      );
      for (const [index, answer] of outcomes.entries()) {
        const item = items[index];
        expect(item?.warnings).toEqual(
          answer === "lost" ? [expect.stringContaining("may have been grabbed")] : [],
        );
        expect(item?.error?.code).toBe(codes[answer]);
        // Only a lost grab carries the advice to check before repeating it.
        expect(item?.error?.remediation.includes("before grabbing it again") ?? false).toBe(
          answer === "lost",
        );
      }
      expect(outcome.error).toMatchObject({
        code: "unavailable_application",
        remediation: checkFirst,
      });
      expect(outcome.error).toEqual(items[outcomes.indexOf("lost")]?.error);
      // The published data can only say accepted or failed.
      expect(outcome.data).toBeUndefined();

      expect(outcomeFor(repeated, "sonarr").items).toEqual(items);
      expect(repeated.mutation?.receipt).toEqual(result.mutation?.receipt);
      expect(answeredAgain).toEqual([]);
    });

    it("names only places every application has to check, Prowlarr included", async () => {
      const context = contextFor(upstream({ grab: answers.lost }));
      const search = await call(searchTool, context, {
        target: "prowlarr_aggregate",
        term: "example series",
      });
      const [release] = searchDataFor(search, "prowlarr").releases;

      const result = await call(grabTool, context, {
        mode: "apply",
        releases: [release?.reference],
      });

      const { error } = outcomeFor(result, "prowlarr");
      expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(error).toMatchObject({ code: "unavailable_application", remediation: checkFirst });
      expect(error?.remediation).toContain("history and the download client");
      // Prowlarr has no queue.
      expect(error?.remediation).not.toContain("queue");
    });

    it("says no release was accepted when each was refused for its own reason", async () => {
      const { result, intended, answeredAgain } = await grabWith("refused", "expired");

      const { status, error, items } = outcomeFor(result, "sonarr");
      expect(status).toBe("error");
      expect(error?.code).toBe("partial_failure");
      expect(error?.message).toContain("no release was accepted");
      expect(error?.recoverable).toBe(true);
      expect(items?.map((item) => item.error?.code)).toEqual([
        "upstream_rejection",
        "stale_reference",
      ]);
      expect(result.mutation?.requestedEffects).toEqual([]);
      // Neither had an effect, so the same call again sends both again.
      expect(result.mutation?.receipt?.state).toBe("failed");
      expect(answeredAgain).toEqual(intended);
    });

    it("still succeeds when the others were refused", async () => {
      const { result } = await grabWith("accepted", "refused");

      expect(result.mutation?.receipt?.state).toBe("succeeded");
      expect(grabDataFor(result, "sonarr")).toMatchObject({
        accepted: 1,
        releases: [{ outcome: "accepted" }, { outcome: "failed" }],
      });
      expect(outcomeFor(result, "sonarr").items?.[1]?.warnings).toEqual([]);
    });

    it.each([
      ["accepted", "refused", "lost"],
      ["expired", "lost", "accepted"],
    ] as const)("lists the effects of what %s, %s and %s may have grabbed", async (...outcomes) => {
      const titles = (searchBodies.get("sonarr/release") as readonly { title: string }[]).map(
        (release) => release.title,
      );

      const { result } = await grabWith(...outcomes);

      expect(outcomeFor(result, "sonarr").items?.map((item) => item.error?.code)).toEqual(
        outcomes.map((answer) => codes[answer]),
      );
      expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(result.mutation?.requestedEffects.map((effect) => effect.summary)).toEqual(
        outcomes.flatMap((answer, index) =>
          answer === "accepted" || answer === "lost"
            ? [`send ${titles[index]} to the download client`]
            : [],
        ),
      );
    });
  });

  it("reports an unreachable application rather than a grab it cannot have sent", async () => {
    const { context, releases } = await searched();
    const offline = contextFor(upstream({ unreachable: true }), context.state);

    const result = await call(grabTool, offline, {
      mode: "apply",
      releases: [releases[0]?.reference],
    });

    expect(outcomeFor(result, "sonarr").status).toBe("unavailable");
    expect(outcomeFor(result, "sonarr").error?.code).toBe("unavailable_application");
  });
});

describe("a release whose earlier grab lost its answer", () => {
  const accepted = () => jsonResponse({});
  const refused = () => jsonResponse({ message: "no" }, 400);
  const lost = () => {
    throw new Error("socket hang up");
  };

  /** The search each application's releases come from. */
  const searches = {
    sonarr: (state: WorkflowState) => ({
      target: "sonarr_episode",
      episode: mintMedia(state, "sonarr", "episode", "42"),
    }),
    radarr: (state: WorkflowState) => ({
      target: "radarr_movie",
      movie: mintMedia(state, "radarr", "movie", "42"),
    }),
    lidarr: (state: WorkflowState) => ({
      target: "lidarr_album",
      album: mintMedia(state, "lidarr", "album", "42"),
    }),
    prowlarr: () => ({ target: "prowlarr_aggregate", term: "example series" }),
  } as const;

  /** One application whose answer to each release's grab the test sets as it goes. */
  function acquisitionOf(
    application: ApplicationId = "sonarr",
    state: WorkflowState = createWorkflowState(),
  ) {
    const answers = new Map<string, () => Response | Promise<Response>>();
    const posts: string[] = [];
    const instance = upstream({
      grab: (request) => {
        const { guid } = request.body as { guid: string };
        posts.push(guid);
        return (answers.get(guid) ?? accepted)();
      },
    });
    const context = contextFor(instance, state);
    /** The identifier a reference stands for, which a search never publishes. */
    const guidOf = (reference: string): string => {
      const resolution = state.references.resolve(reference, "release");
      if (!resolution.ok || resolution.entry.payload.kind !== "domain") {
        throw new Error("Expected the release's reference to resolve");
      }
      return resolution.entry.payload.snapshot.upstreamId;
    };
    const run = async (args: Record<string, unknown>) => {
      const result = await call(grabTool, context, args);
      return {
        result,
        /** Read only where the call reached the application. */
        get outcome() {
          return outcomeFor(result, application);
        },
      };
    };
    return {
      state,
      /** The identifiers posted since the last call of this. */
      sent: () => posts.splice(0),
      guidOf,
      answer: (reference: string, answer: () => Response | Promise<Response>) =>
        answers.set(guidOf(reference), answer),
      /** Leaves a release's grab without an answer until the test gives one. */
      pend: (reference: string, posted: () => void = () => undefined) => {
        let finish: (answer: () => Response) => void = () => undefined;
        const arrived = new Promise<void>((reached) => {
          answers.set(guidOf(reference), () => {
            posted();
            reached();
            return new Promise<() => Response>((resolve) => {
              finish = resolve;
            }).then((answer) => answer());
          });
        });
        return { arrived, finish: (answer: () => Response) => finish(answer) };
      },
      search: async () => {
        const result = await call(searchTool, context, searches[application](state));
        // The stand-in answers every Prowlarr indexer alike, so one release can
        // be listed more than once; each is taken once here.
        const references = new Map(
          searchDataFor(result, application).releases.map(({ reference }) => [
            guidOf(reference),
            reference,
          ]),
        );
        const all = [...references.values()];
        const [a = "", b = "", c = ""] = all;
        return { a, b, c, all, warnings: outcomeFor(result, application).warnings };
      },
      grab: (...releases: readonly string[]) => run({ mode: "apply", releases }),
      plan: (...releases: readonly string[]) => run({ mode: "plan", releases }),
      apply: (plan: string | undefined) => run({ mode: "apply", plan }),
    };
  }

  /** What every held-back release advises, whatever holds it. */
  const remediation =
    "Check the application's history and the download client for this release before grabbing it again. To grab it again on purpose, repeat the release search and use the new reference.";
  const lostEarlier = (application: ApplicationId) => ({
    code: "conflict",
    message: `${application}: the answer to an earlier grab of this release was lost, so it may already have been grabbed; nothing was sent for it`,
    remediation,
  });
  const unfinished = {
    code: "conflict",
    message: "sonarr: another grab of this release was still being sent; nothing was sent for it",
    remediation,
  };
  const duplicateOf = (used: string) => ({
    code: "conflict",
    message: `sonarr: this selection uses ${used} for this release; nothing was sent for this one`,
    remediation: `Go by the outcome of ${used}, which this call uses for the release, and do not also grab this one.`,
  });
  /** Lets every answer already given be read. */
  const answersRead = () => new Promise((resolve) => setImmediate(resolve));

  it.each(["sonarr", "radarr", "lidarr", "prowlarr"] as const)(
    "is not sent again by a call that names it alone, on %s",
    async (application) => {
      const { answer, grab, guidOf, search, sent } = acquisitionOf(application);
      const { a, b } = await search();
      answer(b, lost);
      const first = await grab(a, b);
      expect(first.result.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(sent()).toEqual([guidOf(a), guidOf(b)]);

      const second = await grab(b);

      expect(sent()).toEqual([]);
      expect(second.outcome.error).toMatchObject(lostEarlier(application));
      expect(second.outcome.items).toMatchObject([
        { reference: b, status: "error", warnings: [], error: lostEarlier(application) },
      ]);
      expect(second.result.mutation?.receipt?.state).toBe("failed");

      const repeated = await grab(a, b);
      expect(repeated.result.mutation?.receipt).toEqual(first.result.mutation?.receipt);
      expect(repeated.outcome.items).toEqual(first.outcome.items);
      expect(sent()).toEqual([]);
    },
  );

  it("is left out of a selection that overlaps, whose other releases are sent", async () => {
    const { answer, grab, guidOf, plan, search, sent } = acquisitionOf();
    const { a, b, c } = await search();
    answer(b, lost);
    await grab(a, b);
    sent();

    const { result, outcome } = await grab(b, c);

    expect(sent()).toEqual([guidOf(c)]);
    expect(result.status).toBe("partial");
    expect(outcome.items).toMatchObject([
      { reference: b, status: "error", error: lostEarlier("sonarr") },
      { reference: c, status: "ok" },
    ]);
    // Only what was sent is reported as requested.
    expect(result.mutation?.requestedEffects).toEqual(
      (await plan(c)).result.mutation?.requestedEffects,
    );
  });

  it("is refused through any reference older than the loss", async () => {
    const { answer, grab, search, sent } = acquisitionOf();
    const older = await search();
    const { b, warnings } = await search();
    expect(warnings).toEqual([]);
    answer(b, lost);
    await grab(b);
    sent();

    expect((await grab(older.b)).outcome.error).toMatchObject(lostEarlier("sonarr"));
    expect(sent()).toEqual([]);
  });

  it("fails a plan made before the loss as stale, and a new plan says why", async () => {
    const { answer, apply, grab, plan, search, sent } = acquisitionOf();
    const { a, b, c } = await search();
    const planned = await plan(b, c);
    expect(planned.result.mutation?.predictedEffects).toHaveLength(2);
    const other = await plan(c);
    answer(b, lost);
    await grab(a, b);
    sent();

    const { outcome } = await apply(planned.result.mutation?.plan);

    expect(outcome.error).toMatchObject({
      code: "stale_plan",
      message: expect.stringContaining("releases-held-back"),
    });
    expect(sent()).toEqual([]);
    const again = await plan(b, c);
    expect(JSON.stringify(again.result)).toContain(`release ${b} would not be sent`);
    // A plan that names no such release applies as ever.
    expect((await apply(other.result.mutation?.plan)).outcome.status).toBe("ok");
    // One made under the loss sends what it predicted.
    expect((await apply(again.result.mutation?.plan)).outcome.items).toMatchObject([
      { status: "error", error: lostEarlier("sonarr") },
      { status: "ok" },
    ]);
  });

  it("is answered from its receipt when the plan that lost it is applied again", async () => {
    const { answer, apply, plan, search, sent } = acquisitionOf();
    const { a, b } = await search();
    answer(b, lost);
    const { result } = await plan(a, b);
    const first = await apply(result.mutation?.plan);
    expect(sent()).toHaveLength(2);

    const repeated = await apply(result.mutation?.plan);

    expect(first.result.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(repeated.result.mutation?.receipt).toEqual(first.result.mutation?.receipt);
    expect(sent()).toEqual([]);
  });

  it.each(["directly", "by a plan"])(
    "is caught when another call loses it after a grab applied %s was checked",
    async (how) => {
      const { answer, apply, grab, guidOf, pend, plan, search, sent } = acquisitionOf("lidarr");
      const { all } = await search();
      // The last two wait for the answers of the first batch.
      const selection = all.slice(0, grabConcurrency + 2);
      const [first = "", late = "", last = ""] = [selection[0], ...selection.slice(-2)];
      const planned = await plan(...selection);
      const { arrived, finish } = pend(first);
      const running =
        how === "directly" ? grab(...selection) : apply(planned.result.mutation?.plan);
      await arrived;
      answer(late, lost);
      await grab(late);
      sent();

      finish(accepted);

      const items = (await running).outcome.items ?? [];
      expect(items.map((item) => item.status)).toEqual(
        selection.map((reference) => (reference === late ? "error" : "ok")),
      );
      expect(items.at(-2)?.error).toMatchObject(lostEarlier("lidarr"));
      expect(sent()).toEqual([guidOf(last)]);
    },
  );

  it("still says why it was held back when its reference runs out during the call", async () => {
    const clock = createManualClock(Date.now());
    const { answer, grab, guidOf, pend, search, sent } = acquisitionOf(
      "lidarr",
      createWorkflowState({ clock }),
    );
    const { all } = await search();
    const batch = all.slice(0, grabConcurrency);
    const held = all[grabConcurrency] ?? "";
    answer(held, lost);
    await grab(held);
    sent();
    const guids = batch.map(guidOf);
    const { arrived, finish } = pend(batch[0] ?? "");

    const running = grab(...batch, held);
    await arrived;
    clock.advance(referenceLifetimes.release + 1);
    finish(accepted);
    const { outcome } = await running;

    expect(outcome.items?.at(-1)).toMatchObject({
      reference: held,
      error: lostEarlier("lidarr"),
    });
    expect(sent()).toEqual(guids);
  });

  it("keeps to what was validated when its reference runs out before the call sends", async () => {
    const clock = createManualClock(Date.now());
    const state = createWorkflowState({ clock });
    const { answer, grab, guidOf, search, sent } = acquisitionOf("sonarr", state);
    const { b } = await search();
    answer(b, lost);
    await grab(b);
    sent();
    clock.advance(referenceLifetimes.release / 2);
    const { a } = await search();
    // The receipt is claimed after the validation and before the handler runs.
    const { begin } = state.applies;
    Object.assign(state.applies, {
      begin: (...args: Parameters<typeof begin>) => {
        clock.advance(referenceLifetimes.release / 2 + 1);
        return begin(...args);
      },
    });

    const { outcome } = await grab(b, a);

    expect(outcome.items).toMatchObject([
      { reference: b, status: "error", error: lostEarlier("sonarr") },
      { reference: a, status: "ok" },
    ]);
    expect(sent()).toEqual([guidOf(a)]);
  });

  it("is not predicted by a plan made after the loss, which warns", async () => {
    const { answer, grab, plan, search } = acquisitionOf();
    const { b, c } = await search();
    const before = await plan(b, c);
    answer(b, lost);
    await grab(b);

    const { result } = await plan(b, c);

    const requested = result.mutation?.requestedEffects ?? [];
    expect(requested).toHaveLength(2);
    expect(result.mutation?.predictedEffects).toEqual([requested[1]]);
    expect(JSON.stringify(result)).toContain(
      `release ${b} would not be sent: the answer to an earlier grab of this release was lost`,
    );
    expect(JSON.stringify(before.result)).not.toContain("would not be sent");
  });

  it("is grabbed on purpose through a new search, which warns about it", async () => {
    const { answer, grab, guidOf, search, sent } = acquisitionOf();
    const { b } = await search();
    answer(b, lost);
    await grab(b);
    sent();

    const again = await search();
    expect(again.warnings).toEqual([
      `the answer to an earlier grab of release ${again.b} was lost, so it may already have been grabbed; check the application's history and the download client before grabbing it`,
    ]);

    // Lost once more: the reference knew of the first loss only.
    expect((await grab(again.b)).result.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(sent()).toEqual([guidOf(b)]);
    expect((await grab(again.b, again.c)).outcome.items?.[0]?.error).toMatchObject(
      lostEarlier("sonarr"),
    );
    expect(sent()).toEqual([guidOf(again.c)]);

    const { b: third } = await search();
    answer(third, accepted);
    expect((await grab(third)).outcome.status).toBe("ok");
    expect(sent()).toEqual([guidOf(b)]);
  });

  it("does not hold back a release that was refused or accepted", async () => {
    const { answer, grab, guidOf, search, sent } = acquisitionOf();
    const { a, b, c } = await search();
    answer(b, refused);
    answer(c, lost);
    await grab(a, b, c);
    sent();

    answer(b, accepted);
    expect((await grab(b)).outcome.status).toBe("ok");
    expect((await grab(a)).outcome.status).toBe("ok");
    expect(sent()).toEqual([guidOf(b), guidOf(a)]);
  });

  it("does not hold back a release its call never sent", async () => {
    const clock = createManualClock(Date.now());
    const { answer, grab, guidOf, search, sent } = acquisitionOf(
      "sonarr",
      createWorkflowState({ clock }),
    );
    const { a, b } = await search();
    const guids = [guidOf(a), guidOf(b)];
    answer(a, () => {
      clock.advance(referenceLifetimes.release + 1);
      return lost();
    });
    const first = await grab(a, b);
    expect(first.outcome.items?.[1]?.error?.code).toBe("stale_reference");
    expect(sent()).toEqual([guids[0]]);

    const again = await search();
    expect(again.warnings).toHaveLength(1);
    expect((await grab(again.b)).outcome.status).toBe("ok");
    expect(sent()).toEqual([guids[1]]);
  });

  it("is not sent by a second call while the first is sending it, and is once that was refused", async () => {
    const { answer, apply, grab, guidOf, pend, plan, search, sent } = acquisitionOf();
    const { a, b, c } = await search();
    const { arrived, finish } = pend(b);
    const first = grab(a, b);
    await arrived;

    const planned = await plan(b);
    expect(planned.result.mutation?.predictedEffects).toEqual([]);
    expect(JSON.stringify(planned.result)).toContain(
      `release ${b} would not be sent: another grab of this release was still being sent`,
    );

    const second = await grab(b, c);
    expect(second.outcome.items).toMatchObject([
      { status: "error", error: unfinished },
      { status: "ok" },
    ]);
    // The refused call did not end the claim of the one still sending.
    expect((await grab(b)).outcome.error).toMatchObject(unfinished);
    expect(sent()).toEqual([guidOf(a), guidOf(b), guidOf(c)]);

    finish(refused);
    expect((await first).outcome.items?.[1]?.error?.code).toBe("upstream_rejection");
    // The plan said it would hold the release back, which no longer holds.
    const stale = await apply(planned.result.mutation?.plan);
    expect(stale.outcome.error?.code).toBe("stale_plan");
    expect(sent()).toEqual([]);
    answer(b, accepted);
    expect((await grab(b)).outcome.status).toBe("ok");
    expect(sent()).toEqual([guidOf(b)]);
  });

  it.each([
    ["refused", refused, "ok"],
    ["lost", lost, "error"],
  ] as const)(
    "settles once %s, while its call still waits for another",
    async (_case, ending, status) => {
      const { answer, grab, pend, search } = acquisitionOf();
      const { a, b } = await search();
      answer(a, ending);
      const { arrived, finish } = pend(b);
      const running = grab(a, b);
      await arrived;
      await answersRead();

      const again = await search();
      answer(a, accepted);
      const alone = await grab(a);
      expect(alone.outcome.status).toBe(status);
      if (ending === lost) {
        expect(alone.outcome.error).toMatchObject(lostEarlier("sonarr"));
        expect(again.warnings).toEqual([expect.stringContaining(again.a)]);
        expect((await grab(again.a)).outcome.status).toBe("ok");
      }

      finish(accepted);
      await running;
    },
  );

  it("is sent once by a selection that names it through two references", async () => {
    const { grab, guidOf, plan, search, sent } = acquisitionOf();
    const older = await search();
    const { b } = await search();

    const planned = await plan(older.b, b);
    expect(planned.result.mutation?.requestedEffects).toHaveLength(2);
    expect(planned.result.mutation?.predictedEffects).toHaveLength(1);
    expect(JSON.stringify(planned.result)).toContain(
      `release ${b} would not be sent: this selection uses ${older.b} for this release. ${duplicateOf(older.b).remediation}`,
    );

    const { result, outcome } = await grab(older.b, b);
    expect(sent()).toEqual([guidOf(b)]);
    expect(outcome.items).toMatchObject([
      { status: "ok" },
      { status: "error", error: duplicateOf(older.b) },
    ]);
    expect(result.mutation?.requestedEffects).toHaveLength(1);
  });

  it("names the reference used where an older one is held back too", async () => {
    const { answer, grab, guidOf, plan, search, sent } = acquisitionOf();
    const { b: oldest } = await search();
    answer(oldest, lost);
    await grab(oldest);
    sent();
    const { b: used } = await search();
    const { b: third } = await search();
    answer(used, accepted);

    const { result: planned } = await plan(oldest, used, third);
    expect(planned.applications[0]?.warnings).toContain(
      `release ${third} would not be sent: this selection uses ${used} for this release. ${duplicateOf(used).remediation}`,
    );
    const { result, outcome } = await grab(oldest, used, third);

    expect(sent()).toEqual([guidOf(used)]);
    expect(result.mutation?.receipt?.state).toBe("succeeded");
    expect(outcome.items).toMatchObject([
      { reference: oldest, status: "error", error: lostEarlier("sonarr") },
      { reference: used, status: "ok" },
      { reference: third, status: "error", error: duplicateOf(used) },
    ]);
    // The text alone tells which outcome counts, among several references.
    expect(summarizeToolResult("arr_release_grab", result)).toContain(
      `conflict [${third}] (${duplicateOf(used).remediation})`,
    );
  });

  it("is sent once from a new plan with every expired reference refreshed", async () => {
    const clock = createManualClock(Date.now());
    const { apply, guidOf, plan, search, sent } = acquisitionOf(
      "sonarr",
      createWorkflowState({ clock }),
    );
    const { a } = await search();
    clock.advance(1);
    const { b } = await search();
    const planned = (await plan(a, b)).result.mutation?.plan;
    clock.advance(referenceLifetimes.release - 1);
    const { result: expired } = await apply(planned);
    expect(expired.errors).toMatchObject([
      {
        code: "stale_reference",
        remediation: expect.stringContaining(
          "repeat all the queries that produced the plan's references",
        ),
      },
    ]);
    clock.advance(1);

    const { a: freshA } = await search();
    // Refreshing one of them is not enough.
    expect((await plan(freshA, b)).result.errors).toMatchObject([{ code: "stale_reference" }]);
    const { b: freshB } = await search();
    const renewed = (await plan(freshA, freshB)).result.mutation?.plan;
    const { result } = await apply(renewed);

    expect(result.mutation?.receipt?.state).toBe("succeeded");
    expect(sent()).toEqual([guidOf(freshA), guidOf(freshB)]);
  });

  it("is sent through the newer of two references where the older is held back", async () => {
    const { answer, grab, guidOf, plan, search, sent } = acquisitionOf();
    const older = await search();
    answer(older.b, lost);
    await grab(older.b);
    sent();
    const { b } = await search();
    answer(b, accepted);

    expect((await plan(older.b, b)).result.mutation?.predictedEffects).toHaveLength(1);
    const { outcome } = await grab(older.b, b);

    expect(sent()).toEqual([guidOf(b)]);
    expect(outcome.items).toMatchObject([
      { status: "error", error: lostEarlier("sonarr") },
      { status: "ok" },
    ]);
  });

  it("is not sent twice by one call however late the second reference comes", async () => {
    const { answer, grab, guidOf, search, sent } = acquisitionOf("lidarr");
    const older = await search();
    const { all } = await search();
    const [first = "", ...others] = all.slice(0, grabConcurrency);
    answer(first, refused);

    const { outcome } = await grab(first, ...others, older.a);

    expect(sent()).toEqual([first, ...others].map(guidOf));
    expect(outcome.items?.at(-1)?.error).toMatchObject({
      code: "conflict",
      message: expect.stringContaining(`uses ${first} for this release`),
    });
  });

  it("is not sent through the second reference where the first runs out, but is on its own", async () => {
    const clock = createManualClock(Date.now());
    const { answer, grab, guidOf, search, sent } = acquisitionOf(
      "lidarr",
      createWorkflowState({ clock }),
    );
    const older = await search();
    clock.advance(referenceLifetimes.release / 2);
    const { all } = await search();
    const batch = all.slice(0, grabConcurrency);
    const next = all[grabConcurrency] ?? "";
    answer(batch[0] ?? "", () => {
      clock.advance(referenceLifetimes.release / 2 + 1);
      return accepted();
    });

    const { outcome } = await grab(...batch, older.all[grabConcurrency] ?? "", next);

    expect(sent()).toEqual(batch.map(guidOf));
    expect(outcome.items?.slice(-2)).toMatchObject([
      { status: "error", error: { code: "stale_reference" } },
      { status: "error", error: { code: "conflict" } },
    ]);
    expect((await grab(next)).outcome.status).toBe("ok");
    expect(sent()).toEqual([guidOf(next)]);
  });

  it.each(["directly", "by a plan"])(
    "stays held for a whole call applied %s, even if the other grab ends first",
    async (how) => {
      const { apply, grab, guidOf, pend, plan, search, sent } = acquisitionOf("lidarr");
      const { all } = await search();
      const selection = all.slice(0, grabConcurrency + 1);
      const [first = "", last = ""] = [selection[0], selection.at(-1)];
      const other = pend(last);
      const otherGrab = grab(last);
      await other.arrived;
      const planned = await plan(...selection);
      expect(planned.result.mutation?.predictedEffects).toHaveLength(grabConcurrency);
      sent();

      // The last release waits for the first batch, and is free by its turn.
      const { arrived, finish } = pend(first);
      const running =
        how === "directly" ? grab(...selection) : apply(planned.result.mutation?.plan);
      await arrived;
      other.finish(refused);
      await otherGrab;
      finish(accepted);

      expect((await running).outcome.items?.at(-1)?.error?.message).toContain("still being sent");
      expect(sent()).toEqual(selection.slice(0, -1).map(guidOf));
    },
  );

  it("leaves the call open to a repeat where nothing was accepted", async () => {
    const { answer, grab, guidOf, pend, search, sent } = acquisitionOf();
    const { a, b } = await search();
    const { arrived, finish } = pend(a);
    const other = grab(a);
    await arrived;
    answer(b, refused);

    const { result, outcome } = await grab(a, b);

    expect(outcome.status).toBe("error");
    expect(outcome.error?.code).toBe("partial_failure");
    expect(outcome.items?.map((item) => item.error?.code)).toEqual([
      "conflict",
      "upstream_rejection",
    ]);
    expect(result.mutation?.requestedEffects).toEqual([]);
    expect(result.mutation?.receipt?.state).toBe("failed");

    finish(refused);
    await other;
    answer(a, accepted);
    answer(b, accepted);
    sent();
    expect((await grab(a, b)).outcome.status).toBe("ok");
    expect(sent()).toEqual([guidOf(a), guidOf(b)]);
  });

  it("has its advice in the summary of a call that holds another back too", async () => {
    const { answer, grab, pend, search } = acquisitionOf();
    const { a, b } = await search();
    answer(b, lost);
    await grab(b);
    const { arrived, finish } = pend(a);
    const other = grab(a);
    await arrived;

    const { result, outcome } = await grab(a, b);

    expect(outcome.items).toMatchObject([{ error: unfinished }, { error: lostEarlier("sonarr") }]);
    expect(summarizeToolResult("arr_release_grab", result)).toContain(remediation);
    finish(accepted);
    await other;
  });

  it.each(["plan", "apply"] as const)("needs the state its %s was checked in", async (mode) => {
    const { search, sent, state } = acquisitionOf();
    const { b } = await search();

    const outcome = await releaseGrabHandler({
      application: "sonarr",
      mode,
      input: { mode, releases: [b] },
      state,
    } as OperationInvocation);

    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "conflict", message: expect.stringContaining("was not validated") },
    });
    expect(sent()).toEqual([]);
  });

  it("stays claimed until its own answer when its call breaks off", async () => {
    const { grab, pend, search, state } = acquisitionOf();
    const { a, b } = await search();
    const { resolve } = state.references;
    const { finish } = pend(a, () => {
      Object.assign(state.references, {
        resolve: () => {
          throw new Error("made-up failure");
        },
      });
    });
    await expect(grab(a, b)).rejects.toThrow("made-up failure");
    Object.assign(state.references, { resolve });

    expect((await grab(a)).outcome.error).toMatchObject(unfinished);
    expect((await grab(b)).outcome.status).toBe("ok");

    finish(accepted);
    await answersRead();
    // Accepted, so it is neither claimed nor counted as lost.
    expect((await search()).warnings).toEqual([]);
  });
});

describe("release reference binding", () => {
  it("expires well inside the upstream search cache it stands for", () => {
    expect(referenceLifetimes.release).toBeLessThan(upstreamSearchCacheMs);
  });
});
