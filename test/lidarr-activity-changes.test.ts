import { afterEach, describe, expect, it } from "vitest";
import { maxRecordScanPages, readDownloadHistory } from "../src/adapters/activity/changes.js";
import { profileFor } from "../src/adapters/activity/media.js";
import { withheldTextMarker } from "../src/http/secrets.js";
import { toolErrorPolicy } from "../src/tools/errors.js";
import { summarizeToolResult, type ToolResult } from "../src/tools/results.js";
import {
  type FixtureInstance,
  type FixtureInstanceOptions,
  instanceEnvironment,
  startFixtureInstance,
} from "./support/instance-server.js";
import { jsonResponse, libraryHarness } from "./support/library.js";
import {
  activity,
  activityChange,
  call,
  grab,
  onlyOutcome,
  recordedHistory,
  referenceOf,
} from "./support/mutation-matrix/activity-cases.js";
import {
  createTestToolContext,
  lidarrEnvironment,
  loadStatusFixtures,
} from "./support/tool-context.js";

/**
 * Lidarr history and blocklist changes through the `arr` tools.
 *
 * Marking a Lidarr grab failed acts on its whole download. The recorded
 * history holds one grab, of one album, so that case runs over the recorded
 * page; a download whose grabs name several albums, and a read of them that is
 * not whole, run against inline records shaped like the recorded ones, and are
 * unobserved states. Every write is asserted on the stand-in that received it.
 * The six cases every mutation owes run from the mutation case matrix.
 */

/** The recorded grab's album and artist, and the download it belongs to. */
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

function summaries(result: ToolResult<unknown>): readonly string[] {
  return (result.mutation?.requestedEffects ?? []).map((effect) => effect.summary);
}

/** An apply of one record, left to a person by its item, its application, and its text alike. */
function expectLeftToPerson(result: ToolResult<unknown>, reference: string, hint: string): void {
  const outcome = onlyOutcome(result);
  expect(outcome.items?.[0]?.error).toMatchObject({
    code: "conflict",
    recoverable: false,
    remediation: hint,
  });
  expect(outcome.error).toMatchObject({
    code: "conflict",
    recoverable: false,
    remediation: toolErrorPolicy("partial_failure").remediation,
  });
  expect(outcome.error?.message).toContain("no upstream request was sent");
  expect(summarizeToolResult("arr_activity_change", result)).toContain(
    `conflict [${reference}] (${hint})`,
  );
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
    // Its grabs alone: a plan sends no write, so it needs no failures to compare with.
    expect(grabsRead).toEqual([
      {
        downloadId: download,
        eventType: "1",
        page: "1",
        pageSize: "5000",
        sortKey: "date",
        sortDirection: "descending",
      },
    ]);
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
      const before = lidarr.searches.length;
      const result = await call(activityChange, context, {
        intent: "mark_history_failed",
        mode,
        records: [reference],
      });
      const grabReads = lidarr.searches
        .slice(before)
        .filter((search) => search.route === "history" && search.query.has("downloadId"));
      expect(grabReads, mode).toHaveLength(1);
      const item = onlyOutcome(result).items?.[0];
      expect(item?.error?.code, mode).toBe("conflict");
      expect(item?.error?.message, mode).toContain("names 2 grabs");
      expect(item?.error?.message, mode).not.toContain("mark it failed");
      expect(item?.error?.remediation, mode).toBe(
        "Someone has to decide in Lidarr whether to mark the whole download failed, since that covers every grab of it.",
      );
      expect(item?.error?.recoverable, mode).toBe(false);
      if (mode === "apply") {
        expectLeftToPerson(result, reference, item?.error?.remediation ?? "");
      }
    }
    expect(lidarr.failedHistory).toEqual([]);
  });

  it.each([
    ["holds no grab", [], "did not hold this grab"],
    ["holds two other grabs", [{ id: 9001 }, { id: 9002, albumId: 64 }], "did not hold this grab"],
    [
      "files it under another album, beside another grab",
      [{ albumId: 64 }, { id: 9001 }],
      "names another album or artist",
    ],
  ])(
    "leaves no grab to a person where the read of its download %s",
    async (_case, held, message) => {
      const records = await recordedHistory();
      const own = records.find((record) => record.id === grab) ?? {};
      let served = 0;
      const { lidarr, context } = await lidarrContext({
        historyRows: (query) => {
          if (!query.has("downloadId")) {
            return records;
          }
          served += 1;
          return held.map((fields) => ({ ...own, ...fields }));
        },
      });
      const reference = await referenceOf(context, "history", grab);

      const result = await call(activityChange, context, {
        intent: "mark_history_failed",
        mode: "apply",
        records: [reference],
      });
      const item = onlyOutcome(result).items?.[0];
      expect(served).toBe(1);
      expect(item?.error?.code).toBe("conflict");
      expect(item?.error?.message).toContain(message);
      expect(item?.error?.remediation).not.toContain("Someone has to");
      expect(item?.error?.recoverable).toBe(true);
      expect(lidarr.failedHistory).toEqual([]);
    },
  );

  it.each([
    ["history", "mark_history_failed", "history record"],
    ["blocklist", "remove_blocklist_record", "blocklist record"],
  ] as const)(
    "leaves a %s record beyond the scan bound to a person",
    async (view, intent, subject) => {
      const [own] = await recordedHistory();
      const row = (id: number) => ({ ...own, id, eventType: "grabbed" });
      let beyond = false;
      const pages: string[] = [];
      const writes: string[] = [];
      const statuses = await loadStatusFixtures();
      const context = createTestToolContext({
        environment: lidarrEnvironment,
        fetch: async (input, init) => {
          const url = new URL(input);
          const route = url.pathname.replace(/^.*\/api\/v1\//u, "");
          if (init.method !== "GET") {
            writes.push(route);
          }
          if (route === "system/status") {
            return jsonResponse(statuses.get("lidarr")?.body);
          }
          if (route !== view) {
            return jsonResponse({ message: "not found" }, 404);
          }
          if (!beyond) {
            return jsonResponse({ page: 1, pageSize: 100, totalRecords: 1, records: [row(1)] });
          }
          // Every page is full and no total is reported, so only the bound ends the walk.
          const page = Number(url.searchParams.get("page"));
          pages.push(String(page));
          return jsonResponse({
            page,
            pageSize: 100,
            records: Array.from({ length: 100 }, (_, index) => row(page * 1_000 + index)),
          });
        },
      });
      const reference = await referenceOf(context, view, 1);
      beyond = true;

      const result = await call(activityChange, context, {
        intent,
        mode: "apply",
        records: [reference],
      });
      const error = onlyOutcome(result).items?.[0]?.error;
      expect(pages).toHaveLength(maxRecordScanPages);
      expect(error?.message).toContain(`that ${subject} is further back`);
      expectLeftToPerson(
        result,
        reference,
        "Someone has to make this change in the application itself.",
      );
      expect(writes).toEqual([]);
    },
  );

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

describe("reading a Lidarr download's history", () => {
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
});
