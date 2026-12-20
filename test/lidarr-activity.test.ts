import { beforeAll, describe, expect, it } from "vitest";
import type { ActivityQueryRequest } from "../src/adapters/activity/requests.js";
import { type ActivityQueryOutcome, runActivityQuery } from "../src/adapters/activity/service.js";
import { noUnfinishedCommand } from "../src/adapters/activity/shared.js";
import { defaultScanLimit } from "../src/adapters/library/paging.js";
import {
  activityFixture,
  blocklistRecords,
  commandActivity,
  diskConditions,
  expectError,
  expectOk,
  healthChecks,
  historyRecords,
  paging,
  queueDetail,
  queueItems,
  queueSummary,
} from "./support/activity.js";
import { jsonResponse, libraryHarness, type UpstreamCall } from "./support/library.js";

/**
 * The Lidarr activity views, over the bodies a Lidarr 3.1.6.5079 instance
 * returned.
 *
 * Lidarr's `history/artist`, `history/since`, and unscoped `queue/details` all
 * answer unpaged, the first with every per-track event an artist ever had. So
 * beside the mapping, these hold the request each view sends: scoped reads go
 * to the paged routes with the query's page bound, and none of those three is
 * ever asked for.
 *
 * States no live instance held at capture — a failed or failed-pending
 * download, most history events — are classified here over inline rows built
 * from a captured record, with only the word changed.
 */

const routes = [
  "queue/status",
  "queue",
  "queue/details",
  "history",
  "blocklist",
  "health",
  "command",
  "diskspace",
] as const;

type Route = (typeof routes)[number];

const fixtures = new Map<string, unknown>();

beforeAll(async () => {
  for (const route of routes) {
    fixtures.set(route, await activityFixture("lidarr", route));
  }
});

function body<TBody = unknown>(route: Route): TBody {
  const value = fixtures.get(route);
  if (value === undefined) {
    throw new Error(`Missing loaded fixture for lidarr ${route}`);
  }
  return value as TBody;
}

interface PagedBody {
  readonly totalRecords: number;
  readonly records: readonly Record<string, unknown>[];
}

interface Run {
  readonly outcome: ActivityQueryOutcome;
  readonly calls: readonly UpstreamCall[];
}

