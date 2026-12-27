import { afterEach, describe, expect, it } from "vitest";
import { downloadIdentity } from "../src/adapters/activity/parse.js";
import { describeApplication, type MediaApplication } from "../src/applications.js";
import { toolErrorPolicy } from "../src/tools/errors.js";
import { summarizeToolResult, type ToolResult } from "../src/tools/results.js";
import { type RecordedRow, recordedPages } from "./support/activity.js";
import { watchFailures } from "./support/injected-failures.js";
import {
  type FixtureInstance,
  type FixtureInstanceOptions,
  instanceEnvironment,
  startFixtureInstance,
} from "./support/instance-server.js";
import { jsonResponse } from "./support/library.js";
import {
  activity,
  activityChange,
  call,
  onlyOutcome,
  referenceOf,
} from "./support/mutation-matrix/activity-cases.js";
import { createTestToolContext } from "./support/tool-context.js";

/**
 * `arr_activity_change` where the instance never answered a write: what a later
 * read has to show before the change is reported as applied.
 */

const applications = ["sonarr", "radarr", "lidarr"] as const;

const checkFailure =
  "read every page of arr_activity_query, view history, for a download_failed event newer than the request, with the same downloadIdentity as this grab. It shows that the download was marked failed, not by which request. Unless such an event is certain, someone has to check in the application before it is marked failed again.";
const lostHint = `This server does not mark it failed again while it runs. To learn whether it was, ${checkFailure}`;
const heldHint = `Nothing was sent for this selection, and the outcome of the earlier request is not known. ${lostHint}`;
const eachFailure =
  "Follow the remediation of each failed application or item. If that means calling again, name only what failed.";
const inFlightHint = `Nothing was sent for this selection, and the outcome of the other call was not known yet when it ran. Once that other call has finished, ${checkFailure}`;

/** One more record than a read asks for, so a page that is full is still cut short. */
const cutTotal = 5001;

/** One row over the distinct ids of a full page, none of them a record these tests act on. */
const fullPage = (row: RecordedRow) =>
  Array.from({ length: cutTotal - 1 }, (_unused, index) => ({ ...row, id: 10_000 + index }));

/** A page whose every member that decides nothing has a shape no application sends. */
const oddlyTyped = (page: { readonly records: readonly RecordedRow[] }) => ({
  ...page,
  page: "one",
  pageSize: {},
  records: page.records.map((row) => ({ ...row, sourceTitle: 7, date: [], quality: "high" })),
});

const blocklist = {
  sonarr: await recordedPages("sonarr", "blocklist"),
  radarr: await recordedPages("radarr", "blocklist"),
  lidarr: await recordedPages("lidarr", "blocklist"),
};
const history = {
  sonarr: await recordedPages("sonarr", "history"),
  radarr: await recordedPages("radarr", "history"),
  lidarr: await recordedPages("lidarr", "history"),
};

const started: FixtureInstance[] = [];

afterEach(async () => {
  await Promise.all(started.splice(0).map((running) => running.close()));
});

interface Requests {
  /** Every write sent and every read after the setup, in order. */
  readonly log: string[];
  /** How many writes were sent. */
  sent: number;
}

interface Upstream extends FixtureInstanceOptions {
  /** Whether a write whose answer is lost reaches the instance; it does by default. */
  readonly applies?: () => boolean;
  /** Whether the answer to a write is lost; it is by default. */
  readonly loses?: false | ((route: string) => boolean);
  /** Whether a write is refused, with nothing done, or the answer to refuse it with. */
  readonly refuses?: (route: string) => boolean | Response;
  /** What a request waits for before it is sent, if anything. */
  readonly waits?: (
    method: string,
    route: string,
    query: URLSearchParams,
  ) => Promise<void> | undefined;
  /** Answers a read in place of the instance, and must answer at least one. */
  readonly read?: (route: string, query: URLSearchParams, sent: number) => unknown;
}

async function upstream(application: MediaApplication, options: Upstream = {}) {
  const {
    applies = () => true,
    loses = () => true,
    refuses,
    waits,
    read,
    ...instanceOptions
  } = options;
  const instance = await startFixtureInstance(application, instanceOptions);
  started.push(instance);
  const prefix = `${describeApplication(application).apiBasePath}/`;
  const requests: Requests = { log: [], sent: 0 };
  const watchFailure = watchFailures();
  const served = {
    loss: loses === false ? undefined : watchFailure("a lost answer to a write"),
    refusal: refuses && watchFailure("a refused write"),
    read: read && watchFailure("a read answered in place of the instance"),
  };
  const context = createTestToolContext({
    environment: instanceEnvironment([instance]),
    fetch: async (input, init) => {
      const url = new URL(input);
      const route = url.pathname.replace(prefix, "");
      requests.log.push(`${init.method} ${route}${url.search}`);
      await waits?.(init.method ?? "GET", route, url.searchParams);
      if (init.method === "GET") {
        const answer = read?.(route, url.searchParams, requests.sent);
        if (answer === undefined) {
          return fetch(input, init);
        }
        served.read?.();
        return answer instanceof Response ? answer : jsonResponse(answer);
      }
      requests.sent += 1;
      const refusal = refuses?.(route) ?? false;
      if (refusal !== false) {
        served.refusal?.();
        return refusal === true ? jsonResponse({ message: "refused" }, 400) : refusal;
      }
      if (loses === false || !loses(route)) {
        return fetch(input, init);
      }
      if (applies()) {
        await fetch(input, init);
      }
      served.loss?.();
      throw new Error("connection reset");
    },
  });
  return { instance, context, requests };
}

