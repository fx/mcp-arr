import { beforeEach, describe, expect, it } from "vitest";
import { downloadIdentity } from "../src/adapters/activity/parse.js";
import { defaultScanLimit } from "../src/adapters/library/paging.js";
import type { FetchLike } from "../src/http/client.js";
import { createWorkflowState, type WorkflowState } from "../src/state/workflow.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import { type OperationDefinition, operationDefinitions } from "../src/tools/operations.js";
import {
  createQueueReconciliationReader,
  queueResolveHandler,
  queueResolvePreconditions,
  reconciliationTargetsFor,
} from "../src/tools/queue-resolve.js";
import type { ToolResult } from "../src/tools/results.js";
import { activityFixture } from "./support/activity.js";
import { instanceEnvironment, startFixtureInstance } from "./support/instance-server.js";
import { callMediaTool, createMediaContext } from "./support/media.js";
import { createActivityInstances } from "./support/media-activity.js";
import {
  allApplicationsEnvironment,
  createTestToolContext,
  jsonResponse,
  testApiKeys,
} from "./support/tool-context.js";

/**
 * `arr_queue_resolve` plan, apply, and reconciliation, end to end.
 *
 * The tool is not registered yet — task 3 of change 0006 does that — so the
 * operation registry these tests run against is the real one with the queue
 * variants paired to this change's handler and precondition reader. That
 * pairing is exactly what task 3 will add, so everything below exercises the
 * real dispatcher: plan recording, read-set comparison, receipts, replay, and
 * settlement all belong to it and none of them is simulated here.
 *
 * Every queue reference is obtained the way a caller obtains one, by running
 * `arr_activity_query` against the same context first. Nothing is hand-minted.
 */

const resolveTool = findToolDefinition("arr_queue_resolve") as ToolDefinition;
const queryTool = findToolDefinition("arr_activity_query") as ToolDefinition;

/** The registry task 3 will produce, assembled here so the tests can run now. */
const operations: readonly OperationDefinition[] = operationDefinitions.map((operation) =>
  operation.tool === "arr_queue_resolve"
    ? {
        ...operation,
        handler: queueResolveHandler,
        readPreconditions: queueResolvePreconditions,
      }
    : operation,
);

const canary = "CANARY-QUEUE-APPLY-77";

interface QueueRow extends Record<string, unknown> {
  id: number;
  status: string;
}

/** Where each application keeps one title's history, and the version its fixtures record. */
const applicationFacts = {
  sonarr: { appName: "Sonarr", version: "4.0.19.2979", historyRoute: "history/series" },
  radarr: { appName: "Radarr", version: "6.3.0.10514", historyRoute: "history/movie" },
} as const;

interface Instance {
  readonly application: keyof typeof applicationFacts;
  readonly fetch: (input: string, init: RequestInit) => Promise<Response>;
  readonly requests: { method: string; route: string; query: URLSearchParams }[];
  rows: QueueRow[];
  blocklist: Record<string, unknown>[];
  history: Record<string, unknown>[];
  commands: Record<string, unknown>[];
  /**
   * How a delete behaves, so each lost-answer shape can be produced
   * deliberately. `lose` never applies the change and then drops the
   * connection; `lose_after_applying` applies it first, which is the realistic
   * case — the instance did the work and only the answer went missing.
   */
  deleteBehavior: "accept" | "lose" | "lose_after_applying" | "refuse";
  /** Ids whose delete applies and then loses its answer, whatever the mode. */
  loseFor: Set<number>;
  /** Ids whose delete is accepted even under `lose`. */
  acceptFor: Set<number>;
  /** Ids whose delete is refused, whatever the mode. */
  refuseFor: Set<number>;
  /** The version this instance reports, so a plan can be aged by an upgrade. */
  version: string;
  unreachable: boolean;
  /** Answers a scoped queue read made after a write, from the recorded answer's rows still queued. */
  detailsAfterWrite?: (recorded: readonly QueueRow[]) => unknown;
  /** What else changes on the instance when a write is lost under `lose`. */
  onLoss?: () => void;
  /** Which history read, before or after a write, fails. */
  historyFails?: "before_write" | "after_write";
}

/**
 * A Sonarr, or a Radarr, whose queue this test can change.
 *
 * The rows start as the recorded, version-labelled queue fixture, so what the
 * readers parse is a real payload rather than a hand-written one; only the
 * mutations below alter it. Writes are applied to its own copy, so a test can
 * assert both what was sent and what a later read would see.
 */
async function createInstance(application: Instance["application"] = "sonarr"): Promise<Instance> {
  const { appName, version, historyRoute } = applicationFacts[application];
  const fixture = await activityFixture<{ records: QueueRow[] }>(application, "queue");
  const details = await activityFixture<QueueRow[]>(application, "queue/details");
  const marked = (record: QueueRow): QueueRow => ({
    ...record,
    title: `${String(record.title)} ${canary}`,
    // A pending release is recorded without a download id, and keeps none.
    ...(record.downloadId === undefined ? {} : { downloadId: canary }),
    outputPath: `/downloads/${canary}/payload`,
    errorMessage: `stalled at /downloads/${canary}`,
  });
  const written = () => instance.requests.some((request) => request.method !== "GET");
  const instance: Instance = {
    application,
    requests: [],
    rows: fixture.records.map(marked),
    blocklist: [],
    history: [],
    commands: [],
    deleteBehavior: "accept",
    loseFor: new Set<number>(),
    acceptFor: new Set<number>(),
    refuseFor: new Set<number>(),
    version,
    unreachable: false,
    fetch: async (input, init) => {
      const url = new URL(input);
      // The configured Sonarr URL carries a path prefix, so the route is what
      // follows the versioned API base rather than what follows the host.
      const route = url.pathname.slice(url.pathname.indexOf("/api/v3/") + "/api/v3/".length);
      const method = init.method ?? "GET";
      instance.requests.push({ method, route, query: url.searchParams });

      if (instance.unreachable) {
        throw new Error("connection refused");
      }
      if ((init.headers as Record<string, string>)["X-Api-Key"] !== testApiKeys[application]) {
        return jsonResponse({ message: "unauthorized" }, 401);
      }

      if (method === "DELETE" || method === "POST") {
        const id = Number(route.split("/").at(-1));
        if (instance.deleteBehavior === "refuse") {
          return jsonResponse({ message: "rejected" }, 400);
        }
        if (instance.refuseFor.has(id)) {
          return jsonResponse({ message: "rejected" }, 400);
        }
        if (instance.loseFor.has(id)) {
          instance.rows = instance.rows.filter((row) => row.id !== id);
          throw new Error("socket hang up");
        }
        if (instance.deleteBehavior === "lose" && !instance.acceptFor.has(id)) {
          instance.onLoss?.();
          throw new Error("socket hang up");
        }
        if (instance.deleteBehavior === "lose_after_applying") {
          instance.rows = instance.rows.filter((row) => row.id !== id);
          throw new Error("socket hang up");
        }
        instance.rows = instance.rows.filter((row) => row.id !== id);
        return new Response(null, { status: 204 });
      }

      switch (route) {
        case "system/status":
          return jsonResponse({ appName, version: instance.version });
        case "queue":
          return jsonResponse({
            page: 1,
            pageSize: instance.rows.length,
            totalRecords: instance.rows.length,
            records: instance.rows,
          });
        case "queue/details":
          if (instance.detailsAfterWrite !== undefined && written()) {
            const queued = details.filter(({ id }) => instance.rows.some((row) => row.id === id));
            return jsonResponse(instance.detailsAfterWrite(queued.map(marked)));
          }
          return jsonResponse(instance.rows);
        case "blocklist":
          return jsonResponse({
            page: 1,
            pageSize: instance.blocklist.length,
            totalRecords: instance.blocklist.length,
            records: instance.blocklist,
          });
        case historyRoute:
          if (instance.historyFails === (written() ? "after_write" : "before_write")) {
            return jsonResponse({ message: "busy" }, 500);
          }
          return jsonResponse(instance.history);
        case "command":
          return jsonResponse(instance.commands);
        default:
          return jsonResponse({ message: "unknown route" }, 404);
      }
    },
  };
  return instance;
}

