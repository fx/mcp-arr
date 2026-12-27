import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FetchLike } from "../src/http/client.js";
import { createWorkflowState } from "../src/state/workflow.js";
import { findToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import { toolErrorPolicy } from "../src/tools/errors.js";
import type { ToolName } from "../src/tools/names.js";
import { watchFailures } from "./support/injected-failures.js";
import {
  type FixtureInstance,
  instanceEnvironment,
  startFixtureInstance,
} from "./support/instance-server.js";
import { fixtureBody } from "./support/library.js";
import { type ActivityInstances, createActivityInstances } from "./support/media-activity.js";
import {
  allApplicationsEnvironment,
  createTestToolContext,
  jsonResponse,
} from "./support/tool-context.js";

/**
 * A 404 to a request whose route names no record.
 *
 * No reference the caller holds can be behind it, so no query it could repeat
 * helps: the error is an unexpected response and not recoverable. A 404 on the
 * route of a record a reference named stays a stale reference.
 */

const routeMissing = {
  code: "unexpected_response",
  recoverable: false,
  remediation: toolErrorPolicy("unexpected_response").remediation,
};
const recordGone = {
  code: "stale_reference",
  recoverable: true,
  remediation: toolErrorPolicy("stale_reference").remediation,
};

type Application = "sonarr" | "radarr" | "prowlarr";

let instances: ActivityInstances;
let context: ToolContext;
/** Answers a request with a 404 as often as `times` says, and must do so. */
let miss: (application: Application, method: string, route: string, times?: number) => void;

beforeEach(async () => {
  instances = await createActivityInstances();
  context = createTestToolContext({
    environment: { ...allApplicationsEnvironment },
    fetch: instances.fetch,
    state: createWorkflowState(),
  });
  const watch = watchFailures();
  miss = (application, method, route, times = 1) => {
    const served = watch(`${method} ${application}/${route} 404`, { times });
    let left = times;
    instances.intercept((request) => {
      if (
        left === 0 ||
        request.application !== application ||
        request.method !== method ||
        request.route !== route
      ) {
        return undefined;
      }
      left -= 1;
      served();
      return jsonResponse({ message: "NotFound" }, 404);
    });
  };
});

async function call(tool: ToolName, args: Record<string, unknown>, on = context) {
  const definition = findToolDefinition(tool);
  if (definition === undefined) {
    throw new Error(`No tool ${tool}`);
  }
  const result = await definition.handle(on, definition.inputSchema.parse(args));
  expect(definition.outputSchema.safeParse(result).success).toBe(true);
  const [outcome] = result.applications;
  if (outcome === undefined || result.applications.length !== 1) {
    throw new Error("Expected exactly one outcome");
  }
  return { outcome, receipt: result.mutation?.receipt };
}

/** The reference a query publishes for one record. */
async function referenceOf(
  tool: "arr_library_query" | "arr_activity_query",
  application: string,
  args: Record<string, unknown>,
  id?: number,
  on = context,
): Promise<string> {
  const { outcome } = await call(tool, { ...args, applications: [application] }, on);
  const items =
    (outcome.data as { items?: readonly { id?: string; reference: string }[] } | undefined)
      ?.items ?? [];
  const item = id === undefined ? items[0] : items.find((entry) => entry.id === String(id));
  if (item === undefined) {
    throw new Error(`No reference published for ${JSON.stringify(args)}`);
  }
  return item.reference;
}

const seriesReference = () => referenceOf("arr_library_query", "sonarr", { view: "series" }, 12);
const movieReference = () => referenceOf("arr_library_query", "radarr", { view: "movies" }, 8);

describe("a read whose route names no record", () => {
  it.each([
    ["arr_library_query", "sonarr", { view: "series" }, "system/status"],
    ["arr_library_query", "sonarr", { view: "series" }, "series"],
    ["arr_library_query", "radarr", { view: "movies" }, "movie"],
    ["arr_library_query", "radarr", { view: "missing_movies" }, "wanted/missing"],
    ["arr_library_query", "radarr", { view: "lookup", term: "Example Movie" }, "movie/lookup"],
    ["arr_activity_query", "sonarr", { view: "queue" }, "queue"],
    ["arr_activity_query", "sonarr", { view: "commands" }, "command"],
    ["arr_activity_query", "radarr", { view: "history" }, "history"],
    ["arr_activity_query", "radarr", { view: "disk_space" }, "diskspace"],
    ["arr_activity_query", "prowlarr", { view: "indexer_status" }, "indexerstatus"],
  ] as const)("%s: %s %j", async (tool, application, args, route) => {
    miss(application, "GET", route);
    const { outcome } = await call(tool, { ...args, applications: [application] });
    expect(outcome.error).toMatchObject(routeMissing);
  });

  it("the indexers of a Prowlarr release search", async () => {
    miss("prowlarr", "GET", "indexer");
    const { outcome } = await call("arr_release_search", {
      target: "prowlarr_aggregate",
      term: "Example Movie",
    });
    expect(outcome.error).toMatchObject(routeMissing);
  });

  it("the quality definitions a file change needs", async () => {
    const file = await referenceOf("arr_library_query", "radarr", {
      view: "movie_files",
      movie: await movieReference(),
    });
    const collected = instances.state("radarr").files;
    instances.intercept(({ application, method, route }) => {
      const id = /^moviefile\/(\d+)$/u.exec(route)?.[1];
      return application === "radarr" && method === "GET" && id !== undefined
        ? jsonResponse(collected.find((record) => record.id === Number(id)))
        : undefined;
    });
    miss("radarr", "GET", "qualitydefinition");

    const { outcome, receipt } = await call("arr_library_change", {
      intent: "update_file_metadata",
      mode: "apply",
      files: [file],
      changes: { quality: "Bluray-1080p" },
    });

    expect(outcome.error).toMatchObject(routeMissing);
    expect(receipt).toBeUndefined();
    expect(instances.mutations()).toEqual([]);
  });

  it("the blocklist a removal is checked against", async () => {
    const page = await fixtureBody<{ records: readonly unknown[] }>("sonarr", "blocklist");
    let listed = true;
    instances.intercept(({ route }) =>
      listed && route === "blocklist" ? jsonResponse(page) : undefined,
    );
    const record = await referenceOf("arr_activity_query", "sonarr", { view: "blocklist" });
    listed = false;
    miss("sonarr", "GET", "blocklist");

    const { outcome, receipt } = await call("arr_activity_change", {
      intent: "remove_blocklist_record",
      mode: "apply",
      records: [record],
    });

    expect(outcome.items?.[0]?.error).toMatchObject(routeMissing);
    expect(receipt?.state).toBe("failed");
    expect(instances.mutations()).toEqual([]);
  });
});

describe("the reads of a queue resolution", () => {
  const started: FixtureInstance[] = [];
  afterEach(async () => {
    await Promise.all(started.splice(0).map((running) => running.close()));
  });

  /** Answers the request after `skipped` others to one route with a 404. */
  async function resolveOnLidarr(missing: string, skipped: number) {
    const lidarr = await startFixtureInstance("lidarr");
    started.push(lidarr);
    let armed = false;
    let seen = 0;
    const served = watchFailures()(`GET lidarr/${missing} 404`);
    const fetch: FetchLike = (input, init) => {
      if (armed && new URL(input).pathname.endsWith(`/api/v1/${missing}`)) {
        seen += 1;
        if (seen > skipped) {
          served();
          return Promise.resolve(jsonResponse({ message: "NotFound" }, 404));
        }
      }
      return globalThis.fetch(input, init);
    };
    const on = createTestToolContext({ environment: instanceEnvironment([lidarr]), fetch });
    const reference = await referenceOf(
      "arr_activity_query",
      "lidarr",
      { view: "queue" },
      1911632034,
      on,
    );
    armed = true;
    const answer = await call(
      "arr_queue_resolve",
      { intent: "ignore_tracking", mode: "apply", items: [reference] },
      on,
    );
    expect(lidarr.queueResolutions).toEqual([]);
    return answer;
  }

  it.each([
    ["its own check of the instance", "system/status", 1],
    ["the whole queue", "queue", 0],
  ])("%s", async (_case, route, skipped) => {
    const { outcome, receipt } = await resolveOnLidarr(route, skipped);
    expect(outcome.error).toMatchObject(routeMissing);
    expect(receipt).toBeUndefined();
  });
});

/** A command names its targets in its body, so a 404 to it says nothing of them. */
describe("a command answered 404", () => {
  const sent = () => instances.mutations().map(({ method, route }) => `${method} ${route}`);

  async function searchArguments() {
    return { target: "sonarr_series", mode: "apply", series: await seriesReference() };
  }

  async function renameArguments() {
    const proposals = await fixtureBody("sonarr", "rename");
    instances.intercept(({ route }) => (route === "rename" ? jsonResponse(proposals) : undefined));
    return { intent: "rename", mode: "apply", media: await seriesReference() };
  }

  async function importArguments() {
    const state = instances.state("radarr");
    state.queue = state.queue.filter((row) => row.id === 602);
    state.diskspace = [{ path: "/media", freeSpace: 1e12, totalSpace: 2e12 }];
    state.manualimport = state.manualimport.slice(0, 1).map((row) => ({
      ...row,
      path: "/media/example/downloads/complete/example-movie/Example Movie.mkv",
      relativePath: "Example Movie.mkv",
      rejections: [],
      movie: { id: 9, title: "Example Movie" },
    }));
    const definitions = new Map<string, unknown>();
    for (const route of ["qualitydefinition", "language"]) {
      definitions.set(route, await fixtureBody("radarr", route));
    }
    instances.intercept(({ route }) =>
      definitions.has(route) ? jsonResponse(definitions.get(route)) : undefined,
    );
    const { outcome } = await call("arr_import_inspect", {
      source: "queue_item",
      queue: await referenceOf("arr_activity_query", "radarr", { view: "queue" }, 602),
      applications: ["radarr"],
    });
    const candidates = (outcome.data as { candidates: readonly { reference: string }[] })
      .candidates;
    return {
      mode: "apply",
      candidates: candidates.map(({ reference }) => reference),
      importMode: "auto",
    };
  }

  it.each([
    ["arr_search_start", "sonarr", searchArguments],
    ["arr_library_change", "sonarr", renameArguments],
    ["arr_import_execute", "radarr", importArguments],
  ] as const)("%s", async (tool, application, prepare) => {
    const args = await prepare();
    miss(application, "POST", "command");

    const refused = await call(tool, args);
    expect(refused.outcome.error).toMatchObject(routeMissing);
    expect(refused.receipt?.state).toBe("failed");
    expect(sent()).toEqual(["POST command"]);

    // The receipt settles as failed, so the same call is sent again.
    const again = await call(tool, args);
    expect(again.outcome.status).toBe("ok");
    expect(again.receipt?.state).toBe("succeeded");
    expect(sent()).toEqual(["POST command", "POST command"]);
  });

  it("is told apart from a searched record that is gone", async () => {
    const args = await searchArguments();
    miss("sonarr", "GET", "series/12");

    const { outcome, receipt } = await call("arr_search_start", args);
    expect(outcome.error).toMatchObject(recordGone);
    expect(receipt).toBeUndefined();
    expect(sent()).toEqual([]);
  });
});

it("keeps a stale reference for a queue item that is gone when it is resolved", async () => {
  const item = await referenceOf("arr_activity_query", "sonarr", { view: "queue" }, 502);
  miss("sonarr", "DELETE", "queue/502");

  const { outcome, receipt } = await call("arr_queue_resolve", {
    intent: "ignore_tracking",
    mode: "apply",
    items: [item],
  });
  expect(outcome.items?.[0]?.error).toMatchObject(recordGone);
  expect(receipt?.state).toBe("failed");
});
