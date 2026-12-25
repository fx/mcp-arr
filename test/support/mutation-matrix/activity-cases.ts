import { expect } from "vitest";
import {
  describeApplication,
  type MediaApplication,
  mediaApplicationIds,
} from "../../../src/applications.js";
import { findToolDefinition, type ToolDefinition } from "../../../src/tools/definitions.js";
import type { ToolContext } from "../../../src/tools/dispatch.js";
import type { ToolErrorCode } from "../../../src/tools/errors.js";
import type { ApplyRecordState, ToolResult } from "../../../src/tools/results.js";
import type { ActivityViewResult } from "../../../src/tools/schemas/activity-results.js";
import { referencePattern } from "../../../src/tools/schemas/common.js";
import {
  type FixtureInstance,
  instanceEnvironment,
  startFixtureInstance,
} from "../instance-server.js";
import { fixtureBody, jsonResponse } from "../library.js";
import { createTestToolContext } from "../tool-context.js";
import type { CaseFunction, ServedPair } from "./model.js";

/**
 * The mutation cases of the two activity changes, each one runnable on its own
 * against a stand-in it starts and closes, and the helpers they share with the
 * Lidarr activity suite. A row names only the recorded records a case acts on;
 * the application and the intent come from the pair the matrix runs it for.
 * Every write is asserted as it was sent, whatever answered it, and on the
 * stand-in. Each step asserts its own status and the writes sent so far.
 */

export const activity = findToolDefinition("arr_activity_query") as ToolDefinition;
export const activityChange = findToolDefinition("arr_activity_change") as ToolDefinition;

/** The one grab Lidarr's recorded history holds. */
export const grab = 569;

