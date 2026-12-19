import { afterEach, describe, expect, it } from "vitest";
import { readDownloadHistory, reconcileDownloadFailure } from "../src/adapters/activity/changes.js";
import { profileFor } from "../src/adapters/activity/media.js";
import { withheldTextMarker } from "../src/http/secrets.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import type { ToolContext } from "../src/tools/dispatch.js";
import type { ToolResult } from "../src/tools/results.js";
import type { ActivityViewResult } from "../src/tools/schemas/activity-results.js";
import {
  type FixtureInstance,
  type FixtureInstanceOptions,
  instanceEnvironment,
  startFixtureInstance,
} from "./support/instance-server.js";
import { fixtureBody, jsonResponse, libraryHarness } from "./support/library.js";
import { createTestToolContext } from "./support/tool-context.js";

/**
 * Lidarr history and blocklist changes through the `arr` tools.
 *
 * Marking a Lidarr grab failed acts on its whole download. The recorded
 * history holds one grab, of one album, so that case runs over the recorded
 * page; a download whose grabs name several albums, and a read of them that is
 * not whole, run against inline records shaped like the recorded ones, and are
 * unobserved states. Every write is asserted on the stand-in that received it.
 */

const activity = findToolDefinition("arr_activity_query") as ToolDefinition;
const activityChange = findToolDefinition("arr_activity_change") as ToolDefinition;

/** The recorded grab, its album and artist, and the download it belongs to. */
const grab = 569;
const grabAlbum = 66;
const artist = 17;
const download = "example-download-2";

const started: FixtureInstance[] = [];

afterEach(async () => {
  await Promise.all(started.splice(0).map((running) => running.close()));
});

async function lidarrContext(options: FixtureInstanceOptions = {}) {
  const lidarr = await startFixtureInstance("lidarr", options);
  started.push(lidarr);
  return { lidarr, context: createTestToolContext({ environment: instanceEnvironment([lidarr]) }) };
}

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

/** The reference an activity read mints for one record of a view. */
async function referenceOf(
  context: ToolContext,
  view: "history" | "blocklist",
  id: number,
): Promise<string> {
  const read = onlyOutcome(await call(activity, context, { view, applications: ["lidarr"] }))
    .data as ActivityViewResult;
  const items = "items" in read ? (read.items as readonly { id: string; reference: string }[]) : [];
  const found = items.find((item) => item.id === String(id));
  if (found === undefined) {
    throw new Error(`Expected ${view} record ${String(id)}`);
  }
  return found.reference;
}

function summaries(result: ToolResult<unknown>): readonly string[] {
  return (result.mutation?.requestedEffects ?? []).map((effect) => effect.summary);
}

/** The recorded history records, and the recorded grab beside a grab of another album. */
async function recordedHistory(): Promise<readonly Record<string, unknown>[]> {
  const body = (await fixtureBody("lidarr", "history")) as { records: Record<string, unknown>[] };
  return body.records;
}

/** A history record with `key` planted in every text its instance writes for it. */
function quotingKey(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const data = (record.data ?? {}) as Record<string, unknown>;
  const quoted = `refused for ${key}`;
  return {
    ...record,
    data: { ...data, message: quoted, reason: quoted, indexer: quoted, downloadClient: quoted },
  };
}

