import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { describeApplication } from "../src/applications.js";
import type { FetchLike } from "../src/http/client.js";
import { createWorkflowState } from "../src/state/workflow.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import type { ToolResult } from "../src/tools/results.js";
import type { ActivityViewResult } from "../src/tools/schemas/activity-results.js";
import {
  type FixtureInstance,
  instanceEnvironment,
  startFixtureInstance,
} from "./support/instance-server.js";
import { fixtureBody } from "./support/library.js";
import {
  createTestToolContext,
  jsonResponse,
  lidarrEnvironment,
  loadStatusFixtures,
} from "./support/tool-context.js";

/**
 * Lidarr queue resolution through the `arr` tools.
 *
 * A Lidarr queue row is one album of a download, and deleting it acts on the
 * whole download. The recorded instance holds no download of several albums,
 * so those cases run
 * against a stub answering inline rows shaped like the recorded ones; the
 * single-album cases run against the loopback stand-in over the recorded
 * fixtures. Every write is asserted on the stub that received it.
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

  it("establishes the download's extent from the paged queue walk and discloses it", async () => {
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
    const walk = lidarr.searches
      .slice(before)
      .filter((search) => search.route === "queue")
      .map((search) => Object.fromEntries(search.query));
    expect(walk).toEqual([
      {
        includeUnknownArtistItems: "true",
        includeArtist: "true",
        includeAlbum: "true",
        page: "1",
        pageSize: "500",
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

interface StubOptions {
  /** The queue rows the paged route answers, in order. */
  rows: () => readonly Record<string, unknown>[];
  /** What the paged queue reports as its total, where it differs from the rows. */
  total?: number;
}

interface Stub {
  readonly context: ToolContext;
  readonly deleted: { readonly route: string; readonly query: Record<string, string> }[];
  readonly sent: string[];
  readonly reads: { readonly route: string; readonly query: URLSearchParams }[];
}

