import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultScanLimit } from "../src/adapters/library/paging.js";
import { defaultUpstreamTimeoutMs } from "../src/http/client.js";
import { UpstreamError } from "../src/http/errors.js";
import { createManualClock, type ManualClock } from "../src/state/clock.js";
import { createDownloadClaims, type DownloadClaims } from "../src/state/download-claims.js";
import { createWorkflowState } from "../src/state/workflow.js";
import { findToolDefinition, type ToolDefinition } from "../src/tools/definitions.js";
import { addTitle } from "../src/tools/media/add.js";
import {
  downloadReasons,
  uncertainCommandWindowMs,
  uncertainHoldMs,
} from "../src/tools/media/downloads.js";
import { notInLibraryError } from "../src/tools/media/errors.js";
import { findTitles } from "../src/tools/media/find.js";
import { fixReasons, fixTitle } from "../src/tools/media/fix.js";
import { removeTitle } from "../src/tools/media/remove.js";
import type { FixResult } from "../src/tools/media/schemas.js";
import { readOverview, readStatus } from "../src/tools/media/status.js";
import {
  type LidarrInstance,
  lidarrInstanceEnvironment,
  startLidarrInstance,
} from "./support/lidarr-instance.js";
import { createMediaContext, noMediaDefaults } from "./support/media.js";
import { createTestToolContext } from "./support/tool-context.js";

/**
 * `media_fix` for music against the loopback Lidarr.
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

/** The album's selected release, and the one it does not select. */
const selected = 195;
const other = 196;

/** The file a download holds for one track of the album, as a manual-import row. */
function scanRow(
  track: number,
  options: { release?: number; album?: number | null; context?: boolean } = {},
): Row {
  const held = options.context === true;
  const release = options.release ?? selected;
  return {
    id: 800_100 + track,
    path: `/media/example/${held ? "example-artist" : "example-download-1"}/example-${String(track)}.flac`,
    name: `example-${String(track)}.flac`,
    size: 1_000 * track,
    artist: { id: artistId },
    album: options.album === null ? null : { id: options.album ?? albumId },
    albumReleaseId: release,
    // Each release numbers its own tracks, as the stub's track read does.
    tracks: [{ id: 1070 + track + (release - selected) * 100 }],
    quality: {
      quality: { id: 6, name: "FLAC" },
      revision: { version: 1, real: 0, isRepack: false },
    },
    downloadId: held ? null : "example-download-1",
    rejections: [],
    additionalFile: held,
    replaceExistingFiles: false,
    disableReleaseSwitching: false,
  };
}

/** Lidarr's reprocess, re-deciding each sent row as it was sent, with no rejection. */
function redecide(scan: readonly Row[], sent: readonly Row[]): readonly Row[] {
  return sent.map((element) => ({
    ...scan.find((candidate) => candidate.path === element.path),
    path: element.path,
    artist: { id: element.artistId },
    album: { id: element.albumId },
    albumReleaseId: element.albumReleaseId,
    tracks: (element.trackIds as number[]).map((id) => ({ id })),
    rejections: [],
    additionalFile: false,
  }));
}

/** A track read: each release's ten tracks, or the tracks named, each held or not. */
function tracksOf(query: URLSearchParams, held: readonly number[]): readonly Row[] {
  const release = Number(query.get("albumReleaseId"));
  const ids = query.has("trackIds")
    ? query.getAll("trackIds").map(Number)
    : Array.from({ length: 10 }, (_, index) => 1071 + (release - selected) * 100 + index);
  return ids.map((id) => ({
    id,
    albumId,
    hasFile: held.includes(id),
    trackFileId: held.includes(id) ? 5_000 + id : 0,
  }));
}

