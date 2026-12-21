import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultScanLimit } from "../src/adapters/library/paging.js";
import { createManualClock } from "../src/state/clock.js";
import { createDownloadClaims } from "../src/state/download-claims.js";
import { downloadReasons } from "../src/tools/media/downloads.js";
import { readOverview } from "../src/tools/media/status.js";
import {
  type LidarrInstance,
  lidarrInstanceEnvironment,
  startLidarrInstance,
} from "./support/lidarr-instance.js";
import { createMediaContext } from "./support/media.js";
import { createActivityInstances } from "./support/media-activity.js";
import { allApplicationsEnvironment } from "./support/tool-context.js";

type RecordBody = Record<string, unknown>;
let instance: LidarrInstance;
let queue: RecordBody[];
let history: RecordBody[];
let calendar: RecordBody[];
const now = Date.parse("2026-08-28T00:00:00Z");
const albumId = "00000000-0000-4000-8000-000000000005";
const secondId = "00000000-0000-4000-8000-000000000aaa";
const due = "2026-08-30T00:00:00.000Z";

function row(id: number, album = 64) {
  return {
    id,
    artistId: 17,
    albumId: album,
    downloadId: `example-${id}`,
    status: "downloading",
    trackedDownloadState: "downloading",
    trackedDownloadStatus: "ok",
    size: 100,
    sizeleft: 32,
  };
}

function event(id: number, album: number, eventType = "trackFileImported") {
  return {
    id,
    artistId: 17,
    albumId: album,
    eventType,
    date: new Date(now - id * 60000).toISOString(),
  };
}

function entry(id: number) {
  return { id, artistId: 17, title: "Calendar label", releaseDate: due, monitored: true };
}

beforeEach(async () => {
  instance = await startLidarrInstance();
  instance.patchAlbum(65, {
    foreignAlbumId: secondId.toUpperCase(),
    title: "Second",
    monitored: true,
  });
  queue = [];
  history = [];
  calendar = [];
  instance.answerRead("queue", () => ({ totalRecords: queue.length, records: queue }));
  instance.answerRead("queue/details", () => queue);
  instance.answerRead("history", (query) => {
    const start = (Number(query.get("page")) - 1) * 100;
    return { totalRecords: history.length, records: history.slice(start, start + 100) };
  });
  instance.answerRead("calendar", () => calendar);
});

afterEach(async () => {
  await instance.close();
});

function overview() {
  const context = createMediaContext({ fetch }, undefined, lidarrInstanceEnvironment(instance), {
    clock: createManualClock(now),
    claims: createDownloadClaims(),
  });
  return readOverview(context, ["artist", "album"]);
}

function reads(route: string) {
  return instance.requests.filter((item) => item.route === route).map((item) => item.query);
}

