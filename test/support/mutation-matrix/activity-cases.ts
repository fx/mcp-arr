import { expect } from "vitest";
import {
  describeApplication,
  type MediaApplication,
  mediaApplicationIds,
} from "../../../src/applications.js";
import { findToolDefinition, type ToolDefinition } from "../../../src/tools/definitions.js";
import type { ToolContext } from "../../../src/tools/dispatch.js";
import type { ToolResult } from "../../../src/tools/results.js";
import type { ActivityViewResult } from "../../../src/tools/schemas/activity-results.js";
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
 * Every write is asserted on the stand-in, or where a refusal answered it.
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
  const read = onlyOutcome(await call(activity, context, { view, applications: [application] }))
    .data as ActivityViewResult;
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
const writeOf = (change: ActivityChange) =>
  change.intent === "mark_history_failed"
    ? `POST history/failed/${change.id}`
    : `DELETE blocklist/${change.id}`;

interface CaseContext {
  readonly context: ToolContext;
  readonly reference: string;
  /** The configured key of the instance. */
  readonly key: string;
  /** The writes of this intent the stand-in performed. */
  written(): readonly number[];
  /** The writes a refusal quoting the key answered instead. */
  readonly refused: readonly string[];
  /** Drops the grab from every later read of Lidarr's history. */
  lose(): void;
}

/**
 * Runs one case against a stand-in of its own.
 *
 * Lidarr's recorded page is taken as its whole history, an unobserved state,
 * so that a download's reads answer complete. With `refuse`, every write is
 * refused before it reaches the instance, echoing its configured key.
 */
async function withChange(
  change: ActivityChange,
  run: (given: CaseContext) => Promise<void>,
  refuse = false,
): Promise<void> {
  const { application, intent, id } = change;
  const records = await recordedHistory();
  let held = true;
  const instance: FixtureInstance = await startFixtureInstance(
    application,
    application === "lidarr"
      ? { historyRows: () => records.filter((record) => held || record.id !== grab) }
      : {},
  );
  const refused: string[] = [];
  const prefix = `${describeApplication(application).apiBasePath}/`;
  try {
    const context = createTestToolContext({
      environment: instanceEnvironment([instance]),
      fetch: (input, init) => {
        if (!refuse || init.method === "GET") {
          return fetch(input, init);
        }
        const route = new URL(input).pathname.replace(prefix, "");
        refused.push(`${init.method} ${route}`);
        return Promise.resolve(jsonResponse({ message: `refused for ${instance.apiKey}` }, 400));
      },
    });
    await run({
      context,
      reference: await referenceOf(context, viewOf(change), id, application),
      key: instance.apiKey,
      written: () =>
        intent === "mark_history_failed" ? instance.failedHistory : instance.removedBlocklist,
      refused,
      lose: () => {
        held = false;
      },
    });
  } finally {
    await instance.close();
  }
}

export function directApply(id: number): CaseFunction {
  return (pair) => {
    const change = changeOf(pair, id);
    return withChange(change, async ({ context, reference, written }) => {
      const applied = await call(activityChange, context, {
        intent: change.intent,
        mode: "apply",
        records: [reference],
      });
      expect(onlyOutcome(applied).status).toBe("ok");
      expect(written()).toEqual([change.id]);
    });
  };
}

/** Applies a plan once, however often it is applied. */
export function plannedApply(id: number): CaseFunction {
  return (pair) => {
    const change = changeOf(pair, id);
    return withChange(change, async ({ context, reference, written }) => {
      const plan = { intent: change.intent, mode: "plan", records: [reference] };
      const planned = await call(activityChange, context, plan);
      expect(written()).toEqual([]);

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const applied = await call(activityChange, context, {
          mode: "apply",
          plan: planned.mutation?.plan,
        });
        expect(onlyOutcome(applied).status).toBe("ok");
      }
      expect(written()).toEqual([change.id]);
    });
  };
}

/** Refuses a plan once `depart` has taken its record away, sending nothing. */
function refusesPlanAfter(
  id: number,
  depart: (given: CaseContext, change: ActivityChange) => Promise<void> | void,
): CaseFunction {
  return (pair) => {
    const change = changeOf(pair, id);
    return withChange(change, async (given) => {
      const { context, reference, written } = given;
      const plan = { intent: change.intent, mode: "plan", records: [reference] };
      const planned = await call(activityChange, context, plan);
      await depart(given, change);
      const before = written().length;

      const applied = await call(activityChange, context, {
        mode: "apply",
        plan: planned.mutation?.plan,
      });
      expect(onlyOutcome(applied).error?.code).toBe("stale_plan");
      expect(written()).toHaveLength(before);
    });
  };
}

