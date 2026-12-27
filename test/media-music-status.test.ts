import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createManualClock, type ManualClock } from "../src/state/clock.js";
import { createDownloadClaims, type DownloadClaims } from "../src/state/download-claims.js";
import { downloadReasons } from "../src/tools/media/downloads.js";
import { fixReasons, fixTitle } from "../src/tools/media/fix.js";
import { searchAgain } from "../src/tools/media/search-again.js";
import { readStatus } from "../src/tools/media/status.js";
import {
  type LidarrInstance,
  lidarrInstanceEnvironment,
  startLidarrInstance,
} from "./support/lidarr-instance.js";
import { createMediaContext, noMediaDefaults } from "./support/media.js";

/**
 * `media_status` and `media_search_again` for music against the loopback Lidarr.
 *
 * The artist and the album are the recorded artist 17 and its album 64, which
 * the loopback holds and the calls find by their recorded MusicBrainz ids.
 * Every queue row, whole-queue read, and album patch here is an unobserved
 * state: inline, shaped like the recorded rows, staged on the loopback, which
 * records every request. Nothing here reaches a live instance.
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
  queue: Row[];
  snapshot?: (() => readonly Row[]) | undefined;
  total?: (() => number) | undefined;
  /** Whether a deletion leaves its row where it was. */
  keep?: boolean | undefined;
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
    if (staged.keep !== true) {
      staged.queue = staged.queue.filter((row) => `queue/${String(row.id)}` !== route);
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

function idOf(kind: "artist" | "album"): string {
  return kind === "album" ? albumMbid : artistMbid;
}

function status(kind: "artist" | "album" = "album") {
  return readStatus(context(), { kind, id: idOf(kind) });
}

function search(kind: "artist" | "album" = "album") {
  return searchAgain(context(), { kind, id: idOf(kind) });
}

/** Each download's state, remedy, and reason, without the title each names. */
function remedies(result: Awaited<ReturnType<typeof status>>) {
  return result.downloads?.map(({ state, remedy, reason }) => ({
    state,
    ...(remedy === undefined ? {} : { remedy }),
    ...(reason === undefined ? {} : { reason }),
  }));
}

/** The writes the instance accepted, as `METHOD route`. */
function writes(): string[] {
  return instance.writes.map((write) => `${write.method} ${write.route}`);
}

function queueReads(since = 0): number {
  return instance.requests
    .slice(since)
    .filter((request) => request.method === "GET" && request.route.startsWith("queue")).length;
}

/** Album 64 released, wanted, and missing its tracks. */
function missingAlbum(): void {
  instance.patchAlbum(albumId, {
    releaseDate: "2020-01-01T00:00:00Z",
    statistics: { trackFileCount: 0, trackCount: 7, totalTrackCount: 7 },
  });
}

describe("media_status for an album", () => {
  it.each([
    [true, "deadbeef"],
    [false, "deadbeef"],
    [true, "dead\u200bbeef"],
    [false, "DEAD\u200bBEEF"],
  ] as const)("refuses an id carrying a configured key (held: %s, key: %s)", async (held, key) => {
    const id = "deadbeef-0000-4000-8000-000000000005";
    if (held) {
      instance.patchAlbum(albumId, { foreignAlbumId: id });
      missingAlbum();
    }
    const configured = createMediaContext({ fetch }, noMediaDefaults, {
      ...lidarrInstanceEnvironment(instance),
      RADARR_URL: "https://radarr.example.invalid",
      RADARR_API_KEY: key,
    });
    const request = { kind: "album", id } as const;
    for (const result of [
      await readStatus(configured, request),
      await searchAgain(configured, request),
      await fixTitle(configured, request),
    ]) {
      expect(JSON.stringify(result)).not.toContain("deadbeef");
      expect(result.errors.map((error) => error.code)).toEqual(["invalid_input"]);
    }
    expect(instance.requests).toEqual([]);
  });

  it("counts a held album under an unmonitored artist as unmonitored", async () => {
    const artist = instance.artists().find((record) => record.id === artistId);
    if (artist === undefined) {
      throw new Error("missing recorded artist");
    }
    artist.monitored = false;
    missingAlbum();
    expect(await status()).toMatchObject({
      in_library: true,
      monitored: false,
      missing: 0,
      errors: [],
    });
    expect(await search()).toMatchObject({ searched: 0, errors: [] });
    expect(writes()).toEqual([]);
  });

  it.each([null, undefined])("refuses an unknown artist monitoring flag (%s)", async (value) => {
    const artist = instance.artists().find((record) => record.id === artistId);
    if (artist === undefined) {
      throw new Error("missing recorded artist");
    }
    artist.monitored = value;
    missingAlbum();
    for (const result of [await status(), await search(), await search("artist")]) {
      expect(result.errors.map((error) => error.code)).toEqual(["unexpected_response"]);
      expect(result).not.toHaveProperty("monitored");
      expect(result).not.toHaveProperty("missing");
      expect(result).not.toHaveProperty("searched");
    }
    expect(writes()).toEqual([]);
  });

  it("refuses an artist search when one album's monitoring is unknown", async () => {
    instance.patchAlbum(albumId, { monitored: null });
    const result = await search("artist");
    expect(result.errors.map((error) => error.code)).toEqual(["unexpected_response"]);
    expect(writes()).toEqual([]);
  });

  it("advises no retry of a search the metadata service's failure answered", async () => {
    missingAlbum();
    instance.fail({
      method: "POST",
      route: "command",
      status: 503,
      body: { message: "LidarrAPI down" },
      times: 1,
    });
    const result = await search();

    expect(result.errors).toEqual([
      {
        code: "metadata_unavailable",
        message: "the metadata source of albums is failing",
        recoverable: false,
        remediation:
          "The search may have started, so do not search again. Ask this server's operator to " +
          "check what became of it.",
      },
    ]);
    expect(result).not.toHaveProperty("searched");
    expect(instance.requests.filter((request) => request.method === "POST")).toMatchObject([
      { route: "command", body: { name: "AlbumSearch", albumIds: [albumId] } },
    ]);
  });

  it("reports the album and its download, with the remedy a fix applies", async () => {
    const reported = await status();

    expect(reported.errors).toEqual([]);
    expect(reported).toMatchObject({ kind: "album", id: albumMbid, in_library: true });
    expect(reported.title).toBeDefined();
    expect(reported.have).toBe(1);
    expect(reported.missing).toBe(0);
    expect(reported.resolution).toBeUndefined();
    expect(reported.file_resolutions).toBeUndefined();
    expect(reported.downloads).toEqual([
      expect.objectContaining({ kind: "album", id: albumMbid, title: reported.title }),
    ]);
    expect(remedies(reported)).toEqual([
      { state: "stuck", remedy: "replace", reason: downloadReasons.failed },
    ]);
    expect(writes()).toEqual([]);

    const fixed = await fixTitle(context(), { kind: "album", id: albumMbid });
    expect(fixed.downloads?.map((download) => download.action)).toEqual(["replaced"]);
  });

  it.each([
    [
      "a download spanning another album",
      () => {
        staged.queue = [queueRow(501), queueRow(502, { album: 65 })];
      },
      downloadReasons.severalEntries,
    ],
    [
      "a whole queue it cannot read",
      () => {
        staged.total = () => 5_000;
      },
      downloadReasons.extentUnread,
    ],
    [
      "a whole-queue entry in another state",
      () => {
        staged.snapshot = () =>
          staged.queue.map((row) => ({ ...row, trackedDownloadState: "downloading" }));
      },
      downloadReasons.stateChanged,
    ],
    [
      "a blocked import with no files",
      () => {
        staged.queue = [queueRow(501, { state: "importBlocked" })];
        instance.answerRead("manualimport", () => []);
      },
      downloadReasons.noFiles,
    ],
    [
      "a failed import",
      () => {
        staged.queue = [queueRow(501, { state: "importFailed" })];
      },
      downloadReasons.importFailed,
    ],
  ])("reports %s with no remedy, as a fix decides it", async (_case, stage, reason) => {
    stage();
    const reported = await status();
    const fixed = await fixTitle(context(), { kind: "album", id: albumMbid });

    expect(remedies(reported)).toEqual([{ state: "stuck", remedy: "none", reason }]);
    expect(fixed.downloads?.map((download) => download.reason)).toEqual([reason]);
    expect(writes()).toEqual([]);
  });

  it("reports a download a fix holds as already being fixed, and holds nothing itself", async () => {
    instance.loseWriteAnswers(true);
    staged.keep = true;
    await fixTitle(context(), { kind: "album", id: albumMbid });
    instance.loseWriteAnswers(false);
    expect(claims.pending()).toHaveLength(1);

    const reported = await status();

    expect(remedies(reported)).toEqual([
      { state: "stuck", remedy: "none", reason: downloadReasons.alreadyFixing },
    ]);
    expect(claims.pending()).toHaveLength(1);
    expect(writes()).toEqual(["DELETE queue/501"]);
  });

  it("reports a fix still checking the download as already acting on it", async () => {
    let during: Awaited<ReturnType<typeof status>> | undefined;
    instance.onRequest(async (request) => {
      if (request.route === "queue") {
        instance.onRequest(undefined);
        during = await status();
      }
    });
    const fixed = await fixTitle(context(), { kind: "album", id: albumMbid });

    expect(during && remedies(during)).toEqual([
      { state: "stuck", remedy: "none", reason: downloadReasons.alreadyFixing },
    ]);
    expect(fixed.downloads?.map((download) => download.action)).toEqual(["replaced"]);
    expect(writes()).toEqual(["DELETE queue/501"]);
    expect(claims.size).toBe(0);
  });

  it("reports the same refusals as a fix when a lost answer fills the claim map", async () => {
    claims = createDownloadClaims(1);
    staged.keep = true;
    instance.loseWriteAnswers(true);
    const request = { kind: "album", id: albumMbid } as const;
    await fixTitle(context(), request);
    instance.loseWriteAnswers(false);
    staged.queue.push(
      queueRow(502, { download: "example-download-2" }),
      queueRow(503, { download: "example-download-3", state: "importBlocked" }),
      queueRow(504, { download: "example-download-4", state: "importFailed" }),
    );
    const reported = await status();
    const fixed = await fixTitle(context(), request);
    expect(fixed.downloads?.map((download) => download.reason)).toEqual([
      fixReasons.alreadyFixing,
      downloadReasons.fixesUnanswered,
      downloadReasons.fixesUnanswered,
      downloadReasons.fixesUnanswered,
    ]);
    expect(remedies(reported)).toEqual(
      fixed.downloads?.map(({ reason }) => ({ state: "stuck", remedy: "none", reason })),
    );
    const unanswered = {
      code: "conflict",
      recoverable: false,
      remediation:
        "An unanswered change blocks other changes until this server restarts. Ask this server's operator to verify that all imports have ended and that no outstanding request can still start an import, change records or delete files before restarting it.",
    };
    expect(fixed.errors).toEqual([
      {
        ...unanswered,
        message:
          "An unanswered replacement or queue deletion holds its download and blocks album imports.",
      },
      {
        ...unanswered,
        message: "All write slots for this application are held by unresolved requests.",
      },
    ]);
    expect(reported.warnings).toEqual([
      "An unanswered replacement or queue deletion holds its download and blocks album imports until this server restarts. Ask the operator to verify that no outstanding replacement or queue deletion can still delete files and all imports have finished before restarting.",
    ]);
    expect(claims.size).toBe(1);
    expect(writes()).toEqual(["DELETE queue/501"]);
  });

  it("shares one complete queue across judgements and pending claims, only within status", async () => {
    instance.fail({
      method: "DELETE",
      route: "queue/501",
      status: 200,
      body: Buffer.from("{"),
      times: 1,
    });
    await fixTitle(context(), { kind: "album", id: albumMbid });
    expect(claims.pending()).toHaveLength(1);
    staged.queue.push(
      queueRow(502, { download: "example-download-2" }),
      queueRow(503, { download: "example-download-3" }),
    );
    const since = instance.requests.length;
    expect(remedies(await status())?.map((item) => item.remedy)).toEqual([
      "none",
      "replace",
      "replace",
    ]);
    expect(queueReads(since)).toBe(2); // the artist's rows and one whole queue

    staged.snapshot = () => [
      ...staged.queue,
      queueRow(504, { artist: 18, album: 75, download: "example-download-3" }),
    ];
    expect(remedies(await status())?.map((item) => item.remedy)).toEqual([
      "none",
      "replace",
      "none",
    ]);
    expect(queueReads(since)).toBe(4);
  });

  it("rechecks the whole queue for each write even when status could replace both", async () => {
    staged.queue.push(queueRow(502, { download: "example-download-2" }));
    expect(remedies(await status())?.map((item) => item.remedy)).toEqual(["replace", "replace"]);
    staged.snapshot = () =>
      writes().length === 0
        ? staged.queue
        : [
            ...staged.queue,
            queueRow(503, { artist: 18, album: 75, download: "example-download-2" }),
          ];
    const fixed = await fixTitle(context(), { kind: "album", id: albumMbid });
    expect(fixed.downloads?.map((download) => download.action)).toEqual(["replaced", "none"]);
    expect(writes()).toEqual(["DELETE queue/501"]);
  });

  it("answers the same, changing nothing, across concurrent and repeated calls", async () => {
    const [left, right] = await Promise.all([status(), status()]);
    const again = await status();

    expect(right).toEqual(left);
    expect(again).toEqual(left);
    expect(claims.size).toBe(0);
    expect(writes()).toEqual([]);
  });

  it("reports one download it could not check beside another it could", async () => {
    staged.queue = [queueRow(501), queueRow(502, { download: "example-download-2" })];
    instance.fail({ method: "GET", route: "queue", status: 500, body: {}, times: 1 });
    const reported = await status();

    expect(remedies(reported)).toEqual([
      { state: "stuck", remedy: "none", reason: downloadReasons.checkFailed },
      { state: "stuck", remedy: "replace", reason: downloadReasons.failed },
    ]);
    expect(reported.warnings).toHaveLength(1);
    expect(reported.errors).toEqual([]);
  });

  it("withholds the configured key and upstream paths from what it publishes", async () => {
    instance.patchAlbum(albumId, { title: `Example Album ${instance.apiKey}` });
    const reported = await status();

    const published = JSON.stringify(reported);
    for (const term of [instance.apiKey, "/media/example", "example-download"]) {
      expect(published).not.toContain(term);
    }
  });

  it("withholds titles containing another source's normalized key across music results", async () => {
    const configured = createMediaContext({ fetch }, noMediaDefaults, {
      ...lidarrInstanceEnvironment(instance),
      RADARR_URL: "https://radarr.example.invalid",
      RADARR_API_KEY: "dead\u200bbeef",
    });
    instance.patchAlbum(albumId, { title: "Example deadbeef Album" });
    const request = { kind: "album", id: albumMbid } as const;
    const reported = await readStatus(configured, request);
    expect(reported.downloads).toHaveLength(1);
    for (const result of [
      reported,
      await searchAgain(configured, request),
      await fixTitle(configured, request),
    ]) {
      expect(result.errors).toEqual([]);
      expect(JSON.stringify(result)).not.toContain("deadbeef");
    }
  });

  it("answers an album the library holds unmonitored as not in it, reading no queue", async () => {
    instance.patchAlbum(albumId, { monitored: false });
    const reported = await status();

    expect(reported).toMatchObject({ kind: "album", id: albumMbid, in_library: false });
    expect(reported.errors).toEqual([]);
    expect(queueReads()).toBe(0);
  });

  it("refuses an album record that does not say whether it is monitored, reading no queue", async () => {
    instance.patchAlbum(albumId, { monitored: null });
    const reported = await status();

    expect(reported.errors.map((error) => error.code)).toEqual(["unexpected_response"]);
    expect(queueReads()).toBe(0);
  });
});

describe("media_status for an artist", () => {
  it("counts albums and names each download by its album, including on concurrent reads", async () => {
    missingAlbum();
    instance.patchAlbum(64, { title: "First Album" });
    instance.patchAlbum(65, { title: "Second Album", releaseDate: "2030-01-01T00:00:00Z" });
    instance.patchAlbum(66, { monitored: false, releaseDate: "2020-01-01T00:00:00Z" });
    staged.queue.push(queueRow(502, { album: 65, download: "second" }));
    const [reported, concurrent] = await Promise.all([status("artist"), status("artist")]);
    expect(concurrent).toEqual(reported);
    expect(await status("artist")).toEqual(reported);
    expect(reported).toMatchObject({
      kind: "artist",
      id: artistMbid,
      monitored: true,
      in_library: true,
      have: 1,
      missing: 1,
      next_due: "2030-01-01T00:00:00.000Z",
      errors: [],
      downloads: [
        {
          kind: "album",
          id: albumMbid,
          title: expect.stringMatching(/ – First Album$/),
          remedy: "replace",
        },
        {
          kind: "album",
          id: instance.albums().find(({ id }) => id === 65)?.foreignAlbumId,
          title: expect.stringMatching(/ – Second Album$/),
          remedy: "replace",
        },
      ],
    });
    for (const item of reported.downloads ?? []) expect(item).not.toHaveProperty("episodes");
    expect(writes()).toEqual([]);
  });

  it("reports available titles and remedies when a sibling cannot be checked", async () => {
    instance.patchAlbum(albumId, { title: `First ${instance.apiKey}` });
    staged.queue.push(queueRow(502, { album: 65, download: "second", state: "importBlocked" }));
    instance.fail({
      method: "GET",
      route: "manualimport",
      status: 500,
      body: { message: instance.apiKey },
    });
    const result = await status("artist");
    expect(result.downloads).toMatchObject([
      { remedy: "replace" },
      { remedy: "none", reason: downloadReasons.checkFailed },
    ]);
    expect(result.warnings).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(instance.apiKey);
    expect(writes()).toEqual([]);
  });
});

describe("media_search_again for music", () => {
  /** The searches the instance accepted, by the albums each names. */
  function searches(): unknown[] {
    return instance.writes
      .filter((write) => write.route === "command")
      .map((write) => (write.body as Row).albumIds);
  }

  it("searches for the album when it is released, wanted, and missing", async () => {
    missingAlbum();
    const result = await search();

    expect(result).toMatchObject({ kind: "album", id: albumMbid, searched: 1, errors: [] });
    expect(instance.writes.map((write) => (write.body as Row).name)).toEqual(["AlbumSearch"]);
    expect(searches()).toEqual([[albumId]]);
  });

  it("searches for an artist's missing albums only", async () => {
    missingAlbum();
    for (const other of [63, 65, 66]) {
      instance.patchAlbum(other, { releaseDate: "2030-01-01T00:00:00Z" });
    }
    const result = await search("artist");

    expect(result).toMatchObject({ kind: "artist", id: artistMbid, searched: 1, errors: [] });
    expect(searches()).toEqual([[albumId]]);
  });

  it("searches an artist by a merged MusicBrainz id with one bounded read", async () => {
    missingAlbum();
    for (const other of [63, 65, 66]) {
      instance.patchAlbum(other, { releaseDate: "2030-01-01T00:00:00Z" });
    }
    const merged = "00000000-0000-4000-8000-000000000999";
    instance.answerRead("artist", (query) =>
      instance.artists().filter((artist) => artist.id === artistId && query.get("mbId") === merged),
    );
    const result = await searchAgain(context(), { kind: "artist", id: merged });

    expect(result).toMatchObject({ kind: "artist", id: merged, searched: 1, errors: [] });
    expect(searches()).toEqual([[albumId]]);
    expect(
      instance.requests.filter(({ route }) => route === "artist").map(({ query }) => query),
    ).toEqual([{ mbId: merged }]);
  });

  it("does not follow a merged artist id for a fix", async () => {
    const merged = "00000000-0000-4000-8000-000000000999";
    instance.answerRead("artist", () => instance.artists().filter(({ id }) => id === artistId));
    const result = await fixTitle(context(), { kind: "artist", id: merged });

    expect(result.errors.map(({ code }) => code)).toEqual(["conflict"]);
    expect(queueReads()).toBe(0);
    expect(writes()).toEqual([]);
  });

  it("refuses an ambiguous artist lookup before searching", async () => {
    instance.answerRead("artist", () => instance.artists().slice(0, 2));
    const result = await search("artist");

    expect(result.errors.map(({ code }) => code)).toEqual(["unexpected_response"]);
    expect(writes()).toEqual([]);
  });

  it("sends nothing for an album that has its tracks", async () => {
    instance.patchAlbum(albumId, { releaseDate: "2020-01-01T00:00:00Z" });
    const result = await search();

    expect(result).toMatchObject({ searched: 0, errors: [] });
    expect(writes()).toEqual([]);
  });

  it("refuses an album the library holds unmonitored, sending nothing", async () => {
    missingAlbum();
    instance.patchAlbum(albumId, { monitored: false });
    const result = await search();

    expect(result.errors.map((error) => error.code)).toEqual(["conflict"]);
    expect(writes()).toEqual([]);
  });

  it("sends one search per call across concurrent and repeated calls", async () => {
    missingAlbum();
    const both = await Promise.all([search(), search()]);
    const again = await search();

    for (const result of [...both, again]) {
      expect(result).toMatchObject({ searched: 1, errors: [] });
    }
    expect(searches()).toEqual([[albumId], [albumId], [albumId]]);
  });

  it("reports a refused search without the instance's words", async () => {
    missingAlbum();
    instance.fail({
      method: "POST",
      route: "command",
      status: 500,
      body: { message: `failed at /media/example with ${instance.apiKey}` },
      times: 1,
    });
    const result = await search();

    expect(result.errors).toHaveLength(1);
    expect(result.searched).toBeUndefined();
    const published = JSON.stringify(result);
    expect(published).not.toContain(instance.apiKey);
    expect(published).not.toContain("/media/example");
  });
});