describe("Lidarr downloads of several albums", () => {
  let queueRecord: Record<string, unknown>;
  let statuses: Awaited<ReturnType<typeof loadStatusFixtures>>;

  beforeAll(async () => {
    const queue = await fixtureBody<{ records: Record<string, unknown>[] }>("lidarr", "queue");
    const row = queue.records.find((record) => record.status === "warning");
    if (row === undefined) {
      throw new Error("Expected a recorded queue row");
    }
    queueRecord = row;
    statuses = await loadStatusFixtures();
  });

  /** One row of a download, shaped like the recorded one. */
  function row(id: number, artistId: number, albumId: number, downloadId: string) {
    return { ...queueRecord, id, artistId, albumId, downloadId };
  }

  function stub(options: StubOptions): Stub {
    const deleted: Stub["deleted"] = [];
    const sent: string[] = [];
    const reads: Stub["reads"] = [];
    const prefix = `${describeApplication("lidarr").apiBasePath}/`;
    const fetch: FetchLike = (input, init) => {
      const url = new URL(input);
      const route = url.pathname.slice(url.pathname.indexOf(prefix) + prefix.length);
      const query = url.searchParams;
      if (init.method === "DELETE") {
        deleted.push({ route, query: Object.fromEntries(query) });
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      if (init.method === "POST" || init.method === "PUT") {
        sent.push(`${init.method} ${route}`);
        return Promise.resolve(jsonResponse({}));
      }
      reads.push({ route, query });
      const rows = options.rows();
      switch (route) {
        case "system/status":
          return Promise.resolve(jsonResponse(statuses.get("lidarr")?.body));
        case "queue": {
          const page = Number(query.get("page"));
          const size = Number(query.get("pageSize"));
          return Promise.resolve(
            jsonResponse({
              page,
              pageSize: size,
              totalRecords: options.total ?? rows.length,
              records: rows.slice((page - 1) * size, page * size),
            }),
          );
        }
        case "queue/details": {
          // Scoped to one artist, as the real route is: it never answers the
          // other artists' rows of the same download.
          const artist = query.get("artistId");
          return Promise.resolve(
            jsonResponse(rows.filter((record) => String(record.artistId) === artist)),
          );
        }
        default:
          return Promise.resolve(jsonResponse({ message: "not found" }, 404));
      }
    };
    return {
      context: createTestToolContext({
        environment: lidarrEnvironment,
        fetch,
        state: createWorkflowState(),
      }),
      deleted,
      sent,
      reads,
    };
  }

  it("lists every album and artist of the download, though one artist's details show one row", async () => {
    const rows = [
      row(501, 7, 32, "example-download-9"),
      row(502, 9, 41, "example-download-9"),
      row(503, 9, 42, "example-download-10"),
    ];
    const { context, deleted, reads } = stub({ rows: () => rows });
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
    // The row's own state was read scoped to its artist; its download's extent
    // was not taken from that read, which answered one row of the two.
    expect(
      reads
        .filter((read) => read.route === "queue/details")
        .map((read) => read.query.get("artistId")),
    ).toEqual(["7"]);

    const applied = await call(queueResolve, context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(onlyOutcome(applied).status).toBe("ok");
    expect(deleted).toEqual([
      {
        route: "queue/501",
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
      const { context, deleted } = stub({ rows: () => [row(501, 7, 32, "example-download-9")] });
      const reference = await queueReference(context, 501);
      await call(queueResolve, context, { intent, mode: "apply", items: [reference], ...extra });
      expect(deleted, intent).toEqual([
        {
          route: "queue/501",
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
    const { context, deleted, sent } = stub({ rows: () => [finished] });
    const reference = await queueReference(context, 501);

    const applied = await call(queueResolve, context, {
      intent: "route_to_manual_import",
      mode: "apply",
      items: [reference],
    });
    expect(onlyOutcome(applied).error?.code).toBe("unsupported_capability");
    expect(deleted).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("sends one delete for two selected rows of one download, and reports both", async () => {
    const rows = [row(501, 7, 32, "example-download-9"), row(502, 9, 41, "example-download-9")];
    const { context, deleted } = stub({ rows: () => rows });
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
    expect(deleted.map((entry) => entry.route)).toEqual(["queue/501"]);
  });

  it("refuses a recorded plan as stale once the download gains or loses a row, sending nothing", async () => {
    const own = row(501, 7, 32, "example-download-9");
    const other = row(502, 9, 41, "example-download-9");
    const changes: readonly (readonly [Record<string, unknown>[], Record<string, unknown>[]])[] = [
      [[own], [own, other]],
      [[own, other], [own]],
    ];
    for (const [before, after] of changes) {
      let rows = before;
      const { context, deleted } = stub({ rows: () => rows });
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
      expect(deleted).toEqual([]);
    }
  });

  it("finds the download's rows on every page of the walk", async () => {
    const filler = Array.from({ length: 600 }, (_, index) =>
      row(10_000 + index, 30, 118, `example-download-${String(100 + index)}`),
    );
    const rows = [
      row(501, 7, 32, "example-download-9"),
      ...filler,
      row(502, 9, 41, "example-download-9"),
    ];
    const { context, reads } = stub({ rows: () => rows });
    const reference = await queueReference(context, 501);
    const before = reads.length;

    const planned = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "plan",
      items: [reference],
    });
    expect(summaries(planned)).toContain(
      "act on the whole download this queue item belongs to, which covers 2 queue row(s): album 32 of artist 7, album 41 of artist 9",
    );
    expect(
      reads
        .slice(before)
        .filter((read) => read.route === "queue")
        .map((read) => [read.query.get("page"), read.query.get("pageSize")]),
    ).toEqual([
      ["1", "500"],
      ["2", "500"],
    ]);
  });

  it("refuses as a conflict, sending nothing, when the walk reaches its bound first", async () => {
    const filler = Array.from({ length: 5_000 }, (_, index) =>
      row(10_000 + index, 30, 118, `example-download-${String(100 + index)}`),
    );
    const rows = [...filler, row(501, 7, 32, "example-download-9")];
    const { context, deleted } = stub({ rows: () => rows });
    const reference = await queueReference(context, 10_000);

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
    expect(deleted).toEqual([]);
  });

  it("keeps a planted secret in a queue row's messages out of the plan", async () => {
    const secret = "canary-lidarr-queue-77ab";
    const rows = [
      {
        ...row(501, 7, 32, "example-download-9"),
        statusMessages: [{ title: "x", messages: [`see https://tracker.invalid/?key=${secret}`] }],
      },
    ];
    const { context } = stub({ rows: () => rows });
    const reference = await queueReference(context, 501);

    const planned = await call(queueResolve, context, {
      intent: "ignore_tracking",
      mode: "plan",
      items: [reference],
    });
    expect(JSON.stringify(planned)).not.toContain(secret);
  });
});
