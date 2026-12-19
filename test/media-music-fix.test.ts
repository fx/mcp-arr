import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createManualClock, type ManualClock } from "../src/state/clock.js";
import { createDownloadClaims, type DownloadClaims } from "../src/state/download-claims.js";
import { downloadReasons, uncertainHoldMs } from "../src/tools/media/downloads.js";
import { notInLibraryError } from "../src/tools/media/errors.js";
import { type DeclaredFixResult, fixReasons, fixTitle } from "../src/tools/media/fix.js";
import {
  type LidarrInstance,
  lidarrInstanceEnvironment,
  startLidarrInstance,
} from "./support/lidarr-instance.js";
import { createMediaContext, noMediaDefaults } from "./support/media.js";

/**
 * `media_fix` for the music kinds, which are served and not yet published, so
 * it is called here directly rather than through the published tool, against
 * the loopback Lidarr.
 *
 * The artist and the album are the recorded artist 17 and its album 64, which
 * the loopback holds and the fix finds by their recorded MusicBrainz ids. The
 * recorded queue holds no stuck download of them, so every queue row and
 * whole-queue read here is an unobserved state: inline, shaped like the
 * recorded rows, staged on the loopback, which records every request. Nothing
 * here reaches a live instance.
 */

type Row = Record<string, unknown>;

const artistId = 17;
const albumId = 64;
const artistMbid = "00000000-0000-4000-8000-000000000083";
const albumMbid = "00000000-0000-4000-8000-000000000005";

/** One queue row of one album of a download. */
function queueRow(
  id: number,
  options: { artist?: number; album?: number; download?: string; state?: string } = {},
): Row {
  const download = options.download ?? "example-download-1";
  return {
    id,
    artistId: options.artist ?? artistId,
    albumId: options.album ?? albumId,
    downloadId: download,
    outputPath: `/media/example/${download}`,
    status: "completed",
    trackedDownloadStatus: "warning",
    trackedDownloadState: options.state ?? "downloadFailed",
    title: `Example Title ${String(id)}`,
    protocol: "UsenetDownloadProtocol",
  };
}

interface Staged {
  /** The queue as the instance holds it; a deletion takes its row out. */
  queue: Row[];
  /** What the whole-queue read answers, where not the queue itself. */
  snapshot?: (() => readonly Row[]) | undefined;
  /** The total the whole-queue read reports, where not its row count. */
  total?: (() => number) | undefined;
  /** What a deletion does to its row, where not take it out of the queue. */
  onDelete?: ((row: Row) => void) | undefined;
}

let instance: LidarrInstance;
let staged: Staged;
let claims: DownloadClaims;
let clock: ManualClock;

beforeEach(async () => {
  claims = createDownloadClaims();
  clock = createManualClock(Date.parse("2026-11-07T00:00:00Z"));
  instance = await startLidarrInstance();
  staged = { queue: [queueRow(501)] };
  instance.answerRead("queue", (query) => {
    const rows = staged.snapshot?.() ?? staged.queue;
    return {
      page: 1,
      pageSize: Number(query.get("pageSize")),
      totalRecords: staged.total?.() ?? rows.length,
      records: rows,
    };
  });
  instance.answerRead("queue/details", (query) =>
    staged.queue.filter((row) => String(row.artistId) === query.get("artistId")),
  );
  instance.answerDelete(/^queue\/\d+$/u, (route) => {
    const row = staged.queue.find((candidate) => `queue/${String(candidate.id)}` === route);
    if (row === undefined) {
      return;
    }
    if (staged.onDelete === undefined) {
      staged.queue = staged.queue.filter((candidate) => candidate !== row);
    } else {
      staged.onDelete(row);
    }
  });
});

afterEach(async () => {
  await instance.close();
});

function fix(kind: "artist" | "album" = "album") {
  const context = createMediaContext(
    { fetch: (input, init) => fetch(input, init) },
    noMediaDefaults,
    lidarrInstanceEnvironment(instance),
    { claims, clock },
  );
  return fixTitle(context, { kind, id: kind === "album" ? albumMbid : artistMbid });
}

