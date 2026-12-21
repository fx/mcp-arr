import { describe, expect, it } from "vitest";
import { searchCommandName } from "../src/adapters/acquisition/commands.js";
import { profileFor, readQueue } from "../src/adapters/activity/media.js";
import { runLibraryQuery, runLookupQuery } from "../src/adapters/library/service.js";
import {
  type LibraryTitle,
  readRecordTitleByExternalId,
  readRecordTitles,
} from "../src/adapters/library/titles.js";
import { titleKinds } from "../src/config/media-kinds.js";
import { kindProfiles, musicKindProfiles } from "../src/tools/media/kinds.js";
import { fixtureBody, jsonResponse, libraryHarness, paging } from "./support/library.js";

/**
 * The artist and album declarations over the recorded Lidarr 3.1.6.5079
 * fixtures: what each kind is identified, held, counted, searched, filed, and
 * dated by, and how it is added and leaves the library. Neither kind is
 * published yet, so these exercise the declarations themselves.
 *
 * Each route these declarations read with a query no fixture was recorded
 * with is answered with the body recorded for that route, and the test asserts
 * the request the query sends.
 */

type UpstreamRecord = Record<string, unknown>;

/** An instant after albums 63, 64, and 66 of artist 17 are released, and before 65 is. */
const now = Date.parse("2240-01-01T00:00:00Z");

/**
 * Recorded artist 17's MusicBrainz id in the artist list, the one the album
 * route nests for it, and its album 66's. Each fixture was sanitized on its
 * own, so the artist's id differs between the two routes.
 */
const listedArtistMbid = "00000000-0000-4000-8000-000000000083";
const artistMbid = "00000000-0000-4000-8000-000000000004";
const albumMbid = "00000000-0000-4000-8000-000000000011";

/** Recorded artist 17, which holds albums 63 to 66. */
async function libraryArtist(): Promise<LibraryTitle> {
  const body = await fixtureBody<UpstreamRecord[]>("lidarr", "artist");
  const { client } = libraryHarness("lidarr", () => jsonResponse(body));
  const found = (await readRecordTitles(client, "artist")).find((title) => title.id === 17);
  if (found === undefined) {
    throw new Error("No recorded artist 17");
  }
  return found;
}

/** A harness answering the album route with the recorded albums, filtered as Lidarr filters them. */
async function albumHarness() {
  const albums = await fixtureBody<UpstreamRecord[]>("lidarr", "album");
  return libraryHarness("lidarr", (call) => {
    const foreign = call.url.searchParams.get("foreignAlbumId");
    const ids = call.url.searchParams.getAll("albumIds").map(Number);
    return jsonResponse(
      foreign !== null
        ? albums.filter((album) => album.foreignAlbumId === foreign)
        : ids.length > 0
          ? albums.filter((album) => ids.includes(Number(album.id)))
          : albums,
    );
  });
}

async function lookup(kind: "artist_lookup" | "album_lookup", route: string) {
  const body = await fixtureBody("lidarr", route);
  const { client } = libraryHarness("lidarr", () => jsonResponse(body));
  const outcome = await runLookupQuery(kind, client, {
    view: "lookup",
    term: "example",
    detail: "summary",
    paging: paging(),
  });
  if (outcome.status !== "ok" || outcome.data.view !== "lookup") {
    throw new Error("the recorded lookup was not read");
  }
  return outcome.data.items;
}

