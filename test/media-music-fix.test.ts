import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { describeApplication } from "../src/applications.js";
import type { FetchLike } from "../src/http/client.js";
import { createManualClock, type ManualClock } from "../src/state/clock.js";
import { createDownloadClaims, type DownloadClaims } from "../src/state/download-claims.js";
import { downloadReasons, uncertainCommandWindowMs } from "../src/tools/media/downloads.js";
import { notInLibraryError } from "../src/tools/media/errors.js";
import { type DeclaredFixResult, fixReasons, fixTitle } from "../src/tools/media/fix.js";
import { musicKindProfiles } from "../src/tools/media/kinds.js";
import { fixtureBody } from "./support/library.js";
import {
  type LidarrInstance,
  lidarrInstanceEnvironment,
  startLidarrInstance,
} from "./support/lidarr-instance.js";
import { createMediaContext, noMediaDefaults } from "./support/media.js";
import {
  jsonResponse,
  lidarrEnvironment,
  loadStatusFixtures,
  testApiKeys,
} from "./support/tool-context.js";

/**
 * `media_fix` for the music kinds, which are served and not yet published, so
 * it is called here directly rather than through the published tool.
 *
 * The artist and the album are the recorded artist 17 and its album 64, found
 * by their recorded MusicBrainz ids. The recorded queue holds no stuck download
 * of them, so every queue row, whole-queue read, scan row, reprocess answer,
 * release, and track here is an unobserved state: inline, shaped like the
 * recorded rows, and answered by a stub that records every request. Nothing
 * here reaches a live instance.
 */

type Row = Record<string, unknown>;

const artistId = 17;
const albumId = 64;
const artistMbid = "00000000-0000-4000-8000-000000000083";
const albumMbid = "00000000-0000-4000-8000-000000000005";
/** The album's selected release, and the one it does not select. */
const selected = 195;
const other = 196;

let statuses: Awaited<ReturnType<typeof loadStatusFixtures>>;
let artists: readonly Row[];
let albums: readonly Row[];

beforeAll(async () => {
  statuses = await loadStatusFixtures();
  artists = await fixtureBody<readonly Row[]>("lidarr", "artist");
  albums = await fixtureBody<readonly Row[]>("lidarr", "album");
});

/** One queue row of one album of a download. */
function queueRow(
  id: number,
  options: { artist?: number; album?: number; download?: string; state?: string } = {},
) {
  const download = options.download ?? "example-download-1";
  return {
    id,
    artistId: options.artist ?? artistId,
    albumId: options.album ?? albumId,
    downloadId: download,
    outputPath: `/media/example/${download}`,
    status: "completed",
    trackedDownloadStatus: "warning",
    trackedDownloadState: options.state ?? "importBlocked",
    title: `Example Title ${String(id)}`,
    protocol: "UsenetDownloadProtocol",
  };
}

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

