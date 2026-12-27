import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { withheldTextMarker } from "../src/http/secrets.js";
import { createManualClock } from "../src/state/clock.js";
import { referenceLifetimes } from "../src/state/references.js";
import { createWorkflowState, type WorkflowState } from "../src/state/workflow.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import { defaultRemediation, toolErrorPolicy } from "../src/tools/errors.js";
import { reserveQueueRemoval } from "../src/tools/media/downloads.js";
import {
  type OperationDefinition,
  type OperationInvocation,
  operationDefinitions,
} from "../src/tools/operations.js";
import {
  createQueueReconciliationReader,
  queueResolveHandler,
  queueResolvePreconditions,
  reconciliationTargetsFor,
} from "../src/tools/queue-resolve.js";
import type { ToolResult } from "../src/tools/results.js";
import type { ActivityViewResult } from "../src/tools/schemas/activity-results.js";
import {
  type FixtureInstance,
  type FixtureInstanceOptions,
  instanceEnvironment,
  startFixtureInstance,
} from "./support/instance-server.js";
import { fixtureBody, jsonResponse } from "./support/library.js";
import { createTestToolContext } from "./support/tool-context.js";

/**
 * Lidarr queue resolution through the `arr` tools.
 *
 * A Lidarr queue row is one album of a download, and deleting it acts on the
 * whole download. The recorded instance holds no download of several albums,
 * so those cases run against the loopback stand-in answering inline rows
 * shaped like the recorded ones; the single-album cases run against it over
 * the recorded fixtures. Every write is asserted on the stand-in that received
 * it.
 */

const activity = findToolDefinition("arr_activity_query") as ToolDefinition;
const queueResolve = findToolDefinition("arr_queue_resolve") as ToolDefinition;
const importInspect = findToolDefinition("arr_import_inspect") as ToolDefinition;

/** Follows the hint of a call whose failed items another call can name. */
const failedItems =
  "Follow the remediation of each failed application or item. If that means calling again, name only what failed.";
const newPlan = "That needs a new plan, since this call applied one.";

const started: FixtureInstance[] = [];

afterEach(async () => {
  await Promise.all(started.splice(0).map((running) => running.close()));
});