describe("the music kinds", () => {
  it("are described and not published", () => {
    expect(titleKinds).toEqual(["movie", "series"]);
    expect(Object.keys(kindProfiles)).toEqual(["movie", "series"]);
    expect(Object.keys(musicKindProfiles)).toEqual(["artist", "album"]);
    for (const declared of Object.values(musicKindProfiles)) {
      expect(declared.application).toBe("lidarr");
      expect(declared.label).toBeUndefined();
      expect(declared.qualityAxis).toBeUndefined();
      expect(declared.settings).toEqual(["qualityProfile", "rootFolder", "metadataProfile"]);
    }
  });

  it("checks only the named tracks for an unsettled import", async () => {
    const body = await fixtureBody<UpstreamRecord[]>("lidarr", "track");
    const { client, calls } = libraryHarness("lidarr", () => jsonResponse(body));
    const states = await musicKindProfiles.album.units.fileStates(client, 17, [1782, 1783, 1782]);
    expect([...states]).toEqual([
      [1782, true],
      [1783, true],
    ]);
    expect(calls.map(({ url }) => url.pathname + url.search)).toEqual([
      "/api/v1/track?trackIds=1782&trackIds=1783",
    ]);
  });

  it("accept a lower-case MusicBrainz id and no other form", () => {
    const schema = musicKindProfiles.artist.identity.schema;
    const written = "abcdef01-2345-4678-89ab-cdef01234567";
    expect(schema.safeParse(written).success).toBe(true);
    for (const refused of [written.toUpperCase(), ` ${written}`, "example", 17]) {
      expect(schema.safeParse(refused).success, String(refused)).toBe(false);
    }
  });
});

describe("the artist kind", () => {
  const artist = musicKindProfiles.artist;

  it("is identified by the MusicBrainz id an artist lookup result carries", async () => {
    const items = await lookup("artist_lookup", "artist/lookup");
    const ids = items.map((result) => artist.identity.of(result));
    expect(ids).toHaveLength(10);
    for (const id of ids) {
      expect(artist.identity.schema.safeParse(id).success).toBe(true);
    }
    expect(items.map((result) => artist.identity.titleOf(result))).toEqual(
      items.map((result) => result.title),
    );
    // An album kind's id is never read off an artist result.
    expect(items.map((result) => musicKindProfiles.album.identity.of(result))).toEqual(
      ids.map(() => undefined),
    );
  });

  it("is read from the library by its MusicBrainz id, whatever its case or spacing", async () => {
    const body = await fixtureBody<UpstreamRecord[]>("lidarr", "artist");
    const { client } = libraryHarness("lidarr", () => jsonResponse(body));
    // The list writes this id in upper case; a caller writes it either way.
    const upper = body.map((record) =>
      record.id === 17
        ? {
            ...record,
            foreignArtistId: listedArtistMbid.replace("-0000-4000-8000-", "-0000-4000-800A-"),
          }
        : record,
    );
    const { client: upperClient } = libraryHarness("lidarr", () => jsonResponse(upper));
    const canonical = listedArtistMbid.replace("-0000-4000-8000-", "-0000-4000-800a-");
    for (const written of [canonical, ` ${canonical.toUpperCase()} `]) {
      const found = await artist.library.read(upperClient, written);
      expect(found?.id, written).toBe(17);
      expect(found?.externalId).toBe(canonical);
    }
    // A record is held whenever the library holds it, and costs no read to say.
    const { client: silent, calls } = libraryHarness("lidarr", () => jsonResponse([]));
    expect([...(await artist.library.heldOf(silent, [17, 18]))]).toEqual([17, 18]);
    expect(calls).toEqual([]);
    expect((await readRecordTitleByExternalId(client, "artist", listedArtistMbid))?.title).toBe(
      "Example Title 35",
    );
  });

  it("counts an artist by its albums, each monitored only where the artist is too", async () => {
    const title = await libraryArtist();
    const { client, calls } = await albumHarness();

    const units = await artist.units.read(client, title);

    expect(calls.map((call) => Object.fromEntries(call.url.searchParams))).toEqual([
      { artistId: "17" },
    ]);
    expect(
      units.map((unit) => [unit.id, unit.hasFile, unit.monitored, unit.released(now), unit.dates]),
    ).toEqual([
      [63, true, true, true, ["2236-10-23T00:00:00Z"]],
      [64, true, true, true, ["2239-03-31T00:00:00Z"]],
      [65, false, true, false, ["2242-11-20T00:00:00Z"]],
      [66, false, true, true, ["2232-11-15T00:00:00Z"]],
    ]);
    const unmonitored = await artist.units.read(client, { ...title, monitored: false });
    expect(unmonitored.map((unit) => unit.monitored)).toEqual([false, false, false, false]);
  });

  it("searches and files rows under its albums, and searches them whole", async () => {
    expect(artist.units.kind).toBe("album");
    const search = artist.units.search([65, 66]);
    expect(search).toEqual({ target: "lidarr_album", albumIds: [65, 66] });
    expect(searchCommandName("lidarr", search.target)).toBe("AlbumSearch");
    expect(artist.units.ofImport(17, [1782, 1783])).toEqual([1782, 1783]);
    expect(artist.units.claimKey(66)).toBe("lidarr\u0000album:66");
    const { client: albums } = await albumHarness();
    expect(await artist.units.fileResolutions(albums, await libraryArtist())).toEqual([]);
    const scope = artist.scope({ kind: "movie", id: 1 });
    expect([scope.narrowed, scope.named, scope.fields, artist.describeScope({})]).toEqual([
      false,
      false,
      {},
      "",
    ]);

    const queue = await fixtureBody("lidarr", "queue");
    const { client } = libraryHarness("lidarr", () => jsonResponse(queue));
    const rows = await readQueue(
      client,
      { offset: 0, pageSize: 50 },
      { view: "queue", detail: "summary", paging: paging() },
      profileFor("lidarr"),
    );
    const row = rows.items.find((item) => item.context.queueItemId === 1_911_632_034);
    expect(row === undefined ? undefined : artist.units.ofRow(row)).toBe(66);
  });

  it("is due on its albums' release dates, each entry filed under its artist", async () => {
    const body = await fixtureBody("lidarr", "calendar");
    const { client } = libraryHarness("lidarr", () => jsonResponse(body));
    const outcome = await runLibraryQuery("lidarr", client, {
      view: "calendar",
      detail: "summary",
      start: "2000-01-01",
      end: "2300-12-31",
      paging: paging(),
    });
    if (outcome.status !== "ok" || outcome.data.view !== "calendar") {
      throw new Error("the recorded calendar was not read");
    }
    const events = outcome.data.items;
    // An album's release is its artist's due date as well as its own.
    expect(events.map((event) => artist.recordOf(event.media))).toEqual([5, 12]);
    expect(events.map((event) => musicKindProfiles.album.recordOf(event.media))).toEqual([23, 47]);
    for (const declared of [artist, musicKindProfiles.album]) {
      expect(events.map((event) => declared.dueDates(event))).toEqual([
        ["2247-05-12T00:00:00Z"],
        ["2247-11-10T00:00:00Z"],
      ]);
    }
  });

  it("is added as a title of its own, following every album, and deleted to remove it", () => {
    expect(artist.add).toEqual({ as: "title", record: "artist" });
    expect(artist.removal).toEqual({ as: "delete", files: "after_answer" });
    expect(artist.addOptions({ kind: "movie", id: 1 })).toEqual({
      monitor: "all",
      monitorNewItems: "all",
    });
  });
});