interface StubOptions {
  /** The queue, where not one blocked import of the album. */
  readonly queue?: readonly Row[];
  /** What each read of the artist's queue answers by its ordinal from 1, where not the queue. */
  readonly details?: (ordinal: number) => readonly Row[];
  /** What the whole-queue read answers, where not the same queue. */
  readonly snapshot?: readonly Row[];
  /** The total the whole-queue read reports, where not its row count. */
  readonly queueTotal?: number;
  /** What the download's scan answers, or what each scan answers by its ordinal from 1. */
  readonly scan?: readonly Row[] | ((ordinal: number) => readonly Row[]);
  /** Tracks of the selected release the library already holds a file for. */
  readonly held?: readonly number[];
  /** The releases the album lists, where not the recorded two. */
  readonly releases?: readonly number[];
  /**
   * What a reprocess answers, by its ordinal from 1, where not each sent row
   * re-decided as sent.
   */
  readonly answer?: (sent: readonly Row[], ordinal: number) => readonly Row[] | undefined;
  /** The ordinal of a reprocess the instance fails, from 1, and what it answers with. */
  readonly failReprocess?: { readonly ordinal: number; readonly body: unknown };
  /** How the import command is answered, where it is accepted. */
  readonly command?: "failed" | "lost";
  /** Whether a queue deletion fails. */
  readonly failDelete?: boolean;
  /** Whether the instance holds the album unmonitored. */
  readonly unmonitored?: boolean;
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

interface Stub {
  readonly fetch: FetchLike;
  /** Every request, as `METHOD route?query`. */
  readonly requests: string[];
  /** The query of every scan. */
  readonly scans: Record<string, string>[];
  readonly reprocessed: Row[][];
  readonly commands: Row[];
  readonly deleted: string[];
}

function stub(options: StubOptions = {}): Stub {
  const requests: string[] = [];
  const scans: Record<string, string>[] = [];
  const reprocessed: Row[][] = [];
  const commands: Row[] = [];
  const deleted: string[] = [];
  let details = 0;
  const queue = options.queue ?? [queueRow(501)];
  const scanAt = (ordinal: number): readonly Row[] => {
    const answer = options.scan ?? [scanRow(1), scanRow(2)];
    return typeof answer === "function" ? answer(ordinal) : answer;
  };
  const scan = scanAt(1);
  const prefix = `${describeApplication("lidarr").apiBasePath}/`;
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const route = url.pathname.slice(url.pathname.indexOf(prefix) + prefix.length);
    const query = url.searchParams;
    requests.push(`${String(init.method)} ${route}${url.search}`);
    if (init.method === "DELETE" && /^queue\/\d+$/u.test(route)) {
      if (options.failDelete === true) {
        return jsonResponse({ message: "the instance failed" }, 500);
      }
      deleted.push(`${route}${url.search}`);
      return jsonResponse({});
    }
    if (init.method === "POST" && route === "manualimport") {
      const sent = JSON.parse(String(init.body)) as Row[];
      reprocessed.push(sent);
      if (options.failReprocess?.ordinal === reprocessed.length) {
        return jsonResponse(options.failReprocess.body, 500);
      }
      return jsonResponse(options.answer?.(sent, reprocessed.length) ?? redecide(scan, sent), 202);
    }
    if (init.method === "POST" && route === "command") {
      commands.push(JSON.parse(String(init.body)) as Row);
      if (options.command === "lost") {
        throw new TypeError("the connection was reset");
      }
      return options.command === "failed"
        ? jsonResponse({ message: "the instance failed" }, 500)
        : jsonResponse({ id: 77, name: "ManualImport", status: "queued" }, 201);
    }
    if (init.method !== "GET") {
      return jsonResponse({ message: "not found" }, 404);
    }
    switch (route) {
      case "system/status":
        return jsonResponse(statuses.get("lidarr")?.body);
      case "artist":
        return jsonResponse(artists);
      case `artist/${String(artistId)}`:
        return jsonResponse(artists.find((artist) => artist.id === artistId));
      case "album":
        return jsonResponse(
          albums
            .filter(
              (album) =>
                (!query.has("foreignAlbumId") ||
                  album.foreignAlbumId === query.get("foreignAlbumId")) &&
                (!query.has("artistId") || String(album.artistId) === query.get("artistId")),
            )
            .map((album) =>
              options.unmonitored === true && album.id === albumId
                ? { ...album, monitored: false }
                : album,
            ),
        );
      case `album/${String(albumId)}`:
        return jsonResponse({
          id: albumId,
          releases: (options.releases ?? [selected, other]).map((id) => ({
            id,
            monitored: id === selected,
          })),
        });
      case "track":
        return jsonResponse(tracksOf(query, options.held ?? []));
      case "command":
        // No import is listed as running: one whose answer was lost never arrived.
        return jsonResponse([]);
      case "command/77":
        return jsonResponse({ id: 77, name: "ManualImport", status: "started" });
      case "diskspace":
        return jsonResponse([{ path: "/media/example", freeSpace: 1e12, totalSpace: 2e12 }]);
      case "queue":
        return jsonResponse({
          page: 1,
          pageSize: Number(query.get("pageSize")),
          totalRecords: options.queueTotal ?? (options.snapshot ?? queue).length,
          records: options.snapshot ?? queue,
        });
      case "queue/details":
        details += 1;
        return jsonResponse(
          (options.details?.(details) ?? queue).filter(
            (entry) => String(entry.artistId) === query.get("artistId"),
          ),
        );
      case "manualimport":
        scans.push(Object.fromEntries(query));
        return jsonResponse(scanOf(scanAt(scans.length), query.get("downloadId")));
      default:
        return jsonResponse({ message: "not found" }, 404);
    }
  };
  return { fetch, requests, scans, reprocessed, commands, deleted };
}

