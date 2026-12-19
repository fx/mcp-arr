import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createWorkflowState, type WorkflowState } from "../src/state/workflow.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import { type OperationDefinition, operationDefinitions } from "../src/tools/operations.js";
import {
  createQueueReconciliationReader,
  queueResolveHandler,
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
import { fixtureBody } from "./support/library.js";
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

  it("replays a repeated apply and reports each row of a mixed selection on its own", async () => {
    const { context, lidarr } = await lidarrContext();
    const first = await queueReference(context, 1911632034);
    const second = await queueReference(context, 1077270294);
    const args = { intent: "ignore_tracking", mode: "apply", items: [first] };

    await call(queueResolve, context, args);
    const repeated = await call(queueResolve, context, args);
    expect(onlyOutcome(repeated).warnings.join(" ")).toContain("already applied");
    expect(lidarr.queueResolutions).toHaveLength(1);

    // The first row has left the queue; the second is resolved on its own.
    const mixed = await call(queueResolve, context, {
      intent: "remove_from_client_and_delete_data",
      mode: "apply",
      items: [first, second],
    });
    expect(onlyOutcome(mixed).items?.map((item) => item.status)).toEqual(["error", "ok"]);
    expect(onlyOutcome(mixed).items?.[0]?.error?.code).toBe("stale_reference");
    expect(lidarr.queueResolutions.map((resolution) => resolution.queueItemId)).toEqual([
      1911632034, 1077270294,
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

  it("lists every album and artist of the download from one read of the whole queue", async () => {
    const rows = [
      row(501, 7, 32, "example-download-9"),
      row(502, 9, 41, "example-download-9"),
      row(503, 9, 42, "example-download-10"),
    ];
    const { context, lidarr } = await stub(() => rows);
    const reference = await queueReference(context, 501);

    const planned = await call(queueResolve, context, {
      intent: "blocklist_and_remove",
      mode: "plan",
      items: [reference],
      replacementSearch: "allow",
    });
    expect(onlyOutcome(planned).status).toBe("ok");
    expect(summaries(planned)).toEqual(
      expect.arrayContaining([
        "act on the whole download this queue item belongs to, which covers 2 queue row(s): album 32 of artist 7, album 41 of artist 9",
        "the replacement search may search each artist this download covers: artist 7, artist 9",
      ]),
    );
    // Nothing was read scoped to an artist, which would answer one row of the
    // download's two: the row and its download come from the one read.
    expect(lidarr.searches.filter((search) => search.route === "queue/details")).toEqual([]);

    const applied = await call(queueResolve, context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(onlyOutcome(applied).status).toBe("ok");
    expect(deletes(lidarr)).toEqual([
      {
        route: "queue/501",
        method: "DELETE",
        query: {
          removeFromClient: "true",
          blocklist: "true",
          skipRedownload: "false",
          changeCategory: "false",
        },
      },
    ]);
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

  it("refuses to route a download to manual import, which Lidarr is not served for yet", async () => {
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
    expect(onlyOutcome(applied).error?.code).toBe("unsupported_capability");
    expect(queueWrites(lidarr)).toEqual([]);
  });

  it("sends one delete for two selected rows of one download, and reports both", async () => {
    const rows = [row(501, 7, 32, "example-download-9"), row(502, 9, 41, "example-download-9")];
    const { context, lidarr } = await stub(() => rows);
    const first = await queueReference(context, 501);
    const second = await queueReference(context, 502);

    const planned = await call(queueResolve, context, {
      intent: "remove_from_client_and_delete_data",
      mode: "plan",
      items: [first, second],
    });
    expect(onlyOutcome(planned).items?.[1]?.warnings.join(" ")).toContain(
      `same download as ${first}`,
    );
    // The download's extent is disclosed once, not once per row.
    expect(
      summaries(planned).filter((summary) => summary.startsWith("act on the whole")),
    ).toHaveLength(1);

    const applied = await call(queueResolve, context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    const items = onlyOutcome(applied).items ?? [];
    expect(items.map((item) => [item.reference, item.status])).toEqual([
      [first, "ok"],
      [second, "ok"],
    ]);
    expect(items[1]?.warnings.join(" ")).toContain("nothing was sent for this item");
    expect(queueWrites(lidarr)).toEqual(["queue/501"]);
  });

  it("refuses a recorded plan as stale once the download gains or loses a row, sending nothing", async () => {
    const own = row(501, 7, 32, "example-download-9");
    const other = row(502, 9, 41, "example-download-9");
    const changes: readonly (readonly [Row[], Row[]])[] = [
      [[own], [own, other]],
      [[own, other], [own]],
    ];
    for (const [before, after] of changes) {
      let rows = before;
      const { context, lidarr } = await stub(() => rows);
      const reference = await queueReference(context, 501);

      const planned = await call(queueResolve, context, {
        intent: "remove_from_client_and_delete_data",
        mode: "plan",
        items: [reference],
      });
      rows = after;
      const applied = await call(queueResolve, context, {
        mode: "apply",
        plan: planned.mutation?.plan,
      });
      expect(onlyOutcome(applied).error?.code).toBe("stale_plan");
      expect(queueWrites(lidarr)).toEqual([]);
    }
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

  it("reads a download's rows anywhere in a queue up to its bound, in one request", async () => {
    const rows = [
      row(501, 7, 32, "example-download-9"),
      ...filler(4_998),
      row(502, 9, 41, "example-download-9"),
    ];
    const { context, lidarr } = await stub(() => rows);
    const reference = await queueReference(context, 501);
    const before = lidarr.searches.length;

    const planned = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "plan",
      items: [reference],
    });
    expect(summaries(planned)).toContain(
      "act on the whole download this queue item belongs to, which covers 2 queue row(s): album 32 of artist 7, album 41 of artist 9",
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

  it("resolves every remaining queue intent with its exact request, pending ones without the download read", async () => {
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
      // Only a tracked download is read whole; a pending release is one row.
      expect(queuePages(lidarr, before), intent).toEqual(
        intent === "change_category_mark_imported" ? [["1", "5000"]] : [],
      );
    }
  });

  it("removes every row of the download from the queue once one of them is resolved", async () => {
    const rows = [row(501, 7, 32, "example-download-9"), row(502, 9, 41, "example-download-9")];
    const { context } = await stub(() => rows);
    const reference = await queueReference(context, 501);

    await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [reference],
    });
    const queue = view(await call(activity, context, { view: "queue", applications: ["lidarr"] }));
    expect(queue.view === "queue" ? queue.items.map((item) => item.id) : undefined).toEqual([]);
  });

  it("compiles a row from the whole-queue read, refusing one it finds unfinished, sending nothing", async () => {
    // The focused read says the download finished; the whole-queue read, moments
    // later, says it is still downloading. The category change is compiled for
    // a finished download, so neither read is trusted to act on.
    const finished = {
      ...row(501, 7, 32, "example-download-9"),
      status: "completed",
      trackedDownloadState: "importPending",
    };
    const running = { ...row(501, 7, 32, "example-download-9"), status: "downloading" };
    const { context, lidarr } = await stub((route) =>
      route === "queue/details" ? [finished] : [running],
    );
    const reference = await queueReference(context, 501);

    const applied = await call(queueResolve, context, {
      intent: "change_category_mark_imported",
      mode: "apply",
      items: [reference],
    });
    expect(onlyOutcome(applied).items?.[0]?.error?.message).toContain("has not finished");
    expect(queueWrites(lidarr)).toEqual([]);
  });

  it("refuses a row of a download already resolved, named alone later, sending nothing more", async () => {
    // The download went with its first row's request, so its other row is no
    // longer in the queue; were it still listed, Lidarr would answer the delete
    // not found, its download no longer tracked.
    const rows = [row(501, 7, 32, "example-download-9"), row(502, 9, 41, "example-download-9")];
    const { context, lidarr } = await stub(() => rows);
    const first = await queueReference(context, 501);
    const second = await queueReference(context, 502);

    await call(queueResolve, context, { intent: "ignore_tracking", mode: "apply", items: [first] });
    const later = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [second],
    });
    expect(onlyOutcome(later).items?.[0]?.error?.code ?? onlyOutcome(later).error?.code).toBe(
      "stale_reference",
    );
    expect(queueWrites(lidarr)).toEqual(["queue/501"]);
  });

  it("reconciles a lost answer for two rows of one download into both rows' outcomes", async () => {
    let rows = [row(501, 7, 32, "example-download-9"), row(502, 9, 41, "example-download-9")];
    const { watched, validated } = watchValidated();
    const { context, lidarr, state } = await stub(() => rows, { loseQueueAnswers: true }, watched);
    const first = await queueReference(context, 501);
    const second = await queueReference(context, 502);

    const lost = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [first, second],
    });
    const receipt = lost.mutation?.receipt;
    expect(receipt?.state).toBe("outcome_unknown");
    expect(onlyOutcome(lost).items?.map((item) => [item.reference, item.status])).toEqual([
      [first, "error"],
      [second, "error"],
    ]);
    expect(queueWrites(lidarr)).toEqual(["queue/501"]);

    // The instance had acted on the download after all: both rows are gone.
    rows = [];
    const reconciled = await state.applies.reconcile(
      receipt?.reference as string,
      createQueueReconciliationReader({
        client: context.registry.adapter("lidarr")?.client as never,
        application: "lidarr",
        intent: "ignore_tracking",
        targets: reconciliationTargetsFor(validated()),
      }),
    );
    expect(reconciled.status).toBe("reconciled");
    const record = reconciled.status === "reconciled" ? reconciled.record : undefined;
    expect(record?.state).toBe("succeeded");
    expect(record?.items?.map((item) => [item.reference, item.status])).toEqual([
      [first, "ok"],
      [second, "ok"],
    ]);
  });

  for (const [name, reported, code] of [
    ["the queue reports no total", null, "conflict"],
    ["the queue returns fewer rows than its total", 3, "conflict"],
    ["the queue returns more rows than its total", 1, "conflict"],
    // A total that is not a count at all is a malformed answer, refused as one.
    ["the queue reports a fractional total", 2.5, "unexpected_response"],
  ] as const) {
    it(`refuses the plan, sending nothing, when ${name}`, async () => {
      const rows = [row(501, 7, 32, "example-download-9"), row(502, 9, 41, "example-download-9")];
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

  it("refuses a whole download when one of its selected rows cannot be validated", async () => {
    let rows = [row(501, 7, 32, "example-download-9"), row(502, 9, 41, "example-download-9")];
    const { context, lidarr } = await stub(() => rows);
    const first = await queueReference(context, 501);
    const second = await queueReference(context, 502);

    // The second row is now filed under another artist: its reference is stale,
    // and the download it still belongs to is not acted on through the first.
    rows = [row(501, 7, 32, "example-download-9"), row(502, 13, 41, "example-download-9")];
    const applied = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [first, second],
    });
    expect(onlyOutcome(applied).items?.map((item) => [item.reference, item.error?.code])).toEqual([
      [first, "conflict"],
      [second, "stale_reference"],
    ]);
    expect(queueWrites(lidarr)).toEqual([]);
  });

  it("refuses a whole download when one of its selected rows now names no download", async () => {
    let rows = [row(501, 7, 32, "example-download-9"), row(502, 9, 41, "example-download-9")];
    const { context, lidarr } = await stub(() => rows);
    const first = await queueReference(context, 501);
    const second = await queueReference(context, 502);

    // The first row lost its download id; what it was shown under is still
    // the download the second row belongs to, so neither acts on it.
    rows = [{ ...row(501, 7, 32, "example-download-9"), downloadId: null }, rows[1] as Row];
    const applied = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [first, second],
    });
    expect(onlyOutcome(applied).items?.map((item) => [item.reference, item.error?.code])).toEqual([
      [first, "conflict"],
      [second, "conflict"],
    ]);
    expect(queueWrites(lidarr)).toEqual([]);
  });

  it("reconciles a lost answer as applied only once every row of the download is gone from a complete read", async () => {
    let rows = [row(501, 7, 32, "example-download-9"), row(502, 9, 41, "example-download-9")];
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

    // The selected row is gone but another row of its download is not.
    rows = [row(502, 9, 41, "example-download-9")];
    expect((await reconcile()).status).toBe("indeterminate");
    // Every row the plan read is gone, but the download is queued again under
    // a row it did not read.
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

  it("reconciles a lost pending removal from the row's own read, however long the queue", async () => {
    const held = pending(501, 7, 32);
    let rows = [held, ...filler(5_000)];
    const { watched, validated } = watchValidated();
    const { context, state } = await stub(() => rows, { loseQueueAnswers: true }, watched);
    const reference = await queueReference(context, 501);
    const lost = await call(queueResolve, context, {
      intent: "remove_pending",
      mode: "apply",
      items: [reference],
    });
    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");

    // The release was discarded after all. A pending release is one row, read
    // on its own, so a queue past the bound does not leave it undecided.
    rows = filler(5_001);
    const reconciled = await state.applies.reconcile(
      lost.mutation?.receipt?.reference as string,
      createQueueReconciliationReader({
        client: context.registry.adapter("lidarr")?.client as never,
        application: "lidarr",
        intent: "remove_pending",
        targets: reconciliationTargetsFor(validated()),
      }),
    );
    expect(reconciled.status === "reconciled" && reconciled.record.state).toBe("succeeded");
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

  it("says how many requests a plan sends when selected rows share a download", async () => {
    const rows = [
      row(501, 7, 32, "example-download-9"),
      row(502, 9, 41, "example-download-9"),
      row(503, 9, 42, "example-download-10"),
    ];
    const { context } = await stub(() => rows);
    const selected = [
      await queueReference(context, 501),
      await queueReference(context, 502),
      await queueReference(context, 503),
    ];

    const shared = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "plan",
      items: selected,
    });
    expect(onlyOutcome(shared).warnings).toContain(
      "3 queue item(s) will be resolved with 2 request(s), one for each download they belong to",
    );
    const apart = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "plan",
      items: [selected[0], selected[2]],
    });
    expect(onlyOutcome(apart).warnings).toContain(
      "2 queue item(s) will be resolved, each independently",
    );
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

  it("shares no replayed success with another row of a download queued again", async () => {
    // Lidarr derives a row's queue id from the client, the download id, and
    // the album, so the download queued again comes back under the same ids.
    // Each queue is a fresh instance sharing this server's state, as one
    // instance would after the first rows were gone.
    const state = createWorkflowState();
    const rows = () => [
      row(501, 7, 32, "example-download-9"),
      row(502, 9, 41, "example-download-9"),
    ];
    const first = await stub(rows, {}, undefined, state);
    const oldA = await queueReference(first.context, 501);
    await call(queueResolve, first.context, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [oldA],
    });

    const again = await stub(rows, {}, undefined, state);
    const freshB = await queueReference(again.context, 502);
    const applied = await call(queueResolve, again.context, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [oldA, freshB],
    });
    const items = onlyOutcome(applied).items ?? [];
    expect(items[0]?.warnings.join(" ")).toContain("already applied");
    expect(items[1]?.status).toBe("error");
    expect(items[1]?.error?.code).toBe("conflict");
    expect(items[1]?.error?.message).toContain("fresh queue references");
    expect(queueWrites(again.lidarr)).toEqual([]);
  });

  it("keeps a row refused beside a replayed one refused when its download is reconciled", async () => {
    let rows = [row(501, 7, 32, "example-download-9"), row(502, 9, 41, "example-download-9")];
    const { watched, validated } = watchValidated();
    const { context, state } = await stub(() => rows, { loseQueueAnswers: true }, watched);
    const first = await queueReference(context, 501);
    const second = await queueReference(context, 502);

    // The first row's answer is lost, so its receipt is unresolved; selected
    // again beside the second, it is replayed and the second is refused.
    await call(queueResolve, context, { intent: "ignore_tracking", mode: "apply", items: [first] });
    const replayed = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [first, second],
    });
    expect(replayed.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(onlyOutcome(replayed).items?.[1]?.error?.code).toBe("conflict");

    rows = [];
    const reconciled = await state.applies.reconcile(
      replayed.mutation?.receipt?.reference as string,
      createQueueReconciliationReader({
        client: context.registry.adapter("lidarr")?.client as never,
        application: "lidarr",
        intent: "ignore_tracking",
        targets: reconciliationTargetsFor(validated()),
      }),
    );
    const record = reconciled.status === "reconciled" ? reconciled.record : undefined;
    expect(record?.items?.find((item) => item.reference === second)?.error?.code).toBe("conflict");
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