let instance: Instance;
let state: WorkflowState;
let context: ToolContext;

async function start(application?: Instance["application"]): Promise<void> {
  instance = await createInstance(application);
  state = createWorkflowState();
  context = createTestToolContext({
    environment: { ...allApplicationsEnvironment },
    fetch: instance.fetch,
    state,
    operations,
  });
}

beforeEach(() => start());

async function run(definition: ToolDefinition, args: unknown): Promise<ToolResult<unknown>> {
  const parsed = definition.inputSchema.safeParse(args);
  if (!parsed.success) {
    throw new Error(`Arguments rejected by the published schema: ${parsed.error.message}`);
  }
  const result = await definition.handle(context, parsed.data);
  expect(definition.outputSchema.safeParse(result).success).toBe(true);
  return result;
}

/** The queue references a caller would hold, obtained the way a caller gets them. */
async function queueReferences(): Promise<readonly string[]> {
  const result = await run(queryTool, {
    view: "queue",
    detail: "summary",
    applications: [instance.application],
  });
  const outcome = result.applications[0];
  if (outcome?.status !== "ok" || outcome.data === undefined) {
    throw new Error(`The queue query did not succeed: ${outcome?.error?.code ?? "no outcome"}`);
  }
  const data = outcome.data as { view: string; items: readonly { reference: string }[] };
  return data.items.map((item) => item.reference);
}

/** The reference for one fixture row, by the upstream identifier it stands for. */
async function referenceFor(queueItemId: number): Promise<string> {
  const references = await queueReferences();
  const index = instance.rows.findIndex((row) => row.id === queueItemId);
  const reference = references[index];
  if (reference === undefined) {
    throw new Error(`No reference was published for queue item ${String(queueItemId)}`);
  }
  return reference;
}

function outcomeOf(result: ToolResult<unknown>) {
  const outcome = result.applications[0];
  if (outcome === undefined) {
    throw new Error("The result carried no application outcome");
  }
  return outcome;
}

function deletes(): { route: string; query: URLSearchParams }[] {
  return instance.requests.filter((request) => request.method === "DELETE");
}

/** Has a scoped queue read after a write find one recorded row changed. */
function changeRowAfterWrite(id: number, fields: Record<string, unknown>): void {
  instance.detailsAfterWrite = (recorded) =>
    recorded.map((row) => (row.id === id ? { ...row, ...fields } : row));
}

// 501 is still downloading in the recorded fixture, 502 is the blocked import, and 503 the pending
// release.
const downloading = 501;
const blockedImport = 502;
const pendingRelease = 503;
/** The fixture's other tracked row: warning status, import pending. */
const importPending = 504;

describe("queue resolution plan mode", () => {
  it("plans a removal without sending anything and discloses its effects", async () => {
    const reference = await referenceFor(blockedImport);
    const result = await run(resolveTool, {
      intent: "remove_from_client_and_delete_data",
      mode: "plan",
      items: [reference],
    });

    expect(outcomeOf(result).status).toBe("ok");
    expect(result.mutation?.plan).toMatch(/^pln_/u);
    expect(result.mutation?.requestedEffects.map((effect) => effect.summary).join(" | ")).toContain(
      "delete the data it downloaded",
    );
    expect(result.mutation?.predictedEffects.length).toBeGreaterThan(0);
    // One observation for the selected row, one for the instance version the
    // flags were compiled against.
    expect(result.mutation?.readSet?.map((entry) => entry.key.split(":")[0]).sort()).toEqual([
      "instance",
      "queue",
    ]);
    // Planning reads; it never writes.
    expect(deletes()).toHaveLength(0);
    expect(instance.rows.some((row) => row.id === blockedImport)).toBe(true);
  });

  it("predicts nothing when no selected row can be resolved", async () => {
    const reference = await referenceFor(pendingRelease);
    // A pending release refuses a tracked intent before any upstream request.
    const result = await run(resolveTool, {
      intent: "remove_from_client_and_delete_data",
      mode: "plan",
      items: [reference],
    });

    expect(result.mutation?.predictedEffects).toEqual([]);
    expect(outcomeOf(result).items?.[0]?.status).toBe("error");
    expect(deletes()).toHaveLength(0);
  });
});