describe("the album kind", () => {
  const album = musicKindProfiles.album;

  it("is identified by its MusicBrainz id, and named with its artist", async () => {
    const items = await lookup("album_lookup", "album/lookup");
    const ids = items.map((result) => album.identity.of(result));
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(album.identity.schema.safeParse(id).success).toBe(true);
    }
    for (const result of items) {
      const named = album.identity.titleOf(result);
      expect(named).toContain(result.title);
      expect(named).toContain(" – ");
    }
  });

  it("is read by its MusicBrainz id in one form, whatever its case or spacing", async () => {
    for (const written of [albumMbid, `  ${albumMbid.toUpperCase()} `]) {
      const { client, calls } = await albumHarness();
      const found = await album.library.read(client, written);

      expect(calls.map((call) => Object.fromEntries(call.url.searchParams))).toEqual([
        { foreignAlbumId: albumMbid },
      ]);
      expect(found).toMatchObject({
        id: 66,
        externalId: albumMbid,
        monitored: true,
        hasFile: false,
        parent: { id: 17, externalId: artistMbid, monitored: true },
      });
      expect(found?.title).toContain(" – ");
    }
  });

  it("asks for an album id in the caller's spelling and the lower-case one, matching either", async () => {
    const albums = await fixtureBody<UpstreamRecord[]>("lidarr", "album");
    const lettered = albumMbid.replace("-8000-", "-800a-");
    /** Lidarr's album route, matching `foreignAlbumId` exactly as `AlbumRepository.FindById` does. */
    const instance = (stored: string) => {
      const records = albums.map((entry) =>
        entry.id === 66 ? { ...entry, foreignAlbumId: stored } : entry,
      );
      return libraryHarness("lidarr", (call) =>
        jsonResponse(
          records.filter(
            (entry) => entry.foreignAlbumId === call.url.searchParams.get("foreignAlbumId"),
          ),
        ),
      );
    };
    const sent = (calls: readonly { readonly url: URL }[]) =>
      calls.map((call) => call.url.searchParams.get("foreignAlbumId"));

    // Stored as the metadata source writes it, asked for in upper case.
    const canonical = instance(lettered);
    expect(await album.library.read(canonical.client, ` ${lettered.toUpperCase()}`)).toMatchObject({
      id: 66,
      externalId: lettered,
    });
    expect(sent(canonical.calls)).toEqual([lettered, lettered.toUpperCase()]);

    // Stored in upper case, asked for in that spelling.
    const upper = instance(lettered.toUpperCase());
    expect(await album.library.read(upper.client, lettered.toUpperCase())).toMatchObject({
      id: 66,
      externalId: lettered,
    });

    // Asked for in the lower-case form already: one read.
    const once = instance(lettered);
    expect((await album.library.read(once.client, lettered))?.id).toBe(66);
    expect(sent(once.calls)).toEqual([lettered]);

    // A stored spelling neither read asks for is not found: finding it would
    // mean reading the whole library.
    const spaced = instance(` ${lettered} `);
    expect(await album.library.read(spaced.client, lettered)).toBeUndefined();
  });

  it("is in the library only while monitored, as a record or among lookup results", async () => {
    const { client, calls } = await albumHarness();
    const found = await album.library.read(client, albumMbid);
    if (found === undefined) {
      throw new Error("No recorded album 66");
    }
    expect(album.library.held(found)).toBe(true);
    expect(album.library.held({ ...found, monitored: false })).toBe(false);

    const albums = await fixtureBody<UpstreamRecord[]>("lidarr", "album");
    const unmonitored = libraryHarness("lidarr", () =>
      jsonResponse(
        albums.map((entry) => (entry.id === 65 ? { ...entry, monitored: false } : entry)),
      ),
    );
    expect([...(await album.library.heldOf(unmonitored.client, [64, 65]))]).toEqual([64]);
    expect(Object.fromEntries(unmonitored.calls[0]?.url.searchParams ?? [])).toMatchObject({
      albumIds: "65",
    });
    // Nothing to ask about is never asked.
    const before = calls.length;
    expect([...(await album.library.heldOf(client, []))]).toEqual([]);
    expect(calls).toHaveLength(before);
  });

  it("counts itself as its own one unit, monitored only where its artist is", async () => {
    const { client } = await albumHarness();
    const found = await album.library.read(client, albumMbid);
    if (found === undefined) {
      throw new Error("No recorded album 66");
    }
    const units = await album.units.read(client, found);
    expect(
      units.map((unit) => [unit.id, unit.hasFile, unit.monitored, unit.released(now)]),
    ).toEqual([[66, false, true, true]]);
    const orphaned = await album.units.read(client, {
      ...found,
      parent: { id: 17, monitored: false },
    });
    expect(orphaned.map((unit) => unit.monitored)).toEqual([false]);
    expect(album.units.search([66])).toEqual({ target: "lidarr_album", albumIds: [66] });
  });

  it("is added below its artist, and removed by no longer being monitored", () => {
    expect(album.record).toBe("album");
    expect(album.add).toEqual({ as: "child", record: "album", parent: "artist" });
    expect(album.removal).toMatchObject({ as: "unmonitor", parent: "artist" });
    expect(album.addOptions({ kind: "movie", id: 1 })).toEqual({
      monitor: "all",
      monitorNewItems: "none",
    });
  });
});