/** What a scan of one download answers: its own rows carry it, context rows none. */
function scanOf(rows: readonly Row[], download: string | null): readonly Row[] {
  return download === null
    ? []
    : rows.map((row) => (row.additionalFile === true ? row : { ...row, downloadId: download }));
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

function context() {
  return createMediaContext(
    { fetch: (input, init) => fetch(input, init) },
    noMediaDefaults,
    lidarrInstanceEnvironment(instance),
    { claims, clock },
  );
}

function overview() {
  instance.answerRead("history", () => ({ records: [], totalRecords: 0 }));
  instance.answerRead("calendar", () => []);
  return readOverview(context(), ["artist", "album"]);
}

function fix(kind: "artist" | "album" = "album") {
  return fixTitle(context(), { kind, id: kind === "album" ? albumMbid : artistMbid });
}

/** The queue entries a deletion was asked for, answered or not. */
function deletionsSent(): string[] {
  return instance.requests.filter(({ method }) => method === "DELETE").map(({ route }) => route);
}

/** Both toolsets share the process claims and the artist locks. */
async function libraryChanges() {
  const media = context();
  const arr = createTestToolContext({
    environment: lidarrInstanceEnvironment(instance),
    state: {
      ...createWorkflowState({ clock }),
      downloadClaims: claims,
      titleLocks: media.titleLocks,
    },
  });
  const query = findToolDefinition("arr_library_query") as ToolDefinition;
  const change = findToolDefinition("arr_library_change") as ToolDefinition;
  async function list(args: Row) {
    const result = await query.handle(
      arr,
      query.inputSchema.parse({ ...args, applications: ["lidarr"] }),
    );
    return (result.applications[0]?.data as { items: { id: string; reference: string }[] }).items;
  }
  const artist = (await list({ view: "artists" })).find((item) => item.id === String(artistId));
  const albums = await list({ view: "albums", artist: artist?.reference });
  return {
    media,
    remove: (kind: "artist" | "album") =>
      change.handle(
        arr,
        change.inputSchema.parse({
          intent: "delete_media",
          mode: "apply",
          items: [
            kind === "artist"
              ? artist?.reference
              : albums.find((item) => item.id === String(albumId))?.reference,
          ],
          deleteFiles: false,
          addImportListExclusion: false,
        }),
      ),
    set: (monitored: boolean, ...ids: number[]) =>
      change.handle(
        arr,
        change.inputSchema.parse({
          intent: "set_monitoring",
          mode: "apply",
          monitored,
          items: ids.map((id) => albums.find((item) => item.id === String(id))?.reference),
        }),
      ),
  };
}

/** A racing removal finishes after the original read, before the reserved read. */
function unmonitorUnderClaim() {
  instance.onRequest(({ route, query }) => {
    if (route !== "album" || query.albumIds !== String(albumId)) return;
    expect(claims.targetHeldByOther("deletion", "lidarr\u0000album:64")).toBe(true);
    expect(claims.targetHeldByOther("deletion", "lidarr\u0000folder:17")).toBe(true);
    instance.patchAlbum(albumId, { monitored: false });
  });
}

/** What was done to each download, without the title every one of them names. */
function outcomes(result: FixResult) {
  return result.downloads?.map(({ action, reason }) => ({
    action,
    ...(reason === undefined ? {} : { reason }),
  }));
}

/** The writes the instance accepted, as `METHOD route`. */
function writes(): string[] {
  return instance.writes.map((write) => `${write.method} ${write.route}`);
}

/** What a call is told whose write was answered in a way that leaves its outcome unknown. */
const unusableAnswer = {
  code: "unexpected_response",
  message: "the source of albums answered in a way this server cannot use",
  recoverable: false,
  remediation:
    "The outcome of a fix is unknown. Do not call media_fix for this title again until " +
    "this server's operator has checked what became of it.",
};
/** The advice of every result of a fix in which only a restart ends a hold. */
const unansweredChange =
  "An unanswered change blocks other changes until this server restarts. Ask this server's operator to verify that all imports have ended and that no outstanding request can still start an import, change records or delete files before restarting it.";
/** The reason given after a replacement was answered with this status and is held. */
function unconfirmedReason(status: number): string {
  return status === 404 ? fixReasons.noLongerQueued : fixReasons.replaceUncertain;
}

/** What a status says of a replacement that got no answer. */
const unansweredReplacement =
  "An unanswered replacement or queue deletion holds its download and blocks album imports until this server restarts. Ask the operator to verify that all imports have ended and no outstanding writes can still take effect before restarting this server.";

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
    expect(writes()).toEqual(["DELETE queue/501"]);
    expect(
      instance.requests
        .filter((request) => request.method === "DELETE")
        .map((request) => request.route),
    ).toEqual(["queue/501", "queue/502"]);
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

  it("blocks a retry after the queue empties while the timed-out DELETE is still pending", async () => {
    let finish: () => void = () => undefined;
    const deletion = new Promise<void>((resolve) => {
      finish = resolve;
    });
    instance.onRequest(({ method }) => {
      if (method !== "DELETE") return;
      instance.onRequest(undefined);
      staged.queue = [];
      // Advance the actual client's deadline only once the DELETE has arrived.
      vi.advanceTimersByTime(defaultUpstreamTimeoutMs);
      return deletion;
    });
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const result = await fix();
      vi.useRealTimers();
      expect(result.errors[0]).toMatchObject({ code: "timeout", recoverable: false });
      expect(result.errors[0]?.remediation).toContain("restart");
      expect(staged.queue).toEqual([]);
      expect(outcomes(await fix())).toEqual([]);
      staged.queue = [queueRow(501)];
      const retry = await fix();
      expect(outcomes(retry)).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
      expect(retry.errors[0]?.remediation).toContain("restart");
      expect(instance.requests.filter(({ method }) => method === "DELETE")).toHaveLength(1);
      expect(writes()).toEqual([]);
    } finally {
      vi.useRealTimers();
      finish();
      await deletion;
    }
    expect(writes()).toEqual(["DELETE queue/501"]);
    expect(staged.queue).toEqual([]);
  });

  it.each(["disconnect", 500, 502, 503, 504, 524] as const)(
    "holds an unanswered replacement after %s even after the queue empties",
    async (failure) => {
      const request = { kind: "album", id: albumMbid } as const;
      staged.queue = [queueRow(502, { download: "example-download-2" })];
      if (failure === "disconnect") {
        instance.loseWriteAnswers(true);
      } else {
        instance.fail({
          method: "DELETE",
          route: "queue/502",
          status: failure,
          body: {},
          times: 1,
        });
      }
      const result = await fix();
      instance.loseWriteAnswers(false);
      expect(outcomes(result)).toEqual([{ action: "none", reason: fixReasons.replaceUncertain }]);
      staged.queue = [];
      clock.advance(uncertainHoldMs + 1);
      const absent = await readStatus(context(), request);
      expect(absent.warnings).toEqual([]);
      expect(claims.size).toBe(1);
      // The original download reappears under another queue entry.
      staged.queue = [queueRow(503, { download: "example-download-2" })];
      const status = await readStatus(context(), request);
      expect(status.downloads).toMatchObject([
        { remedy: "none", reason: downloadReasons.alreadyFixing },
      ]);
      expect(status.warnings.join(" ")).toContain("restart");
      const retry = await fix();
      expect(outcomes(retry)).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
      expect(retry.errors[0]?.code).toBe("conflict");
      for (const call of [result, retry]) {
        expect(call.errors[0]).toMatchObject({
          recoverable: false,
          remediation: expect.stringContaining("restart"),
        });
      }
      expect(instance.requests.some((request) => request.route === "queue/503")).toBe(false);
      expect(claims.size).toBe(1);
    },
  );

  it.each(["queued", "downloading"])(
    "reports only the retained download when it and an unrelated one are now %s",
    async (status) => {
      instance.loseWriteAnswers(true);
      await fix();
      instance.loseWriteAnswers(false);
      const progress = { status, trackedDownloadState: "downloading", trackedDownloadStatus: "ok" };
      staged.queue = [
        { ...queueRow(501, { download: "changed-download" }), ...progress },
        { ...queueRow(502, { download: "unrelated" }), ...progress },
      ];
      const retry = await fix();
      expect(outcomes(retry)).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
      expect(retry.errors[0]).toMatchObject({
        code: "conflict",
        recoverable: false,
        remediation: expect.stringContaining("restart"),
      });
      expect(writes()).toEqual(["DELETE queue/501"]);
    },
  );

  it.each(["queued", "downloadFailed"])(
    "reaches later failures even when ten retained replacements are %s",
    async (state) => {
      const retained = Array.from({ length: 10 }, (_, index) =>
        queueRow(501 + index, { download: `retained-${index}` }),
      );
      staged.queue = retained;
      instance.fail({ method: "DELETE", route: /^queue\//u, status: 504, body: {}, times: 10 });
      await fix();
      expect(claims.pending()).toHaveLength(10);

      const independent = Array.from({ length: 11 }, (_, index) =>
        queueRow(620 - index, { download: `independent-${index}` }),
      );
      staged.queue = [
        ...retained.map((row) =>
          state === "queued"
            ? {
                ...row,
                status: state,
                trackedDownloadState: "downloading",
                trackedDownloadStatus: "ok",
              }
            : row,
        ),
        ...independent,
      ];
      const retry = await fix();
      expect(outcomes(retry)).toEqual(Array.from({ length: 10 }, () => ({ action: "replaced" })));
      expect(retry.remaining).toBe(1);
      expect(retry.errors).toMatchObject([
        { code: "conflict", recoverable: false, remediation: expect.stringContaining("restart") },
      ]);

      // Spare result slots can show held downloads in their original queue order.
      const last = await fix();
      expect(outcomes(last)).toEqual([
        ...Array.from({ length: 9 }, () => ({ action: "none", reason: fixReasons.alreadyFixing })),
        { action: "replaced" },
      ]);
      expect(last.remaining).toBe(0);
      expect(last.errors[0]?.remediation).toContain("restart");
      expect(writes()).toEqual(independent.map((row) => `DELETE queue/${String(row.id)}`));
      expect(claims.pending()).toHaveLength(10);
    },
  );

  it("warns about omitted holds in the scoped queue without reading omitted downloads", async () => {
    instance.loseWriteAnswers(true);
    await fix();
    instance.loseWriteAnswers(false);
    const status = () => readStatus(context(), { kind: "album", id: albumMbid });
    staged.queue = Array.from({ length: 10 }, (_, i) => ({
      ...queueRow(600 + i, { download: `healthy-${String(i)}`, state: "downloading" }),
      status: "downloading",
      trackedDownloadStatus: "ok",
    }));
    const omitted = [
      queueRow(703, { download: "regrouped" }),
      queueRow(501, { download: "regrouped" }),
      queueRow(704, { download: "import", state: "importBlocked" }),
    ];
    staged.queue.push(...omitted.map((row) => ({ ...row, albumId: 65 })));
    expect((await status()).warnings.join(" ")).not.toContain("restart");
    const reads = instance.requests.length;
    staged.queue.splice(10, 3, ...omitted.slice(0, 2));
    const regrouped = await status();
    expect(regrouped.downloads_total).toBe(11);
    expect(regrouped.downloads).toHaveLength(10);
    expect(regrouped.warnings.filter((warning) => warning.includes("restart"))).toHaveLength(1);

    staged.queue.push(...omitted.slice(2));
    const both = await status();
    expect(both.downloads_total).toBe(12);
    expect(both.warnings.filter((warning) => warning.includes("restart"))).toHaveLength(1);
    staged.queue.splice(10, 2);
    const opposite = await status();
    expect(opposite.warnings.join(" ")).toMatch(/replacement.*restart/i);
    expect(
      instance.requests
        .slice(reads)
        .filter(({ route }) => route === "manualimport" || route === "queue"),
    ).toEqual([]);
    expect(writes()).toEqual(["DELETE queue/501"]);
  });

  it("rechecks a later download whose claim was released during an earlier replacement", async () => {
    staged.queue = [queueRow(501), queueRow(502, { download: "example-download-2" })];
    const owner = "lidarr\u0000other";
    claims.tryClaim(owner);
    claims.tryClaimTargets(owner, ["lidarr\u0000entry:502"]);
    instance.onRequest(({ method, route }) => {
      if (method === "DELETE" && route === "queue/501") claims.release(owner);
    });
    const result = await fix();
    expect(outcomes(result)).toEqual([{ action: "replaced" }, { action: "replaced" }]);
    expect(result.remaining).toBe(0);
    expect(writes()).toEqual(["DELETE queue/501", "DELETE queue/502"]);
  });

  it("re-reads a grouped download that lost a row during an earlier replacement", async () => {
    staged.queue = [
      queueRow(501),
      queueRow(502, { download: "example-download-2" }),
      queueRow(503, { download: "example-download-2" }),
    ];
    staged.onDelete = (removed) => {
      staged.queue = staged.queue.filter((entry) => entry !== removed && entry.id !== 503);
    };
    const result = await fix();
    expect(outcomes(result)).toEqual([{ action: "replaced" }, { action: "replaced" }]);
    expect(result.remaining).toBe(0);
    expect(writes()).toEqual(["DELETE queue/501", "DELETE queue/502"]);
  });

  it("gives no restart advice to concurrent callers replacing an unrelated download", async () => {
    instance.loseWriteAnswers(true);
    await fix();
    instance.loseWriteAnswers(false);
    staged.queue = [queueRow(502, { download: "example-download-2" })];
    const request = { kind: "album", id: albumMbid } as const;
    const status = () => readStatus(context(), request);
    let during: Awaited<ReturnType<typeof status>> | undefined;
    let concurrent: FixResult | undefined;
    instance.onRequest(async ({ route }) => {
      // The replacement holds the second download while it checks its extent.
      if (route !== "queue") return;
      instance.onRequest(undefined);
      during = await status();
      concurrent = await fix();
    });
    const result = await fix();
    expect(during?.downloads).toMatchObject([
      { remedy: "none", reason: downloadReasons.alreadyFixing },
    ]);
    expect(during?.warnings).toEqual([]);
    expect(concurrent && outcomes(concurrent)).toEqual([
      { action: "none", reason: fixReasons.alreadyFixing },
    ]);
    expect(concurrent?.errors).toEqual([]);
    expect(outcomes(result)).toEqual([{ action: "replaced" }]);
    expect(result.errors).toEqual([]);
    expect(writes()).toEqual(["DELETE queue/501", "DELETE queue/502"]);
    expect(claims.pending()).toHaveLength(1);
  });

  it.each([404, 200])(
    "settles a replacement after HTTP %i only from a complete read of the whole queue",
    async (status) => {
      // The deletion never took the download out; Lidarr refiled it under
      // another artist, so the album's own artist no longer lists it.
      instance.fail({
        method: "DELETE",
        route: "queue/501",
        status,
        body: status === 200 ? Buffer.from("{") : {},
        times: 1,
      });
      const lost = await fix();
      staged.queue = [queueRow(502, { artist: 7, album: 32 })];
      expect(lost.errors).toEqual(status === 404 ? [] : [unusableAnswer]);
      expect(deletionsSent()).toEqual(["queue/501"]);

      expect(outcomes(lost)).toEqual([{ action: "none", reason: unconfirmedReason(status) }]);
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
      expect(writes()).toEqual([]);
    },
  );

  it.each([
    ["second", 404, 502],
    ["first", 502, 404],
  ])(
    "gives only the advice for a restart where one of two unanswered replacements needs it (the %s)",
    async (_, first, second) => {
      staged.queue = [queueRow(501), queueRow(502, { download: "example-download-2" })];
      for (const [id, status] of [
        [501, first],
        [502, second],
      ] as const) {
        const route = `queue/${String(id)}`;
        instance.fail({ method: "DELETE", route, status, body: {}, times: 1 });
      }

      const result = await fix();

      expect(outcomes(result)).toEqual([
        { action: "none", reason: unconfirmedReason(first) },
        { action: "none", reason: unconfirmedReason(second) },
      ]);
      expect(result.errors).toEqual([{ ...unusableAnswer, remediation: unansweredChange }]);
      expect(deletionsSent()).toEqual(["queue/501", "queue/502"]);
    },
  );

  it("reports a download that left the queue before its replacement arrived as gone", async () => {
    staged.queue = [queueRow(501), queueRow(502, { download: "example-download-2" })];
    instance.onRequest(({ method, route }) => {
      if (method === "DELETE" && route === "queue/501") {
        staged.queue = staged.queue.filter((row) => row.id !== 501);
      }
    });
    instance.fail({
      method: "DELETE",
      route: "queue/501",
      status: 404,
      body: { message: "NotFound" },
      times: 1,
    });

    const result = await fix();

    expect(outcomes(result)).toEqual([
      { action: "none", reason: "Its source answered that it is no longer in the queue." },
      { action: "replaced" },
    ]);
    expect(result).toMatchObject({ remaining: 0, warnings: [], errors: [] });
    expect(claims.pending()).toHaveLength(1);

    const again = await fix();
    expect(outcomes(again)).toEqual([]);
    expect(again.errors).toEqual([]);
    expect(claims.size).toBe(0);
    expect(deletionsSent()).toEqual(["queue/501", "queue/502"]);
  });

  it("gives a metadata outage met after an unanswered replacement the operator's advice", async () => {
    staged.queue = [queueRow(501), queueRow(502, { download: "example-download-2" })];
    instance.fail({ method: "DELETE", route: "queue/501", status: 502, body: {}, times: 1 });
    instance.onRequest(({ method }) => {
      if (method !== "DELETE") return;
      instance.onRequest(undefined);
      instance.fail({
        method: "GET",
        route: "queue/details",
        status: 503,
        body: { message: "LidarrAPI down" },
        times: 1,
      });
    });

    const result = await fix();

    expect(outcomes(result)).toEqual([
      { action: "none", reason: fixReasons.replaceUncertain },
      { action: "none", reason: fixReasons.requestFailed },
    ]);
    const advice = { recoverable: false, remediation: unansweredChange };
    expect(result.errors).toEqual([
      { ...unusableAnswer, ...advice },
      {
        code: "metadata_unavailable",
        message: "the metadata source of albums is failing",
        ...advice,
      },
    ]);
    // The title's queue is read once for the call and once for each download.
    const sent = instance.requests.map(({ method, route }) => `${method} ${route}`);
    expect(sent.filter((request) => /^GET queue\/details$|^DELETE/u.test(request))).toEqual([
      "GET queue/details",
      "GET queue/details",
      "DELETE queue/501",
      "GET queue/details",
    ]);
  });

  it.each([
    [
      "an earlier replacement",
      502,
      [{ code: "conflict", recoverable: false, remediation: unansweredChange }],
    ],
    ["no earlier change", undefined, []],
  ] as const)("advises on a replacement answered 404 beside %s", async (_, held, advice) => {
    if (held !== undefined) {
      staged.queue = [queueRow(held, { download: "example-download-2" })];
      instance.fail({ method: "DELETE", route: "queue/502", status: 502, body: {}, times: 1 });
      await fix();
    }
    staged.queue = [...(held === undefined ? [] : staged.queue), queueRow(501)];
    instance.fail({ method: "DELETE", route: "queue/501", status: 404, body: {}, times: 1 });

    const result = await fix();

    expect(outcomes(result)).toEqual([
      ...(held === undefined ? [] : [{ action: "none", reason: fixReasons.alreadyFixing }]),
      { action: "none", reason: fixReasons.noLongerQueued },
    ]);
    expect(result.errors).toMatchObject(advice);
    expect(deletionsSent().at(-1)).toBe("queue/501");
  });

  it("keeps a replacement's claim after a 404 while its queue entry is listed with no download id", async () => {
    instance.fail({ method: "DELETE", route: "queue/501", status: 404, body: {}, times: 1 });
    await fix();
    staged.queue = [{ ...queueRow(501), downloadId: null }];
    expect(claims.pending()).toHaveLength(1);

    // The entry the replacement was sent for is still in a complete read of
    // the whole queue, under no download identifier: the claim is kept, and
    // the entry is still the one that claim holds.
    const again = await fix();
    expect(claims.pending()).toHaveLength(1);
    expect(outcomes(again)).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
    expect(again.errors).toEqual([]);
    expect(instance.requests.filter((request) => request.method === "DELETE")).toHaveLength(1);
  });

  it.each([undefined, null, " "])(
    "keeps a replacement's claim after a 404 while another entry names no download (%j)",
    async (downloadId) => {
      instance.fail({ method: "DELETE", route: "queue/501", status: 404, body: {}, times: 1 });
      await fix();
      // Refiled under another artist, so under another entry id, and unnamed.
      staged.queue = [{ ...queueRow(502, { artist: 7, album: 32 }), downloadId }];
      await fix();
      expect(claims.pending()).toHaveLength(1);

      staged.queue = [queueRow(501)];
      expect(outcomes(await fix())).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
      expect(instance.requests.filter((request) => request.method === "DELETE")).toHaveLength(1);

      // An unavailable client's row with a tracked status is a download's.
      const unavailable = {
        ...queueRow(503),
        downloadId,
        status: "downloadClientUnavailable",
        trackedDownloadState: null,
      };
      staged.queue = [{ ...unavailable, trackedDownloadStatus: "ok" }];
      await fix();
      expect(claims.pending()).toHaveLength(1);

      // A release that is only held has no download to name.
      staged.queue = [
        { ...unavailable, status: "delay", trackedDownloadStatus: null },
        { ...unavailable, id: 504, trackedDownloadStatus: null },
      ];
      await fix();
      expect(claims.pending()).toHaveLength(0);
    },
  );

  it("releases a replacement's claim beside a held release whose album cannot be read", async () => {
    instance.fail({ method: "DELETE", route: "queue/501", status: 404, body: {}, times: 1 });
    await fix();
    expect(claims.pending()).toHaveLength(1);
    // Filed under another artist, so only the whole-queue read meets it.
    staged.queue = [
      {
        ...queueRow(503, { artist: 7, album: 32 }),
        albumId: "x",
        downloadId: null,
        status: "delay",
        trackedDownloadState: null,
        trackedDownloadStatus: null,
      },
    ];
    await fix();
    expect(claims.pending()).toHaveLength(0);
  });

  it.each([
    ["a stalled download's tracked state", { status: "warning", trackedDownloadState: undefined }],
    ["a stalled download's tracked state", { status: "warning", trackedDownloadState: null }],
    ["a stalled download's tracked state", { status: "warning", trackedDownloadState: "newState" }],
    ["a stalled download's status", { status: null, trackedDownloadState: "downloading" }],
    ["a stalled download's status", { status: "newStatus", trackedDownloadState: "downloading" }],
    ["a failed download's tracked state", { status: "failed", trackedDownloadState: undefined }],
    ["a failed download's tracked state", { status: "failed", trackedDownloadState: null }],
    ["a failed download's tracked state", { status: "failed", trackedDownloadState: "newState" }],
    [
      "whether a failed download's import is blocked",
      { status: "failed", trackedDownloadState: "importPending", trackedDownloadStatus: null },
    ],
  ])("replaces nothing without knowing %s (%j)", async (_case, fields) => {
    staged.queue = [{ ...queueRow(501), ...fields }];
    expect(outcomes(await fix())).toEqual([
      { action: "none", reason: downloadReasons.unrecognized },
    ]);
    expect(instance.requests.filter((request) => request.method === "DELETE")).toEqual([]);
  });

  it.each([
    { status: "warning", trackedDownloadState: "downloading" },
    { status: "failed", trackedDownloadState: "downloading" },
    { status: "failed", trackedDownloadState: "downloadFailed" },
    { status: "failed", trackedDownloadState: "downloadFailedPending" },
  ])("still replaces a download that says it is stalled or failed (%j)", async (fields) => {
    staged.queue = [{ ...queueRow(501), ...fields }];
    expect(outcomes(await fix())).toEqual([{ action: "replaced" }]);
  });

  it.each(["importPending", "importing", "imported"])(
    "leaves a download alone while its tracked state is %s, though its client reports a failure",
    async (trackedDownloadState) => {
      staged.queue = [
        {
          ...queueRow(501),
          status: "failed",
          trackedDownloadState,
          trackedDownloadStatus: "ok",
        },
      ];
      expect(outcomes(await fix())).toEqual([]);
      expect(writes()).toEqual([]);
    },
  );

  it("reads the whole queue once to settle every replacement that returned 404", async () => {
    staged.queue = [
      queueRow(501),
      queueRow(502, { download: "example-download-2" }),
      queueRow(503, { download: "example-download-3" }),
    ];
    instance.fail({ method: "DELETE", route: /^queue\//u, status: 404, body: {}, times: 3 });
    await fix();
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
    ["is blocked", { trackedDownloadState: "importBlocked" }, "noFiles"],
    [
      "is pending with a warning",
      { trackedDownloadState: "importPending", trackedDownloadStatus: "warning" },
      "noFiles",
    ],
  ] as const)(
    "leaves a download whose import %s to a person even where it reads as failed too",
    async (_case, fields, reason) => {
      staged.queue = [{ ...queueRow(501), ...fields, status: "failed" }];
      instance.answerRead("manualimport", () => []);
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
    expect(again.errors[0]).toMatchObject({
      code: "conflict",
      recoverable: false,
      remediation: expect.stringContaining("restart"),
    });
    expect(writes()).toEqual(["DELETE queue/501"]);
    expect(claims.pending()).toHaveLength(1);
  });

  it("reports a failed import as needing a person", async () => {
    staged.queue = [queueRow(501, { state: "importFailed" })];
    const result = await fix();

    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.importFailed }]);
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

describe("media_fix for an artist id the library does not hold", () => {
  const previous = "abcdefff-0000-4000-8000-000000000083";
  const candidate = (id: number) => {
    const { id: _, ...row } = instance.artists().find((row) => row.id === id) ?? {};
    return row;
  };
  const refused = {
    code: "conflict",
    message: "no artist in the library has that id",
    recoverable: true,
    remediation:
      "Find the title again and make sure it is the intended one. If it is not in the library, add it with media_add first. If it is in the library with another id, retry with that one. If it is in the library with the id you used, ask this server's operator to check it.",
  };
  const find = () => findTitles(context(), { kind: "artist", text: "Example Artist" });
  const artistReads = () => instance.requests.filter(({ route }) => route === "artist").length;

  it("leads to the id the artist was merged into", async () => {
    instance.answerRead("artist/lookup", () => [{ ...candidate(artistId), id: artistId }]);
    const result = await fixTitle(context(), { kind: "artist", id: previous });
    expect(result.errors).toEqual([refused]);
    expect(artistReads()).toBeGreaterThan(0);

    const [found] = (await find()).titles;
    expect(found).toMatchObject({ id: artistMbid, in_library: true });
    const retry = await fixTitle(context(), { kind: "artist", id: String(found?.id) });
    expect(outcomes(retry)).toEqual([{ action: "replaced" }]);
  });

  it("names the operator for a lookup that still returns the id that was used", async () => {
    // The lookup keeps the old id, which the library resolves to the merged artist.
    const row = { ...candidate(artistId), foreignArtistId: previous };
    instance.answerRead("artist/lookup", () => [row]);
    instance.answerRead("artist", (query) =>
      instance.artists().filter(({ id }) => query.get("mbId") !== previous || id === artistId),
    );
    const first = await fixTitle(context(), { kind: "artist", id: previous });
    expect(first.errors).toEqual([refused]);

    const [found] = (await find()).titles;
    expect(found).toMatchObject({ id: previous, in_library: true });
    const before = artistReads();
    const retry = await fixTitle(context(), { kind: "artist", id: String(found?.id) });
    expect(retry.errors).toEqual([refused]);
    expect(artistReads()).toBeGreaterThan(before);
    expect(writes()).toEqual([]);
  });

  it("leads to media_add for one that is not in the library", async () => {
    const row = { ...candidate(artistId), foreignArtistId: previous };
    instance.answerRead("artist/lookup", () => [row]);
    const result = await fixTitle(context(), { kind: "artist", id: previous });
    expect(result.errors).toEqual([refused]);
    expect(artistReads()).toBeGreaterThan(0);

    expect((await find()).titles).toMatchObject([{ id: previous, in_library: false }]);
    const defaults = { ...noMediaDefaults, artist: { qualityProfile: "Any" } };
    const added = await addTitle(
      { ...context(), defaults },
      { kind: "artist", id: previous, albums: "all" },
    );
    expect(added).toMatchObject({ outcome: "added", errors: [] });
  });

  it("leads to media_add for one that is not in the library and has another id", async () => {
    const current = "abcdefff-0000-4000-8000-000000000084";
    const row = { ...candidate(artistId), foreignArtistId: current };
    instance.answerRead("artist/lookup", () => [row]);
    const result = await fixTitle(context(), { kind: "artist", id: previous });
    expect(result.errors).toEqual([refused]);

    const [found] = (await find()).titles;
    expect(found).toMatchObject({ id: current, in_library: false });
    const id = String(found?.id);
    // Retrying with that id before adding it would only meet the same conflict.
    expect((await fixTitle(context(), { kind: "artist", id })).errors).toEqual([refused]);
    const defaults = { ...noMediaDefaults, artist: { qualityProfile: "Any" } };
    const added = await addTitle({ ...context(), defaults }, { kind: "artist", id, albums: "all" });
    expect(added).toMatchObject({ outcome: "added", errors: [] });
    expect(await fixTitle(context(), { kind: "artist", id })).toMatchObject({
      downloads: [],
      errors: [],
    });
  });
});

describe("media_fix importing an album", () => {
  const blocked = () => queueRow(501, { state: "importBlocked" });
  const sent = (method: string, route: string) =>
    instance.requests.filter((request) => request.method === method && request.route === route);

  let scan: readonly Row[];
  let held: number[];
  beforeEach(() => {
    staged.queue = [blocked()];
    held = [1071, 1072];
    scan = [
      scanRow(1, { context: true }),
      scanRow(2, { context: true }),
      scanRow(3),
      scanRow(4),
      scanRow(5),
    ];
    instance.answerRead("manualimport", (query) => scanOf(scan, query.get("downloadId")));
    instance.answerRead("track", (query) => tracksOf(query, held));
    instance.answerRead("diskspace", () => [
      { path: "/media/example", freeSpace: 1e12, totalSpace: 2e12 },
    ]);
    instance.answerReprocess((rows) => redecide(scan, rows));
  });

  it("excludes an album monitoring change while a fix is importing it", async () => {
    const { media, set } = await libraryChanges();
    let checked = false;
    instance.onRequest(async ({ route }) => {
      if (route !== "diskspace") return;
      instance.onRequest(undefined);
      const result = await set(false, albumId);
      expect(result.applications[0]?.items?.[0]?.error?.code).toBe("conflict");
      checked = true;
    });
    expect(outcomes(await fixTitle(media, { kind: "artist", id: artistMbid }))).toEqual([
      { action: "import_started" },
    ]);
    expect(checked).toBe(true);
    expect(writes()).toEqual(["POST command"]);
    const id = Number(claims.pending()[0]?.[1].commandId);
    instance.replaceCommands([{ id, name: "ManualImport", status: "completed" }]);
    expect((await set(false, albumId)).status).toBe("ok");
    expect(writes()).toEqual(["POST command", "PUT album/monitor"]);
    expect(claims.size).toBe(0);
  });

  it("imports once across artist and album calls with a monitored album under an unmonitored artist", async () => {
    const artist = instance.artists().find(({ id }) => id === artistId);
    if (!artist) throw new Error("missing recorded artist");
    artist.monitored = false;
    const request = { kind: "artist", id: artistMbid } as const;
    const before = await readStatus(context(), request);
    expect(before).toMatchObject({
      monitored: false,
      missing: 0,
      downloads: [{ kind: "album", id: albumMbid, remedy: "import" }],
    });
    const [first, second] = await Promise.all([fix("artist"), fix("artist")]);
    expect([first, second].map(outcomes)).toContainEqual([{ action: "import_started" }]);
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
    expect((await readStatus(context(), request)).downloads).toMatchObject([
      { state: "importing" },
    ]);
    expect(writes()).toEqual(["POST command"]);
    expect(sent("POST", "command")[0]?.body).toMatchObject({
      name: "ManualImport",
      replaceExistingFiles: false,
    });
  });

  it.each(["artist", "album"] as const)(
    "rechecks album monitoring after the reservation during a %s fix",
    async (kind) => {
      unmonitorUnderClaim();
      expect(outcomes(await fix(kind))).toEqual([
        { action: "none", reason: downloadReasons.albumUnavailable },
      ]);
      expect(writes()).toEqual([]);
      expect(claims.size).toBe(0);
    },
  );

  it.each([
    ["C:/downloads/Track One.flac", "C:/downloads/TRACKO~1.FLA"],
    ["//example/share/song.flac", "//example/share/song.flac."],
    ["/downloads/song.flac", "/downloads/next.flac "],
    ["/downloads/song.flac", "/downloads/song.flac "],
  ])("explains unsafe album paths in both status and fix (%s, %s)", async (first, second) => {
    scan = [
      { ...scanRow(3), path: first },
      { ...scanRow(4), path: second },
    ];
    const status = await readStatus(context(), { kind: "album", id: albumMbid });
    const result = await fix();
    expect(status.downloads).toMatchObject([
      {
        remedy: "none",
        reason: "Its files' paths are ambiguous, so a person has to import them.",
      },
    ]);
    expect(outcomes(result)).toEqual([{ action: "none", reason: status.downloads?.[0]?.reason }]);
    expect(JSON.stringify([status, result])).not.toMatch(/song\.flac|downloads\/|TRACKO~1/i);
    expect(sent("POST", "manualimport")).toHaveLength(0);
    expect(sent("POST", "command")).toHaveLength(0);
  });

  it.each([
    ["replacement", "downloadFailed", "DELETE", "queue/501"],
    ["import", "importBlocked", "POST", "command"],
  ])(
    "advises no retry of the %s the metadata service's failure answered",
    async (_, state, method, route) => {
      staged.queue = [queueRow(501, { state })];
      instance.fail({
        method,
        route,
        status: 503,
        body: { message: "LidarrAPI down" },
        times: 1,
      });
      expect((await fix()).errors).toEqual([
        {
          code: "metadata_unavailable",
          message: "the metadata source of albums is failing",
          recoverable: false,
          remediation: unansweredChange,
        },
      ]);
      expect(sent(method, route)).toHaveLength(1);
    },
  );

  it("gives an import blocked by an unanswered album removal the advice for a restart", async () => {
    instance.fail({ method: "DELETE", route: "trackfile/bulk", status: 502, body: {}, times: 1 });
    await removeTitle(context(), { kind: "album", id: albumMbid, deleteFiles: true });
    expect(deletionsSent()).toEqual(["trackfile/bulk"]);

    const result = await fix();

    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.albumBeingFixed }]);
    expect(result.errors).toEqual([
      {
        code: "conflict",
        message: "An unanswered album removal may still delete files.",
        recoverable: false,
        remediation: unansweredChange,
      },
    ]);
    expect(sent("POST", "command")).toEqual([]);
  });

  it("gives one advice for the unanswered imports of two albums and what they block", async () => {
    const releases = (instance.albums().find((row) => row.id === 65)?.releases ?? []) as Row[];
    const release = Number(releases.find((row) => row.monitored)?.id);
    const download = "example-download-2";
    staged.queue.push(
      queueRow(502, { album: 65, download, state: "importBlocked" }),
      queueRow(503, { download: "example-download-3" }),
    );
    const second = [3, 4, 5].map((track) => ({
      ...scanRow(track, { album: 65, release }),
      path: `/media/example/${download}/example-${String(track)}.flac`,
    }));
    instance.answerRead("manualimport", (query) => {
      const id = query.get("downloadId");
      return scanOf(id === download ? second : scan, id);
    });
    instance.answerRead("track", (query) =>
      tracksOf(query, held).map((row) => ({
        ...row,
        albumId: Number(query.get("albumReleaseId")) === release ? 65 : albumId,
      })),
    );
    instance.answerReprocess((rows) => redecide([...scan, ...second], rows));
    instance.fail({ method: "POST", route: "command", status: 502, body: {}, times: 2 });

    const result = await fix("artist");

    expect(outcomes(result)).toEqual([
      { action: "none", reason: fixReasons.importUncertain },
      { action: "none", reason: fixReasons.importUncertain },
      { action: "none", reason: downloadReasons.sourceInUse },
    ]);
    const message = "the source of artists answered in a way this server cannot use";
    const advice = { recoverable: false, remediation: unansweredChange };
    expect(result.errors).toEqual([
      { ...unusableAnswer, message, ...advice },
      {
        code: "conflict",
        message:
          "An unanswered album import holds its files and blocks replacements, destructive queue deletions, all artist removals, removal of this album and removal of other albums with their files.",
        ...advice,
      },
    ]);
    const files = (body: unknown) => (body as { files: Row[] }).files;
    expect(sent("POST", "command").map(({ body }) => files(body)[0]?.albumId)).toEqual([
      albumId,
      65,
    ]);
    expect(sent("DELETE", "queue/503")).toEqual([]);
    expect(claims.pending()).toHaveLength(2);
  });

  it.each(["\\\\example\\share\\", "/downloads/Artist: Deluxe/"])(
    "imports distinct sources under %s",
    async (folder) => {
      scan = [
        { ...scanRow(3), path: `${folder}03.flac` },
        { ...scanRow(4), path: `${folder}04.flac` },
      ];
      expect(outcomes(await fix())).toEqual([{ action: "import_started" }]);
      expect(sent("POST", "command")).toHaveLength(1);
    },
  );

  it("confirms imports and replacements from one overview snapshot without acting", async () => {
    staged.queue.push(queueRow(502, { download: "second" }));
    const result = await overview();
    expect(result.kinds).toEqual(["artist", "album"]);
    expect(result.downloads).toMatchObject([
      { kind: "album", id: albumMbid, remedy: "import" },
      { kind: "album", id: albumMbid, remedy: "replace" },
    ]);
    expect(sent("GET", "queue")).toHaveLength(1);
    expect(sent("POST", "manualimport")).toHaveLength(1);
    expect(writes()).toEqual([]);
    staged.total = () => defaultScanLimit + 1;
    const incomplete = await overview();
    expect(incomplete.downloads).toMatchObject([
      { remedy: "none", reason: downloadReasons.extentUnread },
      { remedy: "none", reason: downloadReasons.extentUnread },
    ]);
    expect(sent("GET", "queue")).toHaveLength(2);
    expect(sent("POST", "manualimport")).toHaveLength(1);
  });

  it.each(["downloadFailed", "importBlocked"])(
    "checks the exact download id for a %s remedy in the overview",
    async (state) => {
      staged.queue = [queueRow(501, { state })];
      staged.snapshot = () => [queueRow(501, { state, download: " example-download-1 " })];
      expect((await overview()).downloads).toMatchObject([
        { remedy: "none", reason: downloadReasons.extentUnread },
      ]);
      expect(sent("GET", "manualimport")).toHaveLength(0);
      expect(writes()).toEqual([]);
    },
  );

  it("rechecks an overview remedy when an earlier candidate outlives a hold", async () => {
    staged.queue = [queueRow(502, { download: "other" })];
    instance.fail({ method: "DELETE", route: "queue/502", status: 504, body: {} });
    await fix();
    staged.queue.unshift(queueRow(501));
    let reads = 0;
    instance.onRequest(({ route }) => {
      if (route !== "queue/details" || reads++ !== 0) return;
      for (const [key, hold] of claims.pending()) claims.releasePending(key, hold);
      staged.queue.pop();
    });
    const result = await overview();
    expect(result.downloads).toMatchObject([
      { remedy: "replace" },
      { remedy: "none", reason: downloadReasons.extentUnread },
    ]);
    expect(reads).toBe(2);
  });

  it("does not replace a download that acquired another album since the snapshot", async () => {
    staged.queue = [queueRow(501), queueRow(502, { album: 65 })];
    staged.snapshot = () => [queueRow(501)];
    expect((await overview()).downloads).toMatchObject([{ remedy: "none" }]);
  });

  it("reports held imports and the replacements they exclude in the overview", async () => {
    expect(outcomes(await fix())).toEqual([{ action: "import_started" }]);
    staged.queue.push(queueRow(502, { download: "other" }));
    expect((await overview()).downloads).toMatchObject([
      { state: "stuck", remedy: "none", reason: downloadReasons.sourceInUse },
      { state: "importing" },
    ]);
    expect(writes()).toEqual(["POST command"]);
  });

  it("warns about omitted holds without reading their files or scoped rows", async () => {
    staged.queue = [queueRow(502, { download: "other" })];
    instance.fail({ method: "DELETE", route: "queue/502", status: 504, body: {} });
    await fix();
    staged.queue.unshift(
      ...Array.from({ length: 10 }, (_, i) =>
        queueRow(600 + i, { download: `failed-${i}`, state: "importFailed" }),
      ),
    );
    const before = sent("GET", "queue/details").length;
    const result = await overview();
    expect(result.downloads_total).toBe(11);
    expect(result.downloads).toHaveLength(10);
    expect(result.warnings.join(" ")).toContain("restart");
    expect(sent("GET", "queue/details")).toHaveLength(before);
    expect(sent("GET", "manualimport")).toHaveLength(0);
  });

  it("warns about unanswered replacements and the imports they exclude in the overview", async () => {
    staged.queue = [queueRow(502, { download: "other" })];
    instance.fail({ method: "DELETE", route: "queue/502", status: 504, body: {} });
    await fix();
    staged.queue.push(blocked());
    const result = await overview();
    expect(result.downloads).toMatchObject([
      { state: "stuck", remedy: "none", reason: downloadReasons.alreadyFixing },
      { state: "stuck", remedy: "none", reason: downloadReasons.sourceInUse },
    ]);
    expect(result.warnings.join(" ")).toContain("restart");
    expect(sent("GET", "manualimport")).toHaveLength(0);
  });

  it("reports an import without starting it, then reports the import a fix started", async () => {
    const request = { kind: "album", id: albumMbid } as const;
    const status = await readStatus(context(), request);

    expect(status.errors).toEqual([]);
    expect(status.downloads).toEqual([
      expect.objectContaining({
        state: "stuck",
        remedy: "import",
        reason: downloadReasons.importable,
      }),
    ]);
    expect(sent("GET", "queue")).toHaveLength(1);
    expect(sent("POST", "manualimport")).toHaveLength(1);
    expect(sent("POST", "command")).toEqual([]);
    expect(writes()).toEqual([]);
    expect(claims.size).toBe(0);

    expect(outcomes(await fix())).toEqual([{ action: "import_started" }]);
    expect(sent("GET", "queue")).toHaveLength(3);
    const pending = await readStatus(context(), request);
    expect(pending.downloads).toEqual([expect.objectContaining({ state: "importing" })]);
    expect(pending.downloads?.[0]).not.toHaveProperty("remedy");
    expect(writes()).toEqual(["POST command"]);
  });

  it.each([null, "changed-download"])(
    "reports a pending import by its retained entry after its download id becomes %s",
    async (downloadId) => {
      expect(outcomes(await fix())).toEqual([{ action: "import_started" }]);
      staged.queue = [{ ...blocked(), downloadId }];
      const pending = await readStatus(context(), { kind: "album", id: albumMbid });
      expect(pending.downloads).toEqual([expect.objectContaining({ state: "importing" })]);
      expect(pending.downloads?.[0]).not.toHaveProperty("remedy");
      expect(outcomes(await fix())).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
      expect(writes()).toEqual(["POST command"]);
    },
  );

  it("recognizes a pending import on a later row of a regrouped download", async () => {
    expect(outcomes(await fix())).toEqual([{ action: "import_started" }]);
    staged.queue = [
      queueRow(502, { download: "changed-download" }),
      { ...blocked(), downloadId: "changed-download" },
    ];

    const pending = await readStatus(context(), { kind: "album", id: albumMbid });
    expect(pending.downloads).toEqual([expect.objectContaining({ state: "importing" })]);
    expect(writes()).toEqual(["POST command"]);
  });

  it("checks an import against the same complete queue as a replacement", async () => {
    staged.queue.push(queueRow(502, { download: "example-download-2" }));
    staged.snapshot = () => [
      ...staged.queue,
      queueRow(503, { download: "example-download-3", state: "importing" }),
    ];
    const status = await readStatus(context(), { kind: "album", id: albumMbid });

    expect(status.downloads).toEqual([
      expect.objectContaining({ remedy: "none", reason: downloadReasons.albumImporting }),
      expect.objectContaining({ remedy: "replace", reason: downloadReasons.failed }),
    ]);
    expect(sent("GET", "queue")).toHaveLength(1);
    expect(sent("GET", "manualimport")).toEqual([]);
    expect(writes()).toEqual([]);
    expect(claims.size).toBe(0);
  });

  it.each(["album", "artist"] as const)(
    "imports only missing tracks 3 to 5 for the %s, preserving existing tracks 1 and 2 throughout",
    async (kind) => {
      const result = await fix(kind);

      expect(outcomes(result)).toEqual([{ action: "import_started" }]);
      const scans = sent("GET", "manualimport");
      const reprocesses = sent("POST", "manualimport");
      const [command] = sent("POST", "command");
      expect(scans).toHaveLength(3);
      expect(sent("GET", "queue")).toHaveLength(2);
      expect(instance.requests.slice(-3).map(({ method, route }) => `${method} ${route}`)).toEqual([
        "GET queue",
        "POST manualimport",
        "POST command",
      ]);
      expect(reprocesses).toHaveLength(2);
      expect(reprocesses[0]?.body).toEqual(reprocesses[1]?.body);
      expect((reprocesses[1]?.body as Row[]).map((row) => row.trackIds)).toEqual([
        [1073],
        [1074],
        [1075],
      ]);
      expect(
        instance.requests.some((request) =>
          JSON.stringify(request).includes('"disableReleaseSwitching":true'),
        ),
      ).toBe(false);
      for (const scan of scans) {
        expect(scan.query.disableReleaseSwitching).not.toBe("true");
        expect(scan.query.replaceExistingFiles).toBe("false");
      }
      for (const element of reprocesses.flatMap((request) => request.body as Row[])) {
        expect(element).toMatchObject({
          replaceExistingFiles: false,
          disableReleaseSwitching: false,
        });
      }
      expect(command?.body).toMatchObject({ name: "ManualImport", replaceExistingFiles: false });
      expect((command?.body as Row).files).toEqual(reprocesses[1]?.body);
    },
  );

  it.each([
    [
      "changes a file's release",
      (rows: readonly Row[]) => rows.map((row) => ({ ...row, albumReleaseId: other })),
      "mappingChanged",
    ],
    [
      "changes a file's track",
      (rows: readonly Row[]) =>
        rows.map((row, index) => (index === 1 ? { ...row, tracks: [{ id: 1077 }] } : row)),
      "mappingChanged",
    ],
    ["omits a file", (rows: readonly Row[]) => rows.slice(1), "changed"],
    [
      "leaves out a file's rejections",
      (rows: readonly Row[]) => rows.map((row) => ({ ...row, rejections: undefined })),
      "refused",
    ],
    [
      "answers a file's rejections with null",
      (rows: readonly Row[]) => rows.map((row) => ({ ...row, rejections: null })),
      "refused",
    ],
    ["adds a file", (rows: readonly Row[]) => [...rows, scanRow(6)], "changed"],
  ] as const)(
    "imports nothing when the reprocess before the command %s",
    async (_case, change, reason) => {
      // The reprocess that confirms the remedy answers as sent; the one the
      // sender makes immediately before the command does not.
      instance.answerReprocess((rows) => {
        const decided = redecide(scan, rows);
        return sent("POST", "manualimport").length % 2 === 0 ? change(decided) : decided;
      });
      for (const kind of ["album", "artist"] as const) {
        const result = await fix(kind);
        expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons[reason] }]);
        expect(sent("POST", "command")).toEqual([]);
      }
      expect(sent("POST", "manualimport")).toHaveLength(4);
    },
  );

  it.each([
    ["a mapped track already has a file", [scanRow(1)], "trackHasFile"],
    ["a track is missing from the release", [scanRow(11)], "tracksUnknown"],
    ["the release is not selected", [scanRow(3, { release: other })], "otherRelease"],
    ["another album is named", [scanRow(3), scanRow(4, { album: 65 })], "otherTitle"],
    ["a file has no path", [{ ...scanRow(3), path: null }], "unidentifiedFiles"],
    ["a file has no size", [{ ...scanRow(3), size: null }], "unverifiedSpace"],
    ["the scan is too large", Array.from({ length: 51 }, (_, i) => scanRow(i + 1)), "tooManyFiles"],
    [
      "a file is rejected",
      [{ ...scanRow(3), rejections: [{ reason: "Rejected", type: "permanent" }] }],
      "refused",
    ],
    ["a file's rejections are missing", [{ ...scanRow(3), rejections: undefined }], "refused"],
    ["a file's rejections are null", [{ ...scanRow(3), rejections: null }], "refused"],
  ] as const)("imports nothing when %s", async (_case, rows, reason) => {
    scan = rows;
    for (const kind of ["album", "artist"] as const) {
      expect(outcomes(await fix(kind))).toEqual([
        { action: "none", reason: downloadReasons[reason] },
      ]);
    }
    expect(sent("POST", "command")).toEqual([]);
  });

  it.each([
    [
      "insufficient space for the combined files",
      [{ path: "/media/example", freeSpace: 11999 }],
      "noSpace",
    ],
    ["no confirmed free space", [], "unverifiedSpace"],
    [
      "no free space stated for its own mount",
      [{ path: "/media/example", freeSpace: 1e12 }, { path: "/media/example/example-1" }],
      "unverifiedSpace",
    ],
  ] as const)("refuses an album with %s", async (_case, disks, reason) => {
    instance.answerRead("diskspace", () => disks);
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: downloadReasons[reason] }]);
    expect(sent("POST", "command")).toEqual([]);
  });

  it("does not import an album with too many releases to check", async () => {
    instance.patchAlbum(albumId, {
      releases: Array.from({ length: 26 }, (_, index) => ({
        id: selected + index,
        monitored: index === 0,
      })),
    });
    expect(outcomes(await fix())).toEqual([
      { action: "none", reason: downloadReasons.tooManyReleases },
    ]);
    expect(sent("POST", "command")).toEqual([]);
  });

  it("leaves a download alone while another is importing into the album", async () => {
    staged.queue.push(queueRow(502, { download: "example-download-2", state: "importing" }));
    expect(outcomes(await fix())).toEqual([
      { action: "none", reason: downloadReasons.albumImporting },
    ]);
    expect(sent("POST", "command")).toEqual([]);
  });

  /** Shows an extra row to every read, or only to the final read of the whole queue. */
  const stages = {
    "every read": (extra: Row) => {
      staged.queue.push(extra);
    },
    "the final whole-queue read": (extra: Row) => {
      duringFinalTrackRead(() => {
        staged.snapshot = () => [blocked(), extra];
      });
    },
  } as const;
  const competitor = (fields: Row): Row => ({
    ...queueRow(502, { download: "example-download-2", state: "importing" }),
    trackedDownloadStatus: "ok",
    ...fields,
  });

  describe.each(Object.keys(stages) as (keyof typeof stages)[])(
    "beside another download in %s",
    (stage) => {
      it.each([
        ["album is missing", { albumId: undefined }],
        ["album is null", { albumId: null }],
        ["album and artist are missing", { albumId: undefined, artistId: undefined }],
        ["album is missing and state is null", { albumId: undefined, trackedDownloadState: null }],
        ["state is missing", { trackedDownloadState: undefined }],
        ["state is null", { trackedDownloadState: null }],
        ["state is a word nobody named", { trackedDownloadState: "somethingNew" }],
        ["state is missing and client paused", { trackedDownloadState: null, status: "paused" }],
        [
          "import is pending and its client reports a failure",
          { trackedDownloadState: "importPending", status: "failed" },
        ],
        [
          "import is pending, its client reports a failure, and its tracked status is null",
          {
            trackedDownloadState: "importPending",
            status: "failed",
            trackedDownloadStatus: null,
          },
        ],
        [
          "import is done and its client reports a failure",
          { trackedDownloadState: "imported", status: "failed" },
        ],
        [
          "state is missing and its client is unavailable",
          { trackedDownloadState: null, status: "downloadClientUnavailable" },
        ],
      ])("imports nothing when its %s", async (_case, fields) => {
        stages[stage](competitor(fields));
        expect(outcomes(await fix())).toContainEqual({
          action: "none",
          reason: downloadReasons.albumImporting,
        });
        expect(sent("POST", "command")).toEqual([]);
        expect(claims.size).toBe(0);
      });

      it.each([
        [
          "no album, and is still downloading",
          { albumId: null, trackedDownloadState: "downloading" },
        ],
        ["no album, and another artist", { albumId: null, artistId: 18 }],
        ["another album", { albumId: 65 }],
        [
          "this album, but is only held as a delayed release",
          { status: "delay", downloadId: null, trackedDownloadState: null },
        ],
        [
          "this album, but is only held for an unavailable client",
          {
            status: "downloadClientUnavailable",
            downloadId: null,
            trackedDownloadState: null,
            trackedDownloadStatus: null,
          },
        ],
      ])("still imports when it names %s", async (_case, fields) => {
        stages[stage](competitor(fields));
        expect(outcomes(await fix())?.[0]).toEqual({ action: "import_started" });
      });
    },
  );

  it.each([
    { trackedDownloadState: "downloading", trackedDownloadStatus: 42 },
    { trackedDownloadState: "downloading", status: 42 },
  ])(
    "still imports when a malformed field in the final whole-queue read does not matter (%j)",
    async (fields) => {
      stages["the final whole-queue read"](competitor(fields));
      expect(outcomes(await fix())).toEqual([{ action: "import_started" }]);
    },
  );

  it.each([
    { albumId: "64" },
    { trackedDownloadState: 42 },
    { trackedDownloadState: "importPending", trackedDownloadStatus: 42 },
  ])(
    "imports nothing when the final whole-queue read holds a malformed row (%j)",
    async (fields) => {
      stages["the final whole-queue read"](competitor(fields));
      expect(outcomes(await fix())).toEqual([
        { action: "none", reason: downloadReasons.albumImporting },
      ]);
      expect(sent("POST", "command")).toEqual([]);
    },
  );

  it("refuses to correct a changed scan when a reprocess would accept the old mapping", async () => {
    instance.onRequest(({ route }) => {
      if (route === "diskspace") {
        scan = scan.map((file) => ({ ...file, album: { id: 65 } }));
      }
    });
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: downloadReasons.changed }]);
    expect(sent("POST", "manualimport")).toHaveLength(1);
    expect(sent("POST", "command")).toEqual([]);
  });

  // Stage a change while the sender is walking the album's releases. The
  // earlier confirmation and all three scans have already succeeded.
  function duringFinalTrackRead(change: () => void) {
    instance.onRequest(({ route }) => {
      if (route === "track" && sent("GET", "manualimport").length === 3) {
        change();
      }
    });
  }

  it("withholds the command when the mapping changes during the final track reads", async () => {
    duringFinalTrackRead(() => {
      instance.answerReprocess((rows) =>
        redecide(scan, rows).map((row) => ({ ...row, tracks: [{ id: 1078 }] })),
      );
    });
    expect(outcomes(await fix())).toEqual([
      { action: "none", reason: downloadReasons.mappingChanged },
    ]);
    expect(sent("POST", "command")).toEqual([]);
  });

  it("rechecks the selected release after reading tracks for all releases", async () => {
    duringFinalTrackRead(() => {
      instance.patchAlbum(albumId, {
        releases: [
          { id: selected, monitored: false },
          { id: other, monitored: true },
        ],
      });
    });
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: downloadReasons.changed }]);
    expect(sent("POST", "command")).toEqual([]);
  });

  it.each([
    [
      "a row of another artist sharing the download",
      queueRow(502, { artist: 18, album: 65 }),
      "severalEntries",
    ],
    [
      "another download importing into this album",
      queueRow(502, { download: "example-download-2", state: "importing" }),
      "albumImporting",
    ],
    ["an incomplete snapshot", undefined, "extentUnread"],
  ] as const)(
    "rechecks the whole queue before dispatch and refuses %s",
    async (_case, extra, reason) => {
      duringFinalTrackRead(() => {
        if (extra === undefined) {
          staged.total = () => 5001;
        } else {
          staged.snapshot = () => [blocked(), extra];
        }
      });
      expect(outcomes(await fix())).toEqual([{ action: "none", reason: downloadReasons[reason] }]);
      expect(sent("POST", "command")).toEqual([]);
      expect(claims.size).toBe(0);
    },
  );

  it("refuses to act on a recovered download in the final queue read", async () => {
    duringFinalTrackRead(() => {
      staged.snapshot = () => [queueRow(501, { state: "importing" })];
    });
    expect(outcomes(await fix())).toEqual([
      { action: "none", reason: downloadReasons.stateChanged },
    ]);
    expect(sent("POST", "command")).toEqual([]);
  });

  it("refuses a competing import seen only by the last scan's focused queue read", async () => {
    instance.answerRead("queue/details", () =>
      sent("GET", "queue/details").length === 5
        ? [blocked(), queueRow(502, { download: "example-download-2", state: "importing" })]
        : staged.queue,
    );
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: downloadReasons.changed }]);
    expect(sent("GET", "manualimport")).toHaveLength(2);
    expect(sent("POST", "command")).toEqual([]);
  });

  it("ignores unrelated imports and unrelated malformed states in fresh queue reads", async () => {
    instance.onRequest(({ route }) => {
      if (route === "diskspace") {
        staged.queue.push(
          queueRow(502, { album: 65, download: "example-download-2", state: "importing" }),
        );
        staged.snapshot = () => [
          ...staged.queue,
          {
            ...queueRow(503, { artist: 18, album: 66, download: "example-download-3" }),
            trackedDownloadState: 42,
          },
        ];
      }
    });
    expect(outcomes(await fix())).toEqual([{ action: "import_started" }]);
    expect(writes()).toEqual(["POST command"]);
  });

  it("rechecks tracks just before sending", async () => {
    instance.onRequest(({ route }) => {
      if (route === "diskspace") {
        held.push(1075);
      }
    });
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: downloadReasons.changed }]);
    expect(sent("POST", "command")).toEqual([]);
  });

  it("does not call a size left out before sending a change", async () => {
    instance.onRequest(({ route }) => {
      if (route === "diskspace") {
        scan = scan.map((row) => ({ ...row, size: null }));
      }
    });
    expect(outcomes(await fix())).toEqual([
      { action: "none", reason: downloadReasons.unverifiedSpace },
    ]);
    expect(sent("GET", "manualimport").length).toBeGreaterThan(2);
    expect(sent("POST", "command")).toEqual([]);
  });

  it("does not call a release's selection left out before sending a change", async () => {
    duringFinalTrackRead(() => {
      instance.patchAlbum(albumId, {
        releases: [{ id: selected, monitored: true }, { id: other }],
      });
    });
    expect(outcomes(await fix())).toEqual([
      { action: "none", reason: downloadReasons.tracksUnknown },
    ]);
    expect(sent("POST", "command")).toEqual([]);
  });

  it.each([
    ["a file of another album", scanRow(6, { album: 65 })],
    ["a file of no album", scanRow(6, { album: null })],
    ["a pathless file of another album", { ...scanRow(6, { album: 65 }), path: null }],
    ["a pathless file of no album", { ...scanRow(6, { album: null }), path: null }],
  ] as const)("refuses a download which gains %s before sending", async (_case, extra) => {
    instance.onRequest(({ route }) => {
      if (route === "diskspace") {
        scan = [...scan, extra];
      }
    });
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: downloadReasons.changed }]);
    expect(sent("POST", "command")).toEqual([]);
  });

  it.each([
    ["album", { albumId: 65 }, 3],
    ["tracked state", { trackedDownloadState: "importing" }, 4],
    ["status", { status: "downloading" }, 5],
    ["tracked status", { trackedDownloadStatus: "ok" }, 5],
    ["download", { downloadId: "example-download-2" }, 4],
    ["download spelling", { downloadId: "example-download-1 " }, 5],
    ["artist", { artistId: undefined }, 5],
  ] as const)("refuses a change of %s at the scan's queue read", async (_case, fields, ordinal) => {
    instance.answerRead("queue/details", () =>
      sent("GET", "queue/details").length >= ordinal ? [{ ...blocked(), ...fields }] : staged.queue,
    );
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: downloadReasons.changed }]);
    expect(sent("GET", "manualimport")).toHaveLength(ordinal - 3);
    expect(sent("POST", "command")).toEqual([]);
  });

  it("reports a failed final reprocess without leaking details or holding the claim", async () => {
    instance.onRequest(({ method, route }) => {
      if (route === "manualimport" && method === "POST" && sent(method, route).length === 2) {
        instance.fail({
          method,
          route,
          status: 500,
          body: { message: `/media/example/example-download-1 ${instance.apiKey}` },
          times: 1,
        });
      }
    });
    const result = await fix();
    expect(outcomes(result)).toEqual([{ action: "none", reason: fixReasons.requestFailed }]);
    expect(result.errors).toHaveLength(1);
    for (const term of ["/media/example", "example-download", instance.apiKey]) {
      expect(JSON.stringify(result)).not.toContain(term);
    }
    expect(sent("POST", "command")).toEqual([]);
    expect(outcomes(await fix())).toEqual([{ action: "import_started" }]);
  });

  it("starts only one import across concurrent and repeated calls", async () => {
    const both = await Promise.all([fix(), fix()]);
    expect(both.map(outcomes)).toEqual(
      expect.arrayContaining([
        [{ action: "import_started" }],
        [{ action: "none", reason: fixReasons.alreadyFixing }],
      ]),
    );
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
    expect(writes()).toEqual(["POST command"]);
  });

  it("backs off only the missing import command and releases it on a later matching read", async () => {
    const status = () => readStatus(context(), { kind: "album", id: albumMbid });
    instance.fail({ method: "POST", route: "command", status: 201, body: { id: 78 }, times: 1 });
    expect(outcomes(await fix())).toEqual([{ action: "import_started" }]);
    clock.advance(uncertainHoldMs);
    instance.replaceCommands([]);
    const missing = await status();
    expect(missing.downloads).toEqual([expect.objectContaining({ state: "importing" })]);
    expect(missing.warnings.join(" ")).toMatch(/missing.*restart/i);
    staged.queue = [queueRow(502, { download: "example-download-2" })];
    const replacement = await fix();
    expect(outcomes(replacement)).toEqual([
      { action: "none", reason: downloadReasons.sourceInUse },
    ]);
    expect(replacement.errors[0]).toMatchObject({
      code: "conflict",
      recoverable: true,
      remediation: expect.stringMatching(/missing.*all imports.*restart/i),
    });
    expect(sent("DELETE", "queue/502")).toHaveLength(0);
    staged.queue = [blocked()];

    // A second import should still be refreshed while the first returns 404.
    const sibling = "lidarr\u0000id:sibling";
    claims.tryClaim(sibling);
    claims.markPending(sibling, {
      action: "import",
      application: "lidarr",
      kind: "album",
      commandId: "79",
      attemptedAt: clock.now(),
      mediaId: 65,
      unitIds: [],
    });
    instance.replaceCommands([{ id: 79, status: "completed", name: "ManualImport" }]);
    clock.set(clock.now() + 3_600_000);
    clock.advance(59_999);
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
    expect(claims.pendingOf(sibling)).toBeUndefined();
    expect(sent("GET", "command/78")).toHaveLength(1);

    clock.set(clock.now() - 7_200_000);
    clock.advance(1);
    await Promise.all([status(), status()]);
    expect(sent("GET", "command/78")).toHaveLength(2);
    instance.replaceCommands([{ id: 78, status: "completed", name: "ManualImport" }]);
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
    expect(sent("POST", "command")).toHaveLength(1);
    expect(sent("GET", "command/78")).toHaveLength(2);
    clock.advance(60_000);
    await status();
    expect(sent("GET", "command/78")).toHaveLength(3);
    expect(claims.size).toBe(0);
  });

  it.each([
    { status: 200, body: { id: 79, status: "completed", name: "ManualImport" } },
    {
      status: 200,
      body: { id: 78, status: "completed", name: "ManualImport", body: { name: "RefreshArtist" } },
    },
  ])("holds a known import across an inconclusive command read (%j)", async (response) => {
    instance.fail({ method: "POST", route: "command", status: 201, body: { id: 78 }, times: 1 });
    expect(outcomes(await fix())).toEqual([{ action: "import_started" }]);
    clock.advance(uncertainHoldMs);
    instance.fail({ method: "GET", route: "command/78", ...response, times: 2 });
    const pending = await readStatus(context(), { kind: "album", id: albumMbid });
    expect(pending.downloads).toEqual([expect.objectContaining({ state: "importing" })]);
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
    expect(sent("GET", "command/78")).toHaveLength(2);
    expect(sent("POST", "command")).toHaveLength(1);

    instance.replaceCommands([{ id: 78, status: "completed", commandName: "Manual Import" }]);
    await readStatus(context(), { kind: "album", id: albumMbid });
    expect(claims.size).toBe(0);
  });

  it("never unlocks replacement after a proxy returns 500 for an in-flight import", async () => {
    instance.fail({ method: "POST", route: "command", status: 500, body: {}, times: 1 });
    await fix();
    staged.queue = [queueRow(502, { download: "example-download-2" })];
    instance.replaceCommands([]);
    clock.advance(uncertainHoldMs);
    const retry = await fix();
    expect(retry.errors[0]?.remediation).toContain("restart");
    expect(sent("GET", "command")).toHaveLength(0);
    expect(sent("DELETE", "queue/502")).toHaveLength(0);
    expect(claims.size).toBe(1);
  });

  it("excludes a long final validation from the uncertainty window", async () => {
    instance.answerReprocess((rows) => {
      if (sent("POST", "manualimport").length === 2) {
        clock.advance(uncertainCommandWindowMs);
      }
      return redecide(scan, rows);
    });
    instance.fail({
      method: "POST",
      route: "command",
      status: 201,
      body: Buffer.from("{"),
      times: 1,
    });
    instance.replaceCommands([]);
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: fixReasons.importUncertain }]);
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
    expect(sent("GET", "command")).toHaveLength(0);
    expect(sent("POST", "command")).toHaveLength(1);
    clock.advance(uncertainCommandWindowMs);
    expect(outcomes(await fix())).toEqual([{ action: "import_started" }]);
  });

  it("keeps the album when a POST times out before the command becomes visible", async () => {
    const current = context();
    const client = current.registry.adapter("lidarr")?.client;
    if (!client) throw new Error("missing album source");
    const post = client.post;
    client.post = async (path, body, query) => {
      if (path !== "command") return post(path, body, query);
      const timeoutMs = uncertainCommandWindowMs + 1;
      clock.advance(timeoutMs);
      throw new UpstreamError("timeout", { application: "lidarr", operation: path, timeoutMs });
    };
    instance.replaceCommands([]);
    const result = await fixTitle(current, { kind: "album", id: albumMbid });
    expect(outcomes(result)).toEqual([{ action: "none", reason: fixReasons.importUncertain }]);
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
    clock.advance(uncertainHoldMs);
    await readStatus(context(), { kind: "album", id: albumMbid });
    instance.replaceCommands([{ id: 77, name: "ManualImport", status: "queued" }]);
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
    expect(sent("POST", "command")).toHaveLength(0);
    expect(result.errors[0]).toMatchObject({ code: "timeout", recoverable: false });
    expect(result.errors[0]?.remediation).toContain("restart");
  });

  it.each(["disconnect", 500, 501, 502, 503, 504, 524, 599] as const)(
    "keeps the album for this process after %s even with an empty command list",
    async (status) => {
      if (status === "disconnect") instance.loseWriteAnswers(true);
      else instance.fail({ method: "POST", route: "command", status, body: {}, times: 1 });
      const result = await fix();
      expect(outcomes(result)).toEqual([{ action: "none", reason: fixReasons.importUncertain }]);
      expect(result.errors[0]?.recoverable).toBe(false);
      expect(result.errors[0]?.remediation).toContain("restart");
      instance.loseWriteAnswers(false);
      instance.replaceCommands([]);
      clock.advance(uncertainHoldMs);
      expect(outcomes(await fix())).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
      expect(sent("POST", "command")).toHaveLength(1);
      expect(sent("GET", "command")).toHaveLength(0);
    },
  );

  it("measures the reply window independently of wall-clock changes", async () => {
    instance.fail({
      method: "POST",
      route: "command",
      status: 201,
      body: Buffer.from("{"),
      times: 1,
    });
    instance.replaceCommands([]);
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: fixReasons.importUncertain }]);

    const start = clock.now();
    clock.set(start + uncertainHoldMs);
    clock.advance(uncertainCommandWindowMs - 1);
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
    expect(sent("GET", "command")).toHaveLength(0);
    clock.set(start - uncertainHoldMs);
    clock.advance(1);
    expect(outcomes(await fix())).toEqual([{ action: "import_started" }]);
    expect(sent("GET", "command")).toHaveLength(1);
  });

  it("waits two minutes from a slow command reply before considering an empty list", async () => {
    instance.onRequest(({ route, method }) => {
      if (method === "POST" && route === "command") clock.advance(uncertainCommandWindowMs);
    });
    instance.fail({
      method: "POST",
      route: "command",
      status: 201,
      body: Buffer.from("{"),
      times: 1,
    });
    instance.replaceCommands([]);
    const lost = await fix();
    expect(outcomes(lost)).toEqual([{ action: "none", reason: fixReasons.importUncertain }]);
    expect(lost.errors).toEqual([unusableAnswer]);
    expect(sent("POST", "command")).toHaveLength(1);
    clock.advance(uncertainCommandWindowMs - 1);
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
    expect(sent("GET", "command")).toHaveLength(0);
    clock.advance(1);
    expect(outcomes(await fix())).toEqual([{ action: "import_started" }]);
  });

  it.each([
    { id: 0 },
    { id: -1 },
    { id: 78, name: "RefreshArtist" },
    { id: 78, name: "ManualImport", commandName: "Refresh Artist" },
    { id: 78, commandName: "Manual Import", body: { name: "RefreshArtist" } },
    { id: 78, body: { name: 42 } },
  ])("treats an invalid import acknowledgement as an unknown command (%j)", async (body) => {
    instance.fail({ method: "POST", route: "command", status: 201, body, times: 1 });
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: fixReasons.importUncertain }]);
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
    expect(sent("GET", `command/${body.id}`)).toHaveLength(0);
    expect(sent("POST", "command")).toHaveLength(1);
    instance.replaceCommands([]);
    clock.advance(uncertainCommandWindowMs);
    await readStatus(context(), { kind: "album", id: albumMbid });
    expect(claims.size).toBe(0);
  });

  it.each(["queue disappeared", "files appeared"])(
    "requires a complete terminal command list even when %s",
    async (change) => {
      instance.fail({
        method: "POST",
        route: "command",
        status: 201,
        body: Buffer.from("{"),
        times: 1,
      });
      expect(outcomes(await fix())).toEqual([
        { action: "none", reason: fixReasons.importUncertain },
      ]);
      if (change === "files appeared") held.push(1073, 1074, 1075);
      else staged.queue = [];
      await readStatus(context(), { kind: "album", id: albumMbid });
      expect(claims.size).toBe(1);
      clock.advance(uncertainHoldMs);
      const done = { id: 77, name: "ManualImport", status: "completed" };
      instance.fail({ method: "GET", route: "command", status: 500, body: {}, times: 1 });
      for (const commands of [
        [],
        [{ ...done, status: "started" }],
        [done, { id: 78, status: "queued", commandName: "Manual Import" }],
        [{ id: 77, name: "RefreshArtist", status: "started" }],
        [{ id: 77, status: "unknown" }],
        [{ id: 77 }],
        [{ ...done, id: 0 }],
        [{ ...done, id: "77" }],
        [done, done],
        Array.from({ length: defaultScanLimit + 1 }, (_, i) => ({ ...done, id: i + 1 })),
      ]) {
        instance.replaceCommands(commands);
        await readStatus(context(), { kind: "album", id: albumMbid });
        expect(claims.size).toBe(1);
      }
      instance.replaceCommands([
        done,
        { id: 78, status: "canceled" },
        { id: 79, status: "cancelled" },
      ]);
      await readStatus(context(), { kind: "album", id: albumMbid });
      expect(claims.size).toBe(0);
    },
  );

  it("shares a command list only across albums ready for it when the refresh began", async () => {
    for (const id of [61, 62, 63, 64, 65]) {
      if (id === 65) clock.advance(uncertainCommandWindowMs);
      const key = `lidarr\u0000id:${id}`;
      claims.tryClaim(key);
      claims.markPending(key, {
        application: "lidarr",
        action: "import",
        mediaId: id,
        kind: "album",
        unitIds: [],
        attemptedAt: clock.now(),
        albumReplyAt: clock.elapsedMs(),
      });
    }
    // The last request crosses its window while the first batch reads.
    instance.onRequest(({ route }) => {
      if (route === "command") clock.advance(uncertainCommandWindowMs);
    });
    instance.replaceCommands([]);
    await readStatus(context(), { kind: "album", id: albumMbid });
    expect(claims.size).toBe(1);
    expect(sent("GET", "command")).toHaveLength(1);
    await readStatus(context(), { kind: "album", id: albumMbid });
    expect(claims.size).toBe(0);
    expect(sent("GET", "command")).toHaveLength(2);
  });

  it("keeps a lost import while its queue entry is listed without an id", async () => {
    instance.loseWriteAnswers(true);
    expect(outcomes(await fix())).toEqual([{ action: "none", reason: fixReasons.importUncertain }]);
    staged.queue = [{ ...blocked(), downloadId: null }];
    const pending = await readStatus(context(), { kind: "album", id: albumMbid });
    expect(pending.downloads).toEqual([expect.objectContaining({ state: "importing" })]);
    await fix();
    expect(claims.pending()).toHaveLength(1);
  });

  it("refuses a replacement under another download id until the import ends", async () => {
    const failed = {
      ...queueRow(502, { download: "example-download-2" }),
      outputPath: blocked().outputPath,
    };
    staged.queue = [blocked(), failed];
    expect(outcomes(await fix())).toEqual([
      { action: "import_started" },
      { action: "none", reason: downloadReasons.sourceInUse },
    ]);
    staged.queue = [failed];
    const status = await readStatus(context(), { kind: "album", id: albumMbid });
    expect(status.downloads).toMatchObject([
      { remedy: "none", reason: downloadReasons.sourceInUse },
    ]);
    expect(outcomes(await fix())).toEqual([
      { action: "none", reason: downloadReasons.sourceInUse },
    ]);
    expect(sent("DELETE", "queue/502")).toEqual([]);
    const id = Number(claims.pending()[0]?.[1].commandId);
    instance.replaceCommands([{ id, name: "ManualImport", status: "completed" }]);
    expect(outcomes(await fix())).toEqual([{ action: "replaced" }]);
    expect(writes()).toEqual(["POST command", "DELETE queue/502"]);
  });

  it("refuses a media import while another download's replacement is unresolved", async () => {
    const failed = {
      ...queueRow(502, { download: "example-download-2" }),
      outputPath: blocked().outputPath,
    };
    staged.queue = [failed, blocked()];
    instance.fail({ method: "DELETE", route: "queue/502", status: 404, body: {} });
    const result = await fix();
    expect(outcomes(result)).toEqual([
      { action: "none", reason: fixReasons.noLongerQueued },
      { action: "none", reason: downloadReasons.sourceInUse },
    ]);
    expect(result.errors).toEqual([]);
    const status = await readStatus(context(), { kind: "album", id: albumMbid });
    expect(status.downloads?.[1]).toMatchObject({
      remedy: "none",
      reason: downloadReasons.sourceInUse,
    });
    expect(sent("POST", "command")).toHaveLength(0);
    staged.queue = [blocked()];
    expect(outcomes(await fix())).toEqual([{ action: "import_started" }]);
  });

  it.each([
    ["import", 1],
    ["import", 2],
    ["replace", 1],
    ["replace", 2],
  ] as const)(
    "keeps the manual remedy for several entries during an unrelated %s with %i slots",
    async (first, capacity) => {
      claims = createDownloadClaims(capacity);
      staged.queue = [first === "import" ? blocked() : queueRow(501)];
      instance.loseWriteAnswers(true);
      await fix();
      instance.loseWriteAnswers(false);
      const state = first === "import" ? "downloadFailed" : "importBlocked";
      staged.queue = [502, 503].map((id) => queueRow(id, { download: "regrouped", state }));
      const status = await readStatus(context(), { kind: "album", id: albumMbid });
      const result = await fix();
      expect(status.downloads).toMatchObject([
        { remedy: "none", reason: downloadReasons.severalEntries },
      ]);
      expect(status.warnings.join(" ")).not.toContain("restart");
      expect(outcomes(result)).toEqual([
        { action: "none", reason: downloadReasons.severalEntries },
      ]);
      expect(result.errors).toEqual([]);
      expect(result.remaining).toBe(0);
      staged.queue.push(queueRow(501, { download: "regrouped", state }));
      expect(
        (await readStatus(context(), { kind: "album", id: albumMbid })).warnings.join(" "),
      ).toContain("restart");
      expect((await fix()).errors[0]?.remediation).toContain("restart");
      expect(writes()).toHaveLength(1);
    },
  );

  it("preserves a grouped failed import's reason at capacity", async () => {
    claims = createDownloadClaims(1);
    instance.loseWriteAnswers(true);
    await fix();
    instance.loseWriteAnswers(false);
    staged.queue = [502, 503].map((id) =>
      queueRow(id, { download: "regrouped", state: "importFailed" }),
    );
    const status = await readStatus(context(), { kind: "album", id: albumMbid });
    const result = await fix();
    expect(status.downloads).toMatchObject([
      { remedy: "none", reason: downloadReasons.importFailed },
    ]);
    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.importFailed }]);
    expect(status.warnings.join(" ")).not.toContain("restart");
    expect(result.errors).toEqual([]);
    expect(writes()).toHaveLength(1);
  });

  it("reports a later queue read failure alongside a successful import", async () => {
    // A replacement would now be blocked by the earlier import before
    // reading the queue. A failed import still gets its own fresh check.
    staged.queue = [
      blocked(),
      queueRow(502, { download: "example-download-2", state: "importFailed" }),
    ];
    instance.onRequest(({ method, route }) => {
      if (method === "POST" && route === "command") {
        instance.fail({ method: "GET", route: "queue/details", status: 500, body: {} });
      }
    });
    const result = await fix();
    expect(outcomes(result)).toEqual([
      { action: "import_started" },
      { action: "none", reason: fixReasons.requestFailed },
    ]);
    expect(result.errors).toHaveLength(1);
    expect(writes()).toEqual(["POST command"]);
  });
  it.each(["import", "replace"] as const)(
    "explains a lost %s blocking the opposite action after its download disappears",
    async (first) => {
      const failed = queueRow(502, { download: "example-download-2" });
      staged.queue = [first === "import" ? blocked() : failed];
      if (first === "import") instance.loseWriteAnswers(true);
      else instance.fail({ method: "DELETE", route: "queue/502", status: 500, body: {} });
      const initial = await fix();
      expect(initial.errors[0]?.recoverable).toBe(false);
      instance.loseWriteAnswers(false);
      staged.queue = [first === "import" ? failed : blocked()];
      clock.advance(uncertainHoldMs + 1);
      const status = await readStatus(context(), { kind: "album", id: albumMbid });
      expect(status.downloads).toMatchObject([
        { remedy: "none", reason: downloadReasons.sourceInUse },
      ]);
      expect(status.warnings.join(" ")).toContain("restart");
      const retry = await fix();
      expect(outcomes(retry)).toEqual([{ action: "none", reason: downloadReasons.sourceInUse }]);
      expect(retry.errors).toMatchObject([
        { code: "conflict", recoverable: false, remediation: unansweredChange },
      ]);
      expect(retry.errors[0]?.message).toContain(first === "import" ? "import" : "replacement");
      expect(sent("POST", "command")).toHaveLength(first === "import" ? 1 : 0);
      expect(sent("DELETE", "queue/502")).toHaveLength(first === "import" ? 0 : 1);
    },
  );

  it.each([404, 200])(
    "leaves room behind import requests blocked by a temporary replacement (%i)",
    async (status) => {
      const first = queueRow(502, { download: "example-download-2" });
      staged.queue = [first];
      instance.fail({
        method: "DELETE",
        route: "queue/502",
        status,
        body: status === 404 ? {} : Buffer.from("{"),
        times: 1,
      });
      await fix();
      staged.queue = [
        ...Array.from({ length: 10 }, (_, i) =>
          queueRow(600 + i, { download: `blocked-${i}`, state: "importBlocked" }),
        ),
        first,
        queueRow(701, { download: "independent" }),
      ];
      const result = await fix();
      expect(writes()).toEqual(["DELETE queue/701"]);
      expect(result.remaining).toBe(0);
      expect(result.errors).toEqual([]);
    },
  );

  it.each(["lost", "missing"])(
    "reports an album hold beyond the listed downloads (%s)",
    async (reply) => {
      if (reply === "lost") instance.loseWriteAnswers(true);
      await fix();
      instance.loseWriteAnswers(false);
      instance.replaceCommands([]);
      staged.queue = [
        ...Array.from({ length: 10 }, (_, i) =>
          queueRow(600 + i, { download: `blocked-${i}`, state: "importBlocked" }),
        ),
        blocked(),
      ];
      const status = await readStatus(context(), { kind: "album", id: albumMbid });
      expect(status.warnings.join(" ")).toMatch(
        reply === "missing" ? /missing.*restart/i : /restart/i,
      );
      const result = await fix();
      expect(result.errors[0]?.remediation).toContain("restart");
      expect(status.downloads?.map((d) => d.reason)).toEqual(
        outcomes(result)?.map((d) => d.reason),
      );
      expect(result.remaining).toBe(0);
      expect(sent("POST", "command")).toHaveLength(1);
    },
  );

  it("leaves room for an independent replacement behind ten blocked imports", async () => {
    staged.queue = [queueRow(502, { download: "example-download-2" })];
    instance.loseWriteAnswers(true);
    await fix();
    instance.loseWriteAnswers(false);
    staged.queue = [
      ...Array.from({ length: 10 }, (_, i) =>
        queueRow(600 + i, { download: `blocked-${i}`, state: "importBlocked" }),
      ),
      queueRow(701, { download: "independent" }),
    ];
    const result = await fix();
    expect(result.remaining).toBe(0);
    expect(outcomes(result)).toEqual([
      ...Array.from({ length: 9 }, () => ({ action: "none", reason: downloadReasons.sourceInUse })),
      { action: "replaced" },
    ]);
    expect(result.errors[0]?.remediation).toContain("restart");
    expect(writes()).toEqual(["DELETE queue/502", "DELETE queue/701"]);
  });

  it.each([
    ["replacement", 1, "downloadFailed", "fixesUnanswered"],
    ["replacement", 2, "downloadFailed", "tooManyFixes"],
    ["import", 2, "importBlocked", "sourceInUse"],
  ] as const)(
    "says of a full map whether waiting frees a slot for a %s (%i slots)",
    async (_, capacity, state, reason) => {
      claims = createDownloadClaims(capacity);
      staged.queue = [queueRow(502, { download: "example-download-2" })];
      instance.loseWriteAnswers(true);
      await fix();
      instance.loseWriteAnswers(false);
      // With two slots, a call that is still running holds the other one.
      if (capacity === 2) claims.tryClaim("lidarr\u0000id:active");
      staged.queue = [queueRow(503, { download: "example-download-3", state })];

      const read = await readStatus(context(), { kind: "album", id: albumMbid });
      expect(read.downloads).toMatchObject([{ remedy: "none", reason: downloadReasons[reason] }]);
      const result = await fix();
      expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons[reason] }]);
      const message =
        reason === "fixesUnanswered"
          ? "All write slots for this application are held by unresolved requests."
          : "An unanswered replacement or queue deletion holds its download and blocks album imports.";
      expect(result.errors).toEqual(
        reason === "tooManyFixes"
          ? []
          : [{ code: "conflict", message, recoverable: false, remediation: unansweredChange }],
      );
      expect(read.warnings).toEqual(reason === "tooManyFixes" ? [] : [unansweredReplacement]);
      expect(writes()).toEqual(["DELETE queue/502"]);
      claims.release("lidarr\u0000id:active");
      if (reason === "tooManyFixes") {
        expect(outcomes(await fix())).toEqual([{ action: "replaced" }]);
      }
      expect(downloadReasons.fixesUnanswered).toBe(
        "Too many earlier changes went unanswered, so nothing more can be fixed until this server's operator clears them.",
      );
    },
  );

  it("explains the unanswered replacement blocking an import even at capacity", async () => {
    claims = createDownloadClaims(1);
    staged.queue = [queueRow(502, { download: "example-download-2" })];
    instance.loseWriteAnswers(true);
    await fix();
    instance.loseWriteAnswers(false);
    staged.queue = [blocked()];
    const status = await readStatus(context(), { kind: "album", id: albumMbid });
    expect(status.warnings.join(" ")).toContain("restart");
    const result = await fix();
    expect(result.errors[0]?.remediation).toContain("restart");
    expect(writes()).toEqual(["DELETE queue/502"]);
  });

  it("reports a regrouped entry's unanswered replacement even when another entry is importing", async () => {
    staged.queue = [queueRow(502, { download: "example-download-2" })];
    instance.fail({ method: "DELETE", route: "queue/502", status: 502, body: {} });
    await fix();
    // Simulate both kinds of pending claim directly. New calls exclude this overlap.
    const owner = "lidarr\u0000id:other";
    claims.tryClaim(owner);
    claims.tryClaimTargets(owner, ["lidarr\u0000entry:501"]);
    claims.markPending(owner, {
      action: "import",
      application: "lidarr",
      kind: "album",
      commandId: "79",
      attemptedAt: clock.now(),
      mediaId: albumId,
      unitIds: [],
    });
    staged.queue = [blocked(), queueRow(502)];
    const status = await readStatus(context(), { kind: "album", id: albumMbid });
    expect(status.downloads).toMatchObject([{ state: "importing" }]);
    expect(status.warnings.join(" ")).toContain("restart");
  });
});