describe("queue resolution apply mode", () => {
  it("applies a direct intent and sends the reviewed request", async () => {
    const reference = await referenceFor(blockedImport);
    const result = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [reference],
    });

    expect(outcomeOf(result).status).toBe("ok");
    expect(result.mutation?.receipt?.state).toBe("succeeded");

    const sent = deletes();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.route).toBe(`queue/${String(blockedImport)}`);
    expect(Object.fromEntries(sent[0]?.query ?? [])).toEqual({
      removeFromClient: "false",
      blocklist: "false",
      skipRedownload: "true",
      changeCategory: "false",
    });
    expect(instance.rows.some((row) => row.id === blockedImport)).toBe(false);
  });

  it("applies a recorded plan and refuses one whose state moved", async () => {
    const reference = await referenceFor(blockedImport);
    const planned = await run(resolveTool, {
      intent: "blocklist_and_remove",
      mode: "plan",
      items: [reference],
      replacementSearch: "suppress",
    });
    const plan = planned.mutation?.plan as string;

    // The row's tracked state moves the way a real import completing would.
    const row = instance.rows.find((candidate) => candidate.id === blockedImport) as QueueRow;
    row.trackedDownloadState = "imported";

    const stale = await run(resolveTool, { mode: "apply", plan });
    expect(outcomeOf(stale).error?.code).toBe("stale_plan");
    expect(deletes()).toHaveLength(0);
  });

  it("refuses a plan made against a different instance version", async () => {
    // The compiled flags are gated on the instance's version, so a plan made
    // against one that vouches for them must not be applied after a downgrade
    // that does not — it would silently recompile into a different request.
    const reference = await referenceFor(blockedImport);
    const planned = await run(resolveTool, {
      intent: "change_category_mark_imported",
      mode: "plan",
      items: [reference],
    });
    expect(planned.mutation?.readSet?.some((entry) => entry.key === "instance:version")).toBe(true);

    instance.version = "4.0.19.2980";
    const stale = await run(resolveTool, {
      mode: "apply",
      plan: planned.mutation?.plan as string,
    });

    expect(outcomeOf(stale).error?.code).toBe("stale_plan");
    expect(outcomeOf(stale).error?.message).toContain("instance:version");
    expect(deletes()).toHaveLength(0);
  });

  it("applies a plan whose state has not moved", async () => {
    const reference = await referenceFor(blockedImport);
    const planned = await run(resolveTool, {
      intent: "blocklist_and_remove",
      mode: "plan",
      items: [reference],
      replacementSearch: "allow",
    });

    const applied = await run(resolveTool, {
      mode: "apply",
      plan: planned.mutation?.plan as string,
    });

    expect(outcomeOf(applied).status).toBe("ok");
    expect(Object.fromEntries(deletes()[0]?.query ?? [])).toEqual({
      removeFromClient: "true",
      blocklist: "true",
      skipRedownload: "false",
      changeCategory: "false",
    });
  });

  it("reports each selected row independently when one is stale", async () => {
    const references = await queueReferences();
    const first = await referenceFor(blockedImport);
    const warning = references.find((candidate) => candidate !== first) as string;
    // The second row leaves the queue between the reference being minted and
    // the mutation being applied.
    instance.rows = instance.rows.filter(
      (row) => row.id === blockedImport || row.status === "delay",
    );

    const result = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [first, warning],
    });

    const items = outcomeOf(result).items ?? [];
    expect(items).toHaveLength(2);
    expect(items.filter((item) => item.status === "ok")).toHaveLength(1);
    const failed = items.find((item) => item.status === "error");
    expect(failed?.error?.code).toBe("stale_reference");
    // The healthy row was still resolved: a bulk mutation is not transactional.
    expect(deletes()).toHaveLength(1);
  });

  it("records each item of a bulk apply before its own request", async () => {
    // The change document requires a per-item apply record before each
    // non-idempotent request, and this is what that buys: an item resolved
    // inside a bulk call is not sent again when it is later named on its own.
    const references = await queueReferences();
    const first = await referenceFor(blockedImport);
    const second = references.find((candidate) => candidate !== first) as string;

    const bulk = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [first, second],
    });
    expect(outcomeOf(bulk).items?.filter((item) => item.status === "ok")).toHaveLength(2);
    expect(deletes()).toHaveLength(2);

    const alone = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [first],
    });

    expect(alone.applications[0]?.warnings.join(" ")).toContain("already settled as succeeded");
    // Nothing was sent a second time for a row the bulk call had resolved.
    expect(deletes()).toHaveLength(2);
  });

  it("records the sending item of a mixed selection too", async () => {
    // One valid row beside one that has gone stale. The valid row still sends,
    // so it still needs a record of its own — deciding by how many items will
    // send rather than by how many were named would leave it without one.
    const references = await queueReferences();
    const first = await referenceFor(blockedImport);
    const stale = references.find((candidate) => candidate !== first) as string;
    const staleId = instance.rows.find(
      (row) => row.id !== blockedImport && row.status !== "delay",
    )?.id;
    instance.rows = instance.rows.filter((row) => row.id !== staleId);

    const mixed = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [first, stale],
    });
    expect(outcomeOf(mixed).items?.filter((item) => item.status === "error")).toHaveLength(1);
    expect(deletes()).toHaveLength(1);

    const alone = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [first],
    });

    expect(alone.applications[0]?.warnings.join(" ")).toContain("already settled as succeeded");
    expect(deletes()).toHaveLength(1);
  });

  it("replays the outcome a per-item receipt retained, not one rebuilt from its state", async () => {
    // The first row's answer is lost inside a bulk call and reconciled against
    // upstream state. What that reconciliation established is recorded on the
    // item's own receipt, and a later single-item apply has to be answered with
    // it — a rebuilt outcome would replace the reason with a bare note.
    const references = await queueReferences();
    const first = await referenceFor(blockedImport);
    const second = references.find(
      (candidate) => candidate !== first && candidate !== references[2],
    ) as string;
    instance.loseFor = new Set([blockedImport]);

    const bulk = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [first, second],
    });
    const applied = outcomeOf(bulk).items?.find((item) => item.reference === first);
    expect(applied?.status).toBe("ok");
    expect(applied?.warnings.join(" ")).toContain("upstream state confirms it was applied");

    const alone = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [first],
    });

    // The item keeps the reason the receipt retained; the note that nothing was
    // sent again belongs to the call, which is where the dispatcher puts it.
    const replayed = outcomeOf(alone).items?.[0];
    expect(replayed?.status).toBe("ok");
    expect(replayed?.warnings.join(" ")).toContain("upstream state confirms it was applied");
    expect(outcomeOf(alone).warnings.join(" ")).toContain("already settled as succeeded");
    expect(deletes()).toHaveLength(2);
  });

  it("keeps a call open when a replayed item's outcome was never established", async () => {
    const references = await queueReferences();
    const first = await referenceFor(blockedImport);
    const second = references.find(
      (candidate) => candidate !== first && candidate !== references[2],
    ) as string;

    // The first row is applied alone and its answer is lost.
    instance.deleteBehavior = "lose";
    const lost = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [first],
    });
    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
    instance.deleteBehavior = "accept";

    // A later bulk call names it again beside a healthy row. The healthy row is
    // resolved; the unresolved one is repeated as an error and must keep this
    // call's own receipt reconcilable rather than closing it as a success.
    const bulk = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [first, second],
    });

    const items = outcomeOf(bulk).items ?? [];
    expect(items.find((item) => item.reference === first)?.status).toBe("error");
    expect(items.find((item) => item.reference === second)?.status).toBe("ok");
    expect(bulk.mutation?.receipt?.state).toBe("outcome_unknown");
  });

  it("claims a record for the sending rows of an inspect-and-send selection", async () => {
    // Where both per-item defects meet: a selection carrying a routed manual
    // import beside a row that really sends. The route must claim no record —
    // it performs no upstream request, so one would stand for a mutation that
    // never existed — while the sending row must still claim one, which is what
    // stops a later direct apply of it being sent a second time.
    const first = await referenceFor(blockedImport);
    // The other tracked row a manual import can be routed for: the fixture's
    // import-pending one. The downloading row would be refused on its state,
    // which is a different test.
    const second = await referenceFor(importPending);

    const mixed = await run(resolveTool, {
      intent: "route_to_manual_import",
      mode: "apply",
      items: [first, second],
    });
    expect(outcomeOf(mixed).items?.every((item) => item.status === "ok")).toBe(true);
    expect(deletes()).toHaveLength(0);

    // Nothing was recorded for either route, so resolving one of those rows for
    // real afterwards is still sent rather than answered from a receipt.
    const sent = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [first, second],
    });
    expect(outcomeOf(sent).items?.every((item) => item.status === "ok")).toBe(true);
    expect(deletes()).toHaveLength(2);

    // And that sending row did claim its own record, so naming it alone now is
    // answered from the receipt instead of being sent again.
    const alone = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [first],
    });
    expect(alone.applications[0]?.warnings.join(" ")).toContain("already settled as succeeded");
    expect(deletes()).toHaveLength(2);
  });

  it("answers a repeated apply from its receipt instead of sending again", async () => {
    const reference = await referenceFor(blockedImport);
    const args = { intent: "ignore_tracking", mode: "apply", items: [reference] };

    const first = await run(resolveTool, args);
    const second = await run(resolveTool, args);

    expect(first.mutation?.receipt?.reference).toBe(second.mutation?.receipt?.reference);
    expect(second.applications[0]?.warnings.join(" ")).toContain("already settled as succeeded");
    expect(deletes()).toHaveLength(1);
  });

  it("resolves a lost answer against upstream state before reporting it", async () => {
    // The instance applied the delete and the answer never arrived. Asking the
    // queue immediately is what turns an unknown outcome into a known one, and
    // it is the reason reconciliation is reachable without a second tool call.
    const reference = await referenceFor(blockedImport);
    instance.deleteBehavior = "lose_after_applying";

    const result = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [reference],
    });

    const item = outcomeOf(result).items?.[0];
    expect(item?.status).toBe("ok");
    expect(item?.warnings.join(" ")).toContain("upstream state confirms it was applied");
    expect(result.mutation?.receipt?.state).toBe("succeeded");
  });

  const changed = (fields: Record<string, unknown>) => () =>
    changeRowAfterWrite(blockedImport, fields);

  it.each([
    [
      "holds the row past the scan bound",
      () => {
        instance.detailsAfterWrite = (recorded) => [
          ...Array.from({ length: defaultScanLimit }, (_unused, index) => ({
            ...recorded[0],
            id: 10_000 + index,
          })),
          ...recorded,
        ];
      },
    ],
    ["does not say which row it is", changed({ id: undefined })],
    ["gives the row a null id", changed({ id: null })],
    ["gives the row a zero id", changed({ id: 0 })],
    [
      "fails",
      () => {
        instance.detailsAfterWrite = () => {
          throw new Error("connection refused");
        };
      },
    ],
  ])("leaves a lost answer unknown when the queue read after it %s", async (_case, prepare) => {
    const reference = await referenceFor(blockedImport);
    instance.deleteBehavior = "lose";
    prepare();

    const result = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [reference],
    });

    expect(outcomeOf(result).items?.[0]?.status).toBe("error");
    expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
  });

  it("settles as outcome-unknown when the answer is lost", async () => {
    const reference = await referenceFor(blockedImport);
    instance.deleteBehavior = "lose";

    const result = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [reference],
    });

    // Never reported as `ok`: the request may have been accepted.
    expect(outcomeOf(result).status).toBe("error");
    expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
  });

  it("does not record a refused mutation as one that never happened", async () => {
    const reference = await referenceFor(blockedImport);
    instance.deleteBehavior = "refuse";

    const result = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [reference],
    });

    // The request was dispatched and upstream refused it, so the item carries
    // the rejection. The receipt settles `failed` rather than `succeeded`,
    // which is the one state a later identical attempt may reuse — a caller
    // that corrects whatever the instance objected to must be able to retry.
    expect(outcomeOf(result).items?.[0]?.error?.code).toBe("upstream_rejection");
    expect(result.mutation?.receipt?.state).toBe("failed");
    expect(result.status).toBe("error");

    // And that retry really is sent again rather than answered from the
    // receipt, which is what settling `failed` buys.
    instance.deleteBehavior = "accept";
    const retried = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [reference],
    });
    expect(outcomeOf(retried).status).toBe("ok");
    expect(deletes()).toHaveLength(2);
  });

  it("routes a manual import without sending anything and still succeeds", async () => {
    const reference = await referenceFor(blockedImport);
    const args = { intent: "route_to_manual_import", mode: "apply", items: [reference] };
    const result = await run(resolveTool, args);

    const item = outcomeOf(result).items?.[0];
    expect(item?.status).toBe("ok");
    expect(item?.warnings.join(" ")).toContain("arr_import_inspect");
    expect(deletes()).toHaveLength(0);
    // A transition that legitimately sends nothing is not an unattempted
    // mutation: the receipt must not settle as failed.
    expect(result.mutation?.receipt?.state).toBe("succeeded");

    // A repeat claims no change either, and still names the inspection.
    const repeated = await run(resolveTool, args);
    expect(repeated.mutation?.receipt).toEqual(result.mutation?.receipt);
    expect(outcomeOf(repeated).warnings).toEqual([
      "this exact request already settled as succeeded in an earlier call; its receipt is returned, and this operation sends nothing",
    ]);
    expect(outcomeOf(repeated).items).toEqual(outcomeOf(result).items);
    expect(deletes()).toHaveLength(0);
  });

  it("routes both items on a repeat where one was not listed before", async () => {
    const args = {
      intent: "route_to_manual_import",
      mode: "apply",
      items: [await referenceFor(blockedImport), await referenceFor(importPending)],
    };
    const listed = instance.rows;
    instance.rows = listed.filter((row) => row.id !== importPending);

    const failed = await run(resolveTool, args);

    expect(outcomeOf(failed).items?.map((item) => item.error?.code)).toEqual([
      undefined,
      "stale_reference",
    ]);
    expect(failed.mutation?.receipt?.state).toBe("failed");
    // A failed call lists no effects; the routed item's outcome says what was done for it.
    expect(outcomeOf(failed).items?.[0]?.warnings.join(" ")).toContain("arr_import_inspect");
    expect(failed.mutation?.requestedEffects).toEqual([]);
    instance.rows = listed;

    const repeated = await run(resolveTool, args);

    expect(outcomeOf(repeated).items?.map((item) => item.status)).toEqual(["ok", "ok"]);
    expect(repeated.mutation?.receipt?.state).toBe("succeeded");
    expect(instance.requests.filter(({ method }) => method !== "GET")).toEqual([]);
  });

  it("grabs a pending release through its own route", async () => {
    const reference = await referenceFor(pendingRelease);
    const result = await run(resolveTool, {
      intent: "force_pending_grab",
      mode: "apply",
      items: [reference],
    });

    expect(outcomeOf(result).status).toBe("ok");
    const posted = instance.requests.filter((request) => request.method === "POST");
    expect(posted[0]?.route).toBe(`queue/grab/${String(pendingRelease)}`);
  });

  it("settles a forced grab whose answer was lost once its row has left the queue", async () => {
    const reference = await referenceFor(pendingRelease);
    instance.deleteBehavior = "lose_after_applying";

    const result = await run(resolveTool, {
      intent: "force_pending_grab",
      mode: "apply",
      items: [reference],
    });

    expect(outcomeOf(result).items?.[0]?.status).toBe("ok");
    expect(result.mutation?.receipt?.state).toBe("succeeded");
  });

  it("reports an unavailable application without sending anything", async () => {
    const reference = await referenceFor(blockedImport);
    instance.unreachable = true;

    const result = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [reference],
    });

    expect(outcomeOf(result).status).toBe("unavailable");
    expect(outcomeOf(result).error?.code).toBe("unavailable_application");
    expect(deletes()).toHaveLength(0);
  });
});