/** What was done to each download, without the title every one of them names. */
function outcomes(result: DeclaredFixResult) {
  return result.downloads?.map(({ action, reason }) => ({
    action,
    ...(reason === undefined ? {} : { reason }),
  }));
}

/** The writes the instance accepted, as `METHOD route`. */
function writes(): string[] {
  return instance.writes.map((write) => `${write.method} ${write.route}`);
}

describe("media_fix for an album", () => {
  it.each(["downloadFailed", "downloadFailedPending"])(
    "replaces a download whose tracked state is %s, through the queue resolution",
    async (state) => {
      staged.queue = [queueRow(501, { state })];
      const result = await fix();

      expect(outcomes(result)).toEqual([{ action: "replaced" }]);
      expect(writes()).toEqual(["DELETE queue/501"]);
      expect(instance.writes[0]?.query).toMatchObject({
        blocklist: "true",
        skipRedownload: "false",
      });
    },
  );

  it("replaces a download once across concurrent and repeated calls", async () => {
    const both = await Promise.all([fix(), fix()]);
    const again = await fix();

    expect(both.map(outcomes)).toContainEqual([{ action: "replaced" }]);
    expect(writes()).toEqual(["DELETE queue/501"]);
    expect(outcomes(again)).toEqual([]);
  });

  it("reports a later download's failure beside an earlier one's success, naming nothing upstream", async () => {
    staged.queue = [queueRow(501), queueRow(502, { download: "example-download-2" })];
    instance.fail({
      method: "DELETE",
      route: "queue/502",
      status: 500,
      body: {
        message: `failed removing /media/example/example-download-2 with ${instance.apiKey}`,
      },
      times: 1,
    });
    const result = await fix();

    expect(outcomes(result)).toEqual([
      { action: "replaced" },
      { action: "none", reason: fixReasons.replaceUncertain },
    ]);
    expect(result.errors).toHaveLength(1);
    const published = JSON.stringify(result);
    for (const term of ["/media/example", "example-download", instance.apiKey]) {
      expect(published).not.toContain(term);
    }
  });

  it("withholds the configured key from the titles it publishes", async () => {
    instance.patchAlbum(albumId, { title: `Example Album ${instance.apiKey}` });
    const result = await fix();

    expect(outcomes(result)).toEqual([{ action: "replaced" }]);
    expect(result.title).toBeDefined();
    expect(JSON.stringify(result)).not.toContain(instance.apiKey);
  });

  it("settles a replacement whose answer was lost only from a complete read of the whole queue", async () => {
    // The deletion never took the download out; Lidarr refiled it under
    // another artist, so the album's own artist no longer lists it.
    staged.onDelete = (row) => {
      row.artistId = 7;
      row.albumId = 32;
    };
    instance.loseWriteAnswers(true);
    const lost = await fix();
    instance.loseWriteAnswers(false);

    expect(outcomes(lost)).toEqual([{ action: "none", reason: fixReasons.replaceUncertain }]);
    expect(claims.pending()).toHaveLength(1);

    // Still in the whole queue, under the other artist: the claim is kept.
    await fix();
    expect(claims.pending()).toHaveLength(1);

    // Gone, but from a read that cannot show the whole queue: still kept.
    staged.queue = [];
    staged.total = () => 5_000;
    await fix();
    expect(claims.pending()).toHaveLength(1);

    // Gone from a complete read: settled.
    staged.total = undefined;
    await fix();
    expect(claims.pending()).toHaveLength(0);
    expect(writes()).toEqual(["DELETE queue/501"]);
  });

  it("keeps a lost replacement's claim while its queue entry is listed with no download id", async () => {
    staged.onDelete = (row) => {
      row.downloadId = null;
    };
    instance.loseWriteAnswers(true);
    await fix();
    instance.loseWriteAnswers(false);
    expect(claims.pending()).toHaveLength(1);

    // The entry the replacement was sent for is still in a complete read of
    // the whole queue, under no download identifier: the claim is kept, and
    // the entry is still the one that claim holds.
    const again = await fix();
    expect(claims.pending()).toHaveLength(1);
    expect(outcomes(again)).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
    expect(writes()).toEqual(["DELETE queue/501"]);
  });

  it("reads the whole queue once to settle every lost replacement", async () => {
    staged.queue = [
      queueRow(501),
      queueRow(502, { download: "example-download-2" }),
      queueRow(503, { download: "example-download-3" }),
    ];
    staged.onDelete = () => undefined;
    instance.loseWriteAnswers(true);
    await fix();
    instance.loseWriteAnswers(false);
    expect(claims.pending()).toHaveLength(3);

    const before = instance.requests.length;
    const again = await fix();
    const wholeReads = instance.requests
      .slice(before)
      .filter((request) => request.method === "GET" && request.route === "queue");
    expect(wholeReads).toHaveLength(1);
    expect(claims.pending()).toHaveLength(3);
    expect(outcomes(again)).toEqual(
      Array.from({ length: 3 }, () => ({ action: "none", reason: fixReasons.alreadyFixing })),
    );
  });

  it.each([
    ["it is now downloading", { trackedDownloadState: "downloading" }],
    ["it now reports another tracked status", { trackedDownloadStatus: "ok" }],
    ["it is now importing", { trackedDownloadState: "importing" }],
  ])("replaces nothing when, in the whole queue, %s", async (_case, fields) => {
    staged.snapshot = () => staged.queue.map((row) => ({ ...row, ...fields }));
    const result = await fix();

    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.stateChanged }]);
    expect(writes()).toEqual([]);
  });

  it.each([
    ["belongs to another download", { downloadId: "example-download-9" }],
    ["spells its download id another way", { downloadId: "example-download-1 " }],
    ["names another album", { albumId: 65 }],
    ["names another artist", { artistId: 7, albumId: 32 }],
  ])("replaces nothing when its whole-queue entry %s", async (_case, fields) => {
    staged.snapshot = () => staged.queue.map((row) => ({ ...row, ...fields }));
    const result = await fix();

    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.extentUnread }]);
    expect(writes()).toEqual([]);
  });

  it.each([
    ["another album of its artist", { album: 65 }],
    ["an album of another artist", { artist: 7, album: 32 }],
  ])("leaves a download alone that also covers %s", async (_case, other) => {
    staged.queue = [queueRow(501), queueRow(502, other)];
    const result = await fix();

    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.severalEntries }]);
    expect(writes()).toEqual([]);
  });

  it("deletes nothing when the title's read repeats the judged queue id and the id is respelled", async () => {
    // Another album's entry under the same queue id, spelling the download id
    // as the whole-queue read now spells the judged one.
    staged.queue = [
      queueRow(501),
      { ...queueRow(501, { album: 65 }), downloadId: "example-download-1 " },
    ];
    staged.snapshot = () => [{ ...queueRow(501), downloadId: "example-download-1 " }];
    const result = await fix();

    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.extentUnread }]);
    expect(writes()).toEqual([]);
  });

  it("leaves a download alone when the whole queue cannot be read", async () => {
    staged.total = () => 5_000;
    const result = await fix();

    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.extentUnread }]);
    expect(writes()).toEqual([]);
  });

  it.each([
    ["has failed", { trackedDownloadState: "importFailed" }, "importFailed"],
    ["is blocked", { trackedDownloadState: "importBlocked" }, "importByHand"],
    [
      "is pending with a warning",
      { trackedDownloadState: "importPending", trackedDownloadStatus: "warning" },
      "importByHand",
    ],
  ] as const)(
    "leaves a download whose import %s to a person even where it reads as failed too",
    async (_case, fields, reason) => {
      staged.queue = [{ ...queueRow(501), ...fields, status: "failed" }];
      const result = await fix();

      expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons[reason] }]);
      expect(writes()).toEqual([]);
    },
  );

  it.each([
    ["while the download is still listed", undefined],
    ["while the whole queue cannot be read", () => 5_000],
  ])("keeps a lost replacement's claim past the hold bound %s", async (_case, total) => {
    staged.onDelete = () => undefined;
    instance.loseWriteAnswers(true);
    await fix();
    instance.loseWriteAnswers(false);

    staged.total = total;
    clock.advance(uncertainHoldMs + 1);
    const again = await fix();

    expect(claims.pending()).toHaveLength(1);
    expect(outcomes(again)).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
    expect(writes()).toEqual(["DELETE queue/501"]);
  });

  it("replaces nothing when its tracked status moves between two values it does not recognize", async () => {
    staged.queue = [{ ...queueRow(501), trackedDownloadStatus: "exampleStatusOne" }];
    staged.snapshot = () =>
      staged.queue.map((row) => ({ ...row, trackedDownloadStatus: "exampleStatusTwo" }));
    const result = await fix();

    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.stateChanged }]);
    expect(writes()).toEqual([]);
  });

  it("acts no second time on a queue entry that comes back under another download", async () => {
    staged.onDelete = (row) => {
      row.downloadId = "example-download-7";
    };
    instance.loseWriteAnswers(true);
    await fix();
    instance.loseWriteAnswers(false);

    const again = await fix();
    expect(outcomes(again)).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
    expect(writes()).toEqual(["DELETE queue/501"]);
    expect(claims.pending()).toHaveLength(1);
  });

  it("reports a failed import as needing a person", async () => {
    staged.queue = [queueRow(501, { state: "importFailed" })];
    const result = await fix();

    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.importFailed }]);
    expect(writes()).toEqual([]);
  });

  it("leaves a blocked import to a person, scanning nothing", async () => {
    staged.queue = [queueRow(501, { state: "importBlocked" })];
    const result = await fix();

    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.importByHand }]);
    expect(instance.requests.some((request) => request.route === "manualimport")).toBe(false);
    expect(writes()).toEqual([]);
  });

  it("acts on none of another album's downloads of the same artist", async () => {
    staged.queue = [queueRow(501, { album: 65 })];
    const result = await fix();

    expect(outcomes(result)).toEqual([]);
    expect(writes()).toEqual([]);
  });

  it("refuses an album record that does not say whether it is monitored, reading no queue", async () => {
    instance.patchAlbum(albumId, { monitored: null });
    const result = await fix();

    expect(result.errors.map((error) => error.code)).toEqual(["unexpected_response"]);
    expect(instance.requests.some((request) => request.route.startsWith("queue"))).toBe(false);
  });

  it("refuses an album the library holds unmonitored, reading no queue", async () => {
    instance.patchAlbum(albumId, { monitored: false });
    const result = await fix();

    expect(result.errors).toEqual([notInLibraryError("album")]);
    expect(result.downloads).toBeUndefined();
    expect(instance.requests.some((request) => request.route.startsWith("queue"))).toBe(false);
  });
});

describe("media_fix for an artist", () => {
  it("is refused before any queue read, a pending album replacement included", async () => {
    staged.onDelete = () => undefined;
    instance.loseWriteAnswers(true);
    await fix("album");
    instance.loseWriteAnswers(false);
    const before = instance.requests.length;

    const result = await fix("artist");

    expect(result.errors.map((error) => error.code)).toEqual(["unsupported_capability"]);
    expect(
      instance.requests.slice(before).some((request) => request.route.startsWith("queue")),
    ).toBe(false);
    expect(claims.pending()).toHaveLength(1);
  });

  it("is not served yet, and reads no queue", async () => {
    const result = await fix("artist");

    expect(result.errors.map((error) => error.code)).toEqual(["unsupported_capability"]);
    expect(result.downloads).toBeUndefined();
    expect(instance.requests.some((request) => request.route.startsWith("queue"))).toBe(false);
    expect(writes()).toEqual([]);
  });
});