describe("media_fix for an artist", () => {
  const request = { kind: "artist", id: artistMbid } as const;

  it("keeps a replacement's album out of a concurrent monitoring request", async () => {
    const { media, set } = await libraryChanges();
    let partial: Awaited<ReturnType<typeof set>> | undefined;
    instance.onRequest(async ({ route }) => {
      if (route !== "queue") return;
      instance.onRequest(undefined);
      const result = await set(false, albumId, 65);
      expect(result.applications[0]?.items?.map((item) => item.error?.code)).toEqual([
        "conflict",
        undefined,
      ]);
      partial = result;
    });
    expect(outcomes(await fixTitle(media, request))).toEqual([{ action: "replaced" }]);
    expect(partial?.status).toBe("partial");
    expect(writes()).toEqual(["PUT album/monitor", "DELETE queue/501"]);
    expect(instance.writes[0]?.body).toEqual({ albumIds: [65], monitored: false });
    const replay = await set(false, albumId, 65);
    expect(replay.mutation?.receipt).toEqual(partial?.mutation?.receipt);
    expect(replay.applications[0]?.items?.[0]?.error?.remediation).toMatch(
      /new.*only.*refused.*album/i,
    );
    expect(writes()).toEqual(["PUT album/monitor", "DELETE queue/501"]);
    expect((await set(false, albumId)).status).toBe("ok");
    expect(instance.writes[2]?.body).toEqual({ albumIds: [albumId], monitored: false });
    expect(claims.size).toBe(0);
  });

  it("checks each pending command once at capacity and sends no empty monitoring request", async () => {
    claims = createDownloadClaims(2);
    const { set } = await libraryChanges();
    for (const id of [albumId, 65]) {
      const owner = `lidarr\u0000id:pending-${id}`;
      expect(claims.tryClaim(owner)).toBe("claimed");
      expect(claims.tryClaimTargets(owner, [`lidarr\u0000album:${id}`])).toBe(true);
      claims.markPending(owner, {
        application: "lidarr",
        kind: "album",
        action: "import",
        mediaId: artistId,
        commandId: String(id),
        unitIds: [],
        attemptedAt: clock.now(),
      });
    }
    const commands = (status: string) =>
      [albumId, 65].map((id) => ({ id, name: "ManualImport", status }));
    instance.replaceCommands(commands("started"));
    const blocked = await set(false, albumId, 65);
    expect(blocked.mutation?.receipt?.state).toBe("failed");
    expect(blocked.applications[0]?.items?.map((item) => item.error?.code)).toEqual([
      "conflict",
      "conflict",
    ]);
    expect(
      instance.requests
        .filter(({ route }) => route.startsWith("command/"))
        .map(({ route }) => route)
        .sort(),
    ).toEqual(["command/64", "command/65"]);
    expect(writes()).toEqual([]);
    expect(claims.size).toBe(2);
    instance.replaceCommands(commands("completed"));
    expect((await set(false, albumId, 65)).status).toBe("ok");
    expect(writes()).toEqual(["PUT album/monitor"]);
    expect(instance.writes[0]?.body).toEqual({ albumIds: [albumId, 65], monitored: false });
    expect(claims.size).toBe(0);
  });

  it("keeps recovery advice beside the retry instructions for a partial monitoring change", async () => {
    const { set } = await libraryChanges();
    const owner = "lidarr\u0000id:unknown";
    claims.tryClaim(owner);
    claims.tryClaimTargets(owner, ["lidarr\u0000album:64"]);
    claims.markPending(owner, {
      application: "lidarr",
      kind: "album",
      action: "import",
      mediaId: artistId,
      unitIds: [],
      attemptedAt: clock.now(),
    });
    const partial = await set(false, albumId, 65);
    const failure = partial.applications[0]?.items?.[0]?.error;
    expect(failure?.recoverable).toBe(false);
    expect(failure?.remediation).toMatch(/restart.*new.*only.*refused.*album/i);
    expect(instance.writes[0]?.body).toEqual({ albumIds: [65], monitored: false });
  });

  it.each([
    ["downloadFailed", false],
    ["downloadFailed", true],
    ["importBlocked", false],
    ["importBlocked", true],
  ] as const)(
    "withholds the %s remedy while set_monitoring sets the album to %s",
    async (state, monitored) => {
      instance.patchAlbum(albumId, { monitored: !monitored });
      staged.queue = [queueRow(501, { state })];
      const { media, set } = await libraryChanges();
      let checked = false;
      instance.onRequest(async ({ route }) => {
        if (route !== "album/monitor") return;
        instance.onRequest(undefined);
        const status = await readStatus(media, request);
        expect(status.downloads).toMatchObject([
          {
            remedy: "none",
            reason:
              state === "importBlocked"
                ? downloadReasons.albumBeingFixed
                : downloadReasons.sourceInUse,
          },
        ]);
        expect(outcomes(await fixTitle(media, request))).toEqual([
          { action: "none", reason: status.downloads?.[0]?.reason },
        ]);
        checked = true;
      });
      expect((await set(monitored, albumId)).status).toBe("ok");
      expect(checked).toBe(true);
      expect(claims.size).toBe(0);
      expect(writes()).toEqual(["PUT album/monitor"]);
      expect(instance.requests.some(({ route }) => route === "manualimport")).toBe(false);
    },
  );

  it.each(["artist", "album"] as const)(
    "handles a failed reserved album read for %s only once",
    async (kind) => {
      const selected = { kind, id: kind === "artist" ? artistMbid : albumMbid };
      let reads = 0;
      instance.onRequest(({ route, query }) => {
        if (route !== "album" || query.albumIds !== String(albumId)) return;
        reads++;
        instance.fail({
          method: "GET",
          route: "album",
          status: 500,
          body: { message: `/media/example ${instance.apiKey}` },
          times: 1,
        });
      });
      const status = await readStatus(context(), selected);
      const result = await fix(kind);
      expect(reads).toBe(2);
      expect(outcomes(result)).toEqual([{ action: "none", reason: fixReasons.requestFailed }]);
      expect(result.errors).toHaveLength(1);
      expect(result.warnings).toEqual([]);
      expect(status.warnings).toHaveLength(1);
      if (kind === "artist") {
        expect(status.downloads).toEqual([]);
        expect(result.downloads?.[0]).not.toHaveProperty("title");
      } else {
        expect(status.downloads).toMatchObject([
          { kind, id: albumMbid, remedy: "none", reason: downloadReasons.checkFailed },
        ]);
      }
      expect(JSON.stringify([status, result])).not.toContain(instance.apiKey);
      expect(JSON.stringify([status, result])).not.toContain("/media/example");
      expect(writes()).toEqual([]);
      expect(claims.size).toBe(0);
    },
  );

  it("warns once when only held downloads' labels cannot be read", async () => {
    staged.queue.push(queueRow(502, { download: "second" }));
    claims.tryClaim("deletion");
    claims.tryClaimTargets("deletion", ["lidarr\u0000album:64"]);
    instance.fail({
      method: "GET",
      route: "album",
      status: 500,
      body: { message: instance.apiKey },
    });
    const result = await fix("artist");
    expect(result.downloads).toEqual(
      [0, 1].map(() => ({ action: "none", reason: downloadReasons.sourceInUse })),
    );
    expect(result.errors).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(instance.apiKey);
    expect(writes()).toEqual([]);
  });

  it("omits unverifiable album identities without hiding other downloads or using the artist", async () => {
    instance.patchAlbum(65, { foreignAlbumId: "invalid" });
    staged.queue.push(
      queueRow(502, { album: 65, download: "second" }),
      queueRow(503, { album: 74, download: "third" }),
    );
    const status = await readStatus(context(), request);
    expect(status.downloads).toMatchObject([{ kind: "album", id: albumMbid }]);
    expect(status.warnings).toHaveLength(1);
    expect(status.downloads_total).toBe(3);
    expect((await fix("artist")).downloads?.map((item) => item.action)).toEqual([
      "replaced",
      "none",
      "none",
    ]);
    expect(writes()).toEqual(["DELETE queue/501"]);
  });

  it("respects a pending album replacement", async () => {
    staged.onDelete = () => undefined;
    instance.loseWriteAnswers(true);
    await fix("album");
    instance.loseWriteAnswers(false);
    const result = await fix("artist");
    expect(outcomes(result)).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
    expect(result.errors[0]?.remediation).toContain("restart");
    expect(writes()).toEqual(["DELETE queue/501"]);
    expect(claims.pending()).toHaveLength(1);
  });

  it("releases library targets after a lost replacement without releasing its download", async () => {
    instance.loseWriteAnswers(true);
    expect(outcomes(await fix("artist"))).toEqual([
      { action: "none", reason: fixReasons.replaceUncertain },
    ]);
    expect(claims.targetHeldByOther("deletion", "lidarr\u0000album:64")).toBe(false);
    expect(claims.targetHeldByOther("deletion", "lidarr\u0000folder:17")).toBe(false);
    expect(claims.targetHeldByOther("import", "lidarr\u0000replacements")).toBe(true);
    expect(claims.targetHeldByOther("import", "lidarr\u0000entry:501")).toBe(true);
  });

  describe.each(["artist", "album"] as const)("delete_media for the %s", (kind) => {
    const route = kind === "artist" ? "artist/17" : "album/64";

    it("refuses deletion until the replacement finishes", async () => {
      const { media, remove } = await libraryChanges();
      let checked = false;
      instance.onRequest(async ({ route }) => {
        if (route !== "queue") return;
        instance.onRequest(undefined);
        const result = await remove(kind);
        expect(result.applications[0]?.items?.[0]?.error?.code).toBe("conflict");
        checked = true;
      });
      expect(outcomes(await fixTitle(media, request))).toEqual([{ action: "replaced" }]);
      expect(checked).toBe(true);
      expect(writes()).toEqual(["DELETE queue/501"]);
      expect((await remove(kind)).status).toBe("ok");
      expect(writes()).toEqual(["DELETE queue/501", `DELETE ${route}`]);
      expect(claims.size).toBe(0);
    });

    it("withholds replacement while deleting the record", async () => {
      const { media, remove } = await libraryChanges();
      let checked = false;
      instance.onRequest(async (call) => {
        if (call.method !== "DELETE" || call.route !== route) return;
        instance.onRequest(undefined);
        const status = await readStatus(media, request);
        expect(status.downloads).toMatchObject([
          { remedy: "none", reason: downloadReasons.sourceInUse },
        ]);
        expect(outcomes(await fixTitle(media, request))).toEqual([
          { action: "none", reason: downloadReasons.sourceInUse },
        ]);
        checked = true;
      });
      expect((await remove(kind)).status).toBe("ok");
      expect(checked).toBe(true);
      expect(writes()).toEqual([`DELETE ${route}`]);
      expect(claims.size).toBe(0);
    });
  });

  it("refuses a stale queue row for an album that moved to a different artist", async () => {
    instance.patchAlbum(albumId, { artistId: 7 });
    const status = await readStatus(context(), request);
    expect(status.downloads).toEqual([]);
    expect(status.warnings).toHaveLength(1);
    expect((await fix("artist")).downloads).toEqual([
      { action: "none", reason: downloadReasons.albumUnavailable },
    ]);
    expect(writes()).toEqual([]);
  });

  it("replaces once across artist and album calls", async () => {
    const both = await Promise.all([fix("artist"), fix()]);
    expect(both.map(outcomes)).toContainEqual([{ action: "replaced" }]);
    expect(outcomes(await fix("artist"))).toEqual([]);
    expect(writes()).toEqual(["DELETE queue/501"]);
  });

  it("names the remaining album when a grouped download loses its first row under the claim", async () => {
    instance.patchAlbum(65, { title: "Remaining" });
    staged.queue.push(queueRow(502, { album: 65 }));
    let reads = 0;
    instance.onRequest(({ route }) => {
      if (route === "queue/details" && ++reads === 2) staged.queue.shift();
    });
    const result = await fix("artist");
    expect(result.downloads).toEqual([
      { action: "replaced", title: expect.stringMatching(/ – Remaining$/) },
    ]);
    expect(writes()).toEqual(["DELETE queue/502"]);
  });

  it("refuses reassignment between selection and the claimed read", async () => {
    instance.patchAlbum(65, { title: "Changed" });
    let reads = 0;
    instance.onRequest(({ route }) => {
      if (route === "queue/details" && ++reads === 2) staged.queue = [queueRow(501, { album: 65 })];
    });
    expect((await fix("artist")).downloads).toMatchObject([
      { action: "none", title: expect.stringMatching(/ – Changed$/) },
    ]);
    expect(writes()).toEqual([]);
  });

  it("omits a missing album title and never substitutes the artist", async () => {
    instance.patchAlbum(albumId, { title: null });
    const status = await readStatus(context(), request);
    expect(status.downloads).toMatchObject([{ kind: "album", id: albumMbid, remedy: "replace" }]);
    expect(status.downloads?.[0]).not.toHaveProperty("title");
    const fixed = await fix("artist");
    expect(fixed.downloads).toEqual([{ action: "replaced" }]);
    expect(fixed.title).toBeDefined();
  });

  it("keeps per-album names on partial failure and withholds upstream text and keys", async () => {
    staged.queue.push(queueRow(502, { album: 65, download: "second" }));
    instance.patchAlbum(64, { title: `First ${instance.apiKey}` });
    instance.patchAlbum(65, { title: "Second" });
    instance.fail({
      method: "DELETE",
      route: "queue/502",
      status: 500,
      body: { message: `/media/example ${instance.apiKey}` },
    });
    const result = await fix("artist");
    expect(result.downloads).toMatchObject([
      { action: "replaced", title: expect.stringContaining("First") },
      { action: "none", title: expect.stringMatching(/ – Second$/) },
    ]);
    expect(result.errors).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(instance.apiKey);
    expect(JSON.stringify(result)).not.toContain("/media/example");
    expect(writes()).toEqual(["DELETE queue/501"]);
  });

  it.each([
    ["multiple rows", { album: 65 }, false, downloadReasons.severalEntries],
    ["a hidden artist", { artist: 7, album: 32 }, false, downloadReasons.severalEntries],
    ["an incomplete snapshot", undefined, true, downloadReasons.extentUnread],
  ] as const)(
    "leaves a download with %s alone in both tools",
    async (_case, other, incomplete, reason) => {
      if (other) staged.queue.push(queueRow(502, other));
      if (incomplete) staged.total = () => 5000;
      const status = await readStatus(context(), request);
      const result = await fix("artist");
      expect(status.downloads).toMatchObject([{ remedy: "none", reason }]);
      expect(outcomes(result)).toEqual([{ action: "none", reason: status.downloads?.[0]?.reason }]);
      expect(writes()).toEqual([]);
    },
  );

  it.each(["album", "artist"] as const)(
    "rechecks monitoring before a %s replacement",
    async (kind) => {
      unmonitorUnderClaim();
      expect(outcomes(await fix(kind))).toEqual([
        { action: "none", reason: downloadReasons.albumUnavailable },
      ]);
      expect(writes()).toEqual([]);
      expect(claims.size).toBe(0);
    },
  );
});