describe("the overview of music activity", () => {
  it("reads shared activity once and names distinct albums of one artist by their own id", async () => {
    queue = [row(1), row(2, 65)];
    calendar = [entry(64), entry(65), entry(64)];
    history = [
      event(1, 65, "downloadImported"),
      event(2, 64),
      event(3, 64, "artistFolderImported"),
      event(4, 65, "albumImportIncomplete"),
    ];
    const result = await overview();
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.kinds).toEqual(["artist", "album"]);
    expect(result.downloads).toEqual(
      [albumId, secondId].map((id) => ({
        kind: "album",
        id,
        title: expect.stringContaining(" – "),
        state: "downloading",
        progress: 68,
      })),
    );
    expect(result.imported).toEqual([
      {
        kind: "album",
        id: secondId,
        title: expect.stringContaining(" – Second"),
        date: history[0]?.date,
      },
      { kind: "album", id: albumId, title: expect.stringContaining(" – "), date: history[1]?.date },
    ]);
    expect(result.upcoming).toEqual(
      [albumId, secondId].map((id) => ({
        kind: "album",
        id,
        title: expect.stringContaining(" – "),
        date: due,
      })),
    );
    expect(reads("queue")).toEqual([
      {
        page: "1",
        pageSize: String(defaultScanLimit),
        sortKey: "timeleft",
        sortDirection: "ascending",
        includeUnknownArtistItems: "true",
      },
    ]);
    expect(reads("history")).toEqual([
      { page: "1", pageSize: "100", sortKey: "date", sortDirection: "descending" },
    ]);
    expect(reads("calendar")).toEqual([
      expect.objectContaining({ start: "2026-08-28", end: "2026-09-11" }),
    ]);
    expect(reads("album")).toEqual([{ albumIds: ["64", "65"] }]);
    expect(reads("artist")).toHaveLength(0);
    expect(reads("queue/details")).toHaveLength(0);
    expect(instance.requests.every(({ method }) => method === "GET")).toBe(true);
  });

  it("keeps one download across albums including an unknown artist and refuses a remedy", async () => {
    queue = [
      { ...row(1), artistId: 0, albumId: 0 },
      { ...row(2, 65), downloadId: "example-1", trackedDownloadState: "downloadFailed" },
      { ...row(3), downloadId: "example-1" },
    ];
    const result = await overview();
    expect(result.downloads).toMatchObject([
      { kind: "album", id: secondId, remedy: "none", reason: downloadReasons.severalEntries },
    ]);
    expect(result.downloads_total).toBeUndefined();
    expect(reads("queue/details")).toHaveLength(0);
    expect(reads("manualimport")).toHaveLength(0);
  });

  it("does not infer albums from artist ids or use stale parent and calendar identities", async () => {
    queue = [{ ...row(1, 0), artistId: 64 }, { ...row(2), artistId: 65 }, row(3, 99)];
    history = [
      { ...event(1, 0), artistId: 64 },
      { ...event(2, 64), artistId: 65 },
      event(3, 99),
      event(4, 65, "albumImportIncomplete"),
    ];
    calendar = [
      { ...entry(64), artistId: 65 },
      { ...entry(65), foreignAlbumId: albumId },
      entry(99),
    ];
    const result = await overview();
    expect(result).toMatchObject({ downloads: [], imported: [], upcoming: [], errors: [] });
    expect(result.warnings.join(" ")).toContain("3 download");
  });

  it("omits unverifiable and unmonitored albums without hiding verified activity", async () => {
    instance.patchAlbum(64, { title: null });
    instance.patchAlbum(65, { monitored: false });
    instance.patchAlbum(66, { foreignAlbumId: null });
    const ids = [64, 65, 66];
    queue = ids.map((id) => row(id, id));
    history = ids.map((id) => event(id, id));
    calendar = ids.map(entry);
    const result = await overview();
    expect(result.errors).toEqual([]);
    for (const items of [result.downloads, result.imported, result.upcoming]) {
      expect(items).toMatchObject([{ kind: "album", id: albumId }]);
      expect(items?.[0]).not.toHaveProperty("title");
    }
    expect(result.warnings).not.toHaveLength(0);
  });

  it("withholds configured keys in album names and refuses ids containing another configured key", async () => {
    instance.patchAlbum(64, { title: `First ${instance.apiKey} /media/hidden` });
    queue = [row(1), row(2, 65)];
    history = [event(1, 64), event(2, 65)];
    calendar = [entry(64), entry(65)];
    const context = createMediaContext(
      { fetch },
      undefined,
      {
        ...lidarrInstanceEnvironment(instance),
        PROWLARR_URL: "https://example.invalid",
        PROWLARR_API_KEY: secondId.toUpperCase(),
      },
      { clock: createManualClock(now), claims: createDownloadClaims() },
    );
    const result = await readOverview(context, ["artist", "album"]);
    for (const items of [result.downloads, result.imported, result.upcoming]) {
      expect(items).toMatchObject([{ kind: "album", id: albumId }]);
    }
    expect(JSON.stringify(result)).not.toContain(instance.apiKey);
    expect(JSON.stringify(result)).not.toContain("/media/hidden");
    expect(JSON.stringify(result)).not.toContain(secondId);
  });

  it("bounds album reads and counts unique titles and downloads before cutting the lists", async () => {
    const ids = Array.from({ length: 102 }, (_, i) => i + 101);
    const records = ids.map((id) => ({
      ...entry(id),
      foreignAlbumId: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
    }));
    instance.answerRead("album", (query) =>
      records.filter(({ id }) => query.getAll("albumIds").includes(String(id))),
    );
    queue = ids.map((id) => row(id, id));
    history = ids.map((id) => event(id, id));
    calendar = records.slice(0, 12);
    const result = await overview();
    expect(result).toMatchObject({
      downloads_total: 102,
      imported_total: 102,
      upcoming_total: 12,
      errors: [],
    });
    for (const items of [result.downloads, result.imported, result.upcoming])
      expect(items).toHaveLength(10);
    expect(reads("album").map(({ albumIds }) => albumIds?.length)).toEqual([100, 2]);
    expect(reads("history").map(({ page }) => page)).toEqual(["1", "2"]);
  });

  it("stops at the first history page older than the window, without resolving irrelevant albums", async () => {
    history = Array.from({ length: 300 }, (_, i) => ({
      ...event(i + 1, 65),
      date: new Date(now - 8 * 86400000).toISOString(),
    }));
    history.unshift(
      { ...event(1, 64), date: new Date(now + 86400000).toISOString() },
      event(2, 64, "grabbed"),
    );
    expect((await overview()).imported).toEqual([]);
    expect(reads("history")).toHaveLength(1);
    expect(reads("album")).toHaveLength(0);
  });

  it("combines all four kinds and isolates a music failure on a concurrent call", async () => {
    const others = await createActivityInstances();
    const context = createMediaContext(
      {
        fetch: (input, init) =>
          String(input).startsWith(instance.url) ? fetch(input, init) : others.fetch(input, init),
      },
      undefined,
      { ...allApplicationsEnvironment, ...lidarrInstanceEnvironment(instance) },
      { clock: createManualClock(now), claims: createDownloadClaims() },
    );
    queue = [row(1)];
    history = [event(1, 64)];
    const kinds = ["movie", "series", "artist", "album"] as const;
    instance.fail({
      method: "GET",
      route: "album",
      status: 500,
      times: 1,
      body: { message: instance.apiKey },
    });
    const results = await Promise.all([readOverview(context, kinds), readOverview(context, kinds)]);
    const success = results.find(({ errors }) => errors.length === 0);
    const partial = results.find(({ errors }) => errors.length === 1);
    expect(success?.kinds).toEqual(kinds);
    expect(success?.imported?.map(({ kind }) => kind)).toEqual(["album", "series", "movie"]);
    expect(success?.downloads).toHaveLength(6);
    expect(partial?.kinds).toEqual(kinds);
    expect(partial?.downloads).toHaveLength(5);
    expect(partial?.errors[0]?.message).toContain("albums");
    expect(JSON.stringify(results)).not.toContain(instance.apiKey);
  });
});