/** Said of a repeat, which names no request as the cause of what a read found. */
const settledReplay =
  "this exact request already settled as succeeded in an earlier call; its receipt is returned and nothing was sent again";

describe("a blocklist removal whose answer was lost", () => {
  const blocked = { sonarr: 7001, radarr: 7101, lidarr: 85 } as const;
  /** The removal, then the one read that can settle it. */
  const evidence = (application: MediaApplication) => [
    `DELETE blocklist/${blocked[application]}`,
    "GET blocklist?page=1&pageSize=5000&sortDirection=descending&sortKey=date",
  ];
  const removal = (records: readonly string[]) => ({
    intent: "remove_blocklist_record",
    mode: "apply",
    records,
  });

  it.each(applications)(
    "succeeds on %s once a whole read no longer lists it",
    async (application) => {
      const { instance, context, requests } = await upstream(application);
      const reference = await referenceOf(context, "blocklist", blocked[application], application);

      const result = await call(activityChange, context, removal([reference]));

      expect(onlyOutcome(result).items?.[0]).toMatchObject({
        status: "ok",
        warnings: [
          "the answer to this write was lost, and the blocklist read afterwards does not list the record",
        ],
      });
      expect(result.mutation?.receipt?.state).toBe("succeeded");
      expect(instance.removedBlocklist).toEqual([blocked[application]]);
      expect(requests.log.slice(-2)).toEqual(evidence(application));

      const sent = requests.sent;
      const repeated = await call(activityChange, context, removal([reference]));
      expect(onlyOutcome(repeated).warnings).toEqual([settledReplay]);
      expect(onlyOutcome(repeated).items).toEqual(onlyOutcome(result).items);
      expect(requests.sent).toBe(sent);
    },
  );

  it.each(
    applications.flatMap((application) => {
      const { page, row } = blocklist[application];
      return (
        [
          ["reports no total", () => page([], { totalRecords: undefined })],
          ["reports a null total", () => page([], { totalRecords: null })],
          ["reports more records than it holds", () => page([], { totalRecords: 1 })],
          ["is cut at the scan bound", () => page(fullPage(row({})), { totalRecords: cutTotal })],
          ["is full, whatever its total", () => page(fullPage(row({})))],
          ["names a record with no id", () => page([row({ id: undefined })])],
          ["names a record with a zero id", () => page([row({ id: 0 })])],
        ] as const
      ).map(([name, answer]) => [application, name, answer] as const);
    }),
  )("stays unknown on %s where the read %s", async (application, _case, answer) => {
    const { context, requests } = await upstream(application, {
      read: (route, _query, sent) => (route === "blocklist" && sent > 0 ? answer() : undefined),
    });
    const reference = await referenceOf(context, "blocklist", blocked[application], application);

    const result = await call(activityChange, context, removal([reference]));

    expect(onlyOutcome(result).items?.[0]?.status).toBe("error");
    expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(requests.log.slice(-2)).toEqual(evidence(application));
  });

  it.each(applications)(
    "succeeds on %s whatever the shape of what the read does not use",
    async (application) => {
      const { page, row } = blocklist[application];
      const { context } = await upstream(application, {
        read: (route, _query, sent) =>
          route === "blocklist" && sent > 0 ? oddlyTyped(page([row({ id: 6 })])) : undefined,
      });
      const reference = await referenceOf(context, "blocklist", blocked[application], application);

      const result = await call(activityChange, context, removal([reference]));

      expect(result.mutation?.receipt?.state).toBe("succeeded");
    },
  );

  it("stays unknown where the read fails", async () => {
    const { context, requests } = await upstream("sonarr", {
      read: (route, _query, sent) =>
        route === "blocklist" && sent > 0 ? jsonResponse({ message: "busy" }, 500) : undefined,
    });
    const reference = await referenceOf(context, "blocklist", blocked.sonarr, "sonarr");

    const result = await call(activityChange, context, removal([reference]));

    expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
    expect(requests.log.slice(-2)).toEqual(evidence("sonarr"));
  });

  it.each(applications)(
    "stays unknown on %s while the record is listed, and is sent again only for a new reference",
    async (application) => {
      let reaches = false;
      const { instance, context, requests } = await upstream(application, {
        applies: () => reaches,
        loses: () => !reaches,
      });
      const id = blocked[application];
      const reference = await referenceOf(context, "blocklist", id, application);

      const first = await call(activityChange, context, removal([reference]));
      expect(onlyOutcome(first).items?.[0]?.status).toBe("error");
      expect(first.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(requests.log.slice(-2)).toEqual(evidence(application));
      expect(requests.sent).toBe(1);

      reaches = true;
      const repeated = await call(activityChange, context, removal([reference]));
      expect(repeated.mutation?.receipt).toEqual(first.mutation?.receipt);
      expect(requests.sent).toBe(1);

      const fresh = await referenceOf(context, "blocklist", id, application);
      const retried = await call(activityChange, context, removal([fresh]));
      expect(retried.mutation?.receipt?.state).toBe("succeeded");
      expect(requests.sent).toBe(2);
      expect(instance.removedBlocklist).toEqual([id]);
    },
  );
});

describe("a blocklist removal the instance refused", () => {
  it.each([
    ["one of two", ["blocklist/7001"]],
    ["both", ["blocklist/7001", "blocklist/7002"]],
  ])("is left out of the reported effects where it refused %s", async (_, refused) => {
    const { context, instance, requests } = await upstream("sonarr", {
      loses: false,
      refuses: (route) => refused.includes(route),
    });
    const records = [
      await referenceOf(context, "blocklist", 7001, "sonarr"),
      await referenceOf(context, "blocklist", 7002, "sonarr"),
    ];

    const result = await call(activityChange, context, {
      intent: "remove_blocklist_record",
      mode: "apply",
      records,
    });

    const accepted = refused.length === 1;
    expect(codesOf(result)).toEqual([
      "upstream_rejection",
      accepted ? undefined : "upstream_rejection",
    ]);
    expect(writesOf(requests)).toEqual(["DELETE blocklist/7001", "DELETE blocklist/7002"]);
    expect(instance.removedBlocklist).toEqual(accepted ? [7002] : []);
    expect(result.mutation?.receipt?.state).toBe(accepted ? "succeeded" : "failed");
    expect(result.mutation?.requestedEffects.map(({ summary }) => summary)).toEqual(
      accepted
        ? [
            "remove the blocklist record for “Example Anime S01E14 WEBDL-720p”",
            "allow “Example Anime S01E14 WEBDL-720p” to be considered and grabbed again by search and by automatic acquisition",
            "no media file, download-client payload, or queue item is removed by this change",
          ]
        : [],
    );
  });
});

/** Every write sent, in order. */
const writesOf = (requests: Requests) =>
  requests.log.filter((request) => !request.startsWith("GET "));

/** The code each selected record failed with, if it did. */
const codesOf = (result: ToolResult<unknown>) =>
  onlyOutcome(result).items?.map((item) => item.error?.code);

const heldBack = {
  status: "error",
  error: {
    code: "conflict",
    message: expect.stringContaining("nothing was sent for this selection"),
    recoverable: false,
    remediation: heldHint,
  },
};

describe("a mark-failed whose answer was lost", () => {
  const download = "example-download";
  const noMedia = {
    sonarr: { seriesId: null },
    radarr: { movieId: null },
    lidarr: { artistId: null, albumId: null },
  } as const;
  const event = (application: MediaApplication, id: number, eventType: string) =>
    history[application].row({ id, eventType, downloadId: download });

  const failuresOf = (downloadId: string) =>
    `GET history?downloadId=${downloadId}&eventType=4&page=1&pageSize=5000&sortDirection=descending&sortKey=date`;
  const failuresRead = failuresOf(download);
  const write = "POST history/failed/1";
  /** The failures read right before the write, and again once its answer is lost. */
  const evidence = [failuresRead, write, failuresRead];

  /**
   * An instance holding `rows`, which records a new failure of the download,
   * ahead of them, for each grab it marks failed.
   */
  async function holding(
    application: MediaApplication,
    first: readonly RecordedRow[],
    options: Upstream,
  ) {
    const held = { rows: first };
    const given = await upstream(application, {
      ...options,
      historyRows: (): readonly RecordedRow[] => [
        ...given.instance.failedHistory.map((id, index) => {
          const grab = held.rows.find((row) => row.id === id);
          return {
            ...event(application, 900 + index, "downloadFailed"),
            date: new Date().toISOString(),
            downloadId: grab?.downloadId,
            sourceTitle: grab?.sourceTitle,
          };
        }),
        ...held.rows,
      ],
    });
    const markFailed = (records: readonly string[], mode = "apply") =>
      call(activityChange, given.context, { intent: "mark_history_failed", mode, records });
    const reference = (id: number) => referenceOf(given.context, "history", id, application);
    return { ...given, held, markFailed, reference };
  }

  const one = (application: MediaApplication, options: Upstream = {}) =>
    holding(application, [event(application, 1, "grabbed")], options);

  it.each(applications)("succeeds on %s once a new failure is there", async (application) => {
    const { requests, markFailed, reference } = await one(application);
    const records = [await reference(1)];

    await markFailed(records, "plan");
    expect(requests.log).not.toContain(failuresRead);

    const result = await markFailed(records);

    expect(onlyOutcome(result).items?.[0]).toMatchObject({
      status: "ok",
      warnings: [
        "the answer to this write was lost, and a later read of the history shows a new failure of this download, though not which request caused it",
      ],
    });
    expect(result.mutation?.receipt?.state).toBe("succeeded");
    expect(requests.log.slice(-3)).toEqual(evidence);

    const sent = requests.sent;
    const repeated = await markFailed(records);
    expect(onlyOutcome(repeated).warnings).toEqual([settledReplay]);
    expect(onlyOutcome(repeated).items).toEqual(onlyOutcome(result).items);
    expect(requests.sent).toBe(sent);
  });

  it.each(applications)(
    "succeeds on %s for a grab that names no media record",
    async (application) => {
      const { markFailed, reference, requests } = await holding(
        application,
        [{ ...event(application, 1, "grabbed"), ...noMedia[application] }],
        {},
      );

      const result = await markFailed([await reference(1)]);

      expect(result.mutation?.receipt?.state).toBe("succeeded");
      expect(requests.log.slice(-3)).toEqual(evidence);
    },
  );

  describe.each(applications)("on %s", (application) => {
    const { page } = history[application];
    const failure = event(application, 5, "downloadFailed");
    const unreadable = [
      ["fails", jsonResponse.bind(undefined, { message: "busy" }, 500)],
      ["reports no total", () => page([failure], { totalRecords: undefined })],
      ["reports a null total", () => page([failure], { totalRecords: null })],
      ["holds fewer records than its total", () => page([failure], { totalRecords: 2 })],
      ["is cut at the scan bound", () => page(fullPage(failure), { totalRecords: cutTotal })],
      ["is full, whatever its total", () => page(fullPage(failure))],
      ["names a record with no id", () => page([{ ...failure, id: undefined }])],
      ["names a record with a zero id", () => page([{ ...failure, id: 0 }])],
      ["names another download", () => page([{ ...failure, downloadId: "another-download" }])],
      ["names another event", () => page([{ ...failure, eventType: "grabbed" }])],
    ] as const;

    it.each(
      unreadable.flatMap(([name, answer]) =>
        (["before", "after"] as const).map((when) => [when, name, answer] as const),
      ),
    )("stays unknown where the read %s the write %s", async (when, _name, answer) => {
      const { instance, markFailed, reference, requests } = await one(application, {
        read: (_route, query, sent) =>
          query.get("eventType") === "4" && (sent === 0) === (when === "before")
            ? answer()
            : undefined,
      });

      const records = [await reference(1)];
      const begun = requests.log.length;

      const result = await markFailed(records);

      // Without a whole read before the write, none after it could settle it.
      const expected = when === "before" ? [failuresRead, write] : evidence;
      expect(requests.log.slice(-expected.length)).toEqual(expected);
      expect(requests.log.slice(begun).filter((line) => line === failuresRead)).toHaveLength(
        when === "before" ? 1 : 2,
      );
      // The write never waits on the read before it.
      expect(instance.failedHistory).toEqual([1]);
      expect(onlyOutcome(result).items?.[0]?.status).toBe("error");
      expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
    });

    it("succeeds whatever the shape of what the reads do not use", async () => {
      // A failure's media decide nothing; the artist and album of a Lidarr grab do.
      const older = {
        ...failure,
        seriesId: "a",
        movieId: "b",
        artistId: "c",
        albumId: "d",
      };
      const { markFailed, reference, requests } = await one(application, {
        read: (_route, query, sent) => {
          if (!query.has("downloadId")) {
            return undefined;
          }
          return query.get("eventType") === "4"
            ? oddlyTyped(page(sent === 0 ? [older] : [{ ...older, id: 6 }, older]))
            : oddlyTyped(page([event(application, 1, "grabbed")]));
        },
      });

      const result = await markFailed([await reference(1)]);

      expect(result.mutation?.receipt?.state).toBe("succeeded");
      expect(requests.log.slice(-3)).toEqual(evidence);
    });

    it("stays unknown where only an older failure is there, wherever it is listed", async () => {
      const grab = { ...event(application, 1, "grabbed"), ...noMedia[application] };
      const { held, markFailed, reference, requests } = await holding(application, [grab], {
        applies: () => false,
      });
      const records = [await reference(1)];
      // The older failure is listed a full page ahead of the grab.
      const between = Array.from({ length: 99 }, (_unused, index) => ({
        ...event(application, 100 + index, "grabbed"),
        downloadId: "another-download",
      }));
      held.rows = [failure, ...between, grab];

      const result = await markFailed(records);

      expect(requests.log.slice(-3)).toEqual(evidence);
      expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
    });

    it("stays unknown for a grab that names no download, and reads none", async () => {
      const { downloadId: _dropped, ...grab } = event(application, 1, "grabbed");
      const { markFailed, reference, requests } = await holding(application, [grab], {});

      const result = await markFailed([await reference(1)]);

      expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(requests.log.at(-1)).toBe(write);
      expect(requests.log.filter((line) => line.includes("downloadId="))).toEqual([]);
    });

    it("stays unknown after an earlier write to the download, whose failure it could be", async () => {
      const { context, markFailed, reference, requests } = await one(application);
      context.state.downloadWrites.record({ application });
      const before = requests.log.length;

      const result = await markFailed([await reference(1)]);

      expect(requests.sent).toBe(1);
      expect(codesOf(result)).toEqual(["unavailable_application"]);
      expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
      // Nothing it could read would settle it, so its failures are not read.
      expect(requests.log.slice(before)).not.toContain(failuresRead);
      expect(requests.log.at(-1)).toBe(write);
    });

    it("stays unknown where another write to the download began during the last read", async () => {
      const given = await one(application, {
        waits: (_method, _route, query) => {
          if (query.get("eventType") === "4" && given.requests.sent > 0) {
            given.context.state.downloadWrites.record({ application });
          }
          return undefined;
        },
      });

      const result = await given.markFailed([await given.reference(1)]);

      expect(given.requests.log.slice(-3)).toEqual(evidence);
      expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
    });

    it("succeeds after a write the instance refused, which left no failure", async () => {
      let refuses = true;
      const { markFailed, reference, requests } = await one(application, {
        loses: () => !refuses,
        refuses: () => refuses,
      });
      const records = [await reference(1)];
      const fresh = [await reference(1)];
      for (const refused of [await markFailed(records), await markFailed(fresh)]) {
        expect(codesOf(refused)).toEqual(["upstream_rejection"]);
        expect(refused.mutation?.receipt?.state).toBe("failed");
      }
      expect(requests.sent).toBe(2);
      refuses = false;

      expect((await markFailed(records)).mutation?.receipt?.state).toBe("succeeded");
      expect(requests.log.slice(-3)).toEqual(evidence);
    });

    /** Loses the answer of marking grab 1 failed, with nothing after it to settle it. */
    const losing = (rows: readonly RecordedRow[], options: Upstream = {}) =>
      holding(application, rows, { applies: () => false, ...options });

    it.each([
      ["a new reference to it", 1, {}],
      // Lidarr refuses to fail a download that several grabs name.
      ...(application === "lidarr" ? [] : [["another grab of its download", 2, {}] as const]),
      ["a new reference to it, where it names no download", 1, { downloadId: undefined }],
    ] as const)("is not sent again for %s", async (_name, id, change) => {
      const { context, markFailed, reference, requests } = await losing(
        (id === 1 ? [1] : [1, 2]).map((row) => ({
          ...event(application, row, "grabbed"),
          ...change,
        })),
      );
      const planned = await markFailed([await reference(id)], "plan");
      const first = await markFailed([await reference(1)]);
      expect(first.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(codesOf(first)).toEqual(["unavailable_application"]);
      expect(onlyOutcome(first).error).toMatchObject({
        code: "unavailable_application",
        recoverable: false,
        remediation: lostHint,
      });

      const result = await markFailed([await reference(id)]);

      expect(onlyOutcome(result).items).toMatchObject([heldBack]);
      expect(onlyOutcome(result).error).toEqual(onlyOutcome(result).items?.[0]?.error);
      expect(result.mutation?.receipt?.state).toBe("failed");
      const older = await call(activityChange, context, {
        mode: "apply",
        plan: planned.mutation?.plan,
      });
      expect(onlyOutcome(older).error?.code).toBe("stale_plan");
      expect(requests.sent).toBe(1);
    });

    const grabs = [1, 2].map((id) => event(application, id, "grabbed"));

    it.each([
      ["the record", 1],
      ["another grab of its download", 2],
    ])("reports the hold where %s is out of reach since", async (_name, id) => {
      const { held, markFailed, reference, requests } = await losing(grabs, {
        read: (route, query, sent) =>
          sent > 0 && route.startsWith("history") && query.get("eventType") === null
            ? route === "history"
              ? history[application].page([event(application, 3, "grabbed")], {
                  totalRecords: cutTotal,
                })
              : []
            : undefined,
      });
      const fresh = await reference(id);
      const first = await reference(1);
      held.rows = grabs.slice(0, 1);
      expect(codesOf(await markFailed([first]))).toEqual(["unavailable_application"]);

      const result = await markFailed([fresh]);

      expect(onlyOutcome(result).items).toMatchObject([heldBack]);
      expect(requests.sent).toBe(1);
    });

    it.each([
      ["before it is read", "history"],
      ["right before the request", "config/downloadclient"],
    ])("holds a grab that no longer names its download, lost %s", async (_name, asked) => {
      const digest = downloadIdentity(download);
      let armed = false;
      const { context, held, markFailed, reference, requests } = await losing(grabs, {
        loses: false,
        waits: (_method, route) => {
          if (armed && route.startsWith(asked)) {
            context.state.historyFailures.settle(
              { application, historyRecordId: 1, downloadIdentity: digest },
              true,
            );
          }
          return undefined;
        },
      });
      const fresh = await reference(2);
      held.rows = [{ ...event(application, 2, "grabbed"), downloadId: undefined }];
      const planned = await markFailed([fresh], "plan");
      expect(planned.mutation?.plan).toBeDefined();
      armed = true;

      const result = await markFailed([fresh]);

      expect(onlyOutcome(result).items).toMatchObject([heldBack]);
      expect(requests.sent).toBe(0);
      const plan = context.state.references.resolve(planned.mutation?.plan ?? "", "plan");
      expect(JSON.stringify([planned, plan, result])).not.toContain(digest);
    });

    it("reports the hold where the download has been grabbed again since", async () => {
      const { held, markFailed, reference, requests } = await losing([
        event(application, 1, "grabbed"),
      ]);
      const fresh = await reference(1);
      expect(codesOf(await markFailed([await reference(1)]))).toEqual(["unavailable_application"]);
      held.rows = [event(application, 2, "grabbed"), ...held.rows];

      const result = await markFailed([fresh]);

      expect(onlyOutcome(result).items).toMatchObject([heldBack]);
      expect(requests.sent).toBe(1);
    });

    it("shows the failure its advice looks for once the request did arrive", async () => {
      const { context, markFailed, reference } = await one(application, {
        read: (_route, query, sent) =>
          query.get("eventType") === "4" && sent > 0
            ? jsonResponse({ message: "busy" }, 500)
            : undefined,
      });
      const lost = await markFailed([await reference(1)]);
      expect(codesOf(lost)).toEqual(["unavailable_application"]);
      expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");

      const read = await call(activity, context, {
        view: "history",
        applications: [application],
      });

      expect(JSON.stringify(read.applications)).toContain("download_failed");
    });

    it.each([
      ["was validated before it", "GET", 1],
      ["comes while it is sent", "POST", 0],
    ] as const)("holds back an overlapping call that %s", async (_name, method, early) => {
      const gate = { open: () => {}, reached: () => {} };
      const opened = new Promise<void>((resolve) => {
        gate.open = resolve;
      });
      const reached = new Promise<void>((resolve) => {
        gate.reached = resolve;
      });
      let armed = false;
      let waiting = 0;
      const { context, markFailed, reference, requests } = await one(application, {
        loses: false,
        waits: (sent, route) => {
          const relevant =
            method === "POST"
              ? route === "history/failed/1"
              : route === "history" && sent === "GET";
          if (!armed || !relevant) {
            return undefined;
          }
          waiting += 1;
          if (waiting > early) {
            gate.reached();
          }
          return opened;
        },
      });
      const records = [[await reference(1)], [await reference(1)]];
      armed = true;
      const calls = [markFailed(records[0] ?? [])];
      if (method === "GET") {
        calls.push(markFailed(records[1] ?? []));
      }
      await reached;
      armed = false;
      if (method === "POST") {
        calls.push(markFailed(records[1] ?? []));
        await calls[1];
      }
      gate.open();

      const results = await Promise.all(calls);

      expect(requests.sent).toBe(1);
      expect(results.map((result) => result.mutation?.receipt?.state).sort()).toEqual([
        "failed",
        "succeeded",
      ]);
      const held = results.find((result) => result.mutation?.receipt?.state === "failed");
      expect(held && onlyOutcome(held).error).toEqual(held && onlyOutcome(held).items?.[0]?.error);
      expect(held && onlyOutcome(held).items?.[0]?.error).toMatchObject({
        code: "conflict",
        message: `${application}: another call was still marking this grab's download failed when this call ran; nothing was sent for this selection`,
        recoverable: true,
        remediation: inFlightHint,
      });
      const read = await call(activity, context, {
        view: "history",
        applications: [application],
      });
      expect(JSON.stringify(read.applications)).toContain("download_failed");
    });
  });

  it("reports a hold taken while the extent of a Lidarr download is read", async () => {
    const failure = { application: "lidarr", historyRecordId: 1 } as const;
    const given = await one("lidarr", {
      loses: false,
      read: (_route, query) => {
        if (query.get("eventType") !== "1") {
          return undefined;
        }
        given.context.state.historyFailures.settle(failure, true);
        return history.lidarr.page([1, 2].map((id) => event("lidarr", id, "grabbed")));
      },
    });

    const result = await given.markFailed([await given.reference(1)]);

    expect(onlyOutcome(result).items).toMatchObject([heldBack]);
    expect(given.requests.sent).toBe(0);
  });

  // Lidarr takes one grab per call.
  it.each(["sonarr", "radarr"] as const)(
    "holds back only the lost grab of an earlier call on %s",
    async (application) => {
      const { markFailed, reference, requests } = await holding(
        application,
        [
          event(application, 1, "grabbed"),
          { ...event(application, 2, "grabbed"), downloadId: "another-download" },
        ],
        { applies: () => false, loses: (route) => route === "history/failed/1" },
      );
      const both = [await reference(1), await reference(2)];
      const first = await markFailed(both);
      expect(codesOf(first)).toEqual(["unavailable_application", undefined]);

      const lost = await markFailed(both.slice(0, 1));
      expect(onlyOutcome(lost).items).toMatchObject([heldBack]);
      expect(requests.sent).toBe(2);

      const other = await markFailed(both.slice(1));
      expect(other.mutation?.receipt?.state).toBe("succeeded");
      expect(requests.sent).toBe(3);
    },
  );

  it.each(["sonarr", "radarr"] as const)(
    "reports on %s only the effects of the grab whose answer was lost, beside a refused one",
    async (application) => {
      const { markFailed, reference, requests } = await holding(
        application,
        [1, 2].map((id) => ({
          ...event(application, id, "grabbed"),
          downloadId: `example-download-${String(id)}`,
          sourceTitle: `Example Release ${String(id)}`,
        })),
        {
          applies: () => false,
          refuses: (route) => route === "history/failed/1",
        },
      );

      const result = await markFailed([await reference(1), await reference(2)]);

      expect(codesOf(result)).toEqual(["upstream_rejection", "unavailable_application"]);
      expect(writesOf(requests)).toEqual(["POST history/failed/1", "POST history/failed/2"]);
      expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
      const effects = result.mutation?.requestedEffects.map(({ summary }) => summary) ?? [];
      expect(effects).toContain("mark the grab of “Example Release 2” failed");
      expect(effects.join(" ")).not.toMatch(/Example Release 1|2 grabbed releases/u);
    },
  );

  it.each([
    ["sonarr", [1], []],
    ["radarr", [1], []],
    ["lidarr", [1], []],
    // Lidarr takes one grab per call.
    ["sonarr", [1, 2], ["Example Release 2"]],
    ["radarr", [1, 2], ["Example Release 2"]],
  ] as const)(
    "reports on %s only the effects of what was sent of %j, where a hold came after validation",
    async (application, ids, sent) => {
      let armed = false;
      const { context, markFailed, reference, requests } = await holding(
        application,
        [1, 2].map((id) => ({
          ...event(application, id, "grabbed"),
          downloadId: `example-download-${String(id)}`,
          sourceTitle: `Example Release ${String(id)}`,
        })),
        {
          loses: false,
          read: (route) => {
            if (!armed || route !== "config/downloadclient") {
              return undefined;
            }
            context.state.historyFailures.settle({ application, historyRecordId: 1 }, true);
            return {};
          },
        },
      );
      const records = await Promise.all(ids.map(reference));
      armed = true;

      const result = await markFailed(records);

      expect(onlyOutcome(result).items?.[0]).toMatchObject(heldBack);
      expect(requests.sent).toBe(sent.length);
      const effects = result.mutation?.requestedEffects.map(({ summary }) => summary) ?? [];
      expect(effects.filter((summary) => /^mark the grab/u.test(summary))).toEqual(
        sent.map((title) => `mark the grab of “${title}” failed`),
      );
      expect(effects.length > 0).toBe(sent.length > 0);
      expect(onlyOutcome(result).warnings).toEqual(
        sent.map(
          () =>
            "this instance did not report whether it redownloads failed grabs, so a replacement search may follow",
        ),
      );
    },
  );

  // Lidarr takes one grab per call.
  it.each(["sonarr", "radarr"] as const)(
    "sums up on %s what was held back beside another failure, whose record alone can be sent",
    async (application) => {
      const { context, held, markFailed, reference, requests } = await holding(
        application,
        [1, 2, 3].map((id) => ({
          ...event(application, id, "grabbed"),
          downloadId: `example-download-${String(id)}`,
        })),
        { loses: false },
      );
      const { rows } = held;
      const [clearing, lost] = [await reference(1), await reference(2)];
      const invalid = await reference(3);
      held.rows = rows.slice(0, 2);
      const { historyFailures } = context.state;
      historyFailures.claim({ application, historyRecordId: 1 });
      historyFailures.settle({ application, historyRecordId: 2 }, true);

      const isStale = `stale_reference [${invalid}] (${toolErrorPolicy("stale_reference").remediation})`;
      const isLost = `conflict [${lost}] (${heldHint})`;
      const isClearing = `conflict [${clearing}] (${inFlightHint})`;
      const failedValidation = ", and the rest failed validation";
      for (const [records, codes, hints, rest] of [
        [[invalid, lost], ["stale_reference", "conflict"], [isStale, isLost], failedValidation],
        [
          [invalid, lost, clearing],
          ["stale_reference", "conflict", "conflict"],
          [isStale, isLost, isClearing],
          failedValidation,
        ],
        [[lost, clearing], ["conflict", "conflict"], [isLost, isClearing], ""],
      ] as const) {
        const result = await markFailed(records);

        expect(summarizeToolResult("arr_activity_change", result)).toContain(
          `errors: ${hints.join(", ")}, conflict [${application}] (${eachFailure})`,
        );
        expect(result.mutation?.receipt?.state).toBe("failed");
        expect(onlyOutcome(result).error).toMatchObject({
          code: "conflict",
          message: `${application}: nothing was sent: earlier requests hold back ${String(records.length - (rest === "" ? 0 : 1))} of ${String(records.length)} selected record(s)${rest}; the per-item outcomes say why each record failed`,
          recoverable: true,
          remediation: eachFailure,
        });
        expect(codesOf(result)).toEqual(codes);
        expect(onlyOutcome(result).items?.[records.indexOf(lost)]).toMatchObject(heldBack);
      }
      expect(requests.sent).toBe(0);

      // The stale record is listed again, and a fresh reference to it is sent.
      held.rows = rows;
      requests.log.length = 0;
      const fresh = await reference(3);
      const sent = await markFailed([fresh]);

      expect(requests.log.filter((request) => !request.startsWith("GET "))).toEqual([
        "POST history/failed/3",
      ]);
      expect(onlyOutcome(sent).items).toMatchObject([{ reference: fresh, status: "ok" }]);
      expect(sent.mutation?.receipt?.state).toBe("succeeded");
    },
  );

  it("says what it holds where the metadata source failed, and holds it", async () => {
    const { markFailed, reference, requests } = await one("lidarr", {
      loses: false,
      refuses: () =>
        jsonResponse(
          { message: "Unable to communicate with LidarrAPI. example", description: "example" },
          503,
        ),
    });

    const lost = await markFailed([await reference(1)]);

    expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");
    for (const error of [onlyOutcome(lost).items?.[0]?.error, onlyOutcome(lost).error]) {
      expect(error).toMatchObject({
        code: "metadata_unavailable",
        recoverable: false,
        remediation:
          "The application's metadata source failed, so the outcome is unknown: its operator has to check what the request did. While this server runs, repeating this call sends nothing. This server also does not mark this grab failed again while it runs, whichever selection names it.",
      });
    }
    const fresh = await markFailed([await reference(1)]);
    expect(onlyOutcome(fresh).items).toMatchObject([heldBack]);
    expect(requests.sent).toBe(1);
  });

  // Lidarr takes one grab per call.
  it.each(["sonarr", "radarr"] as const)(
    "holds back a second reference to the grab it lost in the same call on %s",
    async (application) => {
      const { markFailed, reference, requests } = await one(application, { applies: () => false });

      const result = await markFailed([await reference(1), await reference(1)]);

      expect(requests.sent).toBe(1);
      expect(result.mutation?.receipt?.state).toBe("outcome_unknown");
      expect(onlyOutcome(result).items).toMatchObject([
        { error: { code: "unavailable_application", remediation: lostHint } },
        heldBack,
      ]);
      expect(summarizeToolResult("arr_activity_change", result)).toContain(
        `conflict (${heldHint})`,
      );
    },
  );

  // Lidarr refuses to fail a download that several grabs name.
  it.each(["sonarr", "radarr"] as const)(
    "names the failure of the release that holds another of its download on %s",
    async (application) => {
      const release = (id: number, eventType: string, fields: RecordedRow = {}) => ({
        ...event(application, id, eventType),
        sourceTitle: `Example Release ${String(id)}`,
        ...fields,
      });
      const { context, held, markFailed, reference } = await holding(
        application,
        [
          release(1, "grabbed"),
          release(2, "grabbed"),
          release(3, "downloadFailed", { date: "2026-01-01T00:00:00Z" }),
        ],
        {
          read: (_route, query, sent) =>
            query.get("eventType") === "4" && sent > 0
              ? jsonResponse({ message: "busy" }, 500)
              : undefined,
        },
      );
      const other = await reference(2);
      const records = [await reference(1)];
      const asked = Date.now();
      const lost = await markFailed(records);
      expect(codesOf(lost)).toEqual(["unavailable_application"]);
      expect(lost.mutation?.receipt?.state).toBe("outcome_unknown");

      const refused = await markFailed([other]);

      expect(onlyOutcome(refused).items).toMatchObject([heldBack]);
      const later = { date: new Date(asked + 60_000).toISOString() };
      held.rows = [
        release(4, "downloadFailed", { ...later, downloadId: "another-download" }),
        ...held.rows,
      ];
      const read = await call(activity, context, {
        view: "history",
        applications: [application],
      });
      const { items } = onlyOutcome(read).data as {
        items: readonly {
          eventType: string;
          title: string;
          date: string;
          downloadIdentity?: string;
        }[];
      };
      const titles = (rows: typeof items) => rows.map((row) => row.title);
      const failed = items.filter((row) => row.eventType === "download_failed");
      const newer = failed.filter((row) => Date.parse(row.date) >= asked);
      const grab = items.find(
        (row) => row.eventType === "grabbed" && row.title === "Example Release 2",
      );
      expect(grab?.downloadIdentity).toBe(downloadIdentity(download));
      const same = (row: (typeof items)[number]) => row.downloadIdentity === grab?.downloadIdentity;
      // Neither the time nor the download alone tells it apart from another failure.
      expect(titles(newer)).toEqual(["Example Release 1", "Example Release 4"]);
      expect(titles(failed.filter(same))).toEqual(["Example Release 1", "Example Release 3"]);
      expect(titles(newer.filter(same))).toEqual(["Example Release 1"]);
    },
  );

  it("repeats what was so for a grab another call was still marking failed", async () => {
    const gate = { open: () => {}, reached: () => {} };
    const opened = new Promise<void>((resolve) => {
      gate.open = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      gate.reached = resolve;
    });
    const { markFailed, reference, requests } = await holding(
      "sonarr",
      [
        event("sonarr", 1, "grabbed"),
        { ...event("sonarr", 2, "grabbed"), downloadId: "another-download" },
      ],
      {
        applies: () => false,
        loses: (route) => route === "history/failed/2",
        waits: (_method, route) => {
          if (route !== "history/failed/1") {
            return undefined;
          }
          gate.reached();
          return opened;
        },
      },
    );
    const both = [await reference(1), await reference(2)];
    const running = markFailed(both.slice(0, 1));
    await reached;
    const overlapped = await markFailed(both);
    expect(codesOf(overlapped)).toEqual(["conflict", "unavailable_application"]);
    expect(overlapped.mutation?.receipt?.state).toBe("outcome_unknown");
    gate.open();
    expect((await running).mutation?.receipt?.state).toBe("succeeded");

    const replayed = await markFailed(both);

    expect(requests.sent).toBe(2);
    expect(onlyOutcome(replayed).items).toEqual(onlyOutcome(overlapped).items);
    expect(onlyOutcome(replayed).items?.[0]?.error).toMatchObject({
      message:
        "sonarr: another call was still marking this grab's download failed when this call ran; nothing was sent for this selection",
      remediation: inFlightHint,
    });
  });

  const second = "POST history/failed/2";
  // Lidarr takes one grab per call.
  it.each(
    (["sonarr", "radarr"] as const).flatMap((application) =>
      (
        [
          ["the same download", download, "outcome_unknown", [failuresRead, write, second]],
          ["a download it does not name", undefined, "outcome_unknown", [write, second]],
          [
            "another download",
            "another-download",
            "succeeded",
            [failuresOf("another-download"), write, failuresRead, second, failuresRead],
          ],
        ] as const
      ).map(([name, ...rest]) => [application, name, ...rest] as const),
    ),
  )(
    "settles on %s after a grab of %s in the same call",
    async (application, _name, first, state, expected) => {
      const { markFailed, reference, requests } = await holding(
        application,
        [
          { ...event(application, 1, "grabbed"), downloadId: first },
          event(application, 2, "grabbed"),
        ],
        { loses: (route) => route === "history/failed/2" },
      );

      const result = await markFailed([await reference(1), await reference(2)]);

      expect(onlyOutcome(result).items?.map((item) => item.status)).toEqual([
        "ok",
        state === "succeeded" ? "ok" : "error",
      ]);
      expect(result.mutation?.receipt?.state).toBe(state);
      expect(requests.log.slice(-expected.length)).toEqual(expected);
    },
  );
});