function servingRecorded(call: UpstreamCall): Response {
  return jsonResponse(body(call.url.pathname.replace(/^\/api\/v1\//u, "") as Route));
}

async function run(
  request: ActivityQueryRequest,
  respond: (call: UpstreamCall) => Response | Promise<Response> = servingRecorded,
): Promise<Run> {
  const harness = libraryHarness("lidarr", respond);
  const outcome = await runActivityQuery("lidarr", harness.client, request);
  return { outcome, calls: harness.calls };
}

function requested(calls: readonly UpstreamCall[]): readonly [string, readonly string[]][] {
  return calls.map((call) => [
    call.url.pathname,
    [...call.url.searchParams].map(([name, value]) => `${name}=${value}`),
  ]);
}

/** Routes this server must never ask Lidarr for, because each answers unpaged. */
function expectNoUnboundedRead(calls: readonly UpstreamCall[]): void {
  for (const call of calls) {
    expect(call.url.pathname).not.toBe("/api/v1/history/artist");
    expect(call.url.pathname).not.toBe("/api/v1/history/since");
    if (call.url.pathname === "/api/v1/queue/details") {
      expect(
        call.url.searchParams.has("artistId") || call.url.searchParams.has("albumIds"),
        "a queue-detail read names an artist or albums",
      ).toBe(true);
    }
  }
}

/** One captured queue row with some of its words changed. */
function queueRow(changes: Record<string, unknown>): Record<string, unknown> {
  const [row] = body<PagedBody>("queue").records;
  return { ...row, ...changes };
}

function pageOf(records: readonly Record<string, unknown>[]): Response {
  return jsonResponse({ page: 1, pageSize: 25, totalRecords: records.length, records });
}

describe("lidarr queue reads", () => {
  it("maps the queue counters", async () => {
    const { outcome, calls } = await run({
      view: "queue_status",
      detail: "summary",
      paging: paging(),
    });
    expect(requested(calls)).toEqual([["/api/v1/queue/status", []]]);
    expect(queueSummary(expectOk(outcome).data)).toEqual({
      application: "lidarr",
      totalCount: 8,
      count: 8,
      unknownCount: 0,
      errors: false,
      warnings: true,
      unknownErrors: false,
      unknownWarnings: false,
    });
  });

  it("asks for one page with the artist and album flags, and files each row under its artist and album", async () => {
    const { outcome, calls } = await run({ view: "queue", detail: "summary", paging: paging() });

    expect(requested(calls)).toEqual([
      [
        "/api/v1/queue",
        [
          "includeAlbum=true",
          "includeArtist=true",
          "includeUnknownArtistItems=true",
          "page=1",
          "pageSize=25",
          "sortDirection=ascending",
          "sortKey=timeleft",
        ],
      ],
    ]);
    const items = queueItems(expectOk(outcome).data);
    expect(items).toHaveLength(8);
    const [first] = items;
    expect(first?.media).toEqual({ application: "lidarr", kind: "artist", id: "7" });
    expect(first?.album).toEqual({ application: "lidarr", kind: "album", id: "32" });
    expect(first?.episode).toBeUndefined();
    expect(first?.context).toEqual({
      application: "lidarr",
      kind: "tracked_download",
      queueItemId: 821_280_237,
      mediaId: 7,
    });
    expect(first?.evidence).toMatchObject({
      status: "completed",
      trackedStatus: "warning",
      trackedState: "import_failed",
    });
    expect(first?.quality).toBe("FLAC");
  });

  it("reports a built-in protocol by its normalized word and anything else as unknown", async () => {
    const items = queueItems(
      expectOk((await run({ view: "queue", detail: "summary", paging: paging() })).outcome).data,
    );
    // The recorded instance downloads over usenet and over a protocol a
    // plug-in adds, whose class name the capture neutralized.
    expect(items.map((item) => item.origin?.protocol)).toEqual([
      "usenet",
      "unknown",
      "usenet",
      "unknown",
      "unknown",
      "unknown",
      "unknown",
      "unknown",
    ]);

    const plugin = "ExamplePluginDownloadProtocol";
    const words = queueItems(
      expectOk(
        (
          await run({ view: "queue", detail: "summary", paging: paging() }, () =>
            pageOf([
              queueRow({ id: 1, protocol: "TorrentDownloadProtocol" }),
              queueRow({ id: 2, protocol: "UsenetDownloadProtocol" }),
              queueRow({ id: 3, protocol: plugin }),
              // A word another application writes is not one Lidarr writes.
              queueRow({ id: 4, protocol: "torrent" }),
              queueRow({ id: 5, protocol: "constructor" }),
            ]),
          )
        ).outcome,
      ).data,
    );
    expect(words.map((item) => item.origin?.protocol)).toEqual([
      "torrent",
      "usenet",
      "unknown",
      "unknown",
      "unknown",
    ]);
    expect(JSON.stringify(words)).not.toContain(plugin);
  });

  it("reports every tracked state Lidarr writes in its own words", async () => {
    const states = [
      "downloading",
      "downloadFailed",
      "downloadFailedPending",
      "importBlocked",
      "importPending",
      "importing",
      "importFailed",
      "imported",
      "ignored",
    ];
    const items = queueItems(
      expectOk(
        (
          await run({ view: "queue", detail: "summary", paging: paging() }, () =>
            pageOf(
              states.map((state, index) =>
                queueRow({ id: index + 1, trackedDownloadState: state }),
              ),
            ),
          )
        ).outcome,
      ).data,
    );
    expect(items.map((item) => item.evidence.trackedState)).toEqual([
      "downloading",
      "download_failed",
      "download_failed_pending",
      "import_blocked",
      "import_pending",
      "importing",
      "import_failed",
      "imported",
      "ignored",
    ]);
  });

  it("reads one row's detail scoped to the artist it retained", async () => {
    const { outcome, calls } = await run({
      view: "queue_details",
      detail: "summary",
      queueItemId: 1_077_270_294,
      mediaId: 17,
      paging: paging(),
    });

    expect(requested(calls)).toEqual([
      [
        "/api/v1/queue/details",
        [
          "artistId=17",
          "includeAlbum=true",
          "includeArtist=true",
          "includeUnknownArtistItems=true",
        ],
      ],
    ]);
    const item = queueDetail(expectOk(outcome).data);
    expect(item.album).toEqual({ application: "lidarr", kind: "album", id: "65" });
  });

  it("finds a row that names no artist on the paged queue, never on an unscoped detail read", async () => {
    const unknown = queueRow({ id: 42, artistId: 0, albumId: 0 });
    const { outcome, calls } = await run(
      { view: "queue_details", detail: "summary", queueItemId: 42, paging: paging() },
      () => pageOf([unknown]),
    );

    expectNoUnboundedRead(calls);
    expect(requested(calls)).toEqual([
      [
        "/api/v1/queue",
        [
          "includeAlbum=true",
          "includeArtist=true",
          "includeUnknownArtistItems=true",
          "page=1",
          "pageSize=5000",
          "sortDirection=ascending",
          "sortKey=timeleft",
        ],
      ],
    ]);
    const item = queueDetail(expectOk(outcome).data);
    expect(item.media).toBeUndefined();
    expect(item.album).toBeUndefined();

    const gone = await run(
      { view: "queue_details", detail: "summary", queueItemId: 43, paging: paging() },
      () => pageOf([unknown]),
    );
    expect(expectError(gone.outcome).code).toBe("stale_reference");
  });
});

describe("lidarr history", () => {
  it("reads the paged route with every artist the query names in one request", async () => {
    const { outcome, calls } = await run({
      view: "history",
      detail: "full",
      mediaIds: [17, 5],
      paging: paging(10),
    });

    expectNoUnboundedRead(calls);
    expect(requested(calls)).toEqual([
      [
        "/api/v1/history",
        [
          "artistIds=17",
          "artistIds=5",
          "page=1",
          "pageSize=10",
          "sortDirection=descending",
          "sortKey=date",
        ],
      ],
    ]);
    const ok = expectOk(outcome);
    const records = historyRecords(ok.data);
    expect(records).toHaveLength(10);
    expect(ok.continuation.hasMore).toBe(true);
    expect(records.map((record) => record.eventType)).toEqual([
      "download_imported",
      "track_file_imported",
      "track_file_imported",
      "track_file_imported",
      "track_file_imported",
      "track_file_imported",
      "track_file_imported",
      "grabbed",
      "download_imported",
      "track_file_imported",
    ]);
    expect(records[1]?.media).toEqual({ application: "lidarr", kind: "artist", id: "17" });
    expect(records[1]?.album).toEqual({ application: "lidarr", kind: "album", id: "63" });
    expect(records[1]?.track).toEqual({ application: "lidarr", kind: "track", id: "1775" });
    // A grab names no track.
    expect(records[7]?.track).toBeUndefined();
    // Its allowlisted data, with a plug-in's protocol reported as unknown.
    expect(records[7]?.data).toMatchObject({ protocol: "unknown", sizeBytes: 499_662_042 });
  });

  it("reads one album's history on the paged route by the album", async () => {
    const { calls } = await run({
      view: "history",
      detail: "summary",
      albumId: 63,
      paging: paging(),
    });
    expect(requested(calls)).toEqual([
      [
        "/api/v1/history",
        ["albumId=63", "page=1", "pageSize=25", "sortDirection=descending", "sortKey=date"],
      ],
    ]);
  });

  it("reads unscoped history, and a lower date bound, on the paged route alone", async () => {
    const unscoped = await run({ view: "history", detail: "summary", paging: paging() });
    expect(requested(unscoped.calls)).toEqual([
      ["/api/v1/history", ["page=1", "pageSize=25", "sortDirection=descending", "sortKey=date"]],
    ]);

    const since = await run({
      view: "history",
      detail: "summary",
      since: "2249-07-15T00:00:00Z",
      mediaIds: [17],
      paging: paging(),
    });
    expectNoUnboundedRead(since.calls);
    expect(requested(since.calls)).toEqual([
      [
        "/api/v1/history",
        ["artistIds=17", "page=1", "pageSize=25", "sortDirection=descending", "sortKey=date"],
      ],
    ]);
    // The window is applied to the page the instance returned.
    const dates = historyRecords(expectOk(since.outcome).data).map((record) => record.date);
    expect(dates.length).toBeGreaterThan(0);
    expect(dates.every((date) => date !== undefined && date >= "2249-07-15")).toBe(true);
  });

  it("reports every history event Lidarr writes in its own words", async () => {
    const [record] = body<PagedBody>("history").records;
    const events = [
      "grabbed",
      "artistFolderImported",
      "trackFileImported",
      "downloadFailed",
      "trackFileDeleted",
      "trackFileRenamed",
      "albumImportIncomplete",
      "downloadImported",
      "trackFileRetagged",
      "downloadIgnored",
      "unknown",
      "somethingNewer",
    ];
    const { outcome } = await run({ view: "history", detail: "summary", paging: paging() }, () =>
      pageOf(events.map((eventType, index) => ({ ...record, id: index + 1, eventType }))),
    );
    expect(historyRecords(expectOk(outcome).data).map((entry) => entry.eventType)).toEqual([
      "grabbed",
      "artist_folder_imported",
      "track_file_imported",
      "download_failed",
      "track_file_deleted",
      "track_file_renamed",
      "album_import_incomplete",
      "download_imported",
      "track_file_retagged",
      "download_ignored",
      "unknown",
      "unknown",
    ]);
  });
});

describe("lidarr blocklist", () => {
  it("reads one page and names every album a blocked release covered", async () => {
    const { outcome, calls } = await run({
      view: "blocklist",
      detail: "summary",
      paging: paging(10),
    });
    expect(requested(calls)).toEqual([
      ["/api/v1/blocklist", ["page=1", "pageSize=10", "sortDirection=descending", "sortKey=date"]],
    ]);
    const records = blocklistRecords(expectOk(outcome).data);
    expect(records).toHaveLength(10);
    expect(records[0]?.media).toEqual({ application: "lidarr", kind: "artist", id: "12" });
    expect(records[0]?.albums).toEqual([{ application: "lidarr", kind: "album", id: "46" }]);
    expect(records[0]?.episodes).toBeUndefined();
    expect(records[0]?.protocol).toBe("unknown");
    expect(records[1]?.protocol).toBe("usenet");
  });

  it("refuses a media filter, which Lidarr's blocklist does not offer, before reading anything", async () => {
    const { outcome, calls } = await run({
      view: "blocklist",
      detail: "summary",
      mediaIds: [12],
      paging: paging(),
    });
    expect(expectError(outcome).code).toBe("unsupported_capability");
    expect(calls).toEqual([]);
  });
});

describe("lidarr health, commands, and disk space", () => {
  it("rejects an oversized command list before reading any record", async () => {
    const { client } = libraryHarness("lidarr", () => jsonResponse([]));
    const commands = new Array(defaultScanLimit + 1);
    Object.defineProperty(commands, 0, {
      get() {
        throw new Error("read past the command list limit");
      },
    });
    const oversized = { ...client, get: async () => commands };
    expect(await noUnfinishedCommand(oversized, "lidarr", "ManualImport", new Set())).toBe(false);
  });

  it("reads each from its own route", async () => {
    const health = await run({ view: "health", detail: "summary", paging: paging() });
    expect(requested(health.calls)).toEqual([["/api/v1/health", []]]);
    expect(healthChecks(expectOk(health.outcome).data)).toEqual([]);

    const commands = await run({ view: "commands", detail: "summary", paging: paging() });
    expect(requested(commands.calls)).toEqual([["/api/v1/command", []]]);
    const [command] = commandActivity(expectOk(commands.outcome).data);
    expect(command).toMatchObject({
      application: "lidarr",
      name: "RefreshMonitoredDownloads",
      status: "completed",
      trigger: "scheduled",
    });

    const disks = await run({ view: "disk_space", detail: "summary", paging: paging() });
    expect(requested(disks.calls)).toEqual([["/api/v1/diskspace", []]]);
    const volumes = diskConditions(expectOk(disks.outcome).data);
    expect(volumes).toHaveLength(4);
    expect(JSON.stringify(volumes)).not.toContain("/media");
  });
});