describe("a lost answer whose row is still queued in another state", async () => {
  const [recordedEvent] = await activityFixture<Record<string, unknown>[]>(
    "sonarr",
    applicationFacts.sonarr.historyRoute,
  );
  const ignore = { intent: "ignore_tracking" };
  const blocklist = { intent: "blocklist_and_remove", replacementSearch: "suppress" };
  const remove = { intent: "remove_from_client_and_delete_data" };
  const grab = { intent: "force_pending_grab" };
  /** The recorded history event, as another one of the queued download. */
  const event = (id: number, eventType: string, fields: Record<string, unknown> = {}) => ({
    ...recordedEvent,
    id,
    eventType,
    downloadId: canary,
    ...fields,
  });

  /** Applies with the answer lost, the row moved on, and the history as given on either side. */
  async function settle(
    args: Record<string, unknown>,
    before: Record<string, unknown>[],
    after: Record<string, unknown>[],
  ) {
    const id = args === grab ? pendingRelease : blockedImport;
    const reference = await referenceFor(id);
    const row = instance.rows.find((candidate) => candidate.id === id) as QueueRow;
    const { seriesId, downloadId } = row;
    const ofSeries = (record: Record<string, unknown>) => ({ ...record, seriesId });
    instance.history = before.map(ofSeries);
    instance.deleteBehavior = "lose";
    instance.onLoss = () => {
      changeRowAfterWrite(id, {
        status: "warning",
        trackedDownloadState: "importing",
        downloadId,
      });
      instance.history = after.map(ofSeries);
    };
    const result = await run(resolveTool, { ...args, mode: "apply", items: [reference] });
    // Whatever the history answers, the write itself is sent once.
    expect(instance.requests.filter((request) => request.method !== "GET")).toHaveLength(1);
    return result.mutation?.receipt?.state;
  }

  const confirming = [
    [ignore, "downloadIgnored"],
    [blocklist, "downloadFailed"],
  ] as const;

  it.each(confirming)("settles %j from its own new %s event", async (args, type) => {
    const old = event(9000, type);

    await expect(settle(args, [old], [event(9001, type), old])).resolves.toBe("succeeded");
  });

  it.each(confirming)("does not settle %j from an old %s event", async (args, type) => {
    const old = event(9000, type);

    await expect(settle(args, [old], [old])).resolves.toBe("outcome_unknown");
  });

  it.each([
    ["no download", undefined],
    ["a download", canary],
  ])(
    "does not settle a forced grab whose row names %s from a new grabbed event",
    async (_case, downloadId) => {
      const row = instance.rows.find((candidate) => candidate.id === pendingRelease) as QueueRow;
      expect(row.downloadId).toBeUndefined();
      row.downloadId = downloadId;

      await expect(settle(grab, [], [event(9001, "grabbed")])).resolves.toBe("outcome_unknown");
      // No event could confirm it, so the history is not asked for one.
      expect(instance.requests.some(({ route }) => route.startsWith("history"))).toBe(false);
    },
  );

  it.each([
    ["a missing event type", { eventType: undefined }],
    ["a null event type", { eventType: null }],
    ["a missing download id", { downloadId: undefined }],
    ["a null download id", { downloadId: null }],
  ])("does not settle from an old event that had %s", async (_case, fields) => {
    const old = event(9000, "downloadIgnored");

    await expect(settle(ignore, [{ ...old, ...fields }], [old])).resolves.toBe("outcome_unknown");
  });

  describe.each([
    ["quality", { quality: "WEB-1080p" }],
    ["data", { data: "none" }],
    ["date", { date: 0 }],
    ["episode id", { episodeId: 1.5 }],
  ])("beside an unrelated record whose %s is malformed", (_case, fields) => {
    const unrelated = event(8000, "grabbed", { downloadId: "another-download", ...fields });
    const own = event(9001, "downloadIgnored");

    it.each([
      ["before the write", [unrelated], [own]],
      ["after the write", [], [own, unrelated]],
      ["on both sides", [unrelated], [own, unrelated]],
    ])("settles from a new event, %s", async (_when, before, after) => {
      await expect(settle(ignore, before, after)).resolves.toBe("succeeded");
    });
  });

  describe.each([
    ["sonarr", 501, { seriesId: "12" }],
    ["radarr", 601, { movieId: "8" }],
  ] as const)("over the recorded history of %s", (application, rowId, query) => {
    const { historyRoute } = applicationFacts[application];

    it.each([
      ["settles from a new event", [], [{ id: 9999 }], "succeeded"],
      ["stays unknown with an old event only", [{ id: 9999 }], [{ id: 9999 }], "outcome_unknown"],
      [
        "stays unknown with a new event of another download only",
        [],
        [{ id: 9999, downloadId: "another-download" }],
        "outcome_unknown",
      ],
    ])("%s", async (_case, before, after, expected) => {
      await start(application);
      const recorded = await activityFixture<Record<string, unknown>[]>(application, historyRoute);
      const withEvents = (events: readonly Record<string, unknown>[]) => [
        ...events.map((fields) => ({
          ...recorded[0],
          eventType: "downloadIgnored",
          downloadId: canary,
          ...fields,
        })),
        ...recorded,
      ];
      const reference = await referenceFor(rowId);
      instance.history = withEvents(before);
      instance.deleteBehavior = "lose";
      instance.onLoss = () => {
        changeRowAfterWrite(rowId, { trackedDownloadState: "importing" });
        instance.history = withEvents(after);
      };

      const result = await run(resolveTool, { ...ignore, mode: "apply", items: [reference] });

      expect(result.mutation?.receipt?.state).toBe(expected);
      expect(outcomeOf(result).items?.[0]?.status).toBe(expected === "succeeded" ? "ok" : "error");
      // Read once before the write and once after it.
      expect(
        instance.requests
          .filter((request) => request.route.startsWith("history"))
          .map((request) => [request.route, Object.fromEntries(request.query)]),
      ).toEqual([
        [historyRoute, query],
        [historyRoute, query],
      ]);
    });
  });

  it("knows an old event however far down the history it was", async () => {
    const newer = Array.from({ length: 60 }, (_unused, index) =>
      event(index + 1, "grabbed", { downloadId: "another-download" }),
    );
    const old = event(9000, "downloadIgnored");

    await expect(settle(ignore, [...newer, old], [old])).resolves.toBe("outcome_unknown");
  });

  it.each([
    [remove, "downloadFailed"],
    [remove, "downloadIgnored"],
    [blocklist, "downloadIgnored"],
  ])("does not settle %j from a new %s event", async (args, type) => {
    await expect(settle(args, [], [event(9001, type)])).resolves.toBe("outcome_unknown");
  });

  it.each([
    ["a missing download id", { downloadId: undefined }],
    ["a null download id", { downloadId: null }],
    ["a missing event type", { eventType: undefined }],
    ["a null event type", { eventType: null }],
  ])("does not settle from a new event with %s", async (_case, fields) => {
    await expect(settle(ignore, [], [event(9001, "downloadIgnored", fields)])).resolves.toBe(
      "outcome_unknown",
    );
  });

  it.each([
    ["before", undefined],
    ["before", null],
    ["before", 0],
    ["after", undefined],
    ["after", null],
    ["after", 0],
  ])("does not settle from an event whose id %s the write was %s", async (when, id) => {
    const readable = event(9001, "downloadIgnored");
    const unreadable = { ...readable, id };

    await expect(
      when === "before"
        ? settle(ignore, [unreadable], [readable])
        : settle(ignore, [], [unreadable]),
    ).resolves.toBe("outcome_unknown");
  });

  it.each(["before_write", "after_write"] as const)(
    "sends the write and stays unknown when the history read %s fails",
    async (failing) => {
      instance.historyFails = failing;

      await expect(settle(ignore, [], [event(9001, "downloadIgnored")])).resolves.toBe(
        "outcome_unknown",
      );
    },
  );

  it.each([
    ["the same download", canary, "outcome_unknown"],
    ["a download it does not name", undefined, "outcome_unknown"],
    ["a download it names as null", null, "outcome_unknown"],
    ["another download", "another-download", "succeeded"],
  ])("settles a row after one of %s in the same call", async (_case, downloadId, expected) => {
    const first = instance.rows.find((row) => row.id === blockedImport) as QueueRow;
    first.downloadId = downloadId;
    const items = [await referenceFor(blockedImport), await referenceFor(downloading)];
    instance.acceptFor.add(blockedImport);
    instance.deleteBehavior = "lose";
    instance.onLoss = () => {
      changeRowAfterWrite(downloading, { trackedDownloadState: "importing" });
      // Where both rows can be of one download, this can be the first request's event.
      instance.history = [event(9001, "downloadIgnored")];
    };

    const result = await run(resolveTool, { ...ignore, mode: "apply", items });

    expect(outcomeOf(result).items?.[0]?.status).toBe("ok");
    expect(outcomeOf(result).items?.[1]?.status).toBe(expected === "succeeded" ? "ok" : "error");
    expect(result.mutation?.receipt?.state).toBe(expected);
  });

  it.each([
    ["the same download", canary, "error"],
    ["another download", "another-download", "ok"],
  ])("settles a row after a repeated receipt for %s", async (_case, downloadId, expected) => {
    const first = instance.rows.find((row) => row.id === blockedImport) as QueueRow;
    first.downloadId = downloadId;
    const items = [await referenceFor(blockedImport), await referenceFor(downloading)];
    instance.deleteBehavior = "lose";
    await run(resolveTool, { ...ignore, mode: "apply", items: items.slice(0, 1) });
    instance.onLoss = () => {
      changeRowAfterWrite(downloading, { trackedDownloadState: "importing" });
      // Where both rows are of one download, this can be the earlier request's event.
      instance.history = [event(9001, "downloadIgnored")];
    };

    const result = await run(resolveTool, { ...ignore, mode: "apply", items });

    expect(outcomeOf(result).items?.map((item) => item.status)).toEqual(["error", expected]);
    // One request each: the repeated row is not sent again.
    expect(instance.requests.filter((request) => request.method !== "GET")).toHaveLength(2);

    const alone = await run(resolveTool, { ...ignore, mode: "apply", items: items.slice(1) });
    expect(alone.mutation?.receipt?.state).toBe(
      expected === "ok" ? "succeeded" : "outcome_unknown",
    );
  });

  /** Applies rows in one call, the last request's answer lost and its row moved on. */
  async function loseLast(items: readonly string[]) {
    instance.deleteBehavior = "lose";
    instance.onLoss = () => {
      changeRowAfterWrite(downloading, { trackedDownloadState: "importing" });
      instance.history = [event(9001, "downloadIgnored")];
    };
    return await run(resolveTool, { ...ignore, mode: "apply", items });
  }

  it.each([
    ["the same download", canary, "outcome_unknown"],
    ["another download", "another-download", "succeeded"],
  ])("settles a row after an earlier call's lost write to %s", async (_case, id, expected) => {
    (instance.rows.find((row) => row.id === blockedImport) as QueueRow).downloadId = id;
    const [first, second] = [await referenceFor(blockedImport), await referenceFor(downloading)];
    instance.deleteBehavior = "lose";
    await run(resolveTool, { ...ignore, mode: "apply", items: [first] });

    const result = await loseLast([second]);

    expect(result.mutation?.receipt?.state).toBe(expected);
  });

  it("does not settle a row before a repeated receipt for the same download", async () => {
    const [first, second] = [await referenceFor(blockedImport), await referenceFor(downloading)];
    instance.deleteBehavior = "lose";
    await run(resolveTool, { ...ignore, mode: "apply", items: [first] });

    const result = await loseLast([second, first]);

    expect(outcomeOf(result).items?.map((item) => item.status)).toEqual(["error", "error"]);
    expect(deletes()).toHaveLength(2);
  });

  it("settles a row after one of the same download the instance refused", async () => {
    const items = [await referenceFor(blockedImport), await referenceFor(downloading)];
    instance.refuseFor.add(blockedImport);

    const result = await loseLast(items);

    expect(outcomeOf(result).items?.map((item) => item.status)).toEqual(["error", "ok"]);
  });

  it("does not settle a row whose download is sent another write before it is settled", async () => {
    const reference = await referenceFor(blockedImport);
    instance.deleteBehavior = "lose";
    instance.onLoss = () => {
      changeRowAfterWrite(blockedImport, { trackedDownloadState: "importing" });
      instance.history = [event(9001, "downloadIgnored")];
      state.downloadWrites.record({
        application: "sonarr",
        downloadIdentity: downloadIdentity(canary),
      });
    };

    const result = await run(resolveTool, { ...ignore, mode: "apply", items: [reference] });

    expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
  });

  /** The given instance, or one that refuses every write. */
  const writable =
    (fetchFrom: FetchLike, refuses: boolean): FetchLike =>
    async (input, init) =>
      refuses && (init?.method ?? "GET") !== "GET"
        ? jsonResponse({ message: "rejected" }, 400)
        : await fetchFrom(input, init);

  /** Marks the recorded grab of one download failed, and answers that download's id. */
  async function markFailed(refused: boolean): Promise<string> {
    const sonarr = await startFixtureInstance("sonarr");
    try {
      const other = createTestToolContext({
        environment: instanceEnvironment([sonarr]),
        fetch: writable(fetch, refused),
        state,
      });
      const query = queryTool.inputSchema.parse({ view: "history", applications: ["sonarr"] });
      const { data } = outcomeOf(await queryTool.handle(other, query));
      const [grab] = (data as { items: readonly { reference: string }[] }).items;
      const changeTool = findToolDefinition("arr_activity_change") as ToolDefinition;
      const args = changeTool.inputSchema.parse({
        intent: "mark_history_failed",
        mode: "apply",
        records: [grab?.reference],
      });
      await changeTool.handle(other, args);
      expect(sonarr.failedHistory).toEqual(refused ? [] : [9001]);
    } finally {
      await sonarr.close();
    }
    const { records } = await activityFixture<{ records: Record<string, unknown>[] }>(
      "sonarr",
      "history",
    );
    return records.find((record) => record.id === 9001)?.downloadId as string;
  }

  /** Replaces one recorded download through the other toolset, and answers its id. */
  async function replaceByMediaFix(refused: boolean): Promise<string> {
    const instances = await createActivityInstances();
    const sonarr = instances.state("sonarr");
    sonarr.queue = sonarr.queue
      .filter((row) => row.id === blockedImport)
      .map((row) => ({ ...row, status: "failed", trackedDownloadState: "failed" }));
    const media = createMediaContext(
      { fetch: writable(instances.fetch, refused) },
      undefined,
      undefined,
      {
        claims: state.downloadClaims,
        downloadWrites: state.downloadWrites,
        clock: state.clock,
      },
    );
    const id = sonarr.queue[0]?.downloadId as string;
    await callMediaTool("media_fix", media, { kind: "series", id: 100_001 });
    expect(instances.mutations().map(({ method, route }) => `${method} ${route}`)).toEqual(
      refused ? [] : [`DELETE queue/${String(blockedImport)}`],
    );
    return id;
  }

  it.each([
    ["a mark-failed", markFailed, false, "outcome_unknown"],
    ["a refused mark-failed", markFailed, true, "succeeded"],
    ["a media fix", replaceByMediaFix, false, "outcome_unknown"],
    ["a refused media fix", replaceByMediaFix, true, "succeeded"],
  ])("settles a row after %s of its download", async (_case, sendElsewhere, refused, expected) => {
    const downloadId = await sendElsewhere(refused);
    const row = instance.rows.find((candidate) => candidate.id === blockedImport) as QueueRow;
    row.downloadId = downloadId;

    await expect(
      settle(blocklist, [], [event(9500, "downloadFailed", { downloadId })]),
    ).resolves.toBe(expected);
  });

  it("does not report a failed history read where the write is answered", async () => {
    const reference = await referenceFor(blockedImport);
    instance.historyFails = "before_write";

    const result = await run(resolveTool, { ...ignore, mode: "apply", items: [reference] });

    expect(outcomeOf(result).status).toBe("ok");
    expect(result.errors).toEqual([]);
    expect(result.mutation?.receipt?.state).toBe("succeeded");
  });
});