async function call(
  definition: ToolDefinition,
  context: ToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult<unknown>> {
  const parsed = definition.inputSchema.safeParse(args);
  if (!parsed.success) {
    throw new Error(`Arguments rejected by the published schema: ${parsed.error.message}`);
  }
  const result = await definition.handle(context, parsed.data);
  expect(definition.outputSchema.safeParse(result).success).toBe(true);
  return result;
}

function onlyOutcome(result: ToolResult<unknown>) {
  const [outcome, ...rest] = result.applications;
  if (outcome === undefined || rest.length > 0) {
    throw new Error("Expected exactly one outcome");
  }
  return outcome;
}

function view(result: ToolResult<unknown>): ActivityViewResult {
  const outcome = onlyOutcome(result);
  if (outcome.status !== "ok") {
    throw new Error(`lidarr did not succeed: ${outcome.error?.code ?? "unknown"}`);
  }
  return outcome.data as ActivityViewResult;
}

/** The queue reference a queue read mints for one row. */
async function queueReference(context: ToolContext, queueItemId: number): Promise<string> {
  const queue = view(await call(activity, context, { view: "queue", applications: ["lidarr"] }));
  const row =
    queue.view === "queue"
      ? queue.items.find((item) => item.id === String(queueItemId))
      : undefined;
  if (row === undefined) {
    throw new Error(`Expected queue row ${String(queueItemId)}`);
  }
  return row.reference;
}

function summaries(result: ToolResult<unknown>): readonly string[] {
  return (result.mutation?.requestedEffects ?? []).map((effect) => effect.summary);
}

describe("Lidarr queue resolution against the recorded queue", () => {
  async function lidarrContext() {
    const lidarr = await startFixtureInstance("lidarr");
    started.push(lidarr);
    return {
      lidarr,
      context: createTestToolContext({ environment: instanceEnvironment([lidarr]) }),
    };
  }

  it("sends all four flags explicitly, with the replacement search the caller chose", async () => {
    const { context, lidarr } = await lidarrContext();
    const first = await queueReference(context, 1911632034);
    const second = await queueReference(context, 1077270294);

    for (const args of [
      { intent: "ignore_tracking", items: [first] },
      { intent: "blocklist_and_remove", items: [second], replacementSearch: "allow" },
    ]) {
      const applied = await call(queueResolve, context, { ...args, mode: "apply" });
      expect(onlyOutcome(applied).status, args.intent).toBe("ok");
    }

    expect(lidarr.queueResolutions).toEqual([
      {
        queueItemId: 1911632034,
        method: "DELETE",
        flags: {
          removeFromClient: "false",
          blocklist: "false",
          skipRedownload: "true",
          changeCategory: "false",
        },
      },
      {
        queueItemId: 1077270294,
        method: "DELETE",
        flags: {
          removeFromClient: "true",
          blocklist: "true",
          skipRedownload: "false",
          changeCategory: "false",
        },
      },
    ]);
  });

  it("establishes the download's extent from one read of the queue and discloses it", async () => {
    const { context, lidarr } = await lidarrContext();
    const reference = await queueReference(context, 1077270294);
    const before = lidarr.searches.length;

    const planned = await call(queueResolve, context, {
      intent: "blocklist_and_remove",
      mode: "plan",
      items: [reference],
      replacementSearch: "allow",
    });
    expect(onlyOutcome(planned).status).toBe("ok");
    expect(summaries(planned)).toEqual(
      expect.arrayContaining([
        "act on the whole download this queue item belongs to, which covers 1 queue row(s): album 65 of artist 17",
        "the replacement search may search each artist this download covers: artist 17",
      ]),
    );
    const read = lidarr.searches
      .slice(before)
      .filter((search) => search.route === "queue")
      .map((search) => Object.fromEntries(search.query));
    expect(read).toEqual([
      {
        includeUnknownArtistItems: "true",
        page: "1",
        pageSize: "5000",
        sortKey: "timeleft",
        sortDirection: "ascending",
      },
    ]);
    expect(lidarr.queueResolutions).toEqual([]);
  });

  it("replays a repeated apply, and refuses a selection of two downloads whole", async () => {
    const { context, lidarr } = await lidarrContext();
    const first = await queueReference(context, 1911632034);
    const second = await queueReference(context, 1077270294);
    const args = { intent: "ignore_tracking", mode: "apply", items: [first] };

    await call(queueResolve, context, args);
    const repeated = await call(queueResolve, context, args);
    expect(onlyOutcome(repeated).warnings.join(" ")).toContain("already settled as succeeded");
    expect(lidarr.queueResolutions).toHaveLength(1);

    // One call resolves one Lidarr download, so two are refused whole.
    const both = await call(queueResolve, context, {
      intent: "remove_from_client_and_delete_data",
      mode: "apply",
      items: [first, second],
    });
    expect(onlyOutcome(both).error?.code).toBe("invalid_input");
    expect(onlyOutcome(both).error?.message).toContain("resolve one Lidarr download per call");
    expect(lidarr.queueResolutions.map((resolution) => resolution.queueItemId)).toEqual([
      1911632034,
    ]);
  });
});

/* -------------------------------------------------------------------------- */
/* Downloads no recorded instance holds                                        */
/* -------------------------------------------------------------------------- */

type Row = Record<string, unknown>;

/** The queue transitions an instance received, as `queue/{id}` with their flags. */
function deletes(lidarr: FixtureInstance) {
  return lidarr.queueResolutions.map((resolution) => ({
    route: `queue/${resolution.method === "POST" ? "grab/" : ""}${String(resolution.queueItemId)}`,
    method: resolution.method,
    query: resolution.flags,
  }));
}

/** Every queue transition that reached the instance, refused or performed. */
function queueWrites(lidarr: FixtureInstance): readonly string[] {
  return lidarr.requests.filter((route) => /^queue\/(grab\/)?\d+$/u.test(route));
}

/** The pages paged `queue` reads asked for since some point, with their size. */
function queuePages(lidarr: FixtureInstance, since: number) {
  return lidarr.searches
    .slice(since)
    .filter((search) => search.route === "queue")
    .map((search) => [search.query.get("page"), search.query.get("pageSize")]);
}

/**
 * The operations with queue resolution's handler watched, and what it was last
 * handed, so a reconciliation compares against what an apply was compiled from.
 */
function watchValidated(): {
  watched: readonly OperationDefinition[];
  validated: () => unknown;
} {
  let validated: unknown;
  const watched: readonly OperationDefinition[] = operationDefinitions.map((operation) =>
    operation.tool === "arr_queue_resolve"
      ? {
          ...operation,
          handler: async (invocation) => {
            validated = invocation.validated;
            return await queueResolveHandler(invocation);
          },
        }
      : operation,
  );
  return { watched, validated: () => validated };
}

describe("Lidarr downloads of several albums", () => {
  let queueRecord: Row;

  beforeAll(async () => {
    const queue = await fixtureBody<{ records: Row[] }>("lidarr", "queue");
    const row = queue.records.find((record) => record.status === "warning");
    if (row === undefined) {
      throw new Error("Expected a recorded queue row");
    }
    queueRecord = row;
  });

  /** One row of a download, shaped like the recorded one. */
  function row(id: number, artistId: number, albumId: number, downloadId: string): Row {
    return { ...queueRecord, id, artistId, albumId, downloadId };
  }

  /** Rows of other downloads, enough to fill a queue to its bound. */
  function filler(length: number): Row[] {
    return Array.from({ length }, (_, index) =>
      row(10_000 + index, 30, 118, `example-download-${String(100 + index)}`),
    );
  }

  /** The loopback stand-in answering these rows for its queue, and a context pointed at it. */
  async function stub(
    rows: NonNullable<FixtureInstanceOptions["queueRows"]>,
    options: Omit<FixtureInstanceOptions, "queueRows"> = {},
    operations?: readonly OperationDefinition[],
    state: WorkflowState = createWorkflowState(),
  ): Promise<{ context: ToolContext; lidarr: FixtureInstance; state: WorkflowState }> {
    const lidarr = await startFixtureInstance("lidarr", { ...options, queueRows: rows });
    started.push(lidarr);
    return {
      lidarr,
      state,
      context: createTestToolContext({
        environment: instanceEnvironment([lidarr]),
        state,
        ...(operations === undefined ? {} : { operations }),
      }),
    };
  }

  /** A pending release held for one album: no download yet, and no download id. */
  function pending(id: number, artistId: number, albumId: number): Row {
    const {
      downloadId: _downloadId,
      trackedDownloadState: _state,
      ...held
    } = row(id, artistId, albumId, "");
    return { ...held, status: "delay" };
  }

  it("refuses a row whose download spans several queue items, sending nothing", async () => {
    const rows = [
      row(501, 7, 32, "example-download-9"),
      row(502, 9, 41, "example-download-9"),
      row(503, 9, 42, "example-download-10"),
    ];
    const { context, lidarr } = await stub(() => rows);
    const reference = await queueReference(context, 501);

    for (const mode of ["plan", "apply"] as const) {
      const before = lidarr.searches.length;
      const result = await call(queueResolve, context, {
        intent: "blocklist_and_remove",
        mode,
        items: [reference],
        replacementSearch: "allow",
      });
      expect(queuePages(lidarr, before), mode).toHaveLength(1);
      const outcome = onlyOutcome(result);
      const error = outcome.items?.[0]?.error ?? outcome.error;
      expect(error?.code, mode).toBe("conflict");
      expect(error?.message).toContain("spans several queue items");
      expect(error?.remediation).toBe("Someone has to resolve this download in Lidarr itself.");
      expect(error?.recoverable).toBe(false);
    }
    // Nothing was read scoped to an artist, which would answer one row of the
    // download's two: the row and its download come from the one read.
    expect(lidarr.searches.filter((search) => search.route === "queue/details")).toEqual([]);
    expect(queueWrites(lidarr)).toEqual([]);
  });

  it("refuses a row whose queue id another row of the queue also carries, sending nothing", async () => {
    let rows = [row(501, 7, 32, "example-download-9")];
    const { context, lidarr } = await stub(() => rows);
    const reference = await queueReference(context, 501);

    rows = [...rows, row(501, 30, 118, "example-download-30")];
    const applied = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [reference],
    });
    const outcome = onlyOutcome(applied);
    expect(outcome.items?.[0]?.error?.code ?? outcome.error?.code).toBe("conflict");
    expect(queueWrites(lidarr)).toEqual([]);
  });

  it("sends all four flags explicitly for every deleting intent", async () => {
    const cases = [
      ["ignore_tracking", {}, ["false", "false", "true", "false"]],
      ["remove_from_client_and_delete_data", {}, ["true", "false", "true", "false"]],
      [
        "blocklist_and_remove",
        { replacementSearch: "suppress" },
        ["true", "true", "true", "false"],
      ],
      ["blocklist_and_remove", { replacementSearch: "allow" }, ["true", "true", "false", "false"]],
    ] as const;
    for (const [
      intent,
      extra,
      [removeFromClient, blocklist, skipRedownload, changeCategory],
    ] of cases) {
      const { context, lidarr } = await stub(() => [row(501, 7, 32, "example-download-9")]);
      const reference = await queueReference(context, 501);
      await call(queueResolve, context, { intent, mode: "apply", items: [reference], ...extra });
      expect(deletes(lidarr), intent).toEqual([
        {
          route: "queue/501",
          method: "DELETE",
          query: { removeFromClient, blocklist, skipRedownload, changeCategory },
        },
      ]);
    }
  });

  it("points a download of several rows routed to manual import at the inspection, not at Lidarr", async () => {
    const finished = { status: "completed", trackedDownloadState: "importFailed" };
    const { context, lidarr } = await stub(() => [
      { ...row(501, 7, 32, "example-download-9"), ...finished },
      { ...row(502, 9, 41, "example-download-9"), ...finished },
    ]);
    const reference = await queueReference(context, 501);
    const before = lidarr.searches.length;

    const applied = await call(queueResolve, context, {
      intent: "route_to_manual_import",
      mode: "apply",
      items: [reference],
    });
    expect(queuePages(lidarr, before)).toHaveLength(1);
    const error = onlyOutcome(applied).items?.[0]?.error;
    expect(error?.code).toBe("conflict");
    expect(error?.message).toContain("arr_import_inspect");
    expect(error?.message).not.toContain("in Lidarr directly");
    expect(error?.remediation).toContain("arr_import_inspect");
    expect(error?.recoverable).toBe(true);
    expect(queueWrites(lidarr)).toEqual([]);
  });

  it("keeps the inspection as the step of an applied plan of a download of several rows", async () => {
    const finished = { status: "completed", trackedDownloadState: "importFailed" };
    const { lidarr, state } = await stub(() => [
      { ...row(501, 7, 32, "example-download-9"), ...finished },
      { ...row(502, 9, 41, "example-download-9"), ...finished },
    ]);
    const inspectedDownloads: (string | null)[] = [];
    const context = createTestToolContext({
      environment: instanceEnvironment([lidarr]),
      state,
      fetch: (input, init) => {
        const url = new URL(input);
        // The stand-in lists no files to import, so an empty list is answered here.
        if (url.pathname.endsWith("/manualimport")) {
          inspectedDownloads.push(url.searchParams.get("downloadId"));
          return Promise.resolve(jsonResponse([]));
        }
        return fetch(input, init);
      },
    });
    const reference = await queueReference(context, 501);
    const planned = await call(queueResolve, context, {
      intent: "route_to_manual_import",
      mode: "plan",
      items: [reference],
    });

    const applied = await call(queueResolve, context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });

    const own =
      "Inspect this download with arr_import_inspect, source queue_item, using the same queue reference.";
    expect(applied.mutation?.receipt?.state).toBe("failed");
    expect(onlyOutcome(applied).items?.[0]?.error?.remediation).toBe(own);
    expect(onlyOutcome(applied).error).toMatchObject({
      code: "conflict",
      message:
        "lidarr: this download spans several queue items (albums or artists); inspect it with arr_import_inspect using the same queue reference",
      remediation: `${own} ${failedItems} ${newPlan}`,
    });
    const inspected = await call(importInspect, context, {
      source: "queue_item",
      queue: reference,
    });
    expect(onlyOutcome(inspected).status).toBe("ok");
    expect(inspectedDownloads).toEqual(["example-download-9"]);
    expect(queueWrites(lidarr)).toEqual([]);
  });

  it("keeps the hint of a failing metadata service beside a release resolved earlier", async () => {
    const { lidarr, state } = await stub(() => [pending(501, 7, 32), pending(502, 9, 41)]);
    let failing = false;
    let served = 0;
    const context = createTestToolContext({
      environment: instanceEnvironment([lidarr]),
      state,
      fetch: (input, init) => {
        if (failing && new URL(input).pathname.includes("/queue")) {
          served += 1;
          return Promise.resolve(
            jsonResponse({ message: "Unable to communicate with LidarrAPI. example detail" }, 503),
          );
        }
        return fetch(input, init);
      },
    });
    const first = await queueReference(context, 501);
    const second = await queueReference(context, 502);
    const alone = { intent: "remove_pending", mode: "apply", items: [first] };
    await call(queueResolve, context, alone);
    failing = true;

    const failed = await call(queueResolve, context, { ...alone, items: [first, second] });

    expect(served).toBeGreaterThan(0);
    expect(onlyOutcome(failed).items).toMatchObject([
      { status: "ok" },
      { status: "error", error: { code: "metadata_unavailable" } },
    ]);
    expect(failed.mutation?.receipt?.state).toBe("failed");
    expect(onlyOutcome(failed).error).toMatchObject({
      code: "metadata_unavailable",
      recoverable: true,
      remediation: `${defaultRemediation("metadata_unavailable", "lidarr")} ${failedItems}`,
    });
    expect(queueWrites(lidarr)).toEqual(["queue/501"]);
    failing = false;
    const retried = await call(queueResolve, context, { ...alone, items: [second] });
    expect(retried.mutation?.receipt?.state).toBe("succeeded");
    expect(queueWrites(lidarr)).toEqual(["queue/501", "queue/502"]);
  });

  it.each([
    ["route_to_manual_import", {}, "downloading", "has not finished"],
    ["change_category_mark_imported", {}, "downloading", "has not finished"],
    ["change_category_mark_imported", {}, "downloadClientUnavailable", "is unreachable"],
    ["remove_from_client_and_delete_data", {}, "downloadClientUnavailable", "is unreachable"],
    [
      "blocklist_and_remove",
      { replacementSearch: "suppress" },
      "downloadClientUnavailable",
      "is unreachable",
    ],
  ] as const)(
    "refuses %s %j of a download of several rows by its state %s first, as for one of one row",
    async (intent, extra, status, message) => {
      const errors = [];
      for (const albums of [[32, 41], [32]]) {
        let state: Row = { status, trackedDownloadState: "downloading" };
        const { context, lidarr } = await stub(() =>
          albums.map((album, index) => ({
            ...row(501 + index, 7, album, "example-download-9"),
            ...state,
          })),
        );
        const reference = await queueReference(context, 501);
        const plan = async () => {
          const before = lidarr.searches.length;
          const result = await call(queueResolve, context, {
            intent,
            mode: "plan",
            items: [reference],
            ...extra,
          });
          expect(queuePages(lidarr, before)).toHaveLength(1);
          return onlyOutcome(result);
        };

        const error = (await plan()).items?.[0]?.error;
        expect(error?.code).toBe("conflict");
        expect(error?.message).toContain(message);
        expect(error?.recoverable).toBe(true);
        errors.push(error);

        // Once that has cleared, only the number of rows decides.
        state = { status: "completed", trackedDownloadState: "importFailed" };
        const cleared = await plan();
        if (albums.length === 1) {
          expect(cleared.status).toBe("ok");
        } else {
          expect(cleared.items?.[0]?.error?.code).toBe("conflict");
          expect(cleared.items?.[0]?.error?.message).toContain("spans several queue items");
        }
        expect(queueWrites(lidarr)).toEqual([]);
      }
      expect(errors[0]).toEqual(errors[1]);
    },
  );

  it("refuses a download of several rows as a conflict where the version cannot be read", async () => {
    const finished = { status: "completed", trackedDownloadState: "importFailed" };
    for (const [albums, code, message] of [
      [[32, 41], "conflict", "spans several queue items"],
      [[32], "unsupported_capability", "version that could not be read"],
    ] as const) {
      const { lidarr } = await stub(() =>
        albums.map((album, index) => ({
          ...row(501 + index, 7, album, "example-download-9"),
          ...finished,
        })),
      );
      let versions = 0;
      const context = createTestToolContext({
        environment: instanceEnvironment([lidarr]),
        fetch: async (input, init) => {
          const response = await fetch(input, init as RequestInit);
          if (!new URL(input).pathname.endsWith("/system/status")) {
            return response;
          }
          versions += 1;
          return Response.json({ ...((await response.json()) as Row), version: "example" });
        },
      });
      const reference = await queueReference(context, 501);

      for (const [intent, extra] of [
        ["ignore_tracking", {}],
        ["remove_from_client_and_delete_data", {}],
        ["blocklist_and_remove", { replacementSearch: "suppress" }],
        ["change_category_mark_imported", {}],
      ] as const) {
        const before = lidarr.searches.length;
        versions = 0;
        const result = await call(queueResolve, context, {
          intent,
          mode: "plan",
          items: [reference],
          ...extra,
        });
        expect(versions, intent).toBeGreaterThan(0);
        expect(queuePages(lidarr, before), intent).toHaveLength(1);
        const error = onlyOutcome(result).items?.[0]?.error;
        expect(error?.code, intent).toBe(code);
        expect(error?.message, intent).toContain(message);
        expect(error?.recoverable, intent).toBe(false);
      }
      expect(queueWrites(lidarr)).toEqual([]);
    }
  });

  it("routes a download to manual import, sending nothing", async () => {
    const finished = {
      ...row(501, 7, 32, "example-download-9"),
      status: "completed",
      trackedDownloadState: "importFailed",
    };
    const { context, lidarr } = await stub(() => [finished]);
    const reference = await queueReference(context, 501);

    const applied = await call(queueResolve, context, {
      intent: "route_to_manual_import",
      mode: "apply",
      items: [reference],
    });
    expect(onlyOutcome(applied).status).toBe("ok");
    expect(onlyOutcome(applied).items?.[0]?.warnings.join(" ")).toContain("arr_import_inspect");
    expect(queueWrites(lidarr)).toEqual([]);
  });

  it("refuses a recorded plan as stale once the download gains a row, sending nothing", async () => {
    let rows = [row(501, 7, 32, "example-download-9")];
    const { context, lidarr } = await stub(() => rows);
    const reference = await queueReference(context, 501);

    const planned = await call(queueResolve, context, {
      intent: "remove_from_client_and_delete_data",
      mode: "plan",
      items: [reference],
    });
    rows = [...rows, row(502, 9, 41, "example-download-9")];
    const applied = await call(queueResolve, context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(onlyOutcome(applied).error?.code).toBe("stale_plan");
    expect(queueWrites(lidarr)).toEqual([]);
  });

  it("refuses a recorded plan as stale once the row is moved to another download, sending nothing", async () => {
    // The same queue id, album, and artist, now carried by another download:
    // the extent by row is unchanged, and only the download it belongs to says
    // the delete would act on something else.
    let rows = [row(501, 7, 32, "example-download-9")];
    const { context, lidarr } = await stub(() => rows);
    const reference = await queueReference(context, 501);

    const planned = await call(queueResolve, context, {
      intent: "remove_from_client_and_delete_data",
      mode: "plan",
      items: [reference],
    });
    rows = [row(501, 7, 32, "example-download-11")];
    const applied = await call(queueResolve, context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(onlyOutcome(applied).error?.code).toBe("stale_plan");
    expect(queueWrites(lidarr)).toEqual([]);
  });

  it("reads a download's row anywhere in a queue up to its bound, in one request", async () => {
    const rows = [row(501, 7, 32, "example-download-9"), ...filler(4_999)];
    const { context, lidarr } = await stub(() => rows);
    const reference = await queueReference(context, 501);
    const before = lidarr.searches.length;

    const planned = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "plan",
      items: [reference],
    });
    expect(summaries(planned)).toContain(
      "act on the whole download this queue item belongs to, which covers 1 queue row(s): album 32 of artist 7",
    );
    expect(queuePages(lidarr, before)).toEqual([["1", "5000"]]);
  });

  it("refuses as a conflict after one read, sending nothing, when the queue is past its bound", async () => {
    const rows = [...filler(5_000), row(501, 7, 32, "example-download-9")];
    const { context, lidarr } = await stub(() => rows);
    const reference = await queueReference(context, 10_000);
    const before = lidarr.searches.length;

    for (const mode of ["plan", "apply"] as const) {
      const result = await call(queueResolve, context, {
        intent: "ignore_tracking",
        mode,
        items: [reference],
      });
      const error = onlyOutcome(result).error;
      expect(error?.code, mode).toBe("conflict");
      expect(error?.message).toContain("full extent could not be read");
    }
    // One read for the plan and one for the apply, each of the whole bound.
    expect(queuePages(lidarr, before)).toEqual([
      ["1", "5000"],
      ["1", "5000"],
    ]);
    expect(queueWrites(lidarr)).toEqual([]);
  });

  it("resolves every remaining queue intent with its exact request, from one read of the queue", async () => {
    const completed = {
      ...row(501, 7, 32, "example-download-9"),
      status: "completed",
      trackedDownloadState: "importPending",
    };
    const cases = [
      [
        "change_category_mark_imported",
        completed,
        "DELETE",
        {
          removeFromClient: "false",
          blocklist: "false",
          skipRedownload: "true",
          changeCategory: "true",
        },
      ],
      [
        "remove_pending",
        pending(501, 7, 32),
        "DELETE",
        {
          removeFromClient: "false",
          blocklist: "false",
          skipRedownload: "true",
          changeCategory: "false",
        },
      ],
      [
        "blocklist_pending",
        pending(501, 7, 32),
        "DELETE",
        {
          removeFromClient: "false",
          blocklist: "true",
          skipRedownload: "true",
          changeCategory: "false",
        },
      ],
      ["force_pending_grab", pending(501, 7, 32), "POST", {}],
    ] as const;
    for (const [intent, selected, method, query] of cases) {
      const { context, lidarr } = await stub(() => [selected]);
      const reference = await queueReference(context, 501);
      const before = lidarr.searches.length;

      const applied = await call(queueResolve, context, {
        intent,
        mode: "apply",
        items: [reference],
      });
      expect(onlyOutcome(applied).status, intent).toBe("ok");
      expect(deletes(lidarr), intent).toEqual([
        { route: method === "POST" ? "queue/grab/501" : "queue/501", method, query },
      ]);
      // Each reads the whole queue once: a tracked row for its download, and a
      // pending release to show its queue id is its own.
      expect(queuePages(lidarr, before), intent).toEqual([["1", "5000"]]);
    }
  });

  it("compiles a row from the queue as it stands at apply, refusing one no longer finished", async () => {
    // The reference is taken from a finished row; by the apply, the same row
    // is downloading again. The category change needs a finished download, and
    // the row is read only from the whole queue, never from its own details.
    let rows: Row[] = [
      {
        ...row(501, 7, 32, "example-download-9"),
        status: "completed",
        trackedDownloadState: "importPending",
      },
    ];
    const { context, lidarr } = await stub(() => rows);
    const reference = await queueReference(context, 501);

    rows = [{ ...row(501, 7, 32, "example-download-9"), status: "downloading" }];
    const applied = await call(queueResolve, context, {
      intent: "change_category_mark_imported",
      mode: "apply",
      items: [reference],
    });
    expect(onlyOutcome(applied).items?.[0]?.error?.message).toContain("has not finished");
    expect(lidarr.searches.filter((search) => search.route === "queue/details")).toEqual([]);
    expect(queueWrites(lidarr)).toEqual([]);
  });

  for (const [name, reported, code] of [
    ["the queue reports no total", null, "conflict"],
    ["the queue returns fewer rows than its total", 3, "conflict"],
    ["the queue returns more rows than its total", 1, "conflict"],
    // A total that is not a count at all is a malformed answer, refused as one.
    ["the queue reports a fractional total", 2.5, "unexpected_response"],
  ] as const) {
    it(`refuses the plan, sending nothing, when ${name}`, async () => {
      const rows = [row(501, 7, 32, "example-download-9"), row(502, 9, 41, "example-download-10")];
      let total: number | null | undefined;
      const { context, lidarr } = await stub(() => rows, { queueTotal: () => total });
      const reference = await queueReference(context, 501);

      total = reported;
      const result = await call(queueResolve, context, {
        intent: "ignore_tracking",
        mode: "apply",
        items: [reference],
      });
      expect(onlyOutcome(result).error?.code).toBe(code);
      expect(queueWrites(lidarr)).toEqual([]);
    });
  }

  /** Rows the selected row 501 becomes after its reference was taken, and what that is. */
  const changed: readonly (readonly [string, Row[], string])[] = [
    ["gone from the queue", [row(502, 9, 41, "example-download-9")], "stale_reference"],
    [
      "naming no download",
      [{ ...row(501, 7, 32, "example-download-9"), downloadId: null }],
      "conflict",
    ],
    ["filed under another artist", [row(501, 9, 32, "example-download-9")], "stale_reference"],
  ];

  for (const [name, after, code] of changed) {
    it(`refuses a selected row ${name} in the whole-queue read, sending nothing`, async () => {
      let rows = [row(501, 7, 32, "example-download-9"), row(502, 9, 41, "example-download-9")];
      const { context, lidarr } = await stub(() => rows);
      const reference = await queueReference(context, 501);

      rows = after;
      const applied = await call(queueResolve, context, {
        intent: "ignore_tracking",
        mode: "apply",
        items: [reference],
      });
      const outcome = onlyOutcome(applied);
      expect(outcome.items?.[0]?.error?.code ?? outcome.error?.code).toBe(code);
      expect(queueWrites(lidarr)).toEqual([]);
    });
  }

  it("reconciles a lost answer as applied only once no row of the download is left in a complete read", async () => {
    let rows = [row(501, 7, 32, "example-download-9")];
    let total: number | null | undefined;
    const { watched, validated } = watchValidated();
    const { context, state } = await stub(
      () => rows,
      { loseQueueAnswers: true, queueTotal: () => total },
      watched,
    );
    const reference = await queueReference(context, 501);
    const lost = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [reference],
    });
    const receipt = lost.mutation?.receipt?.reference as string;
    const reconcile = () =>
      state.applies.reconcile(
        receipt,
        createQueueReconciliationReader({
          client: context.registry.adapter("lidarr")?.client as never,
          application: "lidarr",
          intent: "ignore_tracking",
          targets: reconciliationTargetsFor(validated()),
        }),
      );

    // The row is still queued.
    expect((await reconcile()).status).toBe("indeterminate");
    // The row is gone, but the download is queued again under a row the plan
    // did not read.
    rows = [row(503, 9, 42, "example-download-9")];
    expect((await reconcile()).status).toBe("indeterminate");
    // Every row is gone, but the read cannot show the queue was read whole.
    rows = [];
    total = null;
    expect((await reconcile()).status).toBe("indeterminate");
    total = undefined;
    const settled = await reconcile();
    expect(settled.status === "reconciled" && settled.record.state).toBe("succeeded");
  });

  it("leaves a lost pending removal unknown while the whole queue cannot be read", async () => {
    const held = pending(501, 7, 32);
    let rows = [held];
    const { watched, validated } = watchValidated();
    const { context, state } = await stub(() => rows, { loseQueueAnswers: true }, watched);
    const reference = await queueReference(context, 501);
    const lost = await call(queueResolve, context, {
      intent: "remove_pending",
      mode: "apply",
      items: [reference],
    });
    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");

    // Still queued, behind five thousand rows of the same artist: no read of
    // the whole queue can show it gone or unchanged, so nothing is settled.
    rows = [
      ...Array.from({ length: 5_000 }, (_, index) =>
        row(10_000 + index, 7, 32, `example-download-${String(100 + index)}`),
      ),
      held,
    ];
    const reconciled = await state.applies.reconcile(
      lost.mutation?.receipt?.reference as string,
      createQueueReconciliationReader({
        client: context.registry.adapter("lidarr")?.client as never,
        application: "lidarr",
        intent: "remove_pending",
        targets: reconciliationTargetsFor(validated()),
      }),
    );
    expect(reconciled.status).toBe("indeterminate");
    expect(reconciled.status === "indeterminate" && reconciled.record.state).toBe(
      "outcome_unknown",
    );
  });

  it("refuses a selected row now carried by another download, though its id and artist are the same", async () => {
    let rows = [row(501, 7, 32, "example-download-9")];
    const { context, lidarr } = await stub(() => rows);
    const reference = await queueReference(context, 501);

    rows = [row(501, 7, 32, "example-download-11")];
    const applied = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [reference],
    });
    const outcome = onlyOutcome(applied);
    expect(outcome.items?.[0]?.error?.code ?? outcome.error?.code).toBe("stale_reference");
    expect(queueWrites(lidarr)).toEqual([]);
  });

  it("reads the whole queue past a malformed field of a row it does not act on", async () => {
    let rows: Row[] = [row(501, 7, 32, "example-download-9")];
    const { context, lidarr } = await stub(() => rows);
    const reference = await queueReference(context, 501);

    rows = [
      ...rows,
      { ...row(601, 30, 118, "example-download-30"), statusMessages: "unreadable", quality: 5 },
    ];
    const applied = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [reference],
    });
    expect(onlyOutcome(applied).status).toBe("ok");
    expect(queueWrites(lidarr)).toEqual(["queue/501"]);
  });

  it("acts once on a row selected twice, under the call's own receipt", async () => {
    const rows = [row(501, 7, 32, "example-download-9")];
    const { context, lidarr } = await stub(() => rows);
    const reference = await queueReference(context, 501);

    const applied = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [reference, reference],
    });
    expect(onlyOutcome(applied).items?.map((item) => [item.reference, item.status])).toEqual([
      [reference, "ok"],
    ]);
    expect(applied.mutation?.receipt?.state).toBe("succeeded");
    expect(queueWrites(lidarr)).toEqual(["queue/501"]);
  });

  it("reconciles a lost removal of a pending release naming no artist from a whole read of the queue", async () => {
    const held = { ...pending(501, 7, 32), artistId: null, albumId: null };
    let rows = [held, ...filler(10)];
    const { watched, validated } = watchValidated();
    const { context, state } = await stub(() => rows, { loseQueueAnswers: true }, watched);
    const reference = await queueReference(context, 501);
    const lost = await call(queueResolve, context, {
      intent: "remove_pending",
      mode: "apply",
      items: [reference],
    });
    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");

    // Still queued, but past the first page a read of one page would see: that
    // is not the release gone.
    rows = [...filler(5_000), held];
    const reconciled = await state.applies.reconcile(
      lost.mutation?.receipt?.reference as string,
      createQueueReconciliationReader({
        client: context.registry.adapter("lidarr")?.client as never,
        application: "lidarr",
        intent: "remove_pending",
        targets: reconciliationTargetsFor(validated()),
      }),
    );
    expect(reconciled.status).toBe("indeterminate");
  });

  it("reads the whole queue past a malformed tracked status of a row it does not act on", async () => {
    let rows: Row[] = [row(501, 7, 32, "example-download-9")];
    const { context, lidarr } = await stub(() => rows);
    const reference = await queueReference(context, 501);

    rows = [...rows, { ...row(601, 30, 118, "example-download-30"), trackedDownloadStatus: 5 }];
    const applied = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [reference],
    });
    expect(onlyOutcome(applied).status).toBe("ok");
    expect(queueWrites(lidarr)).toEqual(["queue/501"]);
  });

  it("acts once on a pending release selected twice, under the call's own receipt", async () => {
    for (const [intent, route] of [
      ["remove_pending", "queue/501"],
      ["blocklist_pending", "queue/501"],
      ["force_pending_grab", "queue/grab/501"],
    ] as const) {
      const { context, lidarr } = await stub(() => [pending(501, 7, 32)]);
      const reference = await queueReference(context, 501);

      const applied = await call(queueResolve, context, {
        intent,
        mode: "apply",
        items: [reference, reference],
      });
      expect(
        onlyOutcome(applied).items?.map((item) => [item.reference, item.status]),
        intent,
      ).toEqual([[reference, "ok"]]);
      expect(applied.mutation?.receipt?.state, intent).toBe("succeeded");
      expect(queueWrites(lidarr), intent).toEqual([route]);
    }
  });

  it("sends only the release that failed its check when the call that sent nothing is repeated", async () => {
    let rows: Row[] = [pending(501, 7, 32), pending(502, 9, 41)];
    const { context, lidarr } = await stub(() => rows);
    const first = await queueReference(context, 501);
    const second = await queueReference(context, 502);
    const alone = { intent: "remove_pending", mode: "apply", items: [first] };
    const both = { ...alone, items: [first, second] };
    await call(queueResolve, context, alone);
    expect(queueWrites(lidarr)).toEqual(["queue/501"]);

    // Another row carries the second release's id, so it is not acted on.
    rows = [...rows, row(502, 30, 118, "example-download-30")];
    const failed = await call(queueResolve, context, both);
    expect(onlyOutcome(failed).items).toMatchObject([
      { status: "ok" },
      {
        status: "error",
        error: {
          code: "conflict",
          message: expect.stringContaining("more than one queue item carries this queue item's id"),
        },
      },
    ]);
    expect(failed.mutation?.receipt?.state).toBe("failed");
    expect(queueWrites(lidarr)).toEqual(["queue/501"]);

    rows = rows.slice(0, 2);
    const repeated = await call(queueResolve, context, both);
    expect(onlyOutcome(repeated).items?.map((item) => item.status)).toEqual(["ok", "ok"]);
    expect(repeated.mutation?.receipt?.state).toBe("succeeded");
    expect(queueWrites(lidarr)).toEqual(["queue/501", "queue/502"]);
  });

  it("sends a download another write held once it is named alone after the hold clears", async () => {
    const clock = createManualClock();
    const state = createWorkflowState({ clock });
    let elapses = 0;
    const watched = operationDefinitions.map((operation) =>
      operation.tool === "arr_queue_resolve"
        ? {
            ...operation,
            readPreconditions: (invocation: OperationInvocation) => {
              clock.advance(elapses);
              return queueResolvePreconditions(invocation);
            },
          }
        : operation,
    );
    const { context, lidarr } = await stub(
      () => [row(501, 7, 32, "example-download-9"), row(502, 9, 41, "example-download-10")],
      {},
      watched,
      state,
    );
    const first = await queueReference(context, 501);
    const alone = {
      intent: "remove_from_client_and_delete_data",
      mode: "apply",
      items: [first],
    };
    await call(queueResolve, context, alone);
    clock.advance(1);
    const second = await queueReference(context, 502);
    const held = reserveQueueRemoval(state.downloadClaims, "lidarr", 502, "example-digest");
    if (!held.ok) {
      throw new Error("Expected the source to be free");
    }

    // Two live references are refused whole, so the first expires as the call runs.
    elapses = referenceLifetimes.queue - 1;
    const failed = await call(queueResolve, context, { ...alone, items: [first, second] });
    expect(onlyOutcome(failed).items).toMatchObject([
      { status: "ok", warnings: [expect.stringContaining("already applied")] },
      {
        status: "error",
        error: {
          code: "conflict",
          message: "lidarr: the download source could not be reserved, so nothing was sent",
        },
      },
    ]);
    expect(onlyOutcome(failed).error).toMatchObject({
      code: "conflict",
      remediation: `${toolErrorPolicy("conflict").remediation} ${failedItems}`,
    });
    expect(failed.mutation?.receipt?.state).toBe("failed");
    expect(failed.mutation?.requestedEffects).toEqual([]);
    expect(queueWrites(lidarr)).toEqual(["queue/501"]);

    state.downloadClaims.release(held.owner);
    elapses = 0;
    const retried = await call(queueResolve, context, { ...alone, items: [second] });
    expect(onlyOutcome(retried).items).toMatchObject([{ status: "ok", warnings: [] }]);
    expect(retried.mutation?.receipt?.state).toBe("succeeded");
    expect(queueWrites(lidarr)).toEqual(["queue/501", "queue/502"]);
  });

  it("refuses a pending release naming no artist that a read of the queue's first page cannot find", async () => {
    const held: Row = { ...pending(501, 7, 32), artistId: null, albumId: null };
    let rows = [held];
    const { context, lidarr } = await stub(() => rows);
    const reference = await queueReference(context, 501);

    // Still queued, past the first page: not shown gone, and not acted on.
    rows = [...filler(5_000), held];
    const applied = await call(queueResolve, context, {
      intent: "remove_pending",
      mode: "apply",
      items: [reference],
    });
    const outcome = onlyOutcome(applied);
    expect(outcome.items?.[0]?.error?.code ?? outcome.error?.code).toBe("conflict");
    expect(queueWrites(lidarr)).toEqual([]);
  });

  it("reads the whole queue once for every selected pending release naming no artist", async () => {
    const rows: Row[] = [501, 502, 503].map((id) => ({
      ...pending(id, 7, 32),
      artistId: null,
      albumId: null,
    }));
    const { context, lidarr } = await stub(() => rows);
    const selected = [
      await queueReference(context, 501),
      await queueReference(context, 502),
      await queueReference(context, 503),
    ];
    const before = lidarr.searches.length;

    const planned = await call(queueResolve, context, {
      intent: "remove_pending",
      mode: "plan",
      items: selected,
    });
    expect(onlyOutcome(planned).items?.map((item) => item.status)).toEqual(["ok", "ok", "ok"]);
    expect(queuePages(lidarr, before)).toEqual([["1", "5000"]]);
  });

  it("reconciles a row whose receipt another call still held in flight", async () => {
    // A row replayed from a receipt still being applied reports that as an
    // unresolved conflict; it is still that row's own lost outcome to settle.
    let rows = [row(501, 7, 32, "example-download-9")];
    const { context } = await stub(() => rows);
    const reference = await queueReference(context, 501);
    const target = {
      reference,
      queueItemId: 501,
      mediaId: 7,
      observedStatus: "warning",
      observedTrackedState: "downloading",
      downloadIdentity: "example-digest",
    } as const;
    const inFlight = {
      reference,
      status: "error",
      warnings: [
        "this item was still in progress in another call when this call ran, so its outcome was not known yet; this call sent nothing for it",
      ],
      error: {
        code: "conflict",
        message:
          "another apply of this exact queue item was still in progress when this call ran; nothing was sent for it",
        recoverable: true,
        remediation: "Retry.",
      },
    };
    const reader = createQueueReconciliationReader({
      client: context.registry.adapter("lidarr")?.client as never,
      application: "lidarr",
      intent: "ignore_tracking",
      targets: [target],
    });

    rows = [];
    const reconciled = await reader({ items: [inFlight] } as never);
    expect(reconciled.status).toBe("succeeded");
  });

  it("refuses a selection naming one row by two references, sending nothing", async () => {
    for (const selected of [row(501, 7, 32, "example-download-9"), pending(501, 7, 32)] as const) {
      const { context, lidarr } = await stub(() => [selected]);
      const first = await queueReference(context, 501);
      const second = await queueReference(context, 501);
      expect(second).not.toBe(first);
      const intent = selected.status === "delay" ? "remove_pending" : "ignore_tracking";

      const applied = await call(queueResolve, context, {
        intent,
        mode: "apply",
        items: [first, second],
      });
      const error = onlyOutcome(applied).error;
      expect(error?.code, intent).toBe("invalid_input");
      expect(error?.message).toContain("name each queue item once");
      expect(queueWrites(lidarr)).toEqual([]);
    }
  });

  it("refuses a pending release whose queue id another artist's row also carries, sending nothing", async () => {
    let rows: Row[] = [pending(501, 7, 32)];
    const { context, lidarr } = await stub(() => rows);
    const reference = await queueReference(context, 501);

    rows = [...rows, row(501, 30, 118, "example-download-30")];
    for (const intent of ["remove_pending", "force_pending_grab"] as const) {
      const applied = await call(queueResolve, context, {
        intent,
        mode: "apply",
        items: [reference],
      });
      const outcome = onlyOutcome(applied);
      expect(outcome.items?.[0]?.error?.code ?? outcome.error?.code, intent).toBe("conflict");
    }
    expect(queueWrites(lidarr)).toEqual([]);
  });

  it("sends a pending release whose queue id is its own", async () => {
    const { context, lidarr } = await stub(() => [pending(501, 7, 32), ...filler(3)]);
    const reference = await queueReference(context, 501);

    const applied = await call(queueResolve, context, {
      intent: "remove_pending",
      mode: "apply",
      items: [reference],
    });
    expect(onlyOutcome(applied).status).toBe("ok");
    expect(queueWrites(lidarr)).toEqual(["queue/501"]);
  });

  it("reads the whole queue past a malformed tracked state of a row it does not act on", async () => {
    let rows: Row[] = [row(501, 7, 32, "example-download-9")];
    const { context, lidarr } = await stub(() => rows);
    const reference = await queueReference(context, 501);

    rows = [...rows, { ...row(601, 30, 118, "example-download-30"), trackedDownloadState: 5 }];
    const applied = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [reference],
    });
    expect(onlyOutcome(applied).status).toBe("ok");
    expect(queueWrites(lidarr)).toEqual(["queue/501"]);
  });

  it("applies a recorded plan for one row, and a direct retry sends nothing more", async () => {
    const { context, lidarr } = await stub(() => [row(501, 7, 32, "example-download-9")]);
    const reference = await queueReference(context, 501);
    const intent = {
      intent: "blocklist_and_remove",
      replacementSearch: "suppress",
      items: [reference],
    };

    const planned = await call(queueResolve, context, { ...intent, mode: "plan" });
    const applied = await call(queueResolve, context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(onlyOutcome(applied).status).toBe("ok");
    expect(applied.mutation?.receipt?.state).toBe("succeeded");
    expect(deletes(lidarr)).toEqual([
      {
        route: "queue/501",
        method: "DELETE",
        query: {
          removeFromClient: "true",
          blocklist: "true",
          skipRedownload: "true",
          changeCategory: "false",
        },
      },
    ]);

    await call(queueResolve, context, { ...intent, mode: "apply" });
    expect(queueWrites(lidarr)).toEqual(["queue/501"]);
  });

  it("keeps a release the instance refused refused when a lost answer beside it is reconciled", async () => {
    // Release 501 is gone by the time its removal arrives, so the instance
    // refuses it as not found; release 502's is taken and its answer lost.
    const own = pending(501, 7, 32);
    const other = pending(502, 9, 41);
    let rows: Row[] = [own, other];
    let reads = 0;
    const { watched, validated } = watchValidated();
    const { context, state } = await stub(
      () => {
        reads += 1;
        // Two reads mint the references and one is the apply's queue read;
        // every read after that is a removal checking the row is still there.
        return reads > 3 && rows.length === 2 ? [other] : rows;
      },
      { loseQueueAnswers: true },
      watched,
    );
    const first = await queueReference(context, 501);
    const second = await queueReference(context, 502);
    const lost = await call(queueResolve, context, {
      intent: "remove_pending",
      mode: "apply",
      items: [first, second],
    });
    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(onlyOutcome(lost).items?.[0]?.error?.code).toBeDefined();

    rows = [];
    const reconciled = await state.applies.reconcile(
      lost.mutation?.receipt?.reference as string,
      createQueueReconciliationReader({
        client: context.registry.adapter("lidarr")?.client as never,
        application: "lidarr",
        intent: "remove_pending",
        targets: reconciliationTargetsFor(validated()),
      }),
    );
    const record = reconciled.status === "reconciled" ? reconciled.record : undefined;
    expect(record?.state).toBe("succeeded");
    expect(record?.items?.map((item) => [item.reference, item.status])).toEqual([
      [first, "error"],
      [second, "ok"],
    ]);
  });

  it("refuses a selection of two tracked downloads whole, sending nothing", async () => {
    const rows = [row(501, 7, 32, "example-download-9"), row(502, 9, 41, "example-download-10")];
    const { context, lidarr } = await stub(() => rows);
    const first = await queueReference(context, 501);
    const second = await queueReference(context, 502);

    for (const mode of ["plan", "apply"] as const) {
      const result = await call(queueResolve, context, {
        intent: "ignore_tracking",
        mode,
        items: [first, second],
      });
      expect(onlyOutcome(result).error?.code, mode).toBe("invalid_input");
      expect(onlyOutcome(result).error?.message).toContain("resolve one Lidarr download per call");
    }
    expect(queueWrites(lidarr)).toEqual([]);
  });

  it("reads the whole queue past a malformed artist of a row it does not act on", async () => {
    let rows: Row[] = [row(501, 7, 32, "example-download-9")];
    const { context, lidarr } = await stub(() => rows);
    const reference = await queueReference(context, 501);

    rows = [...rows, { ...row(601, 30, 118, "example-download-30"), artistId: "x" }];
    const applied = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [reference],
    });
    expect(onlyOutcome(applied).status).toBe("ok");
    expect(queueWrites(lidarr)).toEqual(["queue/501"]);
  });

  it("keeps a removal the instance acknowledged when a lost one beside it is reconciled", async () => {
    // Release 501's removal was answered; 502's answer was lost. Reconciled
    // against queues the server's own record of the removal cannot hide, so a
    // release queued again under 501's id can be shown.
    const own = pending(501, 7, 32);
    const other = pending(502, 9, 41);
    let rows: Row[] = [own, other];
    const { watched, validated } = watchValidated();
    const { context } = await stub(() => rows, {}, watched);
    const first = await queueReference(context, 501);
    const second = await queueReference(context, 502);
    await call(queueResolve, context, {
      intent: "remove_pending",
      mode: "plan",
      items: [first, second],
    });
    const acknowledged = { reference: first, status: "ok", warnings: [] };
    const reader = createQueueReconciliationReader({
      client: context.registry.adapter("lidarr")?.client as never,
      application: "lidarr",
      intent: "remove_pending",
      targets: reconciliationTargetsFor(validated()),
    });
    const record = {
      items: [
        acknowledged,
        {
          reference: second,
          status: "error",
          warnings: [],
          error: {
            code: "timeout",
            message: "the answer to this request was lost",
            recoverable: true,
            remediation: "Retry.",
          },
        },
      ],
    } as never;

    // 501 is queued again, unchanged, and the lost removal has not taken
    // effect: nothing says the call failed outright.
    expect((await reader(record)).status).toBe("indeterminate");

    // The lost removal has taken effect: the call succeeded, and the
    // acknowledged removal is reported as it was answered.
    rows = [own];
    const settled = await reader(record);
    expect(settled.status).toBe("succeeded");
    const items = settled.status === "succeeded" ? settled.items : undefined;
    expect(items?.[0]).toEqual(acknowledged);
    expect(items?.[1]?.status).toBe("ok");
  });

  it("keeps a configured key the queue row quotes out of the view, the plan, and the apply", async () => {
    let key = "";
    const rows = () => [
      {
        ...row(501, 7, 32, "example-download-9"),
        statusMessages: [{ title: `stalled ${key}`, messages: [`refused with ${key}`] }],
        errorMessage: `refused with ${key}`,
        indexer: `Indexer ${key}`,
        downloadClient: `Client ${key}`,
      },
    ];
    const { context, lidarr } = await stub(rows);
    key = lidarr.apiKey;

    const queue = view(await call(activity, context, { view: "queue", applications: ["lidarr"] }));
    expect(JSON.stringify(queue)).not.toContain(key);
    const item = queue.view === "queue" ? queue.items[0] : undefined;
    expect(item?.evidence.errorMessage).toBe(withheldTextMarker);

    const reference = await queueReference(context, 501);
    for (const mode of ["plan", "apply"] as const) {
      const result = await call(queueResolve, context, {
        intent: "ignore_tracking",
        mode,
        items: [reference],
      });
      expect(onlyOutcome(result).status, mode).toBe("ok");
      expect(JSON.stringify(result), mode).not.toContain(key);
    }
  });

  it("keeps a planted secret in a queue row's messages out of the plan", async () => {
    const secret = "canary-lidarr-queue-77ab";
    const rows = [
      {
        ...row(501, 7, 32, "example-download-9"),
        statusMessages: [{ title: "x", messages: [`see https://tracker.invalid/?key=${secret}`] }],
      },
    ];
    const { context } = await stub(() => rows);
    const reference = await queueReference(context, 501);

    const planned = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "plan",
      items: [reference],
    });
    expect(JSON.stringify(planned)).not.toContain(secret);
  });
});