export async function call(
  definition: ToolDefinition,
  context: ToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult<unknown>> {
  const parsed = definition.inputSchema.safeParse(args);
  if (!parsed.success) {
    throw new Error(`Arguments rejected by the published schema: ${parsed.error.message}`);
  }
  const result = await definition.handle(context, parsed.data);
  // Thrown rather than asserted, so a case that only calls a tool asserts nothing.
  const published = definition.outputSchema.safeParse(result);
  if (!published.success) {
    throw new Error(`Result refused by the published schema: ${published.error.message}`);
  }
  return result;
}

export function onlyOutcome(result: ToolResult<unknown>) {
  const [outcome, ...rest] = result.applications;
  if (outcome === undefined || rest.length > 0) {
    throw new Error("Expected exactly one outcome");
  }
  return outcome;
}

/** The reference an activity read mints for one record of a view. */
export async function referenceOf(
  context: ToolContext,
  view: "history" | "blocklist",
  id: number,
  application: MediaApplication = "lidarr",
): Promise<string> {
  const result = await call(activity, context, { view, applications: [application] });
  if (result.status !== "ok") {
    throw new Error(`Expected the ${view} read to answer ok, not ${result.status}`);
  }
  const read = onlyOutcome(result).data as ActivityViewResult;
  const items = "items" in read ? (read.items as readonly { id: string; reference: string }[]) : [];
  const found = items.find((item) => item.id === String(id));
  if (found === undefined) {
    throw new Error(`Expected ${view} record ${String(id)}`);
  }
  return found.reference;
}

/** Lidarr's recorded history records. */
export async function recordedHistory(): Promise<readonly Record<string, unknown>[]> {
  const body = (await fixtureBody("lidarr", "history")) as { records: Record<string, unknown>[] };
  return body.records;
}

/** One change, on the recorded record it acts on. */
interface ActivityChange {
  readonly application: MediaApplication;
  readonly intent: "mark_history_failed" | "remove_blocklist_record";
  readonly id: number;
}

/** The change a served pair makes to one record. */
function changeOf({ operation, application }: ServedPair, id: number): ActivityChange {
  const media = mediaApplicationIds.find((candidate) => candidate === application);
  if (media !== undefined) {
    if (operation === "activity.change.mark_history_failed") {
      return { application: media, intent: "mark_history_failed", id };
    }
    if (operation === "activity.change.remove_blocklist_record") {
      return { application: media, intent: "remove_blocklist_record", id };
    }
  }
  throw new Error(`No activity change serves ${operation} on ${application}`);
}

const viewOf = (change: ActivityChange) =>
  change.intent === "mark_history_failed" ? "history" : "blocklist";

/** The one request a change sends, as its method and record route. */
const writeOf = ({ intent, id }: Pick<ActivityChange, "intent" | "id">) =>
  intent === "mark_history_failed" ? `POST history/failed/${id}` : `DELETE blocklist/${id}`;

/**
 * Asserts how a call ended, its application's own status, the state of its
 * receipt, and each record it answers for by its reference, in order. An
 * application that did part of its work still answers `ok`.
 */
function expectEnded(
  result: ToolResult<unknown>,
  status: ToolResult<unknown>["status"],
  receipt: ApplyRecordState | undefined,
  items: readonly (readonly [reference: string, status: string])[],
): void {
  expect(result.status).toBe(status);
  expect(onlyOutcome(result).status).toBe(status === "error" ? "error" : "ok");
  expect(result.mutation?.receipt?.state).toBe(receipt);
  expect(onlyOutcome(result).items?.map((item) => [item.reference, item.status])).toEqual(items);
}

/** Asserts a call refused whole before it claimed a receipt. */
function expectRefused(result: ToolResult<unknown>, code: ToolErrorCode): void {
  expect(result.status).toBe("error");
  expect(onlyOutcome(result).status).toBe("error");
  expect(onlyOutcome(result).error?.code).toBe(code);
  expect(result.mutation?.receipt).toBeUndefined();
}

/** The receipt an apply answered with, which has to be there. */
function receiptOf(result: ToolResult<unknown>): string {
  const reference = result.mutation?.receipt?.reference;
  expect(reference).toMatch(new RegExp(referencePattern("apply"), "u"));
  return reference as string;
}

interface CaseContext {
  readonly context: ToolContext;
  readonly reference: string;
  /** The configured key of the instance. */
  readonly key: string;
  /** The writes of this intent the stand-in performed. */
  written(): readonly number[];
  /** Every write sent, accepted or not, as its method and record route. */
  readonly attempts: readonly string[];
  /** Drops the grab from every later read of Lidarr's history. */
  lose(): void;
}

/** The reference of a record a case acts on, read before the case writes and sending no write. */
async function readReference(
  { context, attempts }: Pick<CaseContext, "context" | "attempts">,
  change: ActivityChange,
  id: number,
): Promise<string> {
  const reference = await referenceOf(context, viewOf(change), id, change.application);
  expect(attempts).toEqual([]);
  return reference;
}

/**
 * Runs one case against a stand-in of its own.
 *
 * Lidarr's recorded page is taken as its whole history, an unobserved state,
 * so that a download's reads answer complete; `unrecorded` adds to it. With
 * `refuse`, every write is refused before it reaches the instance, echoing its
 * configured key.
 */
async function withChange(
  change: ActivityChange,
  run: (given: CaseContext) => Promise<void>,
  {
    refuse = false,
    unrecorded = [],
  }: { refuse?: boolean; unrecorded?: readonly Record<string, unknown>[] } = {},
): Promise<void> {
  const { application, intent, id } = change;
  const records = [...(await recordedHistory()), ...unrecorded];
  let held = true;
  const instance: FixtureInstance = await startFixtureInstance(
    application,
    application === "lidarr"
      ? { historyRows: () => records.filter((record) => held || record.id !== grab) }
      : {},
  );
  const attempts: string[] = [];
  const prefix = `${describeApplication(application).apiBasePath}/`;
  try {
    const context = createTestToolContext({
      environment: instanceEnvironment([instance]),
      fetch: (input, init) => {
        if (init.method !== "GET") {
          attempts.push(`${init.method} ${new URL(input).pathname.replace(prefix, "")}`);
        }
        if (!refuse || init.method === "GET") {
          return fetch(input, init);
        }
        return Promise.resolve(jsonResponse({ message: `refused for ${instance.apiKey}` }, 400));
      },
    });
    const reference = await readReference({ context, attempts }, change, id);
    await run({
      context,
      reference,
      key: instance.apiKey,
      written: () =>
        intent === "mark_history_failed" ? instance.failedHistory : instance.removedBlocklist,
      attempts,
      lose: () => {
        held = false;
      },
    });
  } finally {
    await instance.close();
  }
}

/** Plans the change, sending nothing, and answers the arguments that apply it. */
async function planOf({ context, reference, attempts }: CaseContext, { intent }: ActivityChange) {
  const planned = await call(activityChange, context, {
    intent,
    mode: "plan",
    records: [reference],
  });
  expectEnded(planned, "ok", undefined, [[reference, "ok"]]);
  expect(attempts).toEqual([]);
  const plan = planned.mutation?.plan;
  expect(plan).toMatch(new RegExp(referencePattern("plan"), "u"));
  return { mode: "apply", plan };
}

/** Applies once, then answers the repeat from the first receipt. */
async function appliesOnce(
  { context, reference, written, attempts }: CaseContext,
  change: ActivityChange,
  args: Record<string, unknown>,
): Promise<void> {
  const applied = await call(activityChange, context, args);
  expectEnded(applied, "ok", "succeeded", [[reference, "ok"]]);
  expect(attempts).toEqual([writeOf(change)]);
  expect(written()).toEqual([change.id]);
  const receipt = receiptOf(applied);

  const repeated = await call(activityChange, context, args);
  expectEnded(repeated, "ok", "succeeded", [[reference, "ok"]]);
  expect(receiptOf(repeated)).toBe(receipt);
  expect(onlyOutcome(repeated).warnings.join(" ")).toContain("already applied");
  expect(attempts).toEqual([writeOf(change)]);
  expect(written()).toEqual([change.id]);
}

export function directApply(id: number): CaseFunction {
  return (pair) => {
    const change = changeOf(pair, id);
    return withChange(change, async ({ context, reference, written, attempts }) => {
      const applied = await call(activityChange, context, {
        intent: change.intent,
        mode: "apply",
        records: [reference],
      });
      expectEnded(applied, "ok", "succeeded", [[reference, "ok"]]);
      expect(attempts).toEqual([writeOf(change)]);
      expect(written()).toEqual([change.id]);
    });
  };
}

/** Applies a plan once, however often it is applied. */
export function plannedApply(id: number): CaseFunction {
  return (pair) => {
    const change = changeOf(pair, id);
    return withChange(change, async (given) =>
      appliesOnce(given, change, await planOf(given, change)),
    );
  };
}

/**
 * Refuses a plan once `depart` has taken its record away, sending nothing.
 * `depart` answers the records its own writes removed.
 */
function refusesPlanAfter(
  id: number,
  depart: (given: CaseContext, change: ActivityChange) => Promise<readonly number[]>,
): CaseFunction {
  return (pair) => {
    const change = changeOf(pair, id);
    return withChange(change, async (given) => {
      const { context, written, attempts } = given;
      const args = await planOf(given, change);
      const removed = [...(await depart(given, change))].sort();
      const expectSent = () => {
        const writes = removed.map((id) => writeOf({ intent: change.intent, id }));
        expect([...attempts].sort()).toEqual(writes.sort());
        expect([...written()].sort()).toEqual(removed);
      };
      expectSent();

      const applied = await call(activityChange, context, args);
      expectRefused(applied, "stale_plan");
      expectSent();
    });
  };
}

/** The grab gone from Lidarr's history since the plan: an unobserved state. */
export function staleLidarrGrabPlan(id: number): CaseFunction {
  return refusesPlanAfter(id, async ({ lose }) => {
    lose();
    return [];
  });
}

/** The record removed since the plan by a call naming another beside it. */
export function staleRemovalPlan(id: number, other: number): CaseFunction {
  return refusesPlanAfter(id, async (given, change) => {
    const { context, reference } = given;
    const { intent } = change;
    const beside = await readReference(given, change, other);
    const records = [reference, beside];
    const removed = await call(activityChange, context, { intent, mode: "apply", records });
    expectEnded(removed, "ok", "succeeded", [
      [reference, "ok"],
      [beside, "ok"],
    ]);
    return [id, other];
  });
}

/** Answers a repeated apply from its receipt. */
export function retry(id: number): CaseFunction {
  return (pair) => {
    const change = changeOf(pair, id);
    return withChange(change, (given) =>
      appliesOnce(given, change, {
        intent: change.intent,
        mode: "apply",
        records: [given.reference],
      }),
    );
  };
}

/** Removes each record still held and fails the one that is not. */
export function partialRemoval(id: number, other: number): CaseFunction {
  return (pair) => {
    const change = changeOf(pair, id);
    const { intent } = change;
    return withChange(change, async (given) => {
      const { context, reference, written, attempts } = given;
      const gone = await readReference(given, change, other);
      const removed = await call(activityChange, context, {
        intent,
        mode: "apply",
        records: [gone],
      });
      expectEnded(removed, "ok", "succeeded", [[gone, "ok"]]);
      expect(attempts).toEqual([writeOf({ intent, id: other })]);
      expect(written()).toEqual([other]);

      const result = await call(activityChange, context, {
        intent,
        mode: "apply",
        records: [reference, gone],
      });
      expectEnded(result, "partial", "succeeded", [
        [reference, "ok"],
        [gone, "error"],
      ]);
      expect(attempts).toEqual([other, id].map((id) => writeOf({ intent, id })));
      expect(written()).toEqual([other, id]);
    });
  };
}

/**
 * Lidarr fails one download per call, so the partial failure of a grab marked
 * failed is a selection of two refused whole.
 */
export async function refusesTwoLidarrGrabs(pair: ServedPair): Promise<void> {
  const change = changeOf(pair, grab);
  const { application, intent } = change;
  if (application !== "lidarr" || intent !== "mark_history_failed") {
    throw new Error("Only marking Lidarr grabs failed refuses two records whole");
  }
  const own = (await recordedHistory()).find((record) => record.id === grab) ?? {};
  // A grab of another download: an unobserved state.
  const other = { ...own, id: 9002, downloadId: "example-download-9" };
  await withChange(
    change,
    async (given) => {
      const { context, reference, written, attempts } = given;
      const second = await readReference(given, change, other.id);
      const result = await call(activityChange, context, {
        intent,
        mode: "apply",
        records: [reference, second],
      });
      expectRefused(result, "invalid_input");
      expect(onlyOutcome(result).error?.message).toContain("one Lidarr history record per call");
      expect(attempts).toEqual([]);
      expect(written()).toEqual([]);
    },
    { unrecorded: [other] },
  );
}

/** Withholds the configured key an instance echoes in refusing the write. */
export function redaction(id: number): CaseFunction {
  return (pair) => {
    const change = changeOf(pair, id);
    return withChange(
      change,
      async ({ context, reference, key, written, attempts }) => {
        const result = await call(activityChange, context, {
          intent: change.intent,
          mode: "apply",
          records: [reference],
        });
        // The refusal quoting the key really answered this write, once.
        expect(attempts).toEqual([writeOf(change)]);
        expect(written()).toEqual([]);
        expectEnded(result, "error", "failed", [[reference, "error"]]);
        expect(onlyOutcome(result).items?.[0]?.error?.code).toBe("upstream_rejection");
        expect(JSON.stringify(result)).not.toContain(key);
      },
      { refuse: true },
    );
  };
}
