import { expect } from "vitest";
import {
  describeApplication,
  type MediaApplication,
  mediaApplicationIds,
} from "../../../src/applications.js";
import { withheldTextMarker } from "../../../src/http/secrets.js";
import { findToolDefinition, type ToolDefinition } from "../../../src/tools/definitions.js";
import type { ToolContext } from "../../../src/tools/dispatch.js";
import type { ToolErrorCode } from "../../../src/tools/errors.js";
import type { EffectSeverity, ToolResult } from "../../../src/tools/results.js";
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
  const outcome = onlyOutcome(result);
  if (outcome.application !== application) {
    throw new Error(`Expected ${application} to answer, not ${outcome.application}`);
  }
  const read = outcome.data as ActivityViewResult;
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

/** A made-up key, which each instance here is configured with. */
const configuredKey = "made-up-key-7";

/** One change, on the recorded record it acts on. */
interface ActivityChange {
  readonly application: MediaApplication;
  readonly intent: "mark_history_failed" | "remove_blocklist_record";
  readonly id: number;
  /** The release its effects name, where that is not the recorded one. */
  readonly release?: string;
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

/** The one request a change sends whole: its method, route with any query, and body. */
const writeOf = ({ intent, id }: Pick<ActivityChange, "intent" | "id">) =>
  intent === "mark_history_failed" ? `POST history/failed/${id} {}` : `DELETE blocklist/${id}`;

/** The recorded release each record names, whose ids no two of them share. */
const titles: Readonly<Record<number, string>> = {
  9001: "Example Series S01E01 Bluray-1080p",
  9101: "Example Movie 2021 Bluray-1080p",
  [grab]: "Example Title 8",
  7001: "Example Series S02E01 WEBDL-1080p",
  7002: "Example Anime S01E14 WEBDL-720p",
  7101: "Example Fallback 2019 WEBDL-1080p",
  84: "Example Title 3",
  85: "Example Title 1",
};

type Disclosed = readonly [severity: EffectSeverity, summary: string];

/** What each stand-in's settings, or their absence, make of a grab marked failed. */
const replacementSearch: Readonly<Record<MediaApplication, (release: string) => Disclosed[]>> = {
  sonarr: (release) => [
    [
      "consequential",
      `start a replacement search for ${release}, because this instance redownloads failed grabs automatically`,
    ],
  ],
  radarr: () => [
    [
      "informational",
      "no replacement search follows, because this instance does not redownload failed grabs automatically",
    ],
  ],
  lidarr: (release) => [
    [
      "consequential",
      `a replacement search for ${release} may follow, depending on this instance's failed-download handling`,
    ],
    [
      "consequential",
      "act on the whole download this grab belongs to, which names 1 grab: album 66 of artist 17",
    ],
    [
      "consequential",
      "a replacement search that follows may search each artist this download covers: artist 17",
    ],
  ],
};

/** The effects a change of these records has to disclose, spelled out rather than read from the source. */
function effectsOf(
  { application, intent, release: named }: ActivityChange,
  ids: readonly number[],
) {
  const [only] = ids;
  const one = ids.length === 1 && only !== undefined;
  const release = one ? `“${named ?? titles[only]}”` : `${ids.length} blocked releases`;
  const disclosed: readonly Disclosed[] =
    intent === "mark_history_failed"
      ? [
          ["consequential", `mark the grab of ${release} failed`],
          ["consequential", `blocklist ${release} so this instance does not grab it again`],
          ...replacementSearch[application](release),
        ]
      : [
          ["consequential", `remove the blocklist record${one ? "" : "s"} for ${release}`],
          [
            "consequential",
            `allow ${release} to be considered and grabbed again by search and by automatic acquisition`,
          ],
          [
            "informational",
            "no media file, download-client payload, or queue item is removed by this change",
          ],
        ];
  return disclosed.map(([severity, summary]) => ({ application, severity, summary }));
}

/** What a change that is sent, or planned, warns of: Lidarr's stand-in reports no such settings. */
const warningsOf = ({ application, intent }: ActivityChange) =>
  application === "lidarr" && intent === "mark_history_failed"
    ? [
        "this instance did not answer for its failed-download handling, so whether a replacement search follows could not be established",
        "this instance did not report whether it redownloads failed grabs, so a replacement search may follow",
      ]
    : [];

/** The facts a plan rests on, in the order it publishes them. */
const readSetOf = ({ application, intent }: ActivityChange, reference: string) =>
  [
    ...(intent === "mark_history_failed" && application === "lidarr" ? [`grabs:${reference}`] : []),
    ...(intent === "mark_history_failed" ? ["policy:failed-download-handling"] : []),
    `record:${reference}`,
  ].map((key) => ({ key, digest: expect.any(String) }));

const minted = (kind: "plan" | "apply") =>
  expect.stringMatching(new RegExp(referencePattern(kind), "u"));

/** An error every code here publishes as recoverable; only `says` is held of its prose. */
const failure = (code: ToolErrorCode, application?: MediaApplication, says = "") => ({
  code,
  message: expect.stringContaining(says),
  ...(application === undefined ? {} : { application }),
  recoverable: true,
  remediation: expect.any(String),
});

/**
 * Compares a whole envelope, in which a warning given twice counts once, and
 * which never holds the configured key.
 */
function expectEnvelope(result: ToolResult<unknown>, expected: Record<string, unknown>): void {
  const applications = result.applications.map((outcome) => ({
    ...outcome,
    warnings: [...new Set(outcome.warnings)],
  }));
  expect({ ...result, applications }).toEqual({ warnings: [], errors: [], ...expected });
  expect(JSON.stringify(result)).not.toContain(configuredKey);
}

/** A record a call answers for, in order, with the code it failed with. */
type Answered = readonly [reference: string, id: number, failed?: ToolErrorCode];

/** Asserts the whole envelope of a plan, an apply, or the replay of one. */
function expectEnded(
  result: ToolResult<unknown>,
  change: ActivityChange,
  step: "plan" | "apply" | "replay",
  answered: readonly Answered[],
): void {
  const { application } = change;
  const refused = answered.every(([, , failed]) => failed !== undefined);
  const partial = !refused && answered.some(([, , failed]) => failed !== undefined);
  // A record already gone, or whose write was refused, has no effect to disclose.
  const acted = answered.filter(([, , failed]) => failed === undefined);
  const effects =
    acted.length === 0
      ? []
      : effectsOf(
          change,
          acted.map(([, id]) => id),
        );
  expectEnvelope(result, {
    status: refused ? "error" : partial ? "partial" : "ok",
    applications: [
      {
        application,
        status: refused ? "error" : "ok",
        warnings:
          step === "replay"
            ? [
                "this exact request already settled as succeeded in an earlier call; its receipt is returned and nothing was sent again",
              ]
            : refused
              ? []
              : warningsOf(change),
        items: answered.map(([reference, , failed]) => ({
          reference,
          status: failed === undefined ? "ok" : "error",
          warnings: [],
          ...(failed === undefined ? {} : { error: failure(failed, application) }),
        })),
        ...(refused ? { error: failure("conflict", application, "nothing was applied") } : {}),
      },
    ],
    errors: partial ? [failure("partial_failure")] : [],
    mutation: {
      requestedEffects: step === "replay" ? [] : effects,
      predictedEffects: step === "plan" ? effects : [],
      ...(step === "plan"
        ? {
            readSet: answered.flatMap(([reference]) => readSetOf(change, reference)),
            plan: minted("plan"),
          }
        : { receipt: { reference: minted("apply"), state: refused ? "failed" : "succeeded" } }),
    },
  });
}

/** Asserts the whole envelope of a call refused before it claimed a receipt. */
function expectRefused(
  result: ToolResult<unknown>,
  { application }: ActivityChange,
  code: ToolErrorCode,
  says: string,
): void {
  expectEnvelope(result, {
    status: "error",
    applications: [
      { application, status: "error", warnings: [], error: failure(code, application, says) },
    ],
    mutation: { requestedEffects: [], predictedEffects: [] },
  });
}

interface CaseContext {
  readonly context: ToolContext;
  readonly reference: string;
  /** The writes of this intent the stand-in performed. */
  written(): readonly number[];
  /** Every write sent, accepted or not, in the form of {@link writeOf}. */
  readonly attempts: readonly string[];
  /** Drops the grab from every later read of Lidarr's history. */
  lose(): void;
  /** Ends the refusals of `quoteKey`: later writes reach the instance. */
  accept(): void;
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

/** An answer whose record `id` is titled with the configured key. */
async function quotingKey(response: Response, id: number): Promise<Response> {
  const body: unknown = JSON.parse(await response.text(), (_, value) =>
    value?.id === id && "sourceTitle" in value
      ? { ...value, sourceTitle: `Example Release ${configuredKey}` }
      : value,
  );
  return jsonResponse(body, response.status);
}

/**
 * Runs one case against a stand-in of its own.
 *
 * Lidarr's recorded page is taken as its whole history, an unobserved state,
 * so that a download's reads answer complete; `unrecorded` adds to it. With
 * `quoteKey`, every read answers the record with the configured key in its
 * title, and every write is refused, quoting the key, before it reaches the
 * instance, until the case has it accepted.
 */
async function withChange(
  change: ActivityChange,
  run: (given: CaseContext) => Promise<void>,
  {
    quoteKey = false,
    unrecorded = [],
  }: { quoteKey?: boolean; unrecorded?: readonly Record<string, unknown>[] } = {},
): Promise<void> {
  const { application, intent, id } = change;
  const records = [...(await recordedHistory()), ...unrecorded];
  let held = true;
  let refusing = quoteKey;
  const instance: FixtureInstance = await startFixtureInstance(application, {
    apiKey: configuredKey,
    ...(application === "lidarr"
      ? { historyRows: () => records.filter((record) => held || record.id !== grab) }
      : {}),
  });
  const attempts: string[] = [];
  const prefix = `${describeApplication(application).apiBasePath}/`;
  try {
    const context = createTestToolContext({
      environment: instanceEnvironment([instance]),
      fetch: async (input, init) => {
        if (init.method !== "GET") {
          const { pathname, search } = new URL(input);
          const body = init.body === undefined ? "" : ` ${String(init.body)}`;
          attempts.push(`${init.method} ${pathname.replace(prefix, "")}${search}${body}`);
        }
        if (refusing && init.method !== "GET") {
          return jsonResponse({ message: `refused for ${configuredKey}` }, 400);
        }
        const response = await fetch(input, init);
        return quoteKey && init.method === "GET" && response.ok
          ? quotingKey(response, id)
          : response;
      },
    });
    const reference = await readReference({ context, attempts }, change, id);
    await run({
      context,
      reference,
      written: () =>
        intent === "mark_history_failed" ? instance.failedHistory : instance.removedBlocklist,
      attempts,
      lose: () => {
        held = false;
      },
      accept: () => {
        refusing = false;
      },
    });
  } finally {
    await instance.close();
  }
}

/** Plans the change, sending nothing, and answers the arguments that apply it. */
async function planOf({ context, reference, attempts }: CaseContext, change: ActivityChange) {
  const planned = await call(activityChange, context, {
    intent: change.intent,
    mode: "plan",
    records: [reference],
  });
  expectEnded(planned, change, "plan", [[reference, change.id]]);
  expect(attempts).toEqual([]);
  return { mode: "apply", plan: planned.mutation?.plan };
}

/** Applies once, then answers the repeat from the first receipt. */
async function appliesOnce(
  { context, reference, written, attempts }: CaseContext,
  change: ActivityChange,
  args: Record<string, unknown>,
): Promise<void> {
  const applied = await call(activityChange, context, args);
  expectEnded(applied, change, "apply", [[reference, change.id]]);
  expect(attempts).toEqual([writeOf(change)]);
  expect(written()).toEqual([change.id]);

  const repeated = await call(activityChange, context, args);
  expectEnded(repeated, change, "replay", [[reference, change.id]]);
  expect(repeated.mutation?.receipt).toEqual(applied.mutation?.receipt);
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
      expectEnded(applied, change, "apply", [[reference, change.id]]);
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
      const { context, reference, written, attempts } = given;
      const args = await planOf(given, change);
      const removed = [...(await depart(given, change))].sort();
      const expectSent = () => {
        const writes = removed.map((id) => writeOf({ intent: change.intent, id }));
        expect([...attempts].sort()).toEqual(writes.sort());
        expect([...written()].sort()).toEqual(removed);
      };
      expectSent();

      const applied = await call(activityChange, context, args);
      expectRefused(applied, change, "stale_plan", `record:${reference}`);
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
    expectEnded(removed, change, "apply", [
      [reference, id],
      [beside, other],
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
      expectEnded(removed, change, "apply", [[gone, other]]);
      expect(attempts).toEqual([writeOf({ intent, id: other })]);
      expect(written()).toEqual([other]);

      const result = await call(activityChange, context, {
        intent,
        mode: "apply",
        records: [reference, gone],
      });
      expectEnded(result, change, "apply", [
        [reference, id],
        [gone, other, "stale_reference"],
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
      expectRefused(result, change, "invalid_input", "one Lidarr history record per call");
      expect(attempts).toEqual([]);
      expect(written()).toEqual([]);
    },
    { unrecorded: [other] },
  );
}

/**
 * Withholds whole a record's title that quotes the configured key, from the
 * plan's effects and those of an accepted apply, and keeps the key out of the
 * refusal of the write.
 */
export function redaction(id: number): CaseFunction {
  return (pair) => {
    const change = { ...changeOf(pair, id), release: withheldTextMarker };
    return withChange(
      change,
      async (given) => {
        const { context, reference, written, attempts, accept } = given;
        await planOf(given, change);
        const args = { intent: change.intent, mode: "apply", records: [reference] };
        const result = await call(activityChange, context, args);
        // The refusal quoting the key really answered this write, once.
        expect(attempts).toEqual([writeOf(change)]);
        expect(written()).toEqual([]);
        expectEnded(result, change, "apply", [[reference, id, "upstream_rejection"]]);

        accept();
        const applied = await call(activityChange, context, args);
        expect(attempts).toEqual([writeOf(change), writeOf(change)]);
        expect(written()).toEqual([id]);
        expectEnded(applied, change, "apply", [[reference, id]]);
      },
      { quoteKey: true },
    );
  };
}