/** The grab gone from Lidarr's history since the plan: an unobserved state. */
export function staleLidarrGrabPlan(id: number): CaseFunction {
  return refusesPlanAfter(id, ({ lose }) => lose());
}

/** The record removed since the plan by a call naming another beside it. */
export function staleRemovalPlan(id: number, other: number): CaseFunction {
  return refusesPlanAfter(id, async ({ context, reference }, { application, intent }) => {
    const beside = await referenceOf(context, "blocklist", other, application);
    await call(activityChange, context, { intent, mode: "apply", records: [reference, beside] });
  });
}

/** Answers a repeated apply from its receipt. */
export function retry(id: number): CaseFunction {
  return (pair) => {
    const change = changeOf(pair, id);
    return withChange(change, async ({ context, reference, written }) => {
      const args = { intent: change.intent, mode: "apply", records: [reference] };
      const applied = await call(activityChange, context, args);
      const retried = await call(activityChange, context, args);
      expect(onlyOutcome(applied).status).toBe("ok");
      expect(retried.mutation?.receipt?.reference).toBe(applied.mutation?.receipt?.reference);
      expect(onlyOutcome(retried).warnings.join(" ")).toContain("already applied");
      expect(written()).toEqual([change.id]);
    });
  };
}

/** Removes each record still held and fails the one that is not. */
export function partialRemoval(id: number, other: number): CaseFunction {
  return (pair) => {
    const change = changeOf(pair, id);
    const { application, intent } = change;
    return withChange(change, async ({ context, reference, written }) => {
      const gone = await referenceOf(context, "blocklist", other, application);
      await call(activityChange, context, { intent, mode: "apply", records: [gone] });

      const result = await call(activityChange, context, {
        intent,
        mode: "apply",
        records: [reference, gone],
      });
      expect(result.status).toBe("partial");
      expect(onlyOutcome(result).items?.map((item) => item.status)).toEqual(["ok", "error"]);
      expect(written()).toEqual([other, id]);
    });
  };
}

/**
 * Lidarr fails one download per call, so the partial failure of a grab marked
 * failed is a selection of two refused whole.
 */
export async function refusesTwoLidarrGrabs(pair: ServedPair): Promise<void> {
  const { application, intent } = changeOf(pair, grab);
  if (application !== "lidarr" || intent !== "mark_history_failed") {
    throw new Error("Only marking Lidarr grabs failed refuses two records whole");
  }
  const records = await recordedHistory();
  const own = records.find((record) => record.id === grab) ?? {};
  // A grab of another download: an unobserved state.
  const rows = [...records, { ...own, id: 9002, downloadId: "example-download-9" }];
  const lidarr = await startFixtureInstance("lidarr", { historyRows: () => rows });
  try {
    const context = createTestToolContext({ environment: instanceEnvironment([lidarr]) });
    const first = await referenceOf(context, "history", grab);
    const second = await referenceOf(context, "history", 9002);

    const result = await call(activityChange, context, {
      intent,
      mode: "apply",
      records: [first, second],
    });
    expect(onlyOutcome(result).error?.code).toBe("invalid_input");
    expect(onlyOutcome(result).error?.message).toContain("one Lidarr history record per call");
    expect(lidarr.failedHistory).toEqual([]);
  } finally {
    await lidarr.close();
  }
}

/** Withholds the configured key an instance echoes in refusing the write. */
export function redaction(id: number): CaseFunction {
  return (pair) => {
    const change = changeOf(pair, id);
    return withChange(
      change,
      async ({ context, reference, key, refused }) => {
        const result = await call(activityChange, context, {
          intent: change.intent,
          mode: "apply",
          records: [reference],
        });
        // The refusal quoting the key really answered this write, once.
        expect(refused).toEqual([writeOf(change)]);
        expect(onlyOutcome(result).items?.[0]?.status).toBe("error");
        expect(JSON.stringify(result)).not.toContain(key);
      },
      true,
    );
  };
}