describe("marking a Lidarr grab failed", () => {
  it("does not take the recorded history page, 10 of 19 records, as a download's whole history", async () => {
    const { lidarr, context } = await lidarrContext();
    const reference = await referenceOf(context, "history", grab);

    const result = await call(activityChange, context, {
      intent: "mark_history_failed",
      mode: "apply",
      records: [reference],
    });
    expect(onlyOutcome(result).items?.[0]?.error?.message).toContain("could not be read whole");
    expect(lidarr.failedHistory).toEqual([]);
  });

  it("reads the download's grabs in one bounded request, discloses its one album, and fails it", async () => {
    // The recorded page taken as the instance's whole history, so a download's
    // reads answer complete: an unobserved state.
    const records = await recordedHistory();
    const { lidarr, context } = await lidarrContext({ historyRows: () => records });
    const reference = await referenceOf(context, "history", grab);
    const before = lidarr.searches.length;

    const planned = await call(activityChange, context, {
      intent: "mark_history_failed",
      mode: "plan",
      records: [reference],
    });
    expect(onlyOutcome(planned).status).toBe("ok");
    expect(summaries(planned)).toEqual(
      expect.arrayContaining([
        `act on the whole download this grab belongs to, which names 1 grab: album ${grabAlbum} of artist ${artist}`,
        `a replacement search that follows may search each artist this download covers: artist ${artist}`,
      ]),
    );
    const grabsRead = lidarr.searches
      .slice(before)
      .filter((search) => search.route === "history" && search.query.has("downloadId"))
      .map((search) => Object.fromEntries(search.query));
    // Its grabs, and its failures as the baseline a lost answer is reconciled against.
    expect(grabsRead).toEqual(
      ["1", "4"].map((eventType) => ({
        downloadId: download,
        eventType,
        page: "1",
        pageSize: "5000",
        sortKey: "date",
        sortDirection: "descending",
      })),
    );
    expect(planned.mutation?.readSet?.map((entry) => entry.key)).toContain(`grabs:${reference}`);
    expect(lidarr.failedHistory).toEqual([]);

    const applied = await call(activityChange, context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(onlyOutcome(applied).status).toBe("ok");
    expect(lidarr.failedHistory).toEqual([grab]);
  });

  it("keeps a configured key the download's records quote out of the view, the plan, and the apply", async () => {
    // Every record, the grab and its download's reads included, quotes the key.
    const records = await recordedHistory();
    let key = "";
    const { lidarr, context } = await lidarrContext({
      historyRows: () => records.map((record) => quotingKey(record, key)),
    });
    key = lidarr.apiKey;
    const view = await call(activity, context, {
      view: "history",
      detail: "full",
      applications: ["lidarr"],
    });
    const reference = await referenceOf(context, "history", grab);

    const planned = await call(activityChange, context, {
      intent: "mark_history_failed",
      mode: "plan",
      records: [reference],
    });
    expect(onlyOutcome(planned).status).toBe("ok");
    const applied = await call(activityChange, context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(onlyOutcome(applied).status).toBe("ok");
    expect(lidarr.failedHistory).toEqual([grab]);
    // The download's grabs and failures were read through the planted records.
    expect(
      lidarr.searches.filter(
        (search) => search.route === "history" && search.query.has("downloadId"),
      ).length,
    ).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(view)).toContain(withheldTextMarker);
    for (const result of [view, planned, applied]) {
      expect(JSON.stringify(result)).not.toContain(key);
    }
  });

  it("refuses a grab whose download names another album, sending nothing", async () => {
    const records = await recordedHistory();
    const own = records.find((record) => record.id === grab) ?? {};
    // A second grab of the same download, of another album: an unobserved state.
    const rows = [...records, { ...own, id: 9001, albumId: 64 }];
    const { lidarr, context } = await lidarrContext({ historyRows: () => rows });
    const reference = await referenceOf(context, "history", grab);

    for (const mode of ["plan", "apply"]) {
      const result = await call(activityChange, context, {
        intent: "mark_history_failed",
        mode,
        records: [reference],
      });
      const item = onlyOutcome(result).items?.[0];
      expect(item?.error?.code, mode).toBe("conflict");
      expect(item?.error?.message, mode).toContain("mark it failed in Lidarr directly");
    }
    expect(lidarr.failedHistory).toEqual([]);
  });

  it("refuses a grab the read of its download files under another album, sending nothing", async () => {
    const records = await recordedHistory();
    // The grab re-filed under another album between the two reads: an
    // unobserved state.
    const rows = (query: URLSearchParams) =>
      query.has("downloadId")
        ? records.map((record) => (record.id === grab ? { ...record, albumId: 64 } : record))
        : records;
    const { lidarr, context } = await lidarrContext({ historyRows: rows });
    const reference = await referenceOf(context, "history", grab);

    const result = await call(activityChange, context, {
      intent: "mark_history_failed",
      mode: "apply",
      records: [reference],
    });
    const item = onlyOutcome(result).items?.[0];
    expect(item?.error?.code).toBe("conflict");
    expect(item?.error?.message).toContain("names another album or artist");
    expect(lidarr.failedHistory).toEqual([]);
  });

  it("refuses a direct apply once the grab is re-filed under another album, sending nothing", async () => {
    const records = await recordedHistory();
    let rows = records;
    const { lidarr, context } = await lidarrContext({ historyRows: () => rows });
    const reference = await referenceOf(context, "history", grab);
    // Re-filed under another album of the same artist in every read since the
    // reference was minted: an unobserved state.
    rows = records.map((record) => (record.id === grab ? { ...record, albumId: 64 } : record));

    const result = await call(activityChange, context, {
      intent: "mark_history_failed",
      mode: "apply",
      records: [reference],
    });
    expect(onlyOutcome(result).items?.[0]?.error?.code).toBe("stale_reference");
    expect(lidarr.failedHistory).toEqual([]);
  });

  it("refuses a plan once the grab's download id gains a trailing space", async () => {
    const records = await recordedHistory();
    let rows = records;
    const { lidarr, context } = await lidarrContext({ historyRows: () => rows });
    const reference = await referenceOf(context, "history", grab);
    const planned = await call(activityChange, context, {
      intent: "mark_history_failed",
      mode: "plan",
      records: [reference],
    });
    // The same download id written with a trailing space: an unobserved state.
    rows = records.map((record) =>
      record.id === grab ? { ...record, downloadId: `${download} ` } : record,
    );

    const applied = await call(activityChange, context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(onlyOutcome(applied).error?.code).toBe("stale_plan");
    expect(lidarr.failedHistory).toEqual([]);
  });

  it("fails a grab naming no download for its own album alone, and leaves its lost answer unknown", async () => {
    const records = await recordedHistory();
    // The grab recorded with no download id: an unobserved state.
    const rows = records.map((record) => {
      if (record.id !== grab) {
        return record;
      }
      const { downloadId: _dropped, ...rest } = record;
      return rest;
    });
    const { lidarr, context } = await lidarrContext({
      historyRows: () => rows,
      loseHistoryAnswers: true,
    });
    const reference = await referenceOf(context, "history", grab);
    const args = { intent: "mark_history_failed", records: [reference] };

    const planned = await call(activityChange, context, { ...args, mode: "plan" });
    expect(summaries(planned).join("\n")).not.toMatch(/whole download|this download covers/u);
    const applied = await call(activityChange, context, { ...args, mode: "apply" });
    expect(lidarr.failedHistory).toEqual([grab]);
    expect(applied.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(lidarr.searches.filter((search) => search.query.has("downloadId"))).toEqual([]);
  });

  it("leaves a lost answer unknown when the download's failure predates it, wherever its page", async () => {
    const records = await recordedHistory();
    const own = records.find((record) => record.id === grab) ?? {};
    // A failure of the same download recorded before this call, and enough of
    // the artist's history after it that the grab is on its second page: an
    // unobserved state.
    const earlier = { ...own, id: 9003, eventType: "downloadFailed" };
    const later = Array.from({ length: 100 }, (_unused, index) => ({
      ...own,
      id: 9100 + index,
      eventType: "trackFileImported",
      downloadId: "example-download-8",
    }));
    let rows = records;
    const { lidarr, context } = await lidarrContext({
      historyRows: () => rows,
      loseHistoryAnswers: true,
    });
    const reference = await referenceOf(context, "history", grab);
    rows = [earlier, ...later, ...records];

    const applied = await call(activityChange, context, {
      intent: "mark_history_failed",
      mode: "apply",
      records: [reference],
    });
    expect(lidarr.failedHistory).toEqual([grab]);
    expect(applied.mutation?.receipt?.state).toBe("outcome_unknown");
  });

  it("refuses a grab whose download's grabs could not be read whole, sending nothing", async () => {
    const records = await recordedHistory();
    for (const total of [null, 2, 5001]) {
      const { lidarr, context } = await lidarrContext({
        historyRows: () => records,
        historyTotal: () => total,
      });
      const reference = await referenceOf(context, "history", grab);

      const result = await call(activityChange, context, {
        intent: "mark_history_failed",
        mode: "apply",
        records: [reference],
      });
      const item = onlyOutcome(result).items?.[0];
      expect(item?.error?.code, String(total)).toBe("conflict");
      expect(item?.error?.message, String(total)).toContain("could not be read whole");
      expect(lidarr.failedHistory, String(total)).toEqual([]);
    }
  });

  it("refuses at apply a plan whose download gained a grab since", async () => {
    const records = await recordedHistory();
    const own = records.find((record) => record.id === grab) ?? {};
    let rows = records;
    const { lidarr, context } = await lidarrContext({ historyRows: () => rows });
    const reference = await referenceOf(context, "history", grab);
    const planned = await call(activityChange, context, {
      intent: "mark_history_failed",
      mode: "plan",
      records: [reference],
    });
    expect(onlyOutcome(planned).status).toBe("ok");

    rows = [...records, { ...own, id: 9001, albumId: 64 }];
    const applied = await call(activityChange, context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(onlyOutcome(applied).error?.code).toBe("stale_plan");
    expect(lidarr.failedHistory).toEqual([]);
  });

  it("refuses a selection of two grabs whole: one Lidarr download per call", async () => {
    const records = await recordedHistory();
    const own = records.find((record) => record.id === grab) ?? {};
    // A grab of another download: an unobserved state.
    const rows = [...records, { ...own, id: 9002, downloadId: "example-download-9" }];
    const { lidarr, context } = await lidarrContext({ historyRows: () => rows });
    const first = await referenceOf(context, "history", grab);
    const second = await referenceOf(context, "history", 9002);

    const result = await call(activityChange, context, {
      intent: "mark_history_failed",
      mode: "apply",
      records: [first, second],
    });
    expect(onlyOutcome(result).error?.code).toBe("invalid_input");
    expect(onlyOutcome(result).error?.message).toContain("one Lidarr history record per call");
    expect(lidarr.failedHistory).toEqual([]);
  });
});

/**
 * Both Lidarr activity changes through the mutation matrix: a direct apply, a
 * planned apply, a stale plan, a retry, a partial failure, and redaction. The
 * history mutation acts on one record per call, so its partial failure is the
 * whole-call refusal above; a blocklist removal acts on each record alone.
 */
describe.each([
  { intent: "mark_history_failed", view: "history", id: grab, route: "history/failed" },
  { intent: "remove_blocklist_record", view: "blocklist", id: 85, route: "blocklist" },
] as const)("the Lidarr $intent mutation matrix", ({ intent, view, id, route }) => {
  /** The writes the stand-in performed for this intent. */
  const written = (lidarr: FixtureInstance) =>
    intent === "mark_history_failed" ? lidarr.failedHistory : lidarr.removedBlocklist;

  /**
   * A context whose history can lose the grab, behind every read of it, and
   * whose instance can refuse this intent's write echoing its configured key.
   */
  async function matrixContext(refuse = false) {
    const records = await recordedHistory();
    let held = true;
    const lidarr = await startFixtureInstance("lidarr", {
      historyRows: () => records.filter((record) => held || record.id !== grab),
    });
    started.push(lidarr);
    const context = createTestToolContext({
      environment: instanceEnvironment([lidarr]),
      fetch: (input, init) =>
        refuse && init.method !== "GET" && input.includes(`/${route}/`)
          ? Promise.resolve(jsonResponse({ message: `refused for ${lidarr.apiKey}` }, 400))
          : fetch(input, init),
    });
    const reference = await referenceOf(context, view, id);
    const lose = () => {
      held = false;
    };
    return { lidarr, context, reference, lose };
  }

  it("applies directly, and answers a retry from its receipt", async () => {
    const { lidarr, context, reference } = await matrixContext();
    const args = { intent, mode: "apply", records: [reference] };

    const applied = await call(activityChange, context, args);
    const retried = await call(activityChange, context, args);
    expect(onlyOutcome(applied).status).toBe("ok");
    expect(retried.mutation?.receipt?.reference).toBe(applied.mutation?.receipt?.reference);
    expect(onlyOutcome(retried).warnings.join(" ")).toContain("already applied");
    expect(written(lidarr)).toEqual([id]);
  });

  it("applies a plan once, however often it is applied", async () => {
    const { lidarr, context, reference } = await matrixContext();
    const plan = { intent, mode: "plan", records: [reference] };
    const planned = await call(activityChange, context, plan);
    expect(written(lidarr)).toEqual([]);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const applied = await call(activityChange, context, {
        mode: "apply",
        plan: planned.mutation?.plan,
      });
      expect(onlyOutcome(applied).status).toBe("ok");
    }
    expect(written(lidarr)).toEqual([id]);
  });

  it("refuses a plan whose record has gone since, sending nothing", async () => {
    const { lidarr, context, reference, lose } = await matrixContext();
    const plan = { intent, mode: "plan", records: [reference] };
    const planned = await call(activityChange, context, plan);
    // The grab gone from the history, an unobserved state; or the blocklist
    // record removed by another call, which names another record beside it.
    if (intent === "mark_history_failed") {
      lose();
    } else {
      const other = await referenceOf(context, "blocklist", 84);
      await call(activityChange, context, { intent, mode: "apply", records: [reference, other] });
    }
    const before = written(lidarr).length;

    const applied = await call(activityChange, context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(onlyOutcome(applied).error?.code).toBe("stale_plan");
    expect(written(lidarr)).toHaveLength(before);
  });

  it("withholds the configured key an instance echoes in a refusal", async () => {
    const { lidarr, context, reference } = await matrixContext(true);

    const refused = await call(activityChange, context, {
      intent,
      mode: "apply",
      records: [reference],
    });
    expect(onlyOutcome(refused).items?.[0]?.status).toBe("error");
    expect(JSON.stringify(refused)).not.toContain(lidarr.apiKey);
    expect(written(lidarr)).toEqual([]);
  });
});

describe("a Lidarr blocklist removal of several records", () => {
  it("removes each that is still held and fails the one that is not", async () => {
    const { lidarr, context } = await lidarrContext();
    const kept = await referenceOf(context, "blocklist", 85);
    const gone = await referenceOf(context, "blocklist", 84);
    await call(activityChange, context, {
      intent: "remove_blocklist_record",
      mode: "apply",
      records: [gone],
    });

    const result = await call(activityChange, context, {
      intent: "remove_blocklist_record",
      mode: "apply",
      records: [kept, gone],
    });
    expect(result.status).toBe("partial");
    expect(onlyOutcome(result).items?.map((item) => item.status)).toEqual(["ok", "error"]);
    expect(lidarr.removedBlocklist).toEqual([84, 85]);
  });
});

describe("a Lidarr blocklist removal of a record quoting a configured key", () => {
  it("keeps the key out of the view, the plan, and the apply", async () => {
    const lidarr = await startFixtureInstance("lidarr");
    started.push(lidarr);
    const key = lidarr.apiKey;
    // Every blocklist read answers its records quoting the key.
    const plant = (record: Record<string, unknown>) => ({
      ...record,
      message: `refused for ${key}`,
      indexer: `refused for ${key}`,
    });
    const context = createTestToolContext({
      environment: instanceEnvironment([lidarr]),
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (init.method !== "GET" || !new URL(input).pathname.includes("/blocklist")) {
          return response;
        }
        const body = (await response.json()) as Record<string, unknown>;
        const records = body.records as Record<string, unknown>[];
        return jsonResponse({ ...body, records: records.map(plant) }, response.status);
      },
    });
    const view = await call(activity, context, {
      view: "blocklist",
      detail: "full",
      applications: ["lidarr"],
    });
    const reference = await referenceOf(context, "blocklist", 85);

    const planned = await call(activityChange, context, {
      intent: "remove_blocklist_record",
      mode: "plan",
      records: [reference],
    });
    expect(onlyOutcome(planned).status).toBe("ok");
    const applied = await call(activityChange, context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(onlyOutcome(applied).status).toBe("ok");
    expect(lidarr.removedBlocklist).toEqual([85]);
    expect(JSON.stringify(view)).toContain(withheldTextMarker);
    for (const result of [view, planned, applied]) {
      expect(JSON.stringify(result)).not.toContain(key);
    }
  });
});

describe("reading and reconciling a Lidarr download's history", () => {
  const read = (records: readonly Record<string, unknown>[], total = records.length) =>
    libraryHarness("lidarr", () =>
      jsonResponse({ page: 1, pageSize: 5000, totalRecords: total, records }),
    );

  it("takes a read naming another download, exactly, or another event type as no answer", async () => {
    const own = (await recordedHistory()).find((record) => record.id === grab) ?? {};
    const profile = profileFor("lidarr");
    const grabbed = { number: 1, name: "grabbed" } as const;
    for (const answered of [
      [{ ...own, downloadId: `${download} ` }],
      [own, { ...own, id: 9004, downloadId: "example-download-8" }],
      [{ ...own, eventType: "downloadImported" }],
    ]) {
      await expect(
        readDownloadHistory(read(answered).client, profile, download, grabbed),
      ).resolves.toEqual({ status: "mismatched" });
    }
    await expect(
      readDownloadHistory(read([own]).client, profile, download, grabbed),
    ).resolves.toMatchObject({ status: "complete", records: [{ eventType: "grabbed" }] });
  });

  it("confirms a lost failure only from a failure its download-scoped baseline did not hold", async () => {
    const own = (await recordedHistory()).find((record) => record.id === grab) ?? {};
    const profile = profileFor("lidarr");
    const failure = (id: number) => ({ ...own, id, eventType: "downloadFailed" });
    const reconcile = (harness: ReturnType<typeof read>, prior?: readonly number[]) =>
      reconcileDownloadFailure(harness.client, profile, download, 4, prior);

    const unchanged = read([failure(9003)]);
    await expect(reconcile(unchanged, [9003])).resolves.toEqual({ status: "unconfirmed" });
    expect(Object.fromEntries(unchanged.calls[0]?.url.searchParams ?? [])).toMatchObject({
      downloadId: download,
      eventType: "4",
    });
    await expect(reconcile(read([failure(9004), failure(9003)]), [9003])).resolves.toEqual({
      status: "confirmed",
    });
    // A baseline or a read that is not whole establishes nothing.
    await expect(reconcile(read([failure(9004)]))).resolves.toEqual({ status: "unconfirmed" });
    await expect(reconcile(read([failure(9004)], 2), [])).resolves.toEqual({
      status: "unconfirmed",
    });
  });
});