let claims: DownloadClaims;
let clock: ManualClock;

beforeEach(() => {
  claims = createDownloadClaims();
  clock = createManualClock(Date.parse("2026-11-07T00:00:00Z"));
});

function fix(upstream: Stub, kind: "artist" | "album" = "album") {
  const context = createMediaContext(upstream, noMediaDefaults, lidarrEnvironment, {
    claims,
    clock,
  });
  return fixTitle(context, { kind, id: kind === "album" ? albumMbid : artistMbid });
}

/** What was done to each download, without the title every one of them names. */
function outcomes(result: DeclaredFixResult) {
  return result.downloads?.map(({ action, reason }) => ({
    action,
    ...(reason === undefined ? {} : { reason }),
  }));
}

describe("media_fix for an album", () => {
  it("imports a blocked download of the album, reprocessed exactly as the command carries it", async () => {
    const upstream = stub({ scan: [scanRow(1), scanRow(2), scanRow(3, { context: true })] });
    const result = await fix(upstream);

    expect(result.errors).toEqual([]);
    expect(outcomes(result)).toEqual([{ action: "import_started" }]);
    const [reprocess] = upstream.reprocessed;
    const [command] = upstream.commands;
    // The download's own rows, never the context row the library added.
    expect(reprocess?.map((element) => element.trackIds)).toEqual([[1071], [1072]]);
    expect(command).toMatchObject({ name: "ManualImport", replaceExistingFiles: false });
    expect(command?.files).toEqual(reprocess);
    // The tracks were read before anything was sent, on every release.
    const firstWrite = upstream.requests.findIndex((request) => !request.startsWith("GET"));
    expect(
      upstream.requests.findIndex((request) => request.startsWith("GET track?albumReleaseId=")),
    ).toBeLessThan(firstWrite);
    expect(upstream.deleted).toEqual([]);
  });

  it("imports the missing tracks beside tracks the library already holds files for", async () => {
    const upstream = stub({
      scan: [scanRow(1), scanRow(2), scanRow(3, { context: true }), scanRow(4, { context: true })],
      held: [1073, 1074],
    });
    const result = await fix(upstream);

    expect(outcomes(result)).toEqual([{ action: "import_started" }]);
    expect((upstream.commands[0]?.files as Row[]).map((element) => element.trackIds)).toEqual([
      [1071],
      [1072],
    ]);
  });

  it.each([
    [
      "its whole-queue entry now belongs to another download",
      [{ ...queueRow(501, { state: "downloadFailed" }), downloadId: "example-download-9" }],
    ],
    [
      "its whole-queue entry now names another album",
      [queueRow(501, { album: 65, state: "downloadFailed" })],
    ],
    [
      "its whole-queue entry now names another artist",
      [queueRow(501, { artist: 7, album: 32, state: "downloadFailed" })],
    ],
  ])("replaces nothing when %s", async (_case, snapshot) => {
    const upstream = stub({ queue: [queueRow(501, { state: "downloadFailed" })], snapshot });
    const result = await fix(upstream);

    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.extentUnread }]);
    expect(upstream.deleted).toEqual([]);
  });

  it.each([
    ["its whole-queue entry is now downloading", { trackedDownloadState: "downloading" }],
    ["its whole-queue entry now reports another tracked status", { trackedDownloadStatus: "ok" }],
    [
      "its whole-queue entry is now importing",
      { status: "completed", trackedDownloadState: "importing" },
    ],
  ])("replaces nothing when %s", async (_case, fields) => {
    const failed = queueRow(501, { state: "downloadFailed" });
    const upstream = stub({ queue: [failed], snapshot: [{ ...failed, ...fields }] });
    const result = await fix(upstream);

    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.stateChanged }]);
    expect(upstream.deleted).toEqual([]);
  });

  it("imports nothing when its queue entry names another download by the time it is scanned", async () => {
    // The title's read and the claimed re-read name the judged download; the
    // read the scan finds its files through names another one under that id.
    const upstream = stub({
      details: (ordinal) => [
        queueRow(501, { download: ordinal < 3 ? "example-download-1" : "example-download-2" }),
      ],
    });
    const result = await fix(upstream);

    expect(upstream.scans.map((scan) => scan.downloadId)).toEqual(["example-download-2"]);
    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.changed }]);
    expect(upstream.reprocessed).toEqual([]);
    expect(upstream.commands).toEqual([]);
  });

  it.each([
    ["confirms it", "a file of another album", 2, scanRow(5, { album: 65 })],
    ["confirms it", "a file mapped to no album", 2, scanRow(5, { album: null })],
    ["sends the command", "a file of another album", 3, scanRow(5, { album: 65 })],
    ["sends the command", "a file mapped to no album", 3, scanRow(5, { album: null })],
  ] as const)(
    "imports nothing when, as it %s, the download holds %s too",
    async (_when, _what, from, extra) => {
      // The first scan judges the download; the second is the confirmation's
      // validation, and the third the one immediately before the command.
      const upstream = stub({
        scan: (ordinal) => [scanRow(1), scanRow(2), ...(ordinal >= from ? [extra] : [])],
      });
      const result = await fix(upstream);

      expect(upstream.scans).toHaveLength(from);
      expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.changed }]);
      expect(upstream.commands).toEqual([]);
    },
  );

  it("reports a request that fails just before the command, sending none and naming nothing upstream", async () => {
    const upstream = stub({
      failReprocess: {
        ordinal: 2,
        body: {
          message: `failed reading /media/example/example-download-1 with ${testApiKeys.lidarr}`,
        },
      },
    });
    const result = await fix(upstream);

    expect(outcomes(result)).toEqual([{ action: "none", reason: fixReasons.requestFailed }]);
    expect(result.errors).toHaveLength(1);
    expect(upstream.commands).toEqual([]);
    const published = JSON.stringify(result);
    for (const term of ["/media/example", "example-download", testApiKeys.lidarr, "800101"]) {
      expect(published).not.toContain(term);
    }
    // Nothing was sent, so the download is not held: a retry imports it.
    expect(outcomes(await fix(upstream))).toEqual([{ action: "import_started" }]);
  });

  it.each([
    ["fails", "failed"],
    ["is lost", "lost"],
  ] as const)(
    "sends no second import while one whose answer %s is unsettled, and settles it",
    async (_case, command) => {
      const upstream = stub({ command });
      const first = await fix(upstream);

      expect(outcomes(first)).toEqual([{ action: "none", reason: fixReasons.importUncertain }]);
      expect(first.errors).toHaveLength(1);
      const [again, concurrent] = await Promise.all([fix(upstream), fix(upstream)]);
      for (const call of [again, concurrent]) {
        expect(outcomes(call)).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
      }
      expect(upstream.commands).toHaveLength(1);

      // Once the instance lists no running import long enough after it was sent,
      // the claim settles and the download is the next call's to fix.
      clock.advance(uncertainCommandWindowMs);
      const settled = await fix(upstream);
      expect(outcomes(settled)).toEqual([{ action: "none", reason: fixReasons.importUncertain }]);
      expect(upstream.commands).toHaveLength(2);
    },
  );

  it("reports a later download's failure beside an earlier one's success", async () => {
    const upstream = stub({
      queue: [
        queueRow(501),
        queueRow(502, { download: "example-download-2", state: "downloadFailed" }),
      ],
      failDelete: true,
    });
    const result = await fix(upstream);

    expect(outcomes(result)).toEqual([
      { action: "import_started" },
      { action: "none", reason: fixReasons.replaceUncertain },
    ]);
    expect(result.errors).toHaveLength(1);
    expect(upstream.commands).toHaveLength(1);
  });

  it("refuses an album the library holds unmonitored, reading no queue", async () => {
    const upstream = stub({ unmonitored: true });
    const result = await fix(upstream);

    expect(result.errors).toEqual([notInLibraryError("album")]);
    expect(result.downloads).toBeUndefined();
    expect(upstream.requests.some((request) => request.includes("queue"))).toBe(false);
  });

  it("starts one import across concurrent and repeated calls", async () => {
    const upstream = stub();
    const both = await Promise.all([fix(upstream), fix(upstream)]);
    const again = await fix(upstream);

    expect(both.map(outcomes)).toEqual(
      expect.arrayContaining([
        [{ action: "import_started" }],
        [{ action: "none", reason: fixReasons.alreadyFixing }],
      ]),
    );
    expect(outcomes(again)).toEqual([{ action: "none", reason: fixReasons.alreadyFixing }]);
    expect(upstream.commands).toHaveLength(1);
  });

  it("acts on none of another album's downloads of the same artist", async () => {
    const upstream = stub({ queue: [queueRow(501, { album: 65 })] });
    const result = await fix(upstream);

    expect(outcomes(result)).toEqual([]);
    expect(upstream.requests.filter((request) => !request.startsWith("GET"))).toEqual([]);
  });

  it("replaces a failed download of one queue row through the queue resolution", async () => {
    const upstream = stub({ queue: [queueRow(501, { state: "downloadFailed" })] });
    const result = await fix(upstream);

    expect(outcomes(result)).toEqual([{ action: "replaced" }]);
    expect(upstream.deleted).toHaveLength(1);
    expect(upstream.deleted[0]).toMatch(/^queue\/501\?/u);
    expect(upstream.deleted[0]).toContain("blocklist=true");
  });

  it("leaves a download spanning several albums alone, to be resolved directly", async () => {
    const upstream = stub({
      queue: [
        queueRow(501, { state: "downloadFailed" }),
        queueRow(502, { album: 65, state: "downloadFailed" }),
      ],
    });
    const result = await fix(upstream);

    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.severalEntries }]);
    expect(upstream.requests.filter((request) => !request.startsWith("GET"))).toEqual([]);
  });

  it("leaves a download alone whose other entry is another artist's", async () => {
    const upstream = stub({
      queue: [
        queueRow(501, { state: "downloadFailed" }),
        queueRow(502, { artist: 7, album: 32, state: "downloadFailed" }),
      ],
    });
    const result = await fix(upstream);

    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.severalEntries }]);
    expect(upstream.requests.filter((request) => !request.startsWith("GET"))).toEqual([]);
  });

  it("leaves a download alone when the whole queue cannot be read", async () => {
    const upstream = stub({
      queue: [queueRow(501, { state: "downloadFailed" })],
      queueTotal: 5_000,
    });
    const result = await fix(upstream);

    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.extentUnread }]);
    expect(upstream.deleted).toEqual([]);
  });

  it("reports a failed import as needing a person", async () => {
    const upstream = stub({ queue: [queueRow(501, { state: "importFailed" })] });
    const result = await fix(upstream);

    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons.importFailed }]);
    expect(upstream.requests.filter((request) => !request.startsWith("GET"))).toEqual([]);
  });

  it.each([
    ["the library holds a file for a mapped track", { held: [1071] }, "libraryHasFile"],
    [
      "the album lists more releases than are read",
      { releases: Array.from({ length: 26 }, (_, index) => selected + index) },
      "tooManyReleases",
    ],
    [
      "the download holds more files than one import names",
      { scan: Array.from({ length: 51 }, (_, index) => scanRow(index + 1)) },
      "tooManyFiles",
    ],
    [
      "a file is matched to a release the album does not select",
      { scan: [scanRow(1, { release: other })] },
      "otherRelease",
    ],
    [
      "the reprocess matches a file to other tracks",
      {
        answer: (sent: readonly Row[]) =>
          sent.map((element) => ({
            path: element.path,
            artist: { id: artistId },
            album: { id: albumId },
            albumReleaseId: selected,
            tracks: [{ id: 1079 }],
            rejections: [],
          })),
      },
      "mappingChanged",
    ],
    [
      "the reprocess matches a file to another release",
      {
        answer: (sent: readonly Row[]) =>
          sent.map((element) => ({
            path: element.path,
            artist: { id: artistId },
            album: { id: albumId },
            albumReleaseId: other,
            tracks: (element.trackIds as number[]).map((id) => ({ id })),
            rejections: [],
          })),
      },
      "mappingChanged",
    ],
  ] as const)("imports nothing when %s", async (_case, options, reason) => {
    const upstream = stub(options);
    const result = await fix(upstream);

    expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons[reason] }]);
    expect(upstream.commands).toEqual([]);
  });
});