describe("queue resolution reconciliation", () => {
  /**
   * Applies with the answer lost, then hands back what the apply validated, so
   * reconciliation compares against the state the mutation was compiled from
   * rather than a second, later reading of the same row.
   */
  async function lostApply(intent = "ignore_tracking") {
    const reference = await referenceFor(blockedImport);
    const selected = reference;
    let validated: unknown;
    const watched: readonly OperationDefinition[] = operations.map((operation) =>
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
    context = createTestToolContext({
      environment: { ...allApplicationsEnvironment },
      fetch: instance.fetch,
      state,
      operations: watched,
    });

    instance.deleteBehavior = "lose";
    const result = await run(resolveTool, { intent, mode: "apply", items: [reference] });
    instance.deleteBehavior = "accept";

    const receipt = result.mutation?.receipt;
    expect(receipt?.state).toBe("outcome_unknown");
    return { receipt: receipt?.reference as string, validated, intent, reference: selected };
  }

  it("settles as succeeded when the row has left the queue", async () => {
    const lost = await lostApply();
    // The instance had in fact applied it; only the answer was lost.
    instance.rows = instance.rows.filter((row) => row.id !== blockedImport);

    const reconciled = await state.applies.reconcile(
      lost.receipt,
      createQueueReconciliationReader({
        client: context.registry.adapter("sonarr")?.client as never,
        application: "sonarr",
        intent: "ignore_tracking",
        targets: reconciliationTargetsFor(lost.validated),
      }),
    );

    expect(reconciled.status).toBe("reconciled");
    expect(reconciled.status === "reconciled" && reconciled.record.state).toBe("succeeded");
  });

  it("settles as failed when the row is still queued exactly as it was", async () => {
    const lost = await lostApply();

    const reconciled = await state.applies.reconcile(
      lost.receipt,
      createQueueReconciliationReader({
        client: context.registry.adapter("sonarr")?.client as never,
        application: "sonarr",
        intent: "ignore_tracking",
        targets: reconciliationTargetsFor(lost.validated),
      }),
    );

    expect(reconciled.status).toBe("reconciled");
    expect(reconciled.status === "reconciled" && reconciled.record.state).toBe("failed");
  });

  it("stays indeterminate when the row moved but nothing corroborates it", async () => {
    const lost = await lostApply();
    // Something happened to the row, but nothing says this mutation did it.
    const row = instance.rows.find((candidate) => candidate.id === blockedImport) as QueueRow;
    row.trackedDownloadState = "importing";

    const reconciled = await state.applies.reconcile(
      lost.receipt,
      createQueueReconciliationReader({
        client: context.registry.adapter("sonarr")?.client as never,
        application: "sonarr",
        intent: "ignore_tracking",
        targets: reconciliationTargetsFor(lost.validated),
      }),
    );

    expect(reconciled.status).toBe("indeterminate");
    expect(reconciled.status === "indeterminate" && reconciled.record.state).toBe(
      "outcome_unknown",
    );
  });

  it("does not accept a record about a different download as corroboration", async () => {
    const lost = await lostApply();
    const row = instance.rows.find((candidate) => candidate.id === blockedImport) as QueueRow;
    row.trackedDownloadState = "importing";
    // The right event type, for the right series, and older than this apply —
    // but about another download entirely. Matching on the media association
    // alone would read this as proof; matching on the download identity does
    // not, which is the whole reason the identity is carried.
    instance.history = [
      {
        id: 9000,
        eventType: "downloadIgnored",
        date: "2020-01-01T00:00:00Z",
        seriesId: row.seriesId,
        downloadId: "a-different-download",
        sourceTitle: "some other release",
        quality: { quality: { name: "Bluray-1080p" } },
      },
    ];

    const reconciled = await state.applies.reconcile(
      lost.receipt,
      createQueueReconciliationReader({
        client: context.registry.adapter("sonarr")?.client as never,
        application: "sonarr",
        intent: "ignore_tracking",
        targets: reconciliationTargetsFor(lost.validated),
      }),
    );

    expect(reconciled.status).toBe("indeterminate");
  });

  it("raises an ambiguous row to succeeded when history names this download", async () => {
    const lost = await lostApply();
    const row = instance.rows.find((candidate) => candidate.id === blockedImport) as QueueRow;
    row.trackedDownloadState = "importing";
    instance.history = [
      {
        id: 9001,
        eventType: "downloadIgnored",
        date: "2026-08-27T10:00:00Z",
        seriesId: row.seriesId,
        // The same download-client identifier the queue row carried, which is
        // what the salted digests on both sides are derived from.
        downloadId: canary,
        sourceTitle: `ignored ${canary}`,
        quality: { quality: { name: "Bluray-1080p" } },
      },
    ];

    const reconciled = await state.applies.reconcile(
      lost.receipt,
      createQueueReconciliationReader({
        client: context.registry.adapter("sonarr")?.client as never,
        application: "sonarr",
        intent: "ignore_tracking",
        targets: reconciliationTargetsFor(lost.validated),
      }),
    );

    expect(reconciled.status).toBe("reconciled");
    expect(reconciled.status === "reconciled" && reconciled.record.state).toBe("succeeded");
  });

  it("stays indeterminate when the download was sent another write since", async () => {
    const [recorded] = await activityFixture<Record<string, unknown>[]>("sonarr", "history/series");
    const lost = await lostApply();
    changeRowAfterWrite(blockedImport, { trackedDownloadState: "importing" });
    instance.history = [
      { ...recorded, id: 9500, eventType: "downloadIgnored", downloadId: canary },
    ];
    state.downloadWrites.record({
      application: "sonarr",
      downloadIdentity: downloadIdentity(canary),
    });

    const reconciled = await state.applies.reconcile(
      lost.receipt,
      createQueueReconciliationReader({
        client: context.registry.adapter("sonarr")?.client as never,
        application: "sonarr",
        intent: "ignore_tracking",
        targets: reconciliationTargetsFor(lost.validated),
      }),
    );

    expect(reconciled.status).toBe("indeterminate");
  });

  it("answers a repeat of a reconciled receipt as the success it established", async () => {
    // The store keeps a record's retained outcomes across reconciliation, so a
    // receipt that moved to succeeded while its items still said the outcome
    // was unknown would contradict itself — and a repeat is answered from both.
    const lost = await lostApply();
    instance.rows = instance.rows.filter((row) => row.id !== blockedImport);

    const reconciled = await state.applies.reconcile(
      lost.receipt,
      createQueueReconciliationReader({
        client: context.registry.adapter("sonarr")?.client as never,
        application: "sonarr",
        intent: "ignore_tracking",
        targets: reconciliationTargetsFor(lost.validated),
      }),
    );
    expect(reconciled.status === "reconciled" && reconciled.record.state).toBe("succeeded");

    const repeated = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [lost.reference],
    });

    expect(outcomeOf(repeated).status).toBe("ok");
    const item = outcomeOf(repeated).items?.[0];
    expect(item?.status).toBe("ok");
    expect(item?.error).toBeUndefined();
    expect(item?.warnings.join(" ")).toContain("upstream state has since confirmed it was applied");
  });

  it("refuses to re-open a record that already settled", async () => {
    const reference = await referenceFor(blockedImport);
    const applied = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [reference],
    });

    const reconciled = await state.applies.reconcile(
      applied.mutation?.receipt?.reference as string,
      createQueueReconciliationReader({
        client: context.registry.adapter("sonarr")?.client as never,
        application: "sonarr",
        intent: "ignore_tracking",
        targets: [],
      }),
    );

    expect(reconciled.status).toBe("not_applicable");
  });

  it("weighs a refused row beside a lost answer as it always has, leaving the bulk unknown", async () => {
    const refused = await referenceFor(blockedImport);
    const lost = await referenceFor(importPending);
    let validated: unknown;
    const watched: readonly OperationDefinition[] = operations.map((operation) =>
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
    context = createTestToolContext({
      environment: { ...allApplicationsEnvironment },
      fetch: instance.fetch,
      state,
      operations: watched,
    });

    // The first row's delete is refused; the second's answer is lost, and the
    // instance acts on it only afterwards.
    instance.refuseFor.add(blockedImport);
    instance.deleteBehavior = "lose";
    const result = await run(resolveTool, {
      intent: "ignore_tracking",
      mode: "apply",
      items: [refused, lost],
    });
    instance.deleteBehavior = "accept";
    expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
    instance.rows = instance.rows.filter((row) => row.id !== importPending);

    // The refused row is still queued and the lost one is gone: one target
    // failed and one succeeded, so a Sonarr bulk stays unknown, as it always has.
    const reconciled = await state.applies.reconcile(
      result.mutation?.receipt?.reference as string,
      createQueueReconciliationReader({
        client: context.registry.adapter("sonarr")?.client as never,
        application: "sonarr",
        intent: "ignore_tracking",
        targets: reconciliationTargetsFor(validated),
      }),
    );
    expect(reconciled.status).toBe("indeterminate");
  });
});

describe("queue resolution disclosure", () => {
  it("leaks nothing the instance authored into a result, plan, or receipt", async () => {
    const reference = await referenceFor(blockedImport);
    const planned = await run(resolveTool, {
      intent: "blocklist_and_remove",
      mode: "plan",
      items: [reference],
      replacementSearch: "suppress",
    });
    const applied = await run(resolveTool, {
      mode: "apply",
      plan: planned.mutation?.plan as string,
    });

    for (const serialized of [JSON.stringify(planned), JSON.stringify(applied)]) {
      expect(serialized).not.toContain(canary);
      expect(serialized).not.toContain("/downloads");
      // The upstream identifier a caller must never be handed back.
      expect(serialized).not.toContain(`"${String(blockedImport)}"`);
    }

    const plan = state.plans.resolve(planned.mutation?.plan as string);
    expect(JSON.stringify(plan.ok && plan.record.readSet)).not.toContain(canary);
  });
});
