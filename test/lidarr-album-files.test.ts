import { beforeAll, describe, expect, it } from "vitest";
import { deleteTrackFiles, readAlbumTrackFiles } from "../src/adapters/library/lidarr-writes.js";
import { fixtureBody, jsonResponse, libraryHarness } from "./support/library.js";

interface TrackFile {
  id: number;
  artistId: number;
  albumId: number;
  path: string;
}

let recorded: TrackFile[];
beforeAll(async () => {
  recorded = await fixtureBody<TrackFile[]>("lidarr", "trackfile");
});

describe("album file deletion", () => {
  it("checks ownership locally and sends only the selected ids, even if the filter is ignored", async () => {
    const { client, calls } = libraryHarness("lidarr", ({ init }) =>
      init.method === "GET" ? jsonResponse(recorded) : new Response(null, { status: 204 }),
    );
    const files = await readAlbumTrackFiles(client, "lidarr", 64, 17);
    expect(recorded.some((file) => file.albumId !== 64)).toBe(true);
    expect(files).toEqual(
      recorded.filter((file) => file.albumId === 64).map(({ id, path }) => ({ id, path })),
    );
    await deleteTrackFiles(
      client,
      files.map((file) => file.id),
    );
    expect(calls.map(({ init, url }) => [init.method, url.pathname, url.search])).toEqual([
      ["GET", "/api/v1/trackfile", "?albumId=64"],
      ["DELETE", "/api/v1/trackfile/bulk", ""],
    ]);
    const request = calls[1]?.init;
    expect(new Headers(request?.headers).get("Content-Type")).toBe("application/json");
    expect(JSON.parse(String(request?.body))).toEqual({
      trackFileIds: [404, 405, 406, 407, 408, 409, 410],
    });
  });

  it("keeps file paths verbatim for the deletion reservation", async () => {
    const path = " /media/example/file.flac ";
    const { client } = libraryHarness("lidarr", () => jsonResponse([{ ...recorded[0], path }]));
    expect(await readAlbumTrackFiles(client, "lidarr", 64, 17)).toEqual([{ id: 404, path }]);
  });

  it.each([
    { id: 0 },
    { id: -1 },
    { id: 1.5 },
    { id: 2 ** 53 },
    { id: 405 },
    { id: 603 }, // duplicated on another album
    { albumId: undefined },
    { albumId: 0 },
    { artistId: undefined },
    { artistId: 18 },
    { path: undefined },
    { path: "  " },
  ])("refuses the entire listing for an invalid row %j", async (change) => {
    const [first, ...rest] = recorded;
    const { client } = libraryHarness("lidarr", () =>
      jsonResponse([{ ...first, ...change }, ...rest]),
    );
    await expect(readAlbumTrackFiles(client, "lidarr", 64, 17)).rejects.toMatchObject({
      kind: "unexpected-response",
      operation: "trackfile",
    });
  });

  it("does not issue an unbounded read for invalid owner ids", async () => {
    const { client, calls } = libraryHarness("lidarr", () => jsonResponse([]));
    await expect(readAlbumTrackFiles(client, "lidarr", 0, 17)).rejects.toThrow(RangeError);
    await expect(readAlbumTrackFiles(client, "lidarr", 64, -1)).rejects.toThrow(RangeError);
    expect(calls).toEqual([]);
  });

  it("sends no deletion for an empty album", async () => {
    const { client, calls } = libraryHarness("lidarr", () => jsonResponse([]));
    expect(await readAlbumTrackFiles(client, "lidarr", 64, 17)).toEqual([]);
    await deleteTrackFiles(client, []);
    expect(calls.map(({ init }) => init.method)).toEqual(["GET"]);
  });

  it("rejects invalid or duplicate file ids locally before sending a request", async () => {
    const { client, calls } = libraryHarness("lidarr", () => jsonResponse([]));
    for (const id of [0, -1, 0.5, 2 ** 53, 404]) {
      await expect(deleteTrackFiles(client, [404, id])).rejects.toThrow(RangeError);
    }
    expect(calls).toEqual([]);
  });

  it.each([409, 500])(
    "propagates status %i without exposing the response or retrying",
    async (status) => {
      const { client, calls } = libraryHarness("lidarr", () =>
        jsonResponse({ message: "private" }, status),
      );
      const result = deleteTrackFiles(client, [404, 405]);
      await expect(result).rejects.toMatchObject({ status, operation: "trackfile/bulk" });
      await expect(result).rejects.not.toThrow(/private/u);
      expect(calls).toHaveLength(1);
    },
  );
});