describe("media_fix for an album, over a loopback instance", () => {
  let instance: LidarrInstance;

  afterEach(async () => {
    await instance.close();
  });

  /**
   * The loopback Lidarr, holding the recorded artist and album — the album's
   * recorded releases among them — and answering the queue, the scan, the
   * tracks, the disk, and each reprocess with the inline states above.
   */
  async function start(
    answer?: (sent: readonly Row[], ordinal: number) => readonly Row[] | undefined,
  ): Promise<void> {
    instance = await startLidarrInstance();
    const queue = [queueRow(501)];
    const scan = [scanRow(1), scanRow(2), scanRow(3, { context: true })];
    instance.answerRead("queue", (query) => ({
      page: 1,
      pageSize: Number(query.get("pageSize")),
      totalRecords: queue.length,
      records: queue,
    }));
    instance.answerRead("queue/details", (query) =>
      queue.filter((entry) => String(entry.artistId) === query.get("artistId")),
    );
    instance.answerRead("manualimport", (query) => scanOf(scan, query.get("downloadId")));
    instance.answerRead("track", (query) => tracksOf(query, []));
    instance.answerRead("diskspace", () => [
      { path: "/media/example", freeSpace: 1e12, totalSpace: 2e12 },
    ]);
    let ordinal = 0;
    instance.answerReprocess((sent) => {
      ordinal += 1;
      return answer?.(sent, ordinal) ?? redecide(scan, sent);
    });
  }

  function fixOverLoopback() {
    const context = createMediaContext(
      { fetch: (input, init) => fetch(input, init) },
      noMediaDefaults,
      lidarrInstanceEnvironment(instance),
      { claims, clock },
    );
    return fixTitle(context, { kind: "album", id: albumMbid });
  }

  const sent = (method: string, route: string) =>
    instance.requests.filter((request) => request.method === method && request.route === route);

  it("sends every scan, reprocess row, and command keeping every existing file", async () => {
    await start();
    const result = await fixOverLoopback();

    expect(outcomes(result)).toEqual([{ action: "import_started" }]);
    const scans = sent("GET", "manualimport");
    const reprocesses = sent("POST", "manualimport");
    const [command] = sent("POST", "command");
    expect(scans.length).toBeGreaterThan(0);
    for (const scan of scans) {
      expect(scan.query.replaceExistingFiles).toBe("false");
    }
    expect(reprocesses).toHaveLength(2);
    for (const element of reprocesses.flatMap((request) => request.body as Row[])) {
      expect(element).toMatchObject({
        replaceExistingFiles: false,
        disableReleaseSwitching: false,
      });
    }
    expect(command?.body).toMatchObject({ name: "ManualImport", replaceExistingFiles: false });
    expect((command?.body as Row).files).toEqual(reprocesses[1]?.body);
  });

  it.each([
    [
      "changes a file's release",
      (rows: readonly Row[]) => rows.map((row) => ({ ...row, albumReleaseId: other })),
      "mappingChanged",
    ],
    ["omits a file", (rows: readonly Row[]) => rows.slice(1), "changed"],
  ] as const)(
    "imports nothing when the reprocess before the command %s",
    async (_case, change, reason) => {
      // The reprocess that confirms the remedy answers as sent; the one the
      // sender makes immediately before the command does not.
      await start((rows, ordinal) => (ordinal === 2 ? change(redecide(rows, rows)) : undefined));
      const result = await fixOverLoopback();

      expect(sent("POST", "manualimport")).toHaveLength(2);
      expect(outcomes(result)).toEqual([{ action: "none", reason: downloadReasons[reason] }]);
      expect(sent("POST", "command")).toEqual([]);
    },
  );
});

describe("media_fix for an artist", () => {
  it("imports a blocked download of one of its albums", async () => {
    const upstream = stub();
    const result = await fix(upstream, "artist");

    expect(outcomes(result)).toEqual([{ action: "import_started" }]);
    expect(upstream.commands).toHaveLength(1);
  });
});

describe("the music kinds' file states", () => {
  it("are read from the tracks the import names", async () => {
    const upstream = stub({ held: [1071] });
    const context = createMediaContext(upstream, noMediaDefaults, lidarrEnvironment);
    const client = context.registry.adapter("lidarr")?.client;
    if (client === undefined) {
      throw new Error("Lidarr is not configured");
    }
    const states = await musicKindProfiles.album.units.fileStates(client, artistId, [1071, 1072]);

    expect([...states]).toEqual([
      [1071, true],
      [1072, false],
    ]);
    expect(upstream.requests).toContain("GET track?trackIds=1071&trackIds=1072");
  });
});
