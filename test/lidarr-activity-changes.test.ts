import { afterEach, describe, expect, it } from "vitest";
import { readDownloadHistory, reconcileDownloadFailure } from "../src/adapters/activity/changes.js";
import { profileFor } from "../src/adapters/activity/media.js";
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

describe("marking a Lidarr grab failed", () => {
  it("reads the download's grabs in one bounded request, discloses its one album, and fails it", async () => {
    const { lidarr, context } = await lidarrContext();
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

describe("removing a Lidarr blocklist record", () => {
  it("removes that record alone", async () => {
    const { lidarr, context } = await lidarrContext();
    const reference = await referenceOf(context, "blocklist", 85);

    const planned = await call(activityChange, context, {
      intent: "remove_blocklist_record",
      mode: "plan",
      records: [reference],
    });
    expect(summaries(planned)).toEqual(
      expect.arrayContaining([
        "no media file, download-client payload, or queue item is removed by this change",
      ]),
    );
    const applied = await call(activityChange, context, {
      mode: "apply",
      plan: planned.mutation?.plan,
    });
    expect(onlyOutcome(applied).status).toBe("ok");
    expect(lidarr.removedBlocklist).toEqual([85]);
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
